// A repository's export fence and asset hold: while an export captures it,
// every change to what the export captures is refused (409
// `repo_exporting`) and reads go on; the fence lapses at its bound, checked
// at each write, or ends at the export's seal or release. Release assets'
// objects outlive their purge while the hold stands. A deletion cancels
// every export not released, sealed ones included; a restore cancels any not
// sealed, and leaves a sealed one sealed.
import {
  createExecutionContext,
  runInDurableObject,
  waitOnExecutionContext,
} from "cloudflare:test";
import { env } from "cloudflare:workers";
import { oidToHex } from "@fyrden/git-core";
import { uniqueId } from "@fyrden/testing";
import { beforeEach, describe, expect, inject, it, vi } from "vitest";
import { createApp } from "../src/app.js";
import type { RepoDO } from "../src/do/RepoDO.js";
import { EXPORT_HOLD_POLICY } from "../src/do/repo/export-holds.js";
import { allocateEpoch } from "../src/events/epochs.js";
import { markDeletions } from "../src/repos/deletion.js";
import { api, json, user, type Who } from "./helpers/api.js";
import { ORIGIN } from "./helpers/git-http.js";
import { scopedToken } from "./helpers/principals.js";
import { holdAfterRunPush, type PushTarget, postPush } from "./helpers/push.js";
import { pushBody, ZERO } from "./helpers/push-fixtures.js";
import {
  assetSlice,
  begin,
  bytesOf,
  clockOf,
  complete,
  draft,
  objectIds,
  objectOf,
  putPart,
  upload,
} from "./helpers/release-assets.js";
import { type ReleaseRepo, withKey } from "./helpers/releases.js";
import { inRepo, signal } from "./helpers/repo-git.js";

const fx = inject("pushFixtures");
const MINUTE = 60 * 1000;

let owner: Who;
let r: ReleaseRepo;
let push: PushTarget;

const commitOn = async (branch: string, changes: Record<string, unknown>[]) =>
  json<{ commit: { sha: string } }>(
    api("POST", `${r.path}/file-commits`, owner.token, { branch, message: "change", changes }),
  );

/** A repository with a branch `feature` ahead of `main`, and pull request #1 between them. */
beforeEach(async () => {
  owner = await user();
  const made = await json<{ id: string; name: string }>(
    api("POST", "/user/repos", owner.token, { name: uniqueId("r") }),
  );
  expect(made.status).toBe(201);
  const stub = env.REPO.getByName(made.body.id);
  r = {
    owner,
    id: made.body.id,
    name: made.body.name,
    path: `/repos/${owner.handle}/${made.body.name}`,
    stub,
  };
  push = {
    repo: { id: r.id, name: r.name, stub },
    owner: {
      principalId: owner.principalId,
      token: await scopedToken(owner.principalId, [], "git"),
    },
    path: `/${owner.handle}/${r.name}.git`,
  };
  const base = await commitOn("main", [{ path: "a.txt", content: "one\n" }]);
  expect(base.status).toBe(201);
  const branched = await postPush(
    push,
    pushBody([{ old: ZERO, new: base.body.commit.sha, ref: "refs/heads/feature" }], {
      pack: fx.packEmpty,
    }),
  );
  expect(branched.report).toContain("ok refs/heads/feature\n");
  expect((await commitOn("feature", [{ path: "b.txt", content: "two\n" }])).status).toBe(201);
  const opened = await api("POST", `${r.path}/pulls`, owner.token, {
    title: "Add b",
    head: "feature",
    base: "main",
  });
  expect(opened.status).toBe(201);
});

const exportId = () => uniqueId("exp");

const beginExport = (id: string, fenceMs = 5 * MINUTE, assetHoldMs = 30 * MINUTE) =>
  r.stub.beginExport({ exportId: id, fenceMs, assetHoldMs });

async function begun(id = exportId(), fenceMs?: number, assetHoldMs?: number) {
  const answer = await beginExport(id, fenceMs, assetHoldMs);
  if (!answer.ok) throw new Error(`export not begun: ${JSON.stringify(answer)}`);
  return answer.hold;
}

/** Moves the clock (the repository object's too) to `at`. */
const clockAt = (at: number) => vi.setSystemTime(at);

/** Stops the clock at `at` for the rest of the test, so the bounds it reads are exact. */
function stopClockAt(at: number): void {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(at);
}

const refused = (res: { status: number; body: { code?: string } }) => [res.status, res.body.code];
const EXPORTING = [409, "repo_exporting"];

/** The representative writes, each a fresh change; each answers its response. */
const writes = {
  issue: () => json(api("POST", `${r.path}/issues`, owner.token, { title: uniqueId("t") })),
  comment: () =>
    json(api("POST", `${r.path}/issues/1/comments`, owner.token, { body: uniqueId("c") })),
  label: () =>
    json(
      api("POST", `${r.path}/labels`, owner.token, {
        name: uniqueId("l").slice(0, 40),
        color: "00aa00",
      }),
    ),
  release: () =>
    json(
      api("POST", `${r.path}/releases`, owner.token, {
        tag_name: uniqueId("v").slice(0, 40),
        draft: true,
      }),
    ),
  fileCommit: () =>
    json(
      api("POST", `${r.path}/file-commits`, owner.token, {
        branch: "main",
        message: "more",
        changes: [{ path: `${uniqueId("f")}.txt`, content: "x\n" }],
      }),
    ),
  settings: () => json(api("PATCH", r.path, owner.token, { description: uniqueId("described") })),
};

const created = (status: number) => status === 200 || status === 201;

async function pushBranch(name: string) {
  return postPush(
    push,
    pushBody([{ old: ZERO, new: fx.c2, ref: `refs/heads/${name}` }], { pack: fx.packC2 }),
  );
}

const refs = () => inRepo(r.stub, ({ git }) => [...git.refStore.readRefsSync().refs.keys()].sort());
const refsAt = () =>
  inRepo(r.stub, ({ git }) =>
    Object.fromEntries(
      [...git.refStore.readRefsSync().refs].map(([name, oid]) => [name, oidToHex(oid)]),
    ),
  );

/** What an export captures, as the repository and the directory hold it. */
async function captured() {
  const rows = await inRepo(r.stub, ({ git }) => {
    const sql = git.context.storage.sql;
    const count = (table: string) =>
      sql.exec<{ n: number }>(`SELECT count(*) AS n FROM ${table}`).one().n;
    return {
      issues: count("issues"),
      comments: count("comments"),
      labels: count("labels"),
      releases: count("releases"),
      assets: count("release_assets"),
      pulls: sql.exec("SELECT number, state, head_sha FROM pull_requests").toArray(),
      meta: sql.exec("SELECT name, description, version FROM repo_meta").toArray(),
    };
  });
  return { ...rows, refs: await refsAt(), names: await names() };
}

/** The repository's name as the directory and the repository object each have it. */
async function names() {
  const directory = await env.DIRECTORY.prepare("SELECT name FROM repos WHERE id = ?")
    .bind(r.id)
    .first<{ name: string }>();
  const redirects = await env.DIRECTORY.prepare(
    "SELECT count(*) AS n FROM repo_redirects WHERE repo_id = ?",
  )
    .bind(r.id)
    .first<{ n: number }>();
  const object = await inRepo(
    r.stub,
    ({ git }) =>
      git.context.storage.sql.exec<{ name: string | null }>("SELECT name FROM repo_meta").one()
        .name,
  );
  return { directory: directory?.name, redirects: redirects?.n, object };
}

/**
 * A REST request through a Worker whose repository stubs pause once
 * `method` answered, until the test resumes them.
 */
function pausedAfter(
  method: keyof RepoDO,
  request: { method: string; path: string; body: unknown },
) {
  const answered = signal();
  const resumed = signal();
  const REPO = new Proxy(env.REPO, {
    get(target, property) {
      if (property === "getByName")
        return (name: string) => {
          const stub = target.getByName(name);
          return new Proxy(stub, {
            get(inner, key) {
              // An RPC stub answers any property, `bind` included, as a remote method.
              const value: unknown = Reflect.get(inner, key);
              if (typeof value !== "function") return value;
              if (key !== method) return (...args: unknown[]) => Reflect.apply(value, inner, args);
              return async (...args: unknown[]) => {
                const out = await Reflect.apply(value, inner, args);
                answered.open();
                await resumed.wait();
                return out;
              };
            },
          });
        };
      const value = (target as unknown as Record<PropertyKey, unknown>)[property];
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  const ctx = createExecutionContext();
  const reply = (async () => {
    const response = await createApp().fetch(
      new Request(`${ORIGIN}/api${request.path}`, {
        method: request.method,
        headers: {
          Authorization: `Bearer ${owner.token}`,
          "Content-Type": "application/json",
          "Idempotency-Key": crypto.randomUUID(),
        },
        body: JSON.stringify(request.body),
      }),
      { ...env, REPO },
      ctx,
    );
    const body = await response.json<{ code?: string; name?: string }>();
    await waitOnExecutionContext(ctx);
    return { status: response.status, body };
  })();
  return { reply, answered: () => answered.wait(), resume: resumed.open };
}

describe("beginning an export", () => {
  it("is idempotent for its export, refuses another while its fence stands, and allows one after", async () => {
    const first = exportId();
    const hold = await begun(first);
    expect(hold).toMatchObject({ exportId: first, state: "fenced", assetsHeld: true });
    expect(hold.fencedUntil).toBe(hold.createdAt + 5 * MINUTE);
    expect(await beginExport(first)).toEqual({ ok: true, hold });

    const second = exportId();
    expect(await beginExport(second)).toEqual({
      ok: false,
      code: "export_conflict",
      holder: first,
      fencedUntil: hold.fencedUntil,
    });
    clockAt(hold.fencedUntil);
    expect(await beginExport(second)).toMatchObject({ ok: true, hold: { state: "fenced" } });
    expect(await r.stub.exportHold({ exportId: first })).toMatchObject({ state: "lapsed" });
  });

  it("bounds the fence and the hold by their maximum", async () => {
    const hold = await begun(
      exportId(),
      10 * EXPORT_HOLD_POLICY.fenceMaxMs,
      Number.MAX_SAFE_INTEGER,
    );
    expect(hold.fencedUntil - hold.createdAt).toBe(EXPORT_HOLD_POLICY.fenceMaxMs);
    expect(hold.assetsUntil - hold.createdAt).toBe(EXPORT_HOLD_POLICY.assetHoldMaxMs);
  });

  it("refuses bounds and ids it cannot take", async () => {
    for (const input of [
      { exportId: "", fenceMs: MINUTE, assetHoldMs: MINUTE },
      {
        exportId: "x".repeat(EXPORT_HOLD_POLICY.maxExportIdLength + 1),
        fenceMs: 1,
        assetHoldMs: 1,
      },
      { exportId: exportId(), fenceMs: 0, assetHoldMs: MINUTE },
      { exportId: exportId(), fenceMs: MINUTE, assetHoldMs: -1 },
      { exportId: exportId(), fenceMs: 1.5, assetHoldMs: MINUTE },
    ])
      expect(await r.stub.beginExport(input)).toEqual({ ok: false, code: "invalid_request" });
  });

  it("is refused for a repository being deleted", async () => {
    await r.stub.prepareDeletion(null, 1_000);
    expect(await beginExport(exportId())).toEqual({ ok: false, code: "repo_deleted" });
  });

  it("is refused while an import into the repository runs", async () => {
    const job = uniqueId("import");
    await inRepo(r.stub, ({ git }) => {
      git.jobs.ensure("import", `import:${job}`);
    });
    expect(await beginExport(exportId())).toEqual({ ok: false, code: "repo_not_ready" });
    await inRepo(r.stub, ({ git }) => {
      git.context.storage.sql.exec(
        "UPDATE jobs SET state = 'done' WHERE job_id = ?",
        `import:${job}`,
      );
    });
    expect(await beginExport(exportId())).toMatchObject({ ok: true });
  });

  it("is refused while a transfer moves the repository, and taken once it is called off", async () => {
    const transferId = uniqueId("trf");
    const other = await user();
    expect(
      await r.stub.freezeForTransfer({
        transferId,
        from: owner.principalId,
        to: other.principalId,
      }),
    ).toEqual({ ok: true });
    expect(await beginExport(exportId())).toEqual({ ok: false, code: "repo_transferring" });
    await r.stub.unfreezeTransfer(transferId);
    expect(await beginExport(exportId())).toMatchObject({ ok: true });
  });
});

describe("writes under the fence", () => {
  it("are refused with repo_exporting on every path, changing nothing, while reads go on", async () => {
    const release = await draft(r);
    // An asset upload begun and sent before the fence, completed under it.
    const started = await begin(r, release, { name: "pre", size: 10 });
    expect(started.status).toBe(201);
    const part = await putPart(started.body.parts_url, 1, bytesOf(10), owner.token);
    expect(part.status).toBe(200);
    const before = await captured();
    await begun();
    expect(refused(await writes.issue())).toEqual(EXPORTING);
    expect(refused(await writes.comment())).toEqual(EXPORTING);
    expect(refused(await writes.label())).toEqual(EXPORTING);
    expect(refused(await writes.release())).toEqual(EXPORTING);
    expect(refused(await writes.fileCommit())).toEqual(EXPORTING);
    expect(refused(await writes.settings())).toEqual(EXPORTING);
    expect(
      refused(await json(api("PATCH", r.path, owner.token, { name: uniqueId("renamed") }))),
    ).toEqual(EXPORTING);
    expect(refused(await begin(r, release, { name: "a", size: 10 }))).toEqual(EXPORTING);
    expect(
      refused(
        await complete(r, started.body.id, [{ part_number: 1, etag: part.body.etag as string }]),
      ),
    ).toEqual(EXPORTING);
    expect(refused(await json(api("PUT", `${r.path}/pulls/1/merge`, owner.token, {})))).toEqual(
      EXPORTING,
    );
    const pushed = await pushBranch("fenced");
    expect(new TextDecoder().decode(pushed.bytes)).toContain("exported");
    expect(await captured()).toEqual(before);

    expect((await api("GET", `${r.path}/issues`, owner.token)).status).toBe(200);
    expect((await api("GET", `${r.path}/pulls/1`, owner.token)).status).toBe(200);
    expect((await api("GET", `${r.path}/contents/a.txt`, owner.token)).status).toBe(200);
    expect((await api("GET", `${r.path}/releases`, owner.token)).status).toBe(200);
  });

  it("are taken again once the export is released", async () => {
    const id = exportId();
    await begun(id);
    expect(refused(await writes.issue())).toEqual(EXPORTING);
    expect(await r.stub.releaseExport({ exportId: id })).toMatchObject({
      ok: true,
      hold: { state: "released", assetsHeld: false },
    });
    for (const write of Object.values(writes)) expect(created((await write()).status)).toBe(true);
    expect((await json(api("PUT", `${r.path}/pulls/1/merge`, owner.token, {}))).status).toBe(200);
    expect((await pushBranch("after")).report).toContain("ok refs/heads/after\n");
  });

  it("are taken again once the export is sealed", async () => {
    const id = exportId();
    await begun(id);
    expect((await r.stub.sealExport({ exportId: id })).ok).toBe(true);
    expect((await writes.issue()).status).toBe(201);
    expect((await writes.label()).status).toBe(201);
  });

  it("are taken again once the fence's bound has passed, with no alarm", async () => {
    const hold = await begun();
    expect(refused(await writes.issue())).toEqual(EXPORTING);
    clockAt(hold.fencedUntil);
    expect((await writes.issue()).status).toBe(201);
    expect((await writes.comment()).status).toBe(201);
  });

  it("refuses a push accepted before the fence at its commit", async () => {
    // A ref to a commit the repository has: nothing to index, so the Worker finalizes at once.
    const main = (await refsAt())["refs/heads/main"];
    const hold = holdAfterRunPush();
    const reply = postPush(
      push,
      pushBody([{ old: ZERO, new: main as string, ref: "refs/heads/late" }], {
        pack: fx.packEmpty,
      }),
      { bindings: { REPO: hold.REPO } },
    );
    await hold.accepted();
    try {
      await begun();
    } finally {
      hold.resume();
    }
    const { report } = await reply;
    expect(
      report.some((line) => line.startsWith("ng refs/heads/late") && line.includes("exported")),
    ).toBe(true);
    expect(await refs()).not.toContain("refs/heads/late");
  });

  it("answers a merge the fence refused at its commit as repo_exporting, keeping no answer for its key", async () => {
    const id = exportId();
    await inRepo(r.stub, (repo: RepoDO) => {
      repo.mergeHooks = {
        beforeFinish: async () => {
          repo.mergeHooks = {};
          const answer = await repo.beginExport({ exportId: id, fenceMs: MINUTE, assetHoldMs: 1 });
          if (!answer.ok) throw new Error(JSON.stringify(answer));
        },
      };
    });
    const key = crypto.randomUUID();
    const first = await json(withKey("PUT", `${r.path}/pulls/1/merge`, owner.token, key, {}));
    expect(refused(first)).toEqual(EXPORTING);
    expect(
      (await json<{ state: string }>(api("GET", `${r.path}/pulls/1`, owner.token))).body.state,
    ).toBe("open");
    await r.stub.releaseExport({ exportId: id });
    const again = await json(withKey("PUT", `${r.path}/pulls/1/merge`, owner.token, key, {}));
    expect(again.status).toBe(200);
  });

  it("answers suggestions the fence refused at their commit as repo_exporting", async () => {
    const head = await json<{ head: { sha: string } }>(
      api("GET", `${r.path}/pulls/1`, owner.token),
    );
    const suggested = await json<{ id: number }>(
      api("POST", `${r.path}/pulls/1/comments`, owner.token, {
        body: "Better:\n```suggestion\nTWO\n```",
        commit_id: head.body.head.sha,
        path: "b.txt",
        line: 1,
      }),
    );
    expect(suggested.status).toBe(201);
    const id = exportId();
    await inRepo(r.stub, (repo: RepoDO) => {
      repo.suggestionHooks = {
        beforeWrite: async () => {
          repo.suggestionHooks = {};
          const answer = await repo.beginExport({ exportId: id, fenceMs: MINUTE, assetHoldMs: 1 });
          if (!answer.ok) throw new Error(JSON.stringify(answer));
        },
      };
    });
    const key = crypto.randomUUID();
    const body = { comment_ids: [suggested.body.id] };
    const path = `${r.path}/pulls/1/suggestions/apply`;
    expect(refused(await json(withKey("POST", path, owner.token, key, body)))).toEqual(EXPORTING);
    expect(
      (await json<{ head: { sha: string } }>(api("GET", `${r.path}/pulls/1`, owner.token))).body
        .head.sha,
    ).toBe(head.body.head.sha);
    await r.stub.releaseExport({ exportId: id });
    expect((await json(withKey("POST", path, owner.token, key, body))).status).toBe(201);
  });

  it("refuses a ref change made past the write paths' checks, in its commit", async () => {
    await begun();
    const moved = inRepo(r.stub, ({ git }) => {
      const main = git.refStore.readRefsSync().refs.get("refs/heads/main");
      return git.refStore.commitSync({
        addPacks: [],
        removePacks: [],
        refUpdates: [{ name: "refs/heads/sideways", oldOid: null, newOid: main ?? null }],
        expectedVersion: git.refStore.state().version,
      });
    });
    await expect(moved).rejects.toThrow("exported");
    expect(await refs()).not.toContain("refs/heads/sideways");
    // Maintenance commits packs and moves no ref: it goes on under the fence.
    const maintained = await inRepo(r.stub, ({ git }) =>
      git.refStore.commitSync({
        addPacks: [],
        removePacks: [],
        refUpdates: [],
        expectedVersion: git.refStore.state().version,
      }),
    );
    expect(maintained.ok).toBe(true);
  });

  it("does not keep a keyed request's refusal as its answer", async () => {
    const id = exportId();
    await begun(id);
    const key = crypto.randomUUID();
    const body = { title: "Kept for later" };
    const first = await withKey("POST", `${r.path}/issues`, owner.token, key, body);
    expect(first.status).toBe(409);
    await r.stub.releaseExport({ exportId: id });
    const again = await withKey("POST", `${r.path}/issues`, owner.token, key, body);
    expect(again.status).toBe(201);
  });
});

describe("settings under the fence", () => {
  it("refuses a rename before the directory renames it", async () => {
    const before = await names();
    await begun();
    const renamed = await json(api("PATCH", r.path, owner.token, { name: uniqueId("renamed") }));
    expect(refused(renamed)).toEqual(EXPORTING);
    expect(await names()).toEqual(before);
    expect((await api("GET", r.path, owner.token)).status).toBe(200);
  });

  it("refuses a template or expiry change before the directory takes it", async () => {
    await begun();
    const changed = await json(api("PATCH", r.path, owner.token, { is_template: true }));
    expect(refused(changed)).toEqual(EXPORTING);
    const row = await env.DIRECTORY.prepare("SELECT is_template FROM repos WHERE id = ?")
      .bind(r.id)
      .first<{ is_template: number }>();
    expect(row?.is_template).toBe(0);
  });

  it("holds an export's begin while a settings change is in flight, and lets it go after", async () => {
    const name = uniqueId("renamed");
    const change = pausedAfter("beginSettingsChange", {
      method: "PATCH",
      path: r.path,
      body: { name, is_template: true },
    });
    await change.answered();
    try {
      expect(await beginExport(exportId())).toMatchObject({ ok: false, code: "settings_changing" });
    } finally {
      change.resume();
    }
    const { status, body } = await change.reply;
    expect(status).toBe(200);
    expect(body.name).toBe(name);
    expect(await names()).toMatchObject({ directory: name, object: name });
    expect(await beginExport(exportId())).toMatchObject({ ok: true });
  });

  it("holds an export's begin until a settings change's last directory write is done", async () => {
    const change = pausedAfter("updateSettings", {
      method: "PATCH",
      path: r.path,
      body: { is_template: true },
    });
    await change.answered();
    try {
      expect(await beginExport(exportId())).toMatchObject({ ok: false, code: "settings_changing" });
    } finally {
      change.resume();
    }
    expect((await change.reply).status).toBe(200);
    const row = await env.DIRECTORY.prepare("SELECT is_template FROM repos WHERE id = ?")
      .bind(r.id)
      .first<{ is_template: number }>();
    expect(row?.is_template).toBe(1);
    expect(await beginExport(exportId())).toMatchObject({ ok: true });
  });

  it("lets an export begin once a refused settings change ends", async () => {
    const other = await json<{ name: string }>(
      api("POST", "/user/repos", owner.token, { name: uniqueId("taken") }),
    );
    const taken = await json(api("PATCH", r.path, owner.token, { name: other.body.name }));
    expect(taken.status).toBe(409);
    expect(taken.body.code).toBe("name_taken");
    expect(await beginExport(exportId())).toMatchObject({ ok: true });
  });

  it("bounds a settings change's hold on a begin, so one that never ends does not stop exports", async () => {
    const leaseId = uniqueId("lease");
    expect(await r.stub.beginSettingsChange({ leaseId })).toEqual({ ok: true });
    const held = await beginExport(exportId());
    expect(held).toMatchObject({ ok: false, code: "settings_changing" });
    if (held.ok || held.code !== "settings_changing") return;
    clockAt(held.until);
    expect(await beginExport(exportId())).toMatchObject({ ok: true });
  });
});

describe("renewing", () => {
  it("extends the bounds, never past an export's lifetime", async () => {
    const id = exportId();
    const hold = await begun(id, MINUTE, MINUTE);
    stopClockAt(hold.createdAt + 30 * 1000);
    const renewed = await r.stub.renewExport({
      exportId: id,
      fenceMs: 2 * MINUTE,
      assetHoldMs: 10 * MINUTE,
    });
    expect(renewed).toMatchObject({ ok: true });
    if (!renewed.ok) return;
    expect(renewed.hold.fencedUntil).toBe(hold.createdAt + 30 * 1000 + 2 * MINUTE);
    expect(renewed.hold.assetsUntil).toBe(hold.createdAt + 30 * 1000 + 10 * MINUTE);
    // Kept, never shortened.
    const kept = await r.stub.renewExport({ exportId: id, fenceMs: 1 });
    expect(kept).toMatchObject({ ok: true, hold: { fencedUntil: renewed.hold.fencedUntil } });
    // Renewed up to its lifetime, and no further.
    let until = renewed.hold.fencedUntil;
    while (until < hold.createdAt + EXPORT_HOLD_POLICY.fenceLifetimeMs) {
      clockAt(until - 1000);
      const next = await r.stub.renewExport({
        exportId: id,
        fenceMs: EXPORT_HOLD_POLICY.fenceMaxMs,
      });
      if (!next.ok) throw new Error(JSON.stringify(next));
      until = next.hold.fencedUntil;
    }
    expect(until).toBe(hold.createdAt + EXPORT_HOLD_POLICY.fenceLifetimeMs);
  });

  it("is refused once the export is sealed, released, cancelled or its fence lapsed", async () => {
    const sealed = exportId();
    await begun(sealed);
    await r.stub.sealExport({ exportId: sealed });
    expect(await r.stub.renewExport({ exportId: sealed, fenceMs: MINUTE })).toMatchObject({
      ok: false,
      code: "sealed",
    });

    const released = exportId();
    await begun(released);
    await r.stub.releaseExport({ exportId: released });
    expect(await r.stub.renewExport({ exportId: released, fenceMs: MINUTE })).toMatchObject({
      ok: false,
      code: "released",
    });

    const lapsed = exportId();
    const hold = await begun(lapsed);
    clockAt(hold.fencedUntil);
    expect(await r.stub.renewExport({ exportId: lapsed, fenceMs: MINUTE })).toMatchObject({
      ok: false,
      code: "lapsed",
    });

    const cancelled = exportId();
    await begun(cancelled);
    await r.stub.prepareDeletion(null, 1_000);
    expect(await r.stub.renewExport({ exportId: cancelled, fenceMs: MINUTE })).toMatchObject({
      ok: false,
      code: "cancelled",
    });
    expect(await r.stub.renewExport({ exportId: exportId(), fenceMs: MINUTE })).toEqual({
      ok: false,
      code: "not_found",
    });
  });
});

describe("renewing an asset hold", () => {
  it("refuses to revive one whose bound has passed, while the fence still renews", async () => {
    const id = exportId();
    const hold = await begun(id, 5 * MINUTE, MINUTE);
    stopClockAt(hold.assetsUntil);
    expect(await r.stub.renewExport({ exportId: id, assetHoldMs: MINUTE })).toMatchObject({
      ok: false,
      code: "assets_lapsed",
      hold: { state: "fenced", assetsHeld: false },
    });
    expect(await r.stub.renewExport({ exportId: id, fenceMs: MINUTE })).toMatchObject({
      ok: true,
      hold: { assetsHeld: false, assetsUntil: hold.assetsUntil },
    });
  });

  it("renews a sealed export's asset hold up to its lifetime, but not its fence", async () => {
    const id = exportId();
    const hold = await begun(id, MINUTE, EXPORT_HOLD_POLICY.assetHoldMaxMs);
    await r.stub.sealExport({ exportId: id });
    expect(await r.stub.renewExport({ exportId: id, fenceMs: MINUTE })).toMatchObject({
      ok: false,
      code: "sealed",
    });
    let until = hold.assetsUntil;
    while (until < hold.createdAt + EXPORT_HOLD_POLICY.assetLifetimeMs) {
      stopClockAt(until - 1000);
      const next = await r.stub.renewExport({
        exportId: id,
        assetHoldMs: EXPORT_HOLD_POLICY.assetHoldMaxMs,
      });
      if (!next.ok) throw new Error(JSON.stringify(next));
      expect(next.hold).toMatchObject({ state: "sealed", assetsHeld: true });
      until = next.hold.assetsUntil;
    }
    expect(until).toBe(hold.createdAt + EXPORT_HOLD_POLICY.assetLifetimeMs);
  });

  it("refuses an asset renewal once the export is released or its unsealed fence lapsed", async () => {
    const released = exportId();
    await begun(released);
    await r.stub.sealExport({ exportId: released });
    await r.stub.releaseExport({ exportId: released });
    expect(await r.stub.renewExport({ exportId: released, assetHoldMs: MINUTE })).toMatchObject({
      ok: false,
      code: "released",
    });
    const lapsed = exportId();
    const hold = await begun(lapsed, MINUTE, 30 * MINUTE);
    clockAt(hold.fencedUntil);
    expect(await r.stub.renewExport({ exportId: lapsed, assetHoldMs: MINUTE })).toMatchObject({
      ok: false,
      code: "lapsed",
    });
  });
});

describe("sealing and releasing", () => {
  it("seals once, ends the fence and keeps the asset hold until the release", async () => {
    const id = exportId();
    await begun(id);
    const sealed = await r.stub.sealExport({ exportId: id });
    expect(sealed).toMatchObject({ ok: true, hold: { state: "sealed", assetsHeld: true } });
    expect(await r.stub.sealExport({ exportId: id })).toEqual(sealed);
    const released = await r.stub.releaseExport({ exportId: id });
    expect(released).toMatchObject({ ok: true, hold: { state: "sealed", assetsHeld: false } });
    expect(await r.stub.releaseExport({ exportId: id })).toEqual(released);
  });

  it("cancels a sealed export at a later deletion", async () => {
    const id = exportId();
    await begun(id);
    await r.stub.sealExport({ exportId: id });
    await r.stub.prepareDeletion(null, 1_000);
    expect(await r.stub.exportHold({ exportId: id })).toMatchObject({
      state: "cancelled",
      assetsHeld: false,
    });
    expect(await r.stub.sealExport({ exportId: id })).toMatchObject({
      ok: false,
      code: "cancelled",
    });
  });

  it("cancels an export sealed after the directory marked the repository for deletion", async () => {
    const id = exportId();
    await begun(id);
    expect(
      await markDeletions(env, [{ id: r.id, ownerHandle: owner.handle, name: r.name }], {
        actorId: owner.principalId,
      }),
    ).toEqual(new Set([r.id]));
    expect(await r.stub.sealExport({ exportId: id })).toMatchObject({ ok: true });
    await r.stub.prepareDeletion(null, 1_000);
    expect(await r.stub.exportHold({ exportId: id })).toMatchObject({
      state: "cancelled",
      assetsHeld: false,
    });
  });

  it("answers cancelled for an export the deletion found unsealed, which is released all the same", async () => {
    const id = exportId();
    await begun(id);
    await r.stub.prepareDeletion(null, 1_000);
    expect(await r.stub.sealExport({ exportId: id })).toMatchObject({
      ok: false,
      code: "cancelled",
      hold: { state: "cancelled", assetsHeld: false },
    });
    expect(await r.stub.releaseExport({ exportId: id })).toMatchObject({
      ok: true,
      hold: { state: "cancelled" },
    });
  });

  it("is refused once the fence lapsed or the export was released, and for no such export", async () => {
    const lapsed = exportId();
    const hold = await begun(lapsed);
    clockAt(hold.fencedUntil);
    expect(await r.stub.sealExport({ exportId: lapsed })).toMatchObject({
      ok: false,
      code: "lapsed",
    });
    const released = exportId();
    await begun(released);
    await r.stub.releaseExport({ exportId: released });
    expect(await r.stub.sealExport({ exportId: released })).toMatchObject({
      ok: false,
      code: "released",
    });
    expect(await r.stub.sealExport({ exportId: exportId() })).toEqual({
      ok: false,
      code: "not_found",
    });
    expect(await r.stub.exportHold({ exportId: exportId() })).toBeNull();
  });
});

describe("the asset hold", () => {
  const sql = (query: string, ...bindings: unknown[]) =>
    inRepo(r.stub, ({ git }) => {
      git.context.storage.sql.exec(query, ...bindings);
    });

  /** Asset "a" uploaded and deleted, its object retained and due now; the object's id. */
  async function retainedDue(): Promise<string> {
    const release = await draft(r);
    const made = await upload(r, release, "a", bytesOf(10));
    expect(made.body.state).toBe("completed");
    const [object] = (await objectIds(r.stub)).assets;
    const asset = made.body.asset as { id: number };
    expect((await api("DELETE", `${r.path}/releases/assets/${asset.id}`, owner.token)).status).toBe(
      200,
    );
    await sql("UPDATE release_asset_uploads SET settle_after = 1");
    await sql("UPDATE release_asset_retained SET purge_after = ?", (await clockOf(r.stub)) - 1000);
    return object as string;
  }

  const earlyPurge = () => json(api("POST", `${r.path}/releases/retained/purge`, owner.token, {}));

  it("keeps a retained object through the purge and an early purge until the release", async () => {
    const object = await retainedDue();
    const id = exportId();
    await begun(id);
    expect(refused(await earlyPurge())).toEqual(EXPORTING);
    await assetSlice(r.stub);
    expect(await objectOf(r.id, object)).not.toBeNull();
    await r.stub.sealExport({ exportId: id });
    expect((await earlyPurge()).status).toBe(202);
    const next = await assetSlice(r.stub);
    expect(await objectOf(r.id, object)).not.toBeNull();
    // It wakes when the hold ends, not before.
    expect(next).toMatchObject({ done: false });
    expect((next as { runAfterMs: number }).runAfterMs).toBeGreaterThan(0);
    await r.stub.releaseExport({ exportId: id });
    await assetSlice(r.stub);
    expect(await objectOf(r.id, object)).toBeNull();
  });

  it("holds every live asset's object for an export begun while a purge deletes", async () => {
    const retained = await retainedDue();
    const release = await draft(r, "v-live");
    const live = await upload(r, release, "b", bytesOf(10, 2));
    expect(live.body.state).toBe("completed");
    const kept = (await objectIds(r.stub)).assets;
    expect(kept).toHaveLength(1);
    const id = exportId();
    const begunDuringDelete = await inRepo(r.stub, async (repo: RepoDO) => {
      const bucket = repo.assetBucket;
      let answer: Awaited<ReturnType<RepoDO["beginExport"]>> | undefined;
      repo.assetBucket = new Proxy(bucket, {
        get(target, property) {
          if (property === "delete")
            return async (keys: string | string[]) => {
              if ([keys].flat().some((key) => key.endsWith(retained)))
                answer = await repo.beginExport({
                  exportId: id,
                  fenceMs: MINUTE,
                  assetHoldMs: MINUTE,
                });
              return target.delete(keys);
            };
          const value: unknown = Reflect.get(target, property);
          return typeof value === "function" ? value.bind(target) : value;
        },
      });
      try {
        await repo.releaseAssets.slice();
      } finally {
        repo.assetBucket = bucket;
      }
      return answer;
    });
    expect(begunDuringDelete).toMatchObject({ ok: true, hold: { assetsHeld: true } });
    expect(await objectOf(r.id, retained)).toBeNull();
    for (const object of kept) expect(await objectOf(r.id, object)).not.toBeNull();
    // Held from then on: nothing the export captured is purged.
    expect((await objectIds(r.stub)).assets).toEqual(kept);
  });

  it("lets the purge go once the hold's bound has passed", async () => {
    const object = await retainedDue();
    const hold = await begun(exportId(), MINUTE, 2 * MINUTE);
    await assetSlice(r.stub);
    expect(await objectOf(r.id, object)).not.toBeNull();
    clockAt(hold.assetsUntil);
    await assetSlice(r.stub);
    expect(await objectOf(r.id, object)).toBeNull();
  });

  it("is let go by a deletion that cancels the export, so the deletion's sweep goes on", async () => {
    await retainedDue();
    const id = exportId();
    await begun(id);
    await r.stub.prepareDeletion(null, 1_000);
    expect(await r.stub.exportHold({ exportId: id })).toMatchObject({
      state: "cancelled",
      assetsHeld: false,
    });
    expect(await r.stub.settleReleaseUploads()).toBe("settled");
  });

  it("of a sealed export is let go by a deletion too", async () => {
    await retainedDue();
    const id = exportId();
    await begun(id);
    await r.stub.sealExport({ exportId: id });
    await r.stub.prepareDeletion(null, 1_000);
    expect(await r.stub.settleReleaseUploads()).toBe("settled");
  });
});

describe("transfers and restores", () => {
  it("refuses a transfer's freeze under the fence, and a later freeze and call-off leave a sealed export as it was", async () => {
    const id = exportId();
    await begun(id);
    const other = await user();
    const transfer = {
      transferId: uniqueId("trf"),
      from: owner.principalId,
      to: other.principalId,
    };
    expect(await r.stub.freezeForTransfer(transfer)).toEqual({
      ok: false,
      code: "repo_exporting",
    });
    expect(await r.stub.exportHold({ exportId: id })).toMatchObject({ state: "fenced" });
    await r.stub.sealExport({ exportId: id });
    expect(await r.stub.freezeForTransfer(transfer)).toEqual({ ok: true });
    await r.stub.unfreezeTransfer(transfer.transferId);
    expect(await r.stub.exportHold({ exportId: id })).toMatchObject({
      state: "sealed",
      assetsHeld: true,
    });
  });

  it("cancels an unsealed export on a restore, keeps a sealed one, and leaves no fence", async () => {
    const sealed = exportId();
    await begun(sealed);
    await r.stub.sealExport({ exportId: sealed });
    const open = exportId();
    await begun(open);
    await allocateEpoch(env.DIRECTORY, r.id);
    await runInDurableObject(r.stub, (_: RepoDO, state) => state.abort("restore")).catch(() => {});
    r.stub = env.REPO.getByName(r.id);
    expect(await r.stub.exportHold({ exportId: open })).toMatchObject({
      state: "cancelled",
      assetsHeld: false,
    });
    expect(await r.stub.exportHold({ exportId: sealed })).toMatchObject({
      state: "sealed",
      assetsHeld: true,
    });
    expect((await writes.issue()).status).toBe(201);
    expect(await r.stub.sealExport({ exportId: open })).toMatchObject({
      ok: false,
      code: "cancelled",
    });
  });
});
