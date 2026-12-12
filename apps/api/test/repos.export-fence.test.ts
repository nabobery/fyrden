// A repository's export fence and asset hold: while an export captures it,
// every change to what the export captures is refused (409
// `repo_exporting`) and reads go on; the fence lapses at its bound, checked
// at each write, or ends at the export's seal or release. Release assets'
// objects outlive their purge while the hold stands. A deletion cancels
// every export not released, sealed ones included; a restore cancels any not
// sealed, and leaves a sealed one sealed. The directory's settings (name,
// template flag, expiry) are held by the export's marker there,
// set before the fence rises and cleared after it ends.
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { oidToHex } from "@fyrden/git-core";
import { uniqueId } from "@fyrden/testing";
import { afterEach, beforeEach, describe, expect, inject, it, vi } from "vitest";
import type { RepoDO } from "../src/do/RepoDO.js";
import { EXPORT_HOLD_POLICY } from "../src/do/repo/export-holds.js";
import { allocateEpoch } from "../src/events/epochs.js";
import { advanceDeletion, markDeletions } from "../src/repos/deletion.js";
import { renameRepo, updateDirectorySettings } from "../src/repos/directory.js";
import {
  beginRepoExport,
  exportHooks,
  releaseRepoExport,
  renewRepoExport,
  sealRepoExport,
} from "../src/repos/exports.js";
import { updateHooks } from "../src/repos/update.js";
import { api, json, user, type Who } from "./helpers/api.js";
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
import { inRepo } from "./helpers/repo-git.js";
import { newOrg } from "./helpers/runners.js";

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
  beginRepoExport(env, r.id, { exportId: id, ownerId: owner.principalId, fenceMs, assetHoldMs });
const renew = (input: Parameters<typeof renewRepoExport>[2]) => renewRepoExport(env, r.id, input);
const seal = (id: string) => sealRepoExport(env, r.id, id);
const release = (id: string) => releaseRepoExport(env, r.id, id);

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

let objectClock: (() => number) | undefined;

/** Sets the repository object's clock apart from the Worker's (which `clockAt` moves). */
const objectClockAt = (at: number) =>
  inRepo(r.stub, (repo: RepoDO) => {
    const context = repo.git.context as { now: () => number };
    objectClock ??= context.now;
    context.now = () => at;
  });

afterEach(async () => {
  const original = objectClock;
  if (!original) return;
  objectClock = undefined;
  await inRepo(r.stub, (repo: RepoDO) => {
    (repo.git.context as { now: () => number }).now = original;
  });
});

/** The template flag and expiry the directory holds. */
const directorySettings = () =>
  env.DIRECTORY.prepare("SELECT is_template, expires_at FROM repos WHERE id = ?")
    .bind(r.id)
    .first<{ is_template: number; expires_at: number | null }>();

/** The directory's export marker. */
const marker = () =>
  env.DIRECTORY.prepare("SELECT export_id, export_fenced_until FROM repos WHERE id = ?")
    .bind(r.id)
    .first<{ export_id: string | null; export_fenced_until: number | null }>();

describe("beginning an export", () => {
  it("refuses a first begin that reaches the object at its deadline without holding assets", async () => {
    const now = Date.now();
    stopClockAt(now);
    const id = exportId();
    exportHooks.afterMark = async () => {
      clockAt(now + 1);
    };
    try {
      expect(await beginExport(id, 1)).toMatchObject({
        ok: false,
        code: "lapsed",
        hold: { state: "lapsed", assetsHeld: false },
      });
    } finally {
      delete exportHooks.afterMark;
    }
    expect((await marker())?.export_id).toBeNull();
    expect(await beginExport(id)).toMatchObject({ ok: false, code: "lapsed" });
  });

  it("is idempotent for its export, refuses another while its fence stands, and allows one after", async () => {
    stopClockAt(Date.now());
    const first = exportId();
    const hold = await begun(first);
    expect(hold).toMatchObject({ exportId: first, state: "fenced", assetsHeld: true });
    expect(hold.fencedUntil).toBe(hold.createdAt + 5 * MINUTE);
    expect(await beginExport(first)).toMatchObject({ ok: true, hold });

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
    stopClockAt(Date.now());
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
      expect(await beginRepoExport(env, r.id, { ...input, ownerId: owner.principalId })).toEqual({
        ok: false,
        code: "invalid_request",
      });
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
    expect(await release(id)).toMatchObject({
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
    expect((await seal(id)).ok).toBe(true);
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
          const answer = await beginExport(id, MINUTE, 1);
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
    await release(id);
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
          const answer = await beginExport(id, MINUTE, 1);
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
    await release(id);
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
    await release(id);
    const again = await withKey("POST", `${r.path}/issues`, owner.token, key, body);
    expect(again.status).toBe(201);
  });
});

describe("settings under the fence", () => {
  it("refuses lost access without exposing the fence or adopting a newer name", async () => {
    const other = await user();
    await begun();
    const before = await names();
    expect(
      await r.stub.updateSettings({
        actor: { principal: other.principalId, via: "api" },
        name: { value: uniqueId("lost"), gen: 2 },
        description: "changed",
      }),
    ).toEqual({ ok: false, code: "access_lost" });
    expect(await names()).toEqual(before);
  });

  it("leaves a standing or just expired marker intact for identical directory settings", async () => {
    stopClockAt(Date.now());
    const id = exportId();
    const hold = await begun(id);
    const before = await marker();
    const same = () => api("PATCH", r.path, owner.token, { is_template: false, expires_at: null });
    expect((await same()).status).toBe(200);
    expect(await marker()).toEqual(before);
    clockAt(hold.fencedUntil);
    expect((await same()).status).toBe(200);
    expect(await marker()).toEqual(before);
  });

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

  it("lets an export begin once a refused settings change ends", async () => {
    const other = await json<{ name: string }>(
      api("POST", "/user/repos", owner.token, { name: uniqueId("taken") }),
    );
    const taken = await json(api("PATCH", r.path, owner.token, { name: other.body.name }));
    expect(taken.status).toBe(409);
    expect(taken.body.code).toBe("name_taken");
    expect(await beginExport(exportId())).toMatchObject({ ok: true });
  });

  it("refuses a rename that reaches the directory once an export began, and takes it with the same key after", async () => {
    const before = await names();
    const id = exportId();
    updateHooks.beforeWrite = async (write) => {
      if (write !== "rename") return;
      delete updateHooks.beforeWrite;
      await begun(id);
    };
    const name = uniqueId("renamed");
    const key = crypto.randomUUID();
    try {
      const first = await json(withKey("PATCH", r.path, owner.token, key, { name }));
      expect(refused(first)).toEqual(EXPORTING);
    } finally {
      delete updateHooks.beforeWrite;
    }
    expect(await names()).toEqual(before);
    await release(id);
    const again = await json(withKey("PATCH", r.path, owner.token, key, { name }));
    expect(again.status).toBe(200);
    expect(await names()).toEqual({
      directory: name,
      redirects: (before.redirects ?? 0) + 1,
      object: name,
    });
  });

  it("refuses a template and expiry change that reaches the directory once an export began, and takes it with the same key after", async () => {
    const before = await directorySettings();
    const id = exportId();
    updateHooks.beforeWrite = async (write) => {
      if (write !== "settings") return;
      delete updateHooks.beforeWrite;
      await begun(id);
    };
    const change = { is_template: true, expires_at: Date.now() + 30 * 24 * 60 * MINUTE };
    const key = crypto.randomUUID();
    try {
      const first = await json(withKey("PATCH", r.path, owner.token, key, change));
      expect(refused(first)).toEqual(EXPORTING);
    } finally {
      delete updateHooks.beforeWrite;
    }
    expect(await directorySettings()).toEqual(before);
    await release(id);
    const again = await json(withKey("PATCH", r.path, owner.token, key, change));
    expect(again.status).toBe(200);
    expect(await directorySettings()).toEqual({
      is_template: 1,
      expires_at: change.expires_at,
    });
  });

  it("records a rename the directory took before the export's begin, so the rest of that update changes nothing", async () => {
    const name = uniqueId("renamed");
    // The update stopped after the directory's rename, before the repository object recorded it.
    const renamed = await renameRepo(
      env,
      { id: r.id, ownerId: owner.principalId, ownerHandle: owner.handle, name: r.name },
      name,
      { actorId: owner.principalId },
    );
    expect(renamed).toMatchObject({ value: name });
    expect(await names()).toMatchObject({ directory: name, object: r.name });
    const answer = await beginExport(exportId());
    expect(answer).toMatchObject({
      ok: true,
      hold: { state: "fenced" },
      directory: { name, isTemplate: false, expiresAt: null },
    });
    expect(await names()).toMatchObject({ directory: name, object: name });
    const path = `/repos/${owner.handle}/${name}`;
    const retried = await json<{ name: string }>(api("PATCH", path, owner.token, { name }));
    expect(retried.status).toBe(200);
    expect(retried.body.name).toBe(name);
    const described = await json(api("PATCH", path, owner.token, { name, description: "x" }));
    expect(refused(described)).toEqual(EXPORTING);
  });

  it("lapses the directory's marker with the fence, at the bound both hold", async () => {
    stopClockAt(Date.now());
    const id = exportId();
    const hold = await begun(id);
    expect(await marker()).toEqual({ export_id: id, export_fenced_until: hold.fencedUntil });
    clockAt(hold.createdAt + MINUTE);
    const renewed = await renew({ exportId: id, fenceMs: 10 * MINUTE });
    if (!renewed.ok) throw new Error(JSON.stringify(renewed));
    expect(await marker()).toEqual({
      export_id: id,
      export_fenced_until: renewed.hold.fencedUntil,
    });
    const before = await names();
    clockAt(renewed.hold.fencedUntil - 1);
    const early = await json(api("PATCH", r.path, owner.token, { name: uniqueId("early") }));
    expect(refused(early)).toEqual(EXPORTING);
    expect(await names()).toEqual(before);
    clockAt(renewed.hold.fencedUntil);
    expect(await r.stub.exportHold({ exportId: id })).toMatchObject({ state: "lapsed" });
    const name = uniqueId("late");
    const late = await json(api("PATCH", r.path, owner.token, { name }));
    expect(late.status).toBe(200);
    expect(await names()).toMatchObject({ directory: name, object: name });
  });

  it("keeps a keyed rename and description together even after the old name is reused", async () => {
    const id = exportId();
    let attempt: Awaited<ReturnType<typeof beginExport>> | undefined;
    updateHooks.beforeWrite = async (write) => {
      if (write !== "repository") return;
      delete updateHooks.beforeWrite;
      attempt = await beginExport(id);
    };
    const name = uniqueId("renamed");
    const key = crypto.randomUUID();
    const change = { name, description: "described" };
    const patch = () => json(withKey("PATCH", r.path, owner.token, key, change));
    let first: Awaited<ReturnType<typeof patch>>;
    try {
      first = await patch();
    } finally {
      delete updateHooks.beforeWrite;
    }
    expect(attempt).toMatchObject({ ok: false, code: "repo_not_ready" });
    const path = `/repos/${owner.handle}/${name}`;
    expect((await api("PATCH", path, owner.token, { name: uniqueId("later") })).status).toBe(200);
    const replacement = await json(api("POST", "/user/repos", owner.token, { name: r.name }));
    expect(replacement.status).toBe(201);
    const again = await patch();
    expect(again.body.id).toBe(r.id);
    expect(again).toEqual(first);
    expect(first.body).toMatchObject({ name, description: "described" });
    expect((await json(api("GET", r.path, owner.token))).body).toMatchObject({
      id: replacement.body.id,
      name: r.name,
      description: null,
    });
  });

  it("keeps the description and template together and preserves an intervening edit on replay", async () => {
    const id = exportId();
    let attempt: Awaited<ReturnType<typeof beginExport>> | undefined;
    updateHooks.beforeWrite = async (write) => {
      if (write !== "settings") return;
      delete updateHooks.beforeWrite;
      attempt = await beginExport(id);
    };
    const key = crypto.randomUUID();
    const patch = () =>
      json(
        withKey("PATCH", r.path, owner.token, key, {
          description: "first",
          is_template: true,
        }),
      );
    let first: Awaited<ReturnType<typeof patch>>;
    try {
      first = await patch();
    } finally {
      delete updateHooks.beforeWrite;
    }
    expect(attempt).toMatchObject({ ok: false, code: "repo_not_ready" });
    expect((await api("PATCH", r.path, owner.token, { description: "later" })).status).toBe(200);
    const again = await patch();
    expect((await json(api("GET", r.path, owner.token))).body).toMatchObject({
      description: "later",
      is_template: true,
    });
    expect(first.status).toBe(200);
    expect(again).toEqual(first);
    expect((await beginExport(exportId())).ok).toBe(true);
  });

  it("protects a mixed PATCH when a matching template flag changes before the object write", async () => {
    const id = exportId();
    let attempt: Awaited<ReturnType<typeof beginExport>> | undefined;
    updateHooks.beforeWrite = async (write) => {
      if (write !== "repository") return;
      delete updateHooks.beforeWrite;
      expect((await api("PATCH", r.path, owner.token, { is_template: true })).status).toBe(200);
      updateHooks.beforeWrite = async (stage) => {
        if (stage === "settings") attempt = await beginExport(id);
      };
    };
    const change = { description: "updated", is_template: false };
    try {
      const answer = await json(api("PATCH", r.path, owner.token, change));
      expect(answer).toMatchObject({ status: 200, body: change });
    } finally {
      delete updateHooks.beforeWrite;
    }
    expect(attempt).toMatchObject({ ok: false, code: "repo_not_ready" });
    expect((await json(api("GET", r.path, owner.token))).body).toMatchObject(change);
    expect((await beginExport(id)).ok).toBe(true);
  });

  it("allows only unchanged mixed settings while the marker precedes the object fence", async () => {
    const same = { description: null, expires_at: null };
    const patch = (description: string | null) =>
      json(api("PATCH", r.path, owner.token, { ...same, description }));
    let refusal: Awaited<ReturnType<typeof patch>> | undefined;
    exportHooks.afterMark = async () => {
      delete exportHooks.afterMark;
      expect(await patch(null)).toMatchObject({ status: 200, body: same });
      refusal = await patch("changed");
    };
    try {
      await begun();
    } finally {
      delete exportHooks.afterMark;
    }
    expect(refusal).toMatchObject({ status: 409, body: { code: "repo_exporting" } });
    expect(await patch(null)).toMatchObject({ status: 200, body: same });
    const template = await json(api("PATCH", r.path, owner.token, { ...same, is_template: true }));
    expect(refused(template)).toEqual(EXPORTING);
    expect((await json(api("GET", r.path, owner.token))).body).toMatchObject(same);
  });

  it("refuses a mixed PATCH before its first write even when only the marker stands", async () => {
    const id = exportId();
    const key = crypto.randomUUID();
    const change = { description: "later", is_template: true };
    const patch = () => json(withKey("PATCH", r.path, owner.token, key, change));
    const before = await captured();
    let refusal: Awaited<ReturnType<typeof patch>> | undefined;
    exportHooks.afterMark = async () => {
      delete exportHooks.afterMark;
      refusal = await patch();
    };
    try {
      await begun(id);
    } finally {
      delete exportHooks.afterMark;
    }
    expect(refusal).toMatchObject({ status: 409, body: { code: "repo_exporting" } });
    expect(await captured()).toEqual(before);
    expect((await directorySettings())?.is_template).toBe(0);
    await release(id);
    expect(await patch()).toMatchObject({ status: 200, body: change });
  });

  it("keeps the key if an export takes over after the mixed update's deadline", async () => {
    const now = Date.now();
    stopClockAt(now);
    const id = exportId();
    const key = crypto.randomUUID();
    const change = { description: "first", is_template: true };
    const patch = () => json(withKey("PATCH", r.path, owner.token, key, change));
    updateHooks.beforeWrite = async (write) => {
      if (write !== "settings") return;
      delete updateHooks.beforeWrite;
      clockAt(now + MINUTE);
      await begun(id);
    };
    let first: Awaited<ReturnType<typeof patch>>;
    try {
      first = await patch();
    } finally {
      delete updateHooks.beforeWrite;
    }
    expect(refused(first)).toEqual([409, "update_partly_applied"]);
    expect((await json(api("GET", r.path, owner.token))).body).toMatchObject({
      description: "first",
      is_template: false,
    });
    await release(id);
    expect((await api("PATCH", r.path, owner.token, { description: "later" })).status).toBe(200);
    expect(await patch()).toEqual(first);
    expect((await json(api("GET", r.path, owner.token))).body).toMatchObject({
      description: "later",
      is_template: false,
    });
  });

  it("clears the directory's marker once a deletion's start cancels the export", async () => {
    const id = exportId();
    await begun(id);
    expect(
      await markDeletions(env, [{ id: r.id, ownerHandle: owner.handle, name: r.name }], {
        actorId: owner.principalId,
      }),
    ).toEqual(new Set([r.id]));
    await advanceDeletion(env, r.id);
    expect(await marker()).toEqual({ export_id: null, export_fenced_until: null });
  });

  it("clears the directory's marker as the export is sealed, released or refused", async () => {
    const sealed = exportId();
    await begun(sealed);
    await seal(sealed);
    expect(await marker()).toEqual({ export_id: null, export_fenced_until: null });
    const released = exportId();
    await begun(released);
    await release(released);
    expect(await marker()).toEqual({ export_id: null, export_fenced_until: null });
    await r.stub.prepareDeletion(null, 1_000);
    const refusedBegin = exportId();
    expect(await beginExport(refusedBegin)).toEqual({ ok: false, code: "repo_deleted" });
    expect(await marker()).toEqual({ export_id: null, export_fenced_until: null });
    // Kept refused: a later begin of the same export raises no fence.
    expect(await beginExport(refusedBegin)).toMatchObject({
      ok: false,
      code: "cancelled",
      hold: { state: "cancelled" },
    });
    expect(await marker()).toEqual({ export_id: null, export_fenced_until: null });
  });
});

describe("the directory's marker at the clocks' edge", () => {
  // The Worker's clock reaches the bound while the repository object's, behind it, still fences.
  async function atEdge() {
    stopClockAt(Date.now());
    const id = exportId();
    const hold = await begun(id);
    clockAt(hold.fencedUntil);
    await objectClockAt(hold.fencedUntil - 10_000);
    return { id, hold };
  }
  const rename = (name = uniqueId("edge")) => json(api("PATCH", r.path, owner.token, { name }));
  /**
   * A rename the directory takes past the lapsed marker. The object, still
   * fencing by its own clock, records it only once its fence ends (409 until
   * then), as for any update that raced an export.
   */
  async function renamedInDirectory() {
    const name = uniqueId("edge");
    await rename(name);
    expect((await names()).directory).toBe(name);
  }
  const NO_MARKER = { export_id: null, export_fenced_until: null };

  it("keeps a partial rename's answer if the object still fences after the directory lapse", async () => {
    const { id, hold } = await atEdge();
    const key = crypto.randomUUID();
    const name = uniqueId("partial");
    const patch = () => json(withKey("PATCH", r.path, owner.token, key, { name }));
    const first = await patch();
    expect(refused(first)).toEqual([409, "update_partly_applied"]);
    expect(await names()).toMatchObject({ directory: name, object: r.name });
    expect(await seal(id)).toMatchObject({ ok: false, code: "lapsed" });
    await objectClockAt(hold.fencedUntil);
    expect(await patch()).toEqual(first);
    expect((await names()).object).toBe(r.name);
    expect((await rename(name)).status).toBe(200);
    expect(await names()).toMatchObject({ directory: name, object: name });
  });

  it("ends the unsealed asset hold if the directory changes during renewal", async () => {
    const { id } = await atEdge();
    exportHooks.afterExtend = async () => {
      delete exportHooks.afterExtend;
      await renamedInDirectory();
    };
    try {
      expect(await renew({ exportId: id, assetHoldMs: 60 * MINUTE })).toMatchObject({
        ok: false,
        code: "lapsed",
      });
    } finally {
      delete exportHooks.afterExtend;
    }
    expect(await r.stub.exportHold({ exportId: id })).toMatchObject({ assetsHeld: false });
    expect((await seal(id)).ok).toBe(false);
  });

  it("clears the replacement marker when releasing a stopped retry", async () => {
    const { id, hold } = await atEdge();
    await expect(stoppedBegin(id)).rejects.toThrow("ownership lost");
    expect((await marker())?.export_fenced_until).toBeGreaterThan(hold.fencedUntil);
    expect((await release(id)).ok).toBe(true);
    expect(await marker()).toEqual(NO_MARKER);
  });

  it("lands a rename that takes the lapse, and refuses the seal after it", async () => {
    const { id } = await atEdge();
    await renamedInDirectory();
    expect(await marker()).toEqual(NO_MARKER);
    expect(await seal(id)).toMatchObject({ ok: false, code: "lapsed" });
    expect(await r.stub.exportHold({ exportId: id })).toMatchObject({ state: "fenced" });
  });

  it("refuses a rename once the seal pinned the marker", async () => {
    const { id } = await atEdge();
    const before = await names();
    let during: Awaited<ReturnType<typeof rename>> | undefined;
    exportHooks.afterPin = async () => {
      delete exportHooks.afterPin;
      during = await rename();
    };
    try {
      expect(await seal(id)).toMatchObject({ ok: true, hold: { state: "sealed" } });
    } finally {
      delete exportHooks.afterPin;
    }
    expect(during && refused(during)).toEqual(EXPORTING);
    expect(await names()).toEqual(before);
    expect(await marker()).toEqual(NO_MARKER);
  });

  it("keeps a seal's pin when a duplicate begin loses ownership", async () => {
    const { id } = await atEdge();
    const before = await names();
    exportHooks.afterPin = async () => {
      delete exportHooks.afterPin;
      const pinned = await marker();
      await expect(stoppedBegin(id)).rejects.toThrow("ownership lost");
      expect(refused(await rename())).toEqual(EXPORTING);
      expect(await marker()).toEqual(pinned);
    };
    try {
      expect(await seal(id)).toMatchObject({ ok: true, hold: { state: "sealed" } });
    } finally {
      delete exportHooks.afterPin;
    }
    expect(await names()).toEqual(before);
    expect(await marker()).toEqual(NO_MARKER);
  });

  it("bounds the pin of a seal that never finished", async () => {
    const { id, hold } = await atEdge();
    exportHooks.afterPin = async () => {
      delete exportHooks.afterPin;
      throw new Error("the seal stopped");
    };
    try {
      await expect(seal(id)).rejects.toThrow("the seal stopped");
    } finally {
      delete exportHooks.afterPin;
    }
    const pinned = hold.createdAt + 2 * EXPORT_HOLD_POLICY.fenceLifetimeMs;
    expect(await marker()).toEqual({ export_id: id, export_fenced_until: pinned });
    clockAt(pinned - 1);
    expect(refused(await rename())).toEqual(EXPORTING);
    clockAt(pinned);
    await renamedInDirectory();
    expect(await marker()).toEqual(NO_MARKER);
  });

  it("seals on a retry after a seal that stopped past its pin", async () => {
    const { id } = await atEdge();
    exportHooks.afterPin = async () => {
      delete exportHooks.afterPin;
      throw new Error("the seal stopped");
    };
    try {
      await expect(seal(id)).rejects.toThrow("the seal stopped");
    } finally {
      delete exportHooks.afterPin;
    }
    expect(await seal(id)).toMatchObject({ ok: true, hold: { state: "sealed" } });
    expect(await marker()).toEqual(NO_MARKER);
  });

  it("refuses a renewal once a rename took the lapse, extending nothing", async () => {
    const { id, hold } = await atEdge();
    await renamedInDirectory();
    expect(await renew({ exportId: id, fenceMs: MINUTE })).toMatchObject({
      ok: false,
      code: "lapsed",
    });
    expect(await r.stub.exportHold({ exportId: id })).toMatchObject({
      state: "fenced",
      fencedUntil: hold.fencedUntil,
    });
    expect(await marker()).toEqual(NO_MARKER);
  });

  it("clears the pinned marker when the object refuses the seal", async () => {
    const { id, hold } = await atEdge();
    exportHooks.afterPin = async () => {
      delete exportHooks.afterPin;
      await objectClockAt(hold.fencedUntil);
    };
    try {
      expect(await seal(id)).toMatchObject({
        ok: false,
        code: "lapsed",
        hold: { state: "lapsed" },
      });
    } finally {
      delete exportHooks.afterPin;
    }
    expect(await marker()).toEqual(NO_MARKER);
  });

  it("refuses a begin again once a rename took the lapse, and the seal after it", async () => {
    const { id } = await atEdge();
    await renamedInDirectory();
    expect(await beginExport(id)).toMatchObject({
      ok: false,
      code: "marker_lapsed",
      hold: { state: "fenced" },
    });
    expect(await marker()).toEqual(NO_MARKER);
    expect(await seal(id)).toMatchObject({ ok: false, code: "lapsed" });
  });

  it("refuses a seal and a renewal under a marker another begin armed again", async () => {
    stopClockAt(Date.now());
    const id = exportId();
    const hold = await begun(id);
    await env.DIRECTORY.prepare("UPDATE repos SET export_token = ? WHERE id = ?")
      .bind(crypto.randomUUID(), r.id)
      .run();
    expect(await seal(id)).toMatchObject({ ok: false, code: "lapsed" });
    expect(await renew({ exportId: id, fenceMs: MINUTE })).toMatchObject({
      ok: false,
      code: "lapsed",
    });
    expect(await r.stub.exportHold({ exportId: id })).toMatchObject({
      state: "fenced",
      fencedUntil: hold.fencedUntil,
    });
    expect(await marker()).toEqual({ export_id: id, export_fenced_until: hold.fencedUntil });
  });

  it("keeps the marker when a queued transfer holds back a rename or a settings change", async () => {
    const { id, hold } = await atEdge();
    await env.DIRECTORY.prepare(
      `INSERT INTO repo_transfers (repo_id, transfer_id, from_owner, from_name, to_owner, to_name,
         step, requested_by, created_at, updated_at)
       VALUES (?1, ?2, ?3, ?4, ?3, ?4, 'freeze', ?3, 1, 1)`,
    )
      .bind(r.id, uniqueId("trf"), owner.principalId, r.name)
      .run();
    const entry = { id: r.id, ownerId: owner.principalId, ownerHandle: owner.handle, name: r.name };
    const by = { actorId: owner.principalId };
    expect(await renameRepo(env, entry, uniqueId("edge"), by)).toBe("transferring");
    expect(await updateDirectorySettings(env, entry, { isTemplate: true }, by)).toBe(
      "transferring",
    );
    expect(await marker()).toEqual({ export_id: id, export_fenced_until: hold.fencedUntil });
    await env.DIRECTORY.prepare("DELETE FROM repo_transfers WHERE repo_id = ?").bind(r.id).run();
    expect(await seal(id)).toMatchObject({ ok: true, hold: { state: "sealed" } });
  });

  it("refuses an unsealed export's asset renewal once a rename took the lapse", async () => {
    const { id, hold } = await atEdge();
    await renamedInDirectory();
    expect(await renew({ exportId: id, assetHoldMs: MINUTE })).toMatchObject({
      ok: false,
      code: "lapsed",
    });
    expect(await r.stub.exportHold({ exportId: id })).toMatchObject({
      state: "fenced",
      assetsUntil: hold.assetsUntil,
    });
  });

  it("refuses a begin of an export the repository already knows, by its state", async () => {
    stopClockAt(Date.now());
    const sealed = exportId();
    await begun(sealed);
    await seal(sealed);
    const released = exportId();
    await begun(released);
    await release(released);
    const lapsed = exportId();
    const hold = await begun(lapsed);
    clockAt(hold.fencedUntil);
    for (const [id, state] of [
      [sealed, "sealed"],
      [released, "released"],
      [lapsed, "lapsed"],
    ] as const) {
      expect(await beginExport(id)).toMatchObject({ ok: false, code: state, hold: { state } });
      expect(await marker()).toEqual(NO_MARKER);
    }
  });
});

describe("renewing", () => {
  it("keeps the renewed assets when a seal clears the marker before the final check", async () => {
    stopClockAt(Date.now());
    const id = exportId();
    const hold = await begun(id, MINUTE, MINUTE);
    exportHooks.afterRenew = async () => {
      delete exportHooks.afterRenew;
      expect((await seal(id)).ok).toBe(true);
    };
    try {
      const answer = await renew({ exportId: id, assetHoldMs: 5 * MINUTE });
      expect(answer).toMatchObject({
        ok: true,
        hold: { state: "sealed", assetsHeld: true, assetsUntil: hold.createdAt + 5 * MINUTE },
      });
    } finally {
      delete exportHooks.afterRenew;
    }
  });

  it("extends the bounds, never past an export's lifetime", async () => {
    const id = exportId();
    const hold = await begun(id, MINUTE, MINUTE);
    stopClockAt(hold.createdAt + 30 * 1000);
    const renewed = await renew({
      exportId: id,
      fenceMs: 2 * MINUTE,
      assetHoldMs: 10 * MINUTE,
    });
    expect(renewed).toMatchObject({ ok: true });
    if (!renewed.ok) return;
    expect(renewed.hold.fencedUntil).toBe(hold.createdAt + 30 * 1000 + 2 * MINUTE);
    expect(renewed.hold.assetsUntil).toBe(hold.createdAt + 30 * 1000 + 10 * MINUTE);
    // Kept, never shortened.
    const kept = await renew({ exportId: id, fenceMs: 1 });
    expect(kept).toMatchObject({ ok: true, hold: { fencedUntil: renewed.hold.fencedUntil } });
    // Renewed up to its lifetime, and no further.
    let until = renewed.hold.fencedUntil;
    while (until < hold.createdAt + EXPORT_HOLD_POLICY.fenceLifetimeMs) {
      clockAt(until - 1000);
      const next = await renew({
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
    await seal(sealed);
    expect(await renew({ exportId: sealed, fenceMs: MINUTE })).toMatchObject({
      ok: false,
      code: "sealed",
    });

    const released = exportId();
    await begun(released);
    await release(released);
    expect(await renew({ exportId: released, fenceMs: MINUTE })).toMatchObject({
      ok: false,
      code: "released",
    });

    const lapsed = exportId();
    const hold = await begun(lapsed);
    clockAt(hold.fencedUntil);
    expect(await renew({ exportId: lapsed, fenceMs: MINUTE })).toMatchObject({
      ok: false,
      code: "lapsed",
    });

    const cancelled = exportId();
    await begun(cancelled);
    await r.stub.prepareDeletion(null, 1_000);
    expect(await renew({ exportId: cancelled, fenceMs: MINUTE })).toMatchObject({
      ok: false,
      code: "cancelled",
    });
    expect(await renew({ exportId: exportId(), fenceMs: MINUTE })).toEqual({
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
    expect(await renew({ exportId: id, assetHoldMs: MINUTE })).toMatchObject({
      ok: false,
      code: "assets_lapsed",
      hold: { state: "fenced", assetsHeld: false },
    });
    expect(await renew({ exportId: id, fenceMs: MINUTE })).toMatchObject({
      ok: true,
      hold: { assetsHeld: false, assetsUntil: hold.assetsUntil },
    });
  });

  it("renews a sealed export's asset hold up to its lifetime, but not its fence", async () => {
    const id = exportId();
    const hold = await begun(id, MINUTE, EXPORT_HOLD_POLICY.assetHoldMaxMs);
    await seal(id);
    expect(await renew({ exportId: id, fenceMs: MINUTE })).toMatchObject({
      ok: false,
      code: "sealed",
    });
    let until = hold.assetsUntil;
    while (until < hold.createdAt + EXPORT_HOLD_POLICY.assetLifetimeMs) {
      stopClockAt(until - 1000);
      const next = await renew({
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
    await seal(released);
    await release(released);
    expect(await renew({ exportId: released, assetHoldMs: MINUTE })).toMatchObject({
      ok: false,
      code: "released",
    });
    const lapsed = exportId();
    const hold = await begun(lapsed, MINUTE, 30 * MINUTE);
    clockAt(hold.fencedUntil);
    expect(await renew({ exportId: lapsed, assetHoldMs: MINUTE })).toMatchObject({
      ok: false,
      code: "lapsed",
    });
  });
});

describe("renewing a fence with its asset hold", () => {
  it("refuses an asset hold already lapsed before it extends the marker", async () => {
    const id = exportId();
    const hold = await begun(id, 5 * MINUTE, MINUTE);
    stopClockAt(hold.assetsUntil);
    expect(await renew({ exportId: id, fenceMs: 5 * MINUTE, assetHoldMs: MINUTE })).toMatchObject({
      ok: false,
      code: "assets_lapsed",
    });
    expect(await marker()).toEqual({ export_id: id, export_fenced_until: hold.fencedUntil });
    expect(await r.stub.exportHold({ exportId: id })).toMatchObject({
      fencedUntil: hold.fencedUntil,
    });
  });

  it("keeps the marker and the fence alike when the asset hold lapses after the marker's extension", async () => {
    const id = exportId();
    const hold = await begun(id, 5 * MINUTE, MINUTE);
    stopClockAt(hold.createdAt + 30 * 1000);
    exportHooks.afterExtend = async () => {
      delete exportHooks.afterExtend;
      await objectClockAt(hold.assetsUntil);
    };
    try {
      expect(await renew({ exportId: id, fenceMs: 5 * MINUTE, assetHoldMs: MINUTE })).toMatchObject(
        { ok: false, code: "assets_lapsed" },
      );
    } finally {
      delete exportHooks.afterExtend;
    }
    const fenced = await r.stub.exportHold({ exportId: id });
    expect(fenced?.fencedUntil).toBe(hold.createdAt + 30 * 1000 + 5 * MINUTE);
    expect(await marker()).toEqual({ export_id: id, export_fenced_until: fenced?.fencedUntil });
  });

  it("answers by the export's state when a seal took its marker after the renewal read it", async () => {
    const assets = exportId();
    await begun(assets);
    exportHooks.afterRead = async () => {
      delete exportHooks.afterRead;
      await seal(assets);
    };
    try {
      expect(await renew({ exportId: assets, assetHoldMs: MINUTE })).toMatchObject({
        ok: true,
        hold: { state: "sealed" },
      });
      const fence = exportId();
      await begun(fence);
      exportHooks.afterRead = async () => {
        delete exportHooks.afterRead;
        await seal(fence);
      };
      expect(await renew({ exportId: fence, fenceMs: MINUTE })).toMatchObject({
        ok: false,
        code: "sealed",
      });
    } finally {
      delete exportHooks.afterRead;
    }
  });
});

describe("a begin for an owner the repository no longer has", () => {
  it("is refused as repo_moved, setting no marker and raising no fence", async () => {
    const org = await newOrg(owner);
    const moved = await api("POST", `${r.path}/transfer`, owner.token, { new_owner: org.login });
    expect(moved.status).toBe(200);
    const id = exportId();
    expect(await beginExport(id)).toEqual({ ok: false, code: "repo_moved" });
    expect(await marker()).toEqual({ export_id: null, export_fenced_until: null });
    expect(await r.stub.exportHold({ exportId: id })).toBeNull();
  });
});

function stoppedBegin(id: string) {
  return beginRepoExport(env, r.id, {
    exportId: id,
    ownerId: owner.principalId,
    fenceMs: MINUTE,
    assetHoldMs: MINUTE,
    beforeFence: () => {
      throw new Error("ownership lost");
    },
  });
}

describe("a begin stopped between its marker and its fence", () => {
  const NO_MARKER = { export_id: null, export_fenced_until: null };

  it("leaves a stopped begin's marker for the owner to release without raising a fence", async () => {
    const id = exportId();
    await expect(stoppedBegin(id)).rejects.toThrow("ownership lost");
    expect(await r.stub.exportHold({ exportId: id })).toBeNull();
    expect((await marker())?.export_id).toBe(id);
    expect(await release(id)).toMatchObject({ ok: true, hold: { state: "cancelled" } });
    expect(await marker()).toEqual(NO_MARKER);
  });

  it("is refused once a transfer landed meanwhile, the landing clearing its marker", async () => {
    const org = await newOrg(owner);
    const id = exportId();
    exportHooks.afterMark = async () => {
      delete exportHooks.afterMark;
      const moved = await api("POST", `${r.path}/transfer`, owner.token, {
        new_owner: org.login,
      });
      expect(moved.status).toBe(200);
      expect(await marker()).toEqual(NO_MARKER);
    };
    try {
      expect(await beginExport(id)).toMatchObject({ ok: false, code: "repo_moved" });
    } finally {
      delete exportHooks.afterMark;
    }
    expect(await r.stub.exportHold({ exportId: id })).toMatchObject({ state: "cancelled" });
    expect(await marker()).toEqual(NO_MARKER);
    const issue = await api("POST", `/repos/${org.login}/${r.name}/issues`, owner.token, {
      title: uniqueId("t"),
    });
    expect(issue.status).toBe(201);
  });

  it("is refused by the object once its name is newer than the marker's, its owner the same", async () => {
    const before = await env.DIRECTORY.prepare("SELECT name, name_gen FROM repos WHERE id = ?")
      .bind(r.id)
      .first<{ name: string; name_gen: number }>();
    if (!before) throw new Error("no directory row");
    expect((await api("PATCH", r.path, owner.token, { name: uniqueId("moved") })).status).toBe(200);
    const id = exportId();
    expect(
      await r.stub.beginExport({
        exportId: id,
        fencedUntil: Date.now() + MINUTE,
        assetHoldMs: MINUTE,
        directoryToken: crypto.randomUUID(),
        ownerId: owner.principalId,
        name: { value: before.name, gen: before.name_gen },
      }),
    ).toEqual({ ok: false, code: "repo_moved" });
    expect(await r.stub.exportHold({ exportId: id })).toMatchObject({ state: "cancelled" });
  });

  it("is unwound by a release, which a delayed begin cannot outrun", async () => {
    const id = exportId();
    exportHooks.afterMark = async () => {
      delete exportHooks.afterMark;
      expect(await release(id)).toMatchObject({ ok: true, hold: { state: "cancelled" } });
      expect(await marker()).toEqual(NO_MARKER);
    };
    try {
      expect(await beginExport(id)).toMatchObject({
        ok: false,
        code: "cancelled",
        hold: { state: "cancelled" },
      });
    } finally {
      delete exportHooks.afterMark;
    }
    expect(await marker()).toEqual(NO_MARKER);
    expect((await writes.issue()).status).toBe(201);
  });

  it("leaves an export it does not know unknown", async () => {
    const other = exportId();
    await begun(other);
    const unknown = exportId();
    expect(await release(unknown)).toEqual({ ok: false, code: "not_found" });
    expect(await r.stub.exportHold({ exportId: unknown })).toBeNull();
    expect((await marker())?.export_id).toBe(other);
  });
});

describe("sealing and releasing", () => {
  it("returns the persisted seal when another call seals between read and pin", async () => {
    const id = exportId();
    await begun(id);
    let first: Awaited<ReturnType<typeof seal>> | undefined;
    exportHooks.afterRead = async () => {
      delete exportHooks.afterRead;
      first = await seal(id);
    };
    try {
      const second = await seal(id);
      expect(first).toMatchObject({ ok: true, hold: { state: "sealed" } });
      expect(second).toEqual(first);
    } finally {
      delete exportHooks.afterRead;
    }
  });

  it("seals once, ends the fence and keeps the asset hold until the release", async () => {
    const id = exportId();
    await begun(id);
    const sealed = await seal(id);
    expect(sealed).toMatchObject({ ok: true, hold: { state: "sealed", assetsHeld: true } });
    expect(await seal(id)).toEqual(sealed);
    const released = await release(id);
    expect(released).toMatchObject({ ok: true, hold: { state: "sealed", assetsHeld: false } });
    expect(await release(id)).toEqual(released);
  });

  it("cancels a sealed export at a later deletion", async () => {
    const id = exportId();
    await begun(id);
    await seal(id);
    await r.stub.prepareDeletion(null, 1_000);
    expect(await r.stub.exportHold({ exportId: id })).toMatchObject({
      state: "cancelled",
      assetsHeld: false,
    });
    expect(await seal(id)).toMatchObject({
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
    expect(await seal(id)).toMatchObject({ ok: true });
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
    expect(await seal(id)).toMatchObject({
      ok: false,
      code: "cancelled",
      hold: { state: "cancelled", assetsHeld: false },
    });
    expect(await release(id)).toMatchObject({
      ok: true,
      hold: { state: "cancelled" },
    });
  });

  it("is refused once the fence lapsed or the export was released, and for no such export", async () => {
    const lapsed = exportId();
    const hold = await begun(lapsed);
    clockAt(hold.fencedUntil);
    expect(await seal(lapsed)).toMatchObject({
      ok: false,
      code: "lapsed",
    });
    const released = exportId();
    await begun(released);
    await release(released);
    expect(await seal(released)).toMatchObject({
      ok: false,
      code: "released",
    });
    const unknown = exportId();
    expect(await seal(unknown)).toEqual({
      ok: false,
      code: "not_found",
    });
    expect(await r.stub.exportHold({ exportId: unknown })).toBeNull();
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
    await seal(id);
    expect((await earlyPurge()).status).toBe(202);
    const next = await assetSlice(r.stub);
    expect(await objectOf(r.id, object)).not.toBeNull();
    // It wakes when the hold ends, not before.
    expect(next).toMatchObject({ done: false });
    expect((next as { runAfterMs: number }).runAfterMs).toBeGreaterThan(0);
    await release(id);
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
      let answer: Awaited<ReturnType<typeof beginRepoExport>> | undefined;
      repo.assetBucket = new Proxy(bucket, {
        get(target, property) {
          if (property === "delete")
            return async (keys: string | string[]) => {
              if ([keys].flat().some((key) => key.endsWith(retained)))
                answer = await beginExport(id, MINUTE, MINUTE);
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
    await seal(id);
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
    await seal(id);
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
    await seal(sealed);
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
    expect(await seal(open)).toMatchObject({
      ok: false,
      code: "cancelled",
    });
  });
});

describe("a renewal, seal or release stopped right before a change", () => {
  class Stopped extends Error {}
  /** Stops at the `at`th change (from 1), recording how many it was asked about. */
  const stopAt = (at: number) => {
    const asked = { n: 0 };
    return {
      asked,
      beforeMutation: () => {
        asked.n++;
        if (asked.n === at) throw new Stopped();
      },
    };
  };

  it("extends nothing of a renewal stopped before its first change", async () => {
    const id = exportId();
    const hold = await begun(id, MINUTE, MINUTE);
    const before = await marker();
    const stop = stopAt(1);
    await expect(
      renew({
        exportId: id,
        fenceMs: 5 * MINUTE,
        assetHoldMs: 30 * MINUTE,
        beforeMutation: stop.beforeMutation,
      }),
    ).rejects.toBeInstanceOf(Stopped);
    expect(await marker()).toEqual(before);
    expect(await r.stub.exportHold({ exportId: id })).toMatchObject({
      fencedUntil: hold.fencedUntil,
      assetsUntil: hold.assetsUntil,
    });
  });

  it("extends only the directory's marker of a renewal stopped before the object's fence", async () => {
    const id = exportId();
    const hold = await begun(id, MINUTE, MINUTE);
    const stop = stopAt(2);
    await expect(
      renew({ exportId: id, fenceMs: 5 * MINUTE, beforeMutation: stop.beforeMutation }),
    ).rejects.toBeInstanceOf(Stopped);
    expect((await marker())?.export_fenced_until).toBeGreaterThan(hold.fencedUntil);
    expect(await r.stub.exportHold({ exportId: id })).toMatchObject({
      fencedUntil: hold.fencedUntil,
    });
  });

  it("asks before each change of a renewal that takes them all", async () => {
    const id = exportId();
    await begun(id, MINUTE, MINUTE);
    const stop = stopAt(0);
    const renewed = await renew({
      exportId: id,
      fenceMs: 5 * MINUTE,
      assetHoldMs: 30 * MINUTE,
      beforeMutation: stop.beforeMutation,
    });
    expect(renewed.ok).toBe(true);
    // The marker, the object's fence, then its asset hold.
    expect(stop.asked.n).toBe(3);
  });

  it("pins nothing of a seal stopped before its pin, and seals nothing stopped after it", async () => {
    const id = exportId();
    const hold = await begun(id);
    const before = await marker();
    await expect(sealRepoExport(env, r.id, id, undefined, stopAt(1))).rejects.toBeInstanceOf(
      Stopped,
    );
    expect(await marker()).toEqual(before);
    await expect(sealRepoExport(env, r.id, id, undefined, stopAt(2))).rejects.toBeInstanceOf(
      Stopped,
    );
    expect((await marker())?.export_fenced_until).toBeGreaterThan(hold.fencedUntil);
    expect(await r.stub.exportHold({ exportId: id })).toMatchObject({ state: "fenced" });
  });

  it("releases nothing of a release stopped before it", async () => {
    const id = exportId();
    await begun(id);
    await expect(releaseRepoExport(env, r.id, id, undefined, stopAt(1))).rejects.toBeInstanceOf(
      Stopped,
    );
    expect(await r.stub.exportHold({ exportId: id })).toMatchObject({
      state: "fenced",
      assetsHeld: true,
    });
  });
});
