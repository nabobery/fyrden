// An organization's export runs as the account's job: each repository is
// begun under a fresh export id per attempt, captured, validated, bundled,
// sealed, copied and released; repositories deleted by the cutoff are left
// out; principals.jsonl, repos.jsonl and finally manifest.json publish the
// archive. A slice records each step under the job's claim before its
// effect, so one that lost its claim writes nothing.
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { createWorkersZlib } from "@fyrden/adapters-cloudflare";
import { packObjectKey } from "@fyrden/adapters-cloudflare/git";
import { currentInvocation } from "@fyrden/adapters-cloudflare/obs";
import {
  ArchiveEntriesCheck,
  checkBundleRefs,
  EXPORT_VALIDATION_ORDER,
  type ExportManifest,
  type ExportRepoEntry,
  exportPaths,
  MAX_EXPORT_PRINCIPALS,
  MAX_EXPORT_REPOS,
  PrincipalCatalog,
  parseExportLine,
  parseExportManifest,
  RepoArchiveValidator,
} from "@fyrden/domain";
import {
  decodePackHeader,
  isValidRefname,
  oidFromHex,
  oidToHex,
  PACK_HEADER_BYTES,
  parsePack,
  readBundle,
} from "@fyrden/git-core";
import { uniqueId } from "@fyrden/testing";
import { afterEach, describe, expect, inject, it, vi } from "vitest";
import type { OrgDO } from "../src/do/OrgDO.js";
import {
  type ExportEffect,
  type ExportStatus,
  ORG_EXPORT_POLICY,
  orgExportHooks,
} from "../src/do/org/export-job.js";
import {
  EXPORT_PUT_LIMITS,
  holdsRecorded,
  ObjectTooLargeError,
  openStoredObject,
  putHashed,
} from "../src/do/org/export-objects.js";
import type { RepoDO } from "../src/do/RepoDO.js";
import { FETCH_LEASE_TTL_MS } from "../src/git/fetch/plan.js";
import { advanceDeletion, markDeletions } from "../src/repos/deletion.js";
import { renameRepo } from "../src/repos/directory.js";
import { beginRepoExport, exportHooks, releaseRepoExport } from "../src/repos/exports.js";
import { api, json, user, type Who } from "./helpers/api.js";
import type { FetchFixtureRepo } from "./helpers/fetch-fixtures.js";
import { storeFixture } from "./helpers/fetch-repo.js";
import { moveRef } from "./helpers/gc.js";
import { scopedToken } from "./helpers/principals.js";
import { type PushTarget, postPush } from "./helpers/push.js";
import { pushBody, ZERO } from "./helpers/push-fixtures.js";
import { bytesOf, draft, objectIds, upload } from "./helpers/release-assets.js";
import type { ReleaseRepo } from "./helpers/releases.js";
import { inRepo } from "./helpers/repo-git.js";
import { newOrg } from "./helpers/runners.js";

const fx = inject("pushFixtures");

afterEach(() => {
  delete orgExportHooks.beforeEffect;
  delete orgExportHooks.afterEffect;
  delete exportHooks.afterMark;
  vi.useRealTimers();
});

type OrgStub = DurableObjectStub<OrgDO>;
type Repo = { id: string; name: string; path: string; stub: DurableObjectStub<RepoDO> };

async function call<T = { number?: number; id?: number }>(
  who: Who,
  method: string,
  route: string,
  body?: unknown,
): Promise<T> {
  const res = await json<T>(api(method, route, who.token, body));
  expect(res.status, `${method} ${route}: ${JSON.stringify(res.body)}`).toBeLessThan(300);
  return res.body;
}

async function orgRepo(owner: Who, login: string): Promise<Repo> {
  const made = await call<{ id: string; name: string }>(owner, "POST", `/orgs/${login}/repos`, {
    name: uniqueId("r"),
  });
  return {
    id: made.id,
    name: made.name,
    path: `/repos/${login}/${made.name}`,
    stub: env.REPO.getByName(made.id),
  };
}

/**
 * An organization with two repositories: one with branches, a tag, a pull
 * request from a fork and a published release holding an asset; one with
 * a single commit.
 */
async function seed() {
  const owner = await user();
  const contributor = await user();
  const org = await newOrg(owner);
  const rich = await orgRepo(owner, org.login);
  const plain = await orgRepo(owner, org.login);
  const target: PushTarget = {
    repo: { id: rich.id, name: rich.name, stub: rich.stub },
    owner: {
      principalId: owner.principalId,
      token: await scopedToken(owner.principalId, [], "git"),
    },
    path: `/${org.login}/${rich.name}.git`,
  };
  const push = async (refs: { old: string; new: string; ref: string }[], pack: string) => {
    const pushed = await postPush(target, pushBody(refs, { pack }));
    expect(pushed.status).toBe(200);
  };
  await push(
    [
      { old: ZERO, new: fx.c1, ref: "refs/heads/main" },
      { old: ZERO, new: fx.c2, ref: "refs/heads/feature" },
    ],
    fx.packC2,
  );
  await push([{ old: ZERO, new: fx.tag, ref: "refs/tags/v1" }], fx.packTagOnC2);
  await call(owner, "PUT", `${rich.path}/collaborators/${contributor.handle}`, {
    permission: "pull",
  });
  await call(owner, "POST", `${rich.path}/issues`, { title: "One", body: "First" });
  const fork = await call<{ id: string; name: string }>(contributor, "POST", `${rich.path}/forks`, {
    name: uniqueId("fork"),
  });
  // A commit only the fork holds becomes the pull request's head.
  const forkPushed = await postPush(
    {
      repo: { id: fork.id, name: fork.name, stub: env.REPO.getByName(fork.id) },
      owner: {
        principalId: contributor.principalId,
        token: await scopedToken(contributor.principalId, [], "git"),
      },
      path: `/${contributor.handle}/${fork.name}.git`,
    },
    pushBody([{ old: fx.c2, new: fx.c3, ref: "refs/heads/feature" }], { pack: fx.packC3ThinOnC2 }),
  );
  expect(forkPushed.status).toBe(200);
  const forked = (
    await call<{ number: number }>(contributor, "POST", `${rich.path}/pulls`, {
      title: "From a fork",
      head: `${contributor.handle}:feature`,
      base: "main",
    })
  ).number;
  const r: ReleaseRepo = { owner, id: rich.id, name: rich.name, path: rich.path, stub: rich.stub };
  const release = await draft(r, "v1");
  const asset = bytesOf(1000, 7);
  const uploaded = await upload(r, release, "build.bin", asset);
  expect(uploaded.status, JSON.stringify(uploaded.body)).toBeLessThan(300);
  await call(owner, "PATCH", `${rich.path}/releases/${release}`, { draft: false });
  await call(owner, "POST", `${plain.path}/file-commits`, {
    branch: "main",
    message: "one",
    changes: [{ path: "a.txt", content: "one\n" }],
  });
  const stub = env.ORG.getByName(org.id) as OrgStub;
  const at = await runInDurableObject(stub, () => Date.now());
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(at);
  return { owner, contributor, org, rich, plain, forked, asset, stub };
}

const start = (stub: OrgStub, owner: Who) =>
  runInDurableObject(stub, async (i: OrgDO) => {
    const started = await i.startExport({
      deploymentId: "test-deployment",
      requestedBy: owner.principalId,
    });
    if (!started.ok) throw new Error(started.code);
    return started.exportId;
  });

const statusOf = (stub: OrgStub, exportId: string) =>
  runInDurableObject(stub, (i: OrgDO) => i.exportStatus(exportId) as ExportStatus);

/** Runs the account's alarm until the export finishes, moving the clock to each next due time. */
async function drive(stub: OrgStub, exportId: string): Promise<ExportStatus> {
  for (let n = 0; n < 60; n++) {
    await runInDurableObject(stub, (i: OrgDO) => i.alarm());
    const status = await statusOf(stub, exportId);
    if (status.phase === "finished") return status;
    const next = await runInDurableObject(stub, (i: OrgDO) => i.jobs.nextAt());
    if (next !== null && next > Date.now()) vi.setSystemTime(next);
  }
  throw new Error(`export ${exportId} did not finish`);
}

/** `drive`, from within the account's object (so hooks may use its instance and storage). */
async function driveIn(i: OrgDO, exportId: string): Promise<void> {
  for (let n = 0; n < 60 && i.exportStatus(exportId)?.phase !== "finished"; n++) {
    await i.alarm();
    const next = i.jobs.nextAt();
    if (next !== null && next > Date.now()) vi.setSystemTime(next);
  }
}

/** Calls `fn` once at the pause point of `effect` (of `repoId` when given), the slice waiting on it. */
function at(effect: ExportEffect, repoId: string | null, fn: () => Promise<void>) {
  orgExportHooks.beforeEffect = async (seen, repo) => {
    if (seen !== effect || (repoId !== null && repo !== repoId)) return;
    delete orgExportHooks.beforeEffect;
    await fn();
  };
}

const text = async (key: string) => {
  const object = await env.ASSETS.get(key);
  if (!object) throw new Error(`no object at ${key}`);
  return new Uint8Array(await object.arrayBuffer());
};
const decoder = new TextDecoder();
const linesOf = (bytes: Uint8Array) => {
  const all = decoder.decode(bytes);
  return all === "" ? [] : all.slice(0, -1).split("\n");
};
const hexOf = (bytes: Uint8Array) =>
  Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
const hex = (bytes: ArrayBuffer) =>
  [...new Uint8Array(bytes)].map((b) => b.toString(16).padStart(2, "0")).join("");
const sha256 = async (bytes: Uint8Array) => hex(await crypto.subtle.digest("SHA-256", bytes));

async function described(key: string, d: { bytes: number; sha256: string }) {
  const bytes = await text(key);
  expect(bytes.length, key).toBe(d.bytes);
  expect(await sha256(bytes), key).toBe(d.sha256);
  return bytes;
}

async function keysUnder(prefix: string): Promise<string[]> {
  const listed = await env.ASSETS.list({ prefix });
  return listed.objects.map((o) => o.key);
}

/** Reads the published archive back and checks it as an importer would. */
async function readArchive(prefix: string) {
  const manifestText = decoder.decode(await text(`${prefix}manifest.json`));
  const parsed = parseExportManifest(manifestText);
  if (!parsed.ok) throw new Error(parsed.error.message);
  const manifest: ExportManifest = parsed.value;
  const catalog = new PrincipalCatalog(manifest.principals);
  for (const line of linesOf(
    await described(`${prefix}${manifest.principals.path}`, manifest.principals),
  ))
    expect(catalog.add(line)).toBeUndefined();
  expect(catalog.finish()).toEqual([]);
  const check = new ArchiveEntriesCheck(manifest);
  const entries: ExportRepoEntry[] = [];
  for (const line of linesOf(await described(`${prefix}${manifest.repos.path}`, manifest.repos))) {
    const entry = parseExportLine("repoEntry", line);
    if (!entry.ok) throw new Error(entry.error.message);
    expect(check.add(entry.value)).toBeUndefined();
    entries.push(entry.value);
  }
  expect(check.finish()).toEqual([]);
  for (const entry of entries) {
    const validator = new RepoArchiveValidator(entry, { hasPrincipal: (id) => catalog.has(id) });
    for (const file of EXPORT_VALIDATION_ORDER) {
      const d = file === "missingObjects" ? entry.git.missingObjects : entry.files[file];
      for (const line of linesOf(await described(`${prefix}${d.path}`, d)))
        expect(validator.add(file, line)).toBeUndefined();
    }
    const checked = validator.finish();
    if (!checked.ok) throw new Error(JSON.stringify(checked.errors));
    if (entry.git.bundle) {
      const bundle = readBundle(
        await described(`${prefix}${entry.git.bundle.path}`, entry.git.bundle),
      );
      const header = bundle.references.map((r) => ({ name: r.name, oid: oidToHex(r.oid) }));
      expect(
        checkBundleRefs({
          git: entry.git,
          defaultBranch: entry.repo.defaultBranch,
          header,
          mustHave: new Set(checked.value.mustHave),
          historical: new Set(checked.value.historical),
          missing: new Set(checked.value.missing),
          isValidRefName: (name) => isValidRefname(new TextEncoder().encode(name)),
        }),
      ).toEqual([]);
      const pack = bundle.pack;
      expect(decodePackHeader(pack.subarray(0, 12)).objectCount).toBe(
        entry.measures.declaredObjects,
      );
      const held = await objectsOfPack(pack);
      for (const ref of header) expect(held.has(ref.oid), ref.name).toBe(true);
      for (const oid of [...checked.value.mustHave, ...checked.value.historical])
        if (!checked.value.missing.includes(oid)) expect(held.has(oid), oid).toBe(true);
    }
  }
  return { manifest, entries };
}

/**
 * The objects of a bundle's pack, parsed and indexed by git-core: its
 * trailer checks, and with no outside base every delta resolves within it.
 */
async function objectsOfPack(pack: Uint8Array): Promise<Set<string>> {
  const held = new Set<string>();
  const parsed = await parsePack(
    (async function* () {
      yield pack;
    })(),
    {
      zlib: createWorkersZlib(),
      memory: {
        reserve: async (bytes) => ({ bytes, release() {} }),
        tryReserve: (bytes) => ({ bytes, release() {} }),
      },
      readRange: async (offset, length) => pack.subarray(offset, offset + length),
      onObject: (object) => {
        held.add(oidToHex(object.oid));
      },
    },
  );
  expect(parsed.thinBases).toEqual([]);
  parsed.release();
  return held;
}

async function assetsOf(prefix: string, entry: ExportRepoEntry) {
  const releases = linesOf(await text(`${prefix}${entry.files.releases.path}`)).map((l) => {
    const parsed = parseExportLine("release", l);
    if (!parsed.ok) throw new Error(parsed.error.message);
    return parsed.value;
  });
  const out: { id: number; bytes: Uint8Array }[] = [];
  for (const asset of releases.flatMap((r) => r.assets)) {
    const bytes = await described(`${prefix}repos/${entry.sourceRepoId}/assets/${asset.id}`, asset);
    out.push({ id: asset.id, bytes });
  }
  return out;
}

async function deleteRepo(s: { org: { login: string }; owner: Who }, repo: Repo) {
  const marked = await markDeletions(
    env,
    [{ id: repo.id, ownerHandle: s.org.login, name: repo.name }],
    { actorId: s.owner.principalId },
  );
  expect(marked).toEqual(new Set([repo.id]));
  await advanceDeletion(env, repo.id);
}

const cutoffRows = async (exportId: string) =>
  (
    await env.DIRECTORY.prepare("SELECT count(*) AS n FROM export_cutoffs WHERE export_id = ?")
      .bind(exportId)
      .first<{ n: number }>()
  )?.n;

const marker = (repoId: string) =>
  env.DIRECTORY.prepare("SELECT export_id FROM repos WHERE id = ?")
    .bind(repoId)
    .first<{ export_id: string | null }>();

const stagedPrincipals = (state: DurableObjectState, exportId: string) =>
  state.storage.sql
    .exec<{ n: number }>(
      `SELECT coalesce(sum(lines), 0) AS n FROM export_chunks
       WHERE export_id = ? AND repo_id = '' AND file = 'principals'`,
      exportId,
    )
    .one().n;

/** Runs `fn` with `ORG_EXPORT_POLICY[key]` set to `value`, restoring it after. */
async function withPolicy<T>(
  key: keyof typeof ORG_EXPORT_POLICY,
  value: number,
  fn: () => Promise<T>,
): Promise<T> {
  const was = ORG_EXPORT_POLICY[key];
  ORG_EXPORT_POLICY[key] = value;
  try {
    return await fn();
  } finally {
    ORG_EXPORT_POLICY[key] = was;
  }
}

/** Names `n` objects `repo` does not hold as past heads of its first pull request: each is a missing object. */
function nameMissingObjects(repo: Repo, n: number): Promise<string[]> {
  return runInDurableObject(repo.stub, (_, state) => {
    const { number } = state.storage.sql
      .exec<{ number: number }>("SELECT number FROM pull_requests ORDER BY number LIMIT 1")
      .one();
    const oids = Array.from({ length: n }, (_, k) => k.toString(16).padStart(40, "e"));
    for (const oid of oids)
      state.storage.sql.exec("INSERT INTO pull_heads (pr_number, sha) VALUES (?, ?)", number, oid);
    return oids;
  });
}

/** Stops the export's slice at `effect` of `repoId`, its job left running with a lapsed lease at its last attempt. */
async function exhaustAt(stub: OrgStub, exportId: string, effect: ExportEffect, repoId: string) {
  at(effect, repoId, async () => {
    throw new Error("the slice stops here");
  });
  await runInDurableObject(stub, (i: OrgDO) => i.alarm());
  await runInDurableObject(stub, (_, state) => {
    state.storage.sql.exec(
      "UPDATE jobs SET state = 'running', attempts = 9, lease_expires_at = 0 WHERE job_id = ?",
      exportId,
    );
  });
}

describe("an organization's export", () => {
  it("publishes every repository with its bundle, fork-headed pull request and release asset, which validate end to end", async () => {
    const s = await seed();
    const exportId = await start(s.stub, s.owner);
    const status = await drive(s.stub, exportId);
    expect(status).toMatchObject({ state: "published", error: null });
    expect(status.repos.map((r) => r.outcome)).toEqual(["kept", "kept"]);
    const prefix = status.prefix as string;
    const { manifest, entries } = await readArchive(prefix);
    expect(manifest.source).toEqual({
      deploymentId: "test-deployment",
      orgId: s.org.id,
      orgHandle: s.org.login,
    });
    expect(manifest.eligibility.map((p) => p.plan)).toEqual(["free", "paid"]);
    expect(entries.map((e) => e.sourceRepoId).sort()).toEqual([s.rich.id, s.plain.id].sort());
    const rich = entries.find((e) => e.sourceRepoId === s.rich.id) as ExportRepoEntry;
    expect(rich.git.state).toBe("bundle");
    expect(rich.files.pulls.count).toBe(1);
    expect(rich.git.syntheticRefs).toBeGreaterThan(0);
    expect(rich.eligibility.map((e) => e.plan)).toEqual(["free", "paid"]);
    const assets = await assetsOf(prefix, rich);
    expect(assets).toHaveLength(1);
    expect(assets[0]?.bytes).toEqual(s.asset);
    expect(manifest.totals.assets).toBe(1);
    for (const repo of [s.rich, s.plain]) {
      expect(await marker(repo.id)).toEqual({ export_id: null });
      const hold = await runInDurableObject(repo.stub, (i) =>
        i.exportHolds.get(`${exportId}.${repo.id}.1`),
      );
      expect(hold?.releasedAt).toEqual(expect.any(Number));
    }
    const staged = await runInDurableObject(s.stub, (_, state) =>
      ["export_chunks", "export_assets", "export_actors"].map(
        (t) => state.storage.sql.exec(`SELECT count(*) AS n FROM ${t}`).one().n,
      ),
    );
    expect(staged).toEqual([0, 0, 0]);
  });

  it("catalogs its repositories a page a slice in staged chunks, and writes repos.jsonl from them", async () => {
    const s = await seed();
    const exportId = await start(s.stub, s.owner);
    const chunks = await withPolicy("catalogBatch", 1, () =>
      runInDurableObject(s.stub, async (i: OrgDO, state) => {
        let staged = -1;
        orgExportHooks.beforeEffect = async (effect, repo) => {
          if (effect !== "write" || repo !== null || staged >= 0) return;
          staged = state.storage.sql
            .exec<{ n: number }>(
              `SELECT count(*) AS n FROM export_chunks
               WHERE export_id = ? AND repo_id = '' AND file = 'repos'`,
              exportId,
            )
            .one().n;
        };
        await driveIn(i, exportId);
        return staged;
      }),
    );
    // Two repositories, one a slice: each slice's line staged in a chunk of its own.
    expect(chunks).toBe(2);
    const status = await statusOf(s.stub, exportId);
    expect(status.state).toBe("published");
    const { manifest } = await readArchive(status.prefix as string);
    expect(manifest.repos.count).toBe(2);
  });

  it("bundles a published release's annotated tag after its ref moved", async () => {
    const s = await seed();
    await moveRef(s.rich.stub, "refs/tags/v1", fx.tag, fx.c1);
    const exportId = await start(s.stub, s.owner);
    const status = await drive(s.stub, exportId);
    expect(status).toMatchObject({ state: "published", error: null });
    const { entries } = await readArchive(status.prefix as string);
    const rich = entries.find((e) => e.sourceRepoId === s.rich.id) as ExportRepoEntry;
    const bundle = readBundle(await text(`${status.prefix}${rich.git.bundle?.path}`));
    expect(await objectsOfPack(bundle.pack)).toContain(fx.tag);
  });

  it("catalogs an issue's external author as external, and drops an external assignee", async () => {
    const s = await seed();
    const author = "ext_github_583231";
    await runInDurableObject(s.rich.stub, (_, state) => {
      state.storage.sql.exec(
        "UPDATE issues SET author_id = ?, author_root = ?, author_act = NULL WHERE number = 1",
        author,
        author,
      );
      state.storage.sql.exec(
        "INSERT INTO subject_assignees (number, principal, root, assigned_at) VALUES (1, ?, ?, 1)",
        author,
        author,
      );
    });
    const exportId = await start(s.stub, s.owner);
    const status = await drive(s.stub, exportId);
    expect(status.state).toBe("published");
    const { manifest, entries } = await readArchive(status.prefix as string);
    const principals = linesOf(await text(`${status.prefix}${manifest.principals.path}`)).map(
      (l) => JSON.parse(l) as { id: string },
    );
    expect(principals.find((p) => p.id === author)).toEqual({
      kind: "external",
      id: author,
      system: "github",
      sourceId: "583231",
      login: null,
    });
    const rich = entries.find((e) => e.sourceRepoId === s.rich.id) as ExportRepoEntry;
    const [issue] = linesOf(await text(`${status.prefix}${rich.files.issues.path}`)).map(
      (l) => JSON.parse(l) as { authorId: string; assignees: unknown[] },
    );
    expect(issue).toMatchObject({ authorId: author, assignees: [] });
  });

  it("captures a rename the directory took before its begin, with no stale answer and one attempt", async () => {
    const s = await seed();
    const name = uniqueId("renamed");
    // The rename stopped after the directory, before the repository object recorded it.
    await renameRepo(
      env,
      { id: s.plain.id, ownerId: s.org.id, ownerHandle: s.org.login, name: s.plain.name },
      name,
      { actorId: s.owner.principalId },
    );
    const exportId = await start(s.stub, s.owner);
    const status = await drive(s.stub, exportId);
    expect(status.state).toBe("published");
    expect(status.repos.every((r) => r.reason === null)).toBe(true);
    const { entries } = await readArchive(status.prefix as string);
    expect(entries.find((e) => e.sourceRepoId === s.plain.id)?.repo.name).toBe(name);
    const attempts = await runInDurableObject(s.stub, (_, state) =>
      state.storage.sql
        .exec<{ attempt: number }>("SELECT attempt FROM export_repos WHERE export_id = ?", exportId)
        .toArray()
        .map((r) => r.attempt),
    );
    expect(attempts).toEqual([1, 1]);
  });

  it("writes nothing from a slice that lost its claim, and resumes from what was recorded", async () => {
    const s = await seed();
    const exportId = await start(s.stub, s.owner);
    const prefix = `org-exports/${s.org.id}/${exportId}/`;
    const seen = await runInDurableObject(s.stub, async (i: OrgDO) => {
      let lost: string[] | undefined;
      let next: string[] | undefined;
      orgExportHooks.beforeEffect = async (effect) => {
        if (effect !== "write") return;
        // The job is queued afresh: the slice paused here no longer holds its claim.
        i.jobs.restart("org_export", exportId);
        lost = await keysUnder(prefix);
        orgExportHooks.beforeEffect = async () => {
          delete orgExportHooks.beforeEffect;
          next = await keysUnder(prefix);
        };
      };
      await i.alarm();
      return { lost, next };
    });
    expect(seen.lost?.length).toBeGreaterThan(0);
    expect(seen.next).toEqual(seen.lost);
    const status = await drive(s.stub, exportId);
    expect(status.state).toBe("published");
    await readArchive(status.prefix as string);
  });

  it("resumes a repository from its recorded step after the slice died, without a new attempt", async () => {
    const s = await seed();
    const exportId = await start(s.stub, s.owner);
    at("seal", s.rich.id, async () => {
      throw new Error("the invocation died");
    });
    const status = await drive(s.stub, exportId);
    expect(status.state).toBe("published");
    const attempts = await runInDurableObject(
      s.stub,
      (_, state) =>
        state.storage.sql
          .exec<{ attempt: number }>(
            "SELECT attempt FROM export_repos WHERE export_id = ? AND repo_id = ?",
            exportId,
            s.rich.id,
          )
          .one().attempt,
    );
    expect(attempts).toBe(1);
    await readArchive(status.prefix as string);
  });

  it("leaves out a repository deleted after its seal, deleting what it wrote", async () => {
    const s = await seed();
    const exportId = await start(s.stub, s.owner);
    at("release", s.rich.id, async () => {
      const marked = await markDeletions(
        env,
        [{ id: s.rich.id, ownerHandle: s.org.login, name: s.rich.name }],
        { actorId: s.owner.principalId },
      );
      expect(marked).toEqual(new Set([s.rich.id]));
      await advanceDeletion(env, s.rich.id);
    });
    const status = await drive(s.stub, exportId);
    expect(status.state).toBe("published");
    expect(status.repos.find((r) => r.repoId === s.rich.id)).toMatchObject({
      outcome: "excluded",
      reason: "repo_deleted",
    });
    const { manifest, entries } = await readArchive(status.prefix as string);
    expect(entries.map((e) => e.sourceRepoId)).toEqual([s.plain.id]);
    expect(manifest.totals.assets).toBe(0);
    expect(await keysUnder(`${status.prefix}repos/${s.rich.id}/`)).toEqual([]);
  });

  it.each([
    ["kept", 1],
    ["kept", 2],
    ["deleted", 1],
  ] as const)(
    "checks reused names at cutoff when the earlier capture is %s (batch size %i)",
    async (earlier, batchSize) => {
      const s = await seed();
      const [first, second] = [s.rich, s.plain].sort((a, b) => (a.id < b.id ? -1 : 1)) as [
        Repo,
        Repo,
      ];
      const renamed = uniqueId("renamed");
      const reused = batchSize === 1 ? first.name.toUpperCase() : first.name;
      const exportId = await start(s.stub, s.owner);
      let assembled = false;
      at("begin", second.id, async () => {
        await call(s.owner, "PATCH", first.path, { name: renamed });
        await call(s.owner, "PATCH", second.path, { name: reused });
        if (earlier === "deleted") await deleteRepo(s, { ...first, name: renamed });
        orgExportHooks.beforeEffect = async (effect, repo) => {
          if (effect === "write" && repo !== null) assembled = true;
        };
      });
      const status = await withPolicy("lookupBatch", batchSize, () => drive(s.stub, exportId));
      expect(await cutoffRows(exportId)).toBe(0);
      if (earlier === "deleted") {
        expect(status.state).toBe("published");
        const { entries } = await readArchive(status.prefix as string);
        expect(entries.map((e) => [e.sourceRepoId, e.repo.name])).toEqual([[second.id, reused]]);
        return;
      }
      expect(status.state).toBe("failed");
      expect(assembled).toBe(false);
      expect(status.error).toContain("start a new export");
      expect(await keysUnder(`org-exports/${s.org.id}/${exportId}/`)).toEqual([]);
      delete orgExportHooks.beforeEffect;
      const restarted = await drive(s.stub, await start(s.stub, s.owner));
      expect(restarted.state).toBe("published");
      const { entries } = await readArchive(restarted.prefix as string);
      expect(entries.map((e) => [e.sourceRepoId, e.repo.name])).toEqual([
        [first.id, renamed],
        [second.id, reused],
      ]);
    },
  );

  it("publishes a repository deleted after its cutoff and leaves out one deleted before", async () => {
    const s = await seed();
    const [first, second] = [s.rich, s.plain].sort((a, b) => (a.id < b.id ? -1 : 1)) as [
      Repo,
      Repo,
    ];
    const batch = ORG_EXPORT_POLICY.lookupBatch;
    ORG_EXPORT_POLICY.lookupBatch = 1;
    try {
      at("cutoff", second.id, async () => {
        await deleteRepo(s, first);
        await deleteRepo(s, second);
      });
      const exportId = await start(s.stub, s.owner);
      const status = await drive(s.stub, exportId);
      expect(status.state).toBe("published");
      expect(status.repos.find((r) => r.repoId === first.id)).toMatchObject({ outcome: "kept" });
      expect(status.repos.find((r) => r.repoId === second.id)).toMatchObject({
        outcome: "excluded",
        reason: "repo_deleted",
      });
      const { entries } = await readArchive(status.prefix as string);
      expect(entries.map((e) => e.sourceRepoId)).toEqual([first.id]);
      expect(await keysUnder(`${status.prefix}repos/${second.id}/`)).toEqual([]);
      expect(await cutoffRows(exportId)).toBe(0);
    } finally {
      ORG_EXPORT_POLICY.lookupBatch = batch;
    }
  });

  it("keeps a cutoff decision a crash cut short, even after the repository's deletion", async () => {
    const s = await seed();
    const [first] = [s.rich, s.plain].sort((a, b) => (a.id < b.id ? -1 : 1)) as [Repo];
    const batch = ORG_EXPORT_POLICY.lookupBatch;
    ORG_EXPORT_POLICY.lookupBatch = 1;
    try {
      orgExportHooks.afterEffect = async (effect, repo) => {
        if (effect !== "cutoff" || repo !== first.id) return;
        delete orgExportHooks.afterEffect;
        await deleteRepo(s, first);
        throw new Error("the invocation died");
      };
      const exportId = await start(s.stub, s.owner);
      const status = await drive(s.stub, exportId);
      expect(status.state).toBe("published");
      expect(status.repos.find((r) => r.repoId === first.id)).toMatchObject({ outcome: "kept" });
      const { entries } = await readArchive(status.prefix as string);
      expect(entries.map((e) => e.sourceRepoId).sort()).toEqual([s.rich.id, s.plain.id].sort());
    } finally {
      ORG_EXPORT_POLICY.lookupBatch = batch;
    }
  });

  it("leaves out a repository a transfer moved between its marker and its fence, as repo_moved", async () => {
    const s = await seed();
    const other = await newOrg(s.owner);
    exportHooks.afterMark = async () => {
      delete exportHooks.afterMark;
      const moved = await api("POST", `${s.plain.path}/transfer`, s.owner.token, {
        new_owner: other.login,
      });
      expect(moved.status).toBe(200);
    };
    const exportId = await start(s.stub, s.owner);
    const status = await drive(s.stub, exportId);
    expect(status.state).toBe("published");
    expect(status.repos.find((r) => r.repoId === s.plain.id)).toMatchObject({
      outcome: "excluded",
      reason: "repo_moved",
    });
    const { entries } = await readArchive(status.prefix as string);
    expect(entries.map((e) => e.sourceRepoId)).toEqual([s.rich.id]);
  });

  it("leaves out a repository a transfer moved before its marker, as repo_moved", async () => {
    const s = await seed();
    const other = await newOrg(s.owner);
    at("begin", s.plain.id, async () => {
      const moved = await api("POST", `${s.plain.path}/transfer`, s.owner.token, {
        new_owner: other.login,
      });
      expect(moved.status).toBe(200);
    });
    const exportId = await start(s.stub, s.owner);
    const status = await drive(s.stub, exportId);
    expect(status.state).toBe("published");
    expect(status.repos.find((r) => r.repoId === s.plain.id)).toMatchObject({
      outcome: "excluded",
      reason: "repo_moved",
    });
    expect(await marker(s.plain.id)).toEqual({ export_id: null });
    const { entries } = await readArchive(status.prefix as string);
    expect(entries.map((e) => e.sourceRepoId)).toEqual([s.rich.id]);
  });

  it("fails when a release asset's object cannot be read, releasing its holds and deleting what it wrote", async () => {
    const s = await seed();
    const exportId = await start(s.stub, s.owner);
    const [objectId] = (await objectIds(s.rich.stub)).assets;
    at("copy", s.rich.id, async () => {
      // The bundle's copy; the asset's comes next.
      at("copy", s.rich.id, async () => {
        await env.ASSETS.delete(`release-assets/${s.rich.id}/${objectId}`);
      });
    });
    const status = await drive(s.stub, exportId);
    expect(status).toMatchObject({ state: "failed", prefix: null });
    expect(status.error).toContain("gone");
    expect(await keysUnder(`org-exports/${s.org.id}/${exportId}/`)).toEqual([]);
    for (const repo of [s.rich, s.plain])
      expect(await marker(repo.id)).toEqual({ export_id: null });
    const hold = await runInDurableObject(s.rich.stub, (i) =>
      i.exportHolds.get(`${exportId}.${s.rich.id}.1`),
    );
    expect(hold?.releasedAt).toEqual(expect.any(Number));
  });

  it("puts nothing from a slice whose claim was lost while it read an asset's object", async () => {
    const s = await seed();
    const exportId = await start(s.stub, s.owner);
    const assets = `org-exports/${s.org.id}/${exportId}/${exportPaths.asset(s.rich.id, 1).replace(/1$/, "")}`;
    const seen = await runInDurableObject(s.stub, async (i: OrgDO, state) => {
      const get = env.ASSETS.get.bind(env.ASSETS);
      const put = env.ASSETS.put.bind(env.ASSETS);
      let restarted = false;
      let staleAssetPuts = 0;
      let cancelled: ReturnType<typeof vi.fn> | undefined;
      const gets = vi.spyOn(env.ASSETS, "get").mockImplementation((async (
        key: string,
        options?: R2GetOptions,
      ) => {
        if (!restarted && !key.startsWith("org-exports/")) {
          restarted = true;
          const read = await get(key, options);
          if (read && "body" in read) {
            const cancel = read.body.cancel.bind(read.body);
            cancelled = vi.fn(cancel);
            Object.defineProperty(read.body, "cancel", { value: cancelled });
          }
          i.jobs.restart("org_export", exportId);
          // Its successor waits, so any put that follows is the old slice's.
          state.storage.sql.exec(
            "UPDATE jobs SET next_run_at = ? WHERE job_id = ?",
            Date.now() + 3_600_000,
            exportId,
          );
          return read;
        }
        return get(key, options);
      }) as R2Bucket["get"]);
      const puts = vi.spyOn(env.ASSETS, "put").mockImplementation(((
        key: string,
        ...rest: Parameters<R2Bucket["put"]> extends [string, ...infer R] ? R : never
      ) => {
        if (restarted && key.startsWith(assets)) staleAssetPuts++;
        return put(key, ...rest);
      }) as R2Bucket["put"]);
      try {
        for (let n = 0; n < 30 && !restarted; n++) {
          await i.alarm();
          const next = i.jobs.nextAt();
          if (next !== null && next > Date.now()) vi.setSystemTime(next);
        }
      } finally {
        gets.mockRestore();
        puts.mockRestore();
      }
      return { restarted, staleAssetPuts, cancels: cancelled?.mock.calls.length };
    });
    // The opened body is cancelled, not left open.
    expect(seen).toEqual({ restarted: true, staleAssetPuts: 0, cancels: 1 });
    const status = await drive(s.stub, exportId);
    expect(status.state).toBe("published");
    await readArchive(status.prefix as string);
  });

  it("begins again when its asset hold lapsed before an asset's object could be read", async () => {
    const s = await seed();
    const exportId = await start(s.stub, s.owner);
    const [objectId] = (await objectIds(s.rich.stub)).assets;
    const key = `release-assets/${s.rich.id}/${objectId}`;
    at("copy", s.rich.id, async () => {
      // The bundle's copy; the asset's comes next, after its hold's renewal.
      at("copy", s.rich.id, async () => {
        const kept = await text(key);
        await env.ASSETS.delete(key);
        vi.setSystemTime(Date.now() + ORG_EXPORT_POLICY.assetHoldMs + 1);
        at("begin", s.rich.id, async () => {
          await env.ASSETS.put(key, kept);
        });
      });
    });
    const status = await drive(s.stub, exportId);
    expect(status.state).toBe("published");
    expect(status.repos.find((r) => r.repoId === s.rich.id)).toMatchObject({
      outcome: "kept",
      reason: "assets_lapsed",
    });
    await readArchive(status.prefix as string);
  });

  it("keeps a successor's copy that a delayed delete of an unwound attempt lands after", async () => {
    const s = await seed();
    const exportId = await start(s.stub, s.owner);
    const prefix = `org-exports/${s.org.id}/${exportId}/`;
    const [objectId] = (await objectIds(s.rich.stub)).assets;
    const key = `release-assets/${s.rich.id}/${objectId}`;
    at("copy", s.rich.id, async () => {
      at("copy", s.rich.id, async () => {
        const kept = await text(key);
        await env.ASSETS.delete(key);
        vi.setSystemTime(Date.now() + ORG_EXPORT_POLICY.assetHoldMs + 1);
        at("begin", s.rich.id, async () => {
          await env.ASSETS.put(key, kept);
        });
      });
    });
    const stray = `${prefix}stray`;
    await env.ASSETS.put(stray, "unrecorded");
    const remove = env.ASSETS.delete.bind(env.ASSETS);
    const held: (string | string[])[] = [];
    const states: (string | undefined)[] = [];
    await runInDurableObject(s.stub, async (i: OrgDO) => {
      const deletes = vi.spyOn(env.ASSETS, "delete").mockImplementation(async (keys) => {
        if ([keys].flat().some((k) => k.startsWith(prefix))) {
          states.push(i.exportStatus(exportId)?.state);
          held.push(keys);
        } else await remove(keys);
      });
      try {
        await driveIn(i, exportId);
      } finally {
        deletes.mockRestore();
      }
    });
    const status = await statusOf(s.stub, exportId);
    expect(held.flat()).toContain(stray);
    expect(new Set(states)).toEqual(new Set(["published"]));
    expect(status.repos.find((r) => r.repoId === s.rich.id)?.reason).toBe("assets_lapsed");
    for (const keys of held) await remove(keys);
    expect(await env.ASSETS.head(stray)).toBeNull();
    expect(status.state).toBe("published");
    await readArchive(status.prefix as string);
  });

  it("deletes what the archive does not name once it is published, and nothing it names", async () => {
    const s = await seed();
    const exportId = await start(s.stub, s.owner);
    const prefix = `org-exports/${s.org.id}/${exportId}/`;
    at("cutoff", null, async () => {
      await env.ASSETS.put(`${prefix}stray`, "left by no recorded put");
    });
    const status = await withPolicy("deleteBatch", 3, () => drive(s.stub, exportId));
    expect(status.state).toBe("published");
    expect(await env.ASSETS.head(`${prefix}stray`)).toBeNull();
    await readArchive(status.prefix as string);
  });

  it("restarts a sweep whose listing cursor is refused, a bounded number of times, deleting nothing the archive names", async () => {
    const s = await seed();
    const exportId = await start(s.stub, s.owner);
    const prefix = `org-exports/${s.org.id}/${exportId}/`;
    // First in key order: the first page of every restart holds it.
    at("cutoff", null, async () => {
      await env.ASSETS.put(`${prefix}0-stray`, "left by no recorded put");
    });
    const list = env.ASSETS.list.bind(env.ASSETS);
    let refused = 0;
    const lists = vi.spyOn(env.ASSETS, "list").mockImplementation(async (options) => {
      if (options?.cursor !== undefined && options.prefix === prefix) {
        refused++;
        throw new Error("the listing cursor is not valid");
      }
      return list(options);
    });
    let status: ExportStatus;
    try {
      status = await withPolicy("deleteBatch", 3, () => drive(s.stub, exportId));
    } finally {
      lists.mockRestore();
    }
    // Each refusal is a cursor's listing failing twice, R2 answering the prefix between them.
    expect(refused).toBe(2 * (ORG_EXPORT_POLICY.sweepRestarts + 1));
    expect(status.state).toBe("published");
    expect(await env.ASSETS.head(`${prefix}0-stray`)).toBeNull();
    await readArchive(status.prefix as string);
  });

  it("lists a continuation page again after one failed listing, using up no restart", async () => {
    const s = await seed();
    const exportId = await start(s.stub, s.owner);
    const prefix = `org-exports/${s.org.id}/${exportId}/`;
    const strays = ["0-stray", "n-stray", "z-stray"].map((k) => `${prefix}${k}`);
    at("cutoff", null, async () => {
      for (const key of strays) await env.ASSETS.put(key, "left by no recorded put");
    });
    const list = env.ASSETS.list.bind(env.ASSETS);
    let refused = 0;
    const lists = vi.spyOn(env.ASSETS, "list").mockImplementation(async (options) => {
      if (options?.prefix === prefix && options.cursor !== undefined && refused === 0) {
        refused++;
        throw new Error("R2 is unavailable");
      }
      return list(options);
    });
    let status: ExportStatus;
    try {
      status = await withPolicy("deleteBatch", 3, () => drive(s.stub, exportId));
    } finally {
      lists.mockRestore();
    }
    expect(refused).toBe(1);
    expect(status.state).toBe("published");
    for (const key of strays) expect(await env.ASSETS.head(key)).toBeNull();
    await readArchive(status.prefix as string);
    const restarts = await runInDurableObject(s.stub, (_, state) =>
      state.storage.sql
        .exec<{ n: number }>(
          "SELECT sweep_restarts AS n FROM exports WHERE export_id = ?",
          exportId,
        )
        .one(),
    );
    expect(restarts.n).toBe(0);
  });

  it("waits out a listing outage on its continuation pages from the recorded cursor, using up no restart", async () => {
    const s = await seed();
    const exportId = await start(s.stub, s.owner);
    const prefix = `org-exports/${s.org.id}/${exportId}/`;
    const strays = ["0-stray", "n-stray", "z-stray"].map((k) => `${prefix}${k}`);
    at("cutoff", null, async () => {
      for (const key of strays) await env.ASSETS.put(key, "left by no recorded put");
    });
    const list = env.ASSETS.list.bind(env.ASSETS);
    let continuations = 0;
    let downUntil = 0;
    let refused = 0;
    const lists = vi.spyOn(env.ASSETS, "list").mockImplementation(async (options) => {
      if (options?.prefix === prefix) {
        // Each outage starts at a continuation page and lasts through two of the cleanup's retries.
        if (options.cursor !== undefined && ++continuations % 2 === 1 && continuations <= 3)
          downUntil = Date.now() + 2 * ORG_EXPORT_POLICY.retryMs;
        if (Date.now() <= downUntil) {
          refused++;
          throw new Error("R2 is unavailable");
        }
      }
      return list(options);
    });
    let status: ExportStatus;
    try {
      status = await withPolicy("deleteBatch", 3, () => drive(s.stub, exportId));
    } finally {
      lists.mockRestore();
    }
    expect(refused).toBeGreaterThan(4);
    expect(status.state).toBe("published");
    for (const key of strays) expect(await env.ASSETS.head(key)).toBeNull();
    await readArchive(status.prefix as string);
    const restarts = await runInDurableObject(s.stub, (_, state) =>
      state.storage.sql
        .exec<{ n: number }>(
          "SELECT sweep_restarts AS n FROM exports WHERE export_id = ?",
          exportId,
        )
        .one(),
    );
    expect(restarts.n).toBe(0);
  });

  it("keeps a published archive whose cutoff decisions could not be deleted, deleting them later", async () => {
    const s = await seed();
    const exportId = await start(s.stub, s.owner);
    const prepare = env.DIRECTORY.prepare.bind(env.DIRECTORY);
    let refused = 0;
    const statements = vi.spyOn(env.DIRECTORY, "prepare").mockImplementation((query: string) => {
      if (query.startsWith("DELETE FROM export_cutoffs") && refused < 12) {
        refused++;
        throw new Error("the directory is unavailable");
      }
      return prepare(query);
    });
    let status: ExportStatus;
    try {
      status = await drive(s.stub, exportId);
    } finally {
      statements.mockRestore();
    }
    expect(refused).toBe(12);
    expect(status.state).toBe("published");
    await readArchive(status.prefix as string);
    expect(await cutoffRows(exportId)).toBe(0);
  });

  it("keeps a published archive whose staged rows could not be deleted, deleting them later a page a slice", async () => {
    const s = await seed();
    const exportId = await start(s.stub, s.owner);
    const manifestKey = `org-exports/${s.org.id}/${exportId}/${exportPaths.manifest}`;
    const deletes = await withPolicy("deleteBatch", 1, () =>
      runInDurableObject(s.stub, async (i: OrgDO, state) => {
        const exec = state.storage.sql.exec.bind(state.storage.sql);
        const put = env.ASSETS.put.bind(env.ASSETS);
        let manifests = 0;
        let refused = 0;
        let pages = 0;
        const puts = vi.spyOn(env.ASSETS, "put").mockImplementation(((
          key: string,
          ...rest: Parameters<R2Bucket["put"]> extends [string, ...infer R] ? R : never
        ) => {
          if (key === manifestKey) manifests++;
          return put(key, ...rest);
        }) as R2Bucket["put"]);
        const spy = vi.spyOn(state.storage.sql, "exec").mockImplementation(((
          query: string,
          ...bindings: unknown[]
        ) => {
          if (manifests > 0 && query.startsWith("DELETE FROM export_chunks")) {
            if (refused < 12) {
              refused++;
              throw new Error("the storage is unavailable");
            }
            pages++;
          }
          return exec(query, ...bindings);
        }) as SqlStorage["exec"]);
        try {
          await driveIn(i, exportId);
        } finally {
          spy.mockRestore();
          puts.mockRestore();
        }
        return {
          manifests,
          refused,
          pages,
          staged: ["export_chunks", "export_assets", "export_actors"].map(
            (t) => exec(`SELECT count(*) AS n FROM ${t}`).one().n,
          ),
        };
      }),
    );
    expect(deletes.refused).toBe(12);
    // Published once, by the one put of its manifest; no refusal rolled it back to write it again.
    expect(deletes.manifests).toBe(1);
    expect(deletes.pages).toBeGreaterThan(2);
    expect(deletes.staged).toEqual([0, 0, 0]);
    const status = await statusOf(s.stub, exportId);
    expect(status.state).toBe("published");
    await readArchive(status.prefix as string);
  });

  it("leaves out a repository deleted while an asset's object was being read", async () => {
    const s = await seed();
    const exportId = await start(s.stub, s.owner);
    const [objectId] = (await objectIds(s.rich.stub)).assets;
    at("copy", s.rich.id, async () => {
      at("copy", s.rich.id, async () => {
        await deleteRepo(s, s.rich);
        await env.ASSETS.delete(`release-assets/${s.rich.id}/${objectId}`);
      });
    });
    const status = await drive(s.stub, exportId);
    expect(status.state).toBe("published");
    expect(status.repos.find((r) => r.repoId === s.rich.id)).toMatchObject({
      outcome: "excluded",
      reason: "repo_deleted",
    });
    const { entries } = await readArchive(status.prefix as string);
    expect(entries.map((e) => e.sourceRepoId)).toEqual([s.plain.id]);
    expect(await keysUnder(`${status.prefix}repos/${s.rich.id}/`)).toEqual([]);
  });

  it("counts its D1 by binding, and each call to a repository object, against its invocation's calls", async () => {
    const s = await seed();
    const exportId = await start(s.stub, s.owner);
    const seen: { counting: string | undefined; internal: number }[] = [];
    let lookup: { tally: object; d1: number; internal: number } | undefined;
    const lookups: { d1: number; internal: number }[] = [];
    orgExportHooks.beforeEffect = async (effect, repo) => {
      const tally = currentInvocation()?.tally;
      if (lookup && tally === lookup.tally && lookups.length === 0)
        lookups.push({ d1: tally.d1 - lookup.d1, internal: tally.internal - lookup.internal });
      if (effect === "principals" && tally && !lookup)
        lookup = { tally, d1: tally.d1, internal: tally.internal };
      if (effect !== "capture" || repo !== s.plain.id || seen.length === 2) return;
      const invocation = currentInvocation();
      seen.push({ counting: invocation?.d1Counting, internal: invocation?.tally.internal ?? 0 });
    };
    expect((await drive(s.stub, exportId)).state).toBe("published");
    expect(seen.map((x) => x.counting)).toEqual(["binding", "binding"]);
    // Between two pages: the one page's call to the repository object.
    expect((seen[1]?.internal ?? 0) - (seen[0]?.internal ?? 0)).toBe(1);
    // The principal lookup's one directory query, counted by the binding as a statement and a call.
    expect(lookups).toEqual([{ d1: 1, internal: 1 }]);
  });

  it("pages its principal catalog a lookup a slice, staging no page twice after a lost claim", async () => {
    const s = await seed();
    const exportId = await start(s.stub, s.owner);
    const counts = await withPolicy("lookupBatch", 1, () =>
      runInDurableObject(s.stub, async (i: OrgDO, state) => {
        const staged: number[] = [];
        orgExportHooks.beforeEffect = async (effect) => {
          if (effect !== "principals") return;
          staged.push(stagedPrincipals(state, exportId));
          // The job is queued afresh: the slice paused at the second page no longer holds its claim.
          if (staged.length === 2) i.jobs.restart("org_export", exportId);
        };
        await driveIn(i, exportId);
        return staged;
      }),
    );
    const status = await statusOf(s.stub, exportId);
    expect(status.state).toBe("published");
    const { manifest } = await readArchive(status.prefix as string);
    const n = manifest.principals.count;
    expect(n).toBeGreaterThan(1);
    expect(counts).toEqual([0, 1, ...Array.from({ length: n - 1 }, (_, k) => k + 1)]);
  });

  it("deletes a failed export's objects a batch a slice", async () => {
    const s = await seed();
    const exportId = await start(s.stub, s.owner);
    const [objectId] = (await objectIds(s.rich.stub)).assets;
    const prefix = `org-exports/${s.org.id}/${exportId}/`;
    let copies = 0;
    let purges = 0;
    orgExportHooks.beforeEffect = async (effect, repo) => {
      if (effect === "purge") purges++;
      // The bundle's copy; the asset's comes next, its source gone.
      if (effect === "copy" && repo === s.rich.id && ++copies === 2) {
        await env.ASSETS.delete(`release-assets/${s.rich.id}/${objectId}`);
        for (const stray of ["stray-1", "stray-2"])
          await env.ASSETS.put(`${prefix}${stray}`, "left by no recorded put");
      }
    };
    const status = await withPolicy("deleteBatch", 1, () => drive(s.stub, exportId));
    expect(status.state).toBe("failed");
    // The bundle's object and two keys no put recorded: every key under the prefix, one a page.
    expect(purges).toBeGreaterThanOrEqual(3);
    expect(await keysUnder(prefix)).toEqual([]);
  });

  it("cleans up an exhausted export a batch a slice in a job of its own, releasing its holds", async () => {
    const s = await seed();
    const exportId = await start(s.stub, s.owner);
    await exhaustAt(s.stub, exportId, "release", s.rich.id);
    const prefix = `org-exports/${s.org.id}/${exportId}/`;
    const written = (await keysUnder(prefix)).length;
    expect(written).toBeGreaterThan(1);
    const left: number[] = [];
    orgExportHooks.beforeEffect = async (effect) => {
      if (effect === "purge") left.push((await keysUnder(prefix)).length);
    };
    const status = await withPolicy("deleteBatch", 1, () => drive(s.stub, exportId));
    // One key a purge, down to none.
    expect(left).toEqual(Array.from({ length: written }, (_, k) => written - k));
    expect(status).toMatchObject({ state: "failed", error: "the export stopped too many times" });
    expect(await keysUnder(`org-exports/${s.org.id}/${exportId}/`)).toEqual([]);
    for (const repo of [s.rich, s.plain])
      expect(await marker(repo.id)).toEqual({ export_id: null });
    const hold = await runInDurableObject(s.rich.stub, (i) =>
      i.exportHolds.get(`${exportId}.${s.rich.id}.1`),
    );
    expect(hold?.releasedAt).toEqual(expect.any(Number));
    // The exhausted job ended at once, failed; its cleanup ran as a job that completed.
    const jobs = await runInDurableObject(s.stub, (_, state) =>
      state.storage.sql
        .exec<{ job_id: string; kind: string; state: string; last_error: string | null }>(
          "SELECT job_id, kind, state, last_error FROM jobs WHERE job_id IN (?, ?) ORDER BY kind",
          exportId,
          `${exportId}.cleanup`,
        )
        .toArray(),
    );
    expect(jobs).toEqual([
      expect.objectContaining({ job_id: exportId, kind: "org_export", state: "failed" }),
      expect.objectContaining({
        job_id: `${exportId}.cleanup`,
        kind: "org_export_cleanup",
        state: "done",
      }),
    ]);
    expect(jobs[0]?.last_error).not.toContain("cleanup continues");
  });

  it("retries cleanup on its own schedule after an ordinary refusal", async () => {
    const s = await seed();
    const exportId = await start(s.stub, s.owner);
    const attempts: number[] = [];
    at("copy", s.rich.id, async () => {
      orgExportHooks.beforeEffect = async (effect) => {
        if (effect !== "purge") return;
        attempts.push(Date.now());
        if (attempts.length < 4) throw new Error("listing unavailable");
      };
      throw new ObjectTooLargeError("copy refused");
    });
    const status = await drive(s.stub, exportId);
    expect(status).toMatchObject({ state: "failed", phase: "finished", error: "copy refused" });
    expect(attempts.slice(1, 4).map((t, n) => t - (attempts[n] as number))).toEqual(
      Array(3).fill(ORG_EXPORT_POLICY.retryMs),
    );
    expect(await keysUnder(`org-exports/${s.org.id}/${exportId}/`)).toEqual([]);
  });

  it("releases a planned lease when the job loses its claim before saving it", async () => {
    const s = await seed();
    const exportId = await start(s.stub, s.owner);
    let lost = false;
    await runInDurableObject(s.stub, async (i: OrgDO) => {
      const checkpoint = i.jobs.checkpoint.bind(i.jobs);
      at("plan", s.plain.id, async () => {
        vi.spyOn(i.jobs, "checkpoint").mockImplementationOnce((job, cursor) => {
          lost = decoder.decode(cursor) === "repo:sealing";
          i.jobs.restart("org_export", exportId);
          return checkpoint(job, cursor);
        });
      });
      try {
        await driveIn(i, exportId);
      } finally {
        vi.mocked(i.jobs.checkpoint).mockRestore?.();
      }
    });
    expect(lost).toBe(true);
    expect((await statusOf(s.stub, exportId)).state).toBe("published");
    const leases = await runInDurableObject(s.plain.stub, (_, state) =>
      state.storage.sql
        .exec(
          "SELECT lease_id FROM leases WHERE holder = ?",
          `fetch:export:${exportId}.${s.plain.id}.1`,
        )
        .toArray(),
    );
    expect(leases).toEqual([]);
  });

  it.each(["empty", "stored"])(
    "refuses the %s bundle if its fence ends during planning",
    async (kind) => {
      const s = await seed();
      const repo = kind === "empty" ? await orgRepo(s.owner, s.org.login) : s.plain;
      const exportId = uniqueId("plan");
      const fenceMs = 60_000;
      const held = await beginRepoExport(env, repo.id, {
        ownerId: s.org.id,
        exportId,
        fenceMs,
        assetHoldMs: 120_000,
      });
      expect(held.ok).toBe(true);
      const result = await runInDurableObject(repo.stub, async (i: RepoDO, state) => {
        const bucket = i.git.bucket;
        const get = bucket.get.bind(bucket);
        const expire = () => vi.setSystemTime(Date.now() + fenceMs + 1);
        const pause =
          kind === "empty"
            ? vi.spyOn(i.git.commitGraph, "read").mockImplementationOnce(async () => {
                expire();
                return [];
              })
            : vi.spyOn(bucket, "get").mockImplementation((async (
                key: string,
                options?: R2GetOptions,
              ) => {
                const object = await get(key, options);
                const range = options?.range;
                if (range && "length" in range && range.length === PACK_HEADER_BYTES) expire();
                return object;
              }) as typeof bucket.get);
        try {
          const answer = await i.planExportBundle({
            exportId,
            mustHave: [],
            historical: [],
            currentHeads: [],
          });
          const leases = state.storage.sql
            .exec("SELECT lease_id FROM leases WHERE holder = ?", `fetch:export:${exportId}`)
            .toArray();
          return { answer, leases, hold: i.exportHolds.get(exportId)?.state };
        } finally {
          pause.mockRestore();
        }
      });
      expect(result).toEqual({
        answer: { ok: false, code: "not_fenced" },
        leases: [],
        hold: "lapsed",
      });
    },
  );

  it.each([
    ["repos", MAX_EXPORT_REPOS],
    ["principals", MAX_EXPORT_PRINCIPALS],
  ] as const)(
    "refuses an oversized %s catalog before writing either catalog",
    async (file, limit) => {
      const s = await seed();
      const exportId = await start(s.stub, s.owner);
      const writes = await runInDurableObject(s.stub, async (i: OrgDO, state) => {
        const sql = state.storage.sql;
        const exec = sql.exec.bind(sql);
        const staged = vi.spyOn(sql, "exec").mockImplementation(((
          query: string,
          ...args: unknown[]
        ) => {
          if (query.startsWith("SELECT sum(lines)") && args[1] === "" && args[2] === file)
            exec(
              "UPDATE export_chunks SET lines = ? WHERE export_id = ? AND repo_id = '' AND file = ?",
              limit + 1,
              exportId,
              file,
            );
          return exec(query, ...args);
        }) as SqlStorage["exec"]);
        const put = vi.spyOn(env.ASSETS, "put");
        try {
          await driveIn(i, exportId);
          return put.mock.calls.map(([key]) => key);
        } finally {
          put.mockRestore();
          staged.mockRestore();
        }
      });
      const status = await statusOf(s.stub, exportId);
      expect(status.state).toBe("failed");
      expect(writes.some((key) => /\/(repos|principals)\.jsonl$/.test(key))).toBe(false);
      expect(status.error).toContain(`${file}.jsonl exceeds the limit of ${limit}`);
    },
  );

  it("keeps an exhausted export's cleanup going through more failures than a job's attempts", async () => {
    const s = await seed();
    const exportId = await start(s.stub, s.owner);
    await exhaustAt(s.stub, exportId, "release", s.rich.id);
    let failures = 0;
    orgExportHooks.beforeEffect = async (effect) => {
      if (effect === "purge" && failures < 12) {
        failures++;
        throw new Error("the bucket is unreachable");
      }
    };
    const status = await drive(s.stub, exportId);
    expect(failures).toBe(12);
    expect(status.state).toBe("failed");
    expect(await keysUnder(`org-exports/${s.org.id}/${exportId}/`)).toEqual([]);
  });

  it("deletes nothing from an exhausted export's cleanup that lost its claim", async () => {
    const s = await seed();
    const exportId = await start(s.stub, s.owner);
    await exhaustAt(s.stub, exportId, "release", s.rich.id);
    const prefix = `org-exports/${s.org.id}/${exportId}/`;
    const seen = await runInDurableObject(s.stub, async (i: OrgDO) => {
      let lost: string[] | undefined;
      let next: string[] | undefined;
      orgExportHooks.beforeEffect = async (effect) => {
        if (effect !== "purge") return;
        // The job is queued afresh: the cleanup paused here no longer holds its claim.
        i.jobs.restart("org_export_cleanup", `${exportId}.cleanup`);
        lost = await keysUnder(prefix);
        orgExportHooks.beforeEffect = async () => {
          delete orgExportHooks.beforeEffect;
          next = await keysUnder(prefix);
        };
      };
      await i.alarm();
      return { lost, next };
    });
    expect(seen.lost?.length).toBeGreaterThan(0);
    expect(seen.next).toEqual(seen.lost);
  });

  it("stages a large ref set's header and missing objects in bounded rows, kept out of its state", async () => {
    const s = await seed();
    const names = Array.from(
      { length: 300 },
      (_, k) => `refs/heads/many-${String(k).padStart(4, "0")}`,
    );
    await inRepo(s.rich.stub, ({ git }) => {
      const result = git.refStore.commitSync({
        addPacks: [],
        removePacks: [],
        refUpdates: names.map((name) => ({ name, oldOid: null, newOid: oidFromHex(fx.c1) })),
        expectedVersion: git.refStore.state().version,
      });
      if (!result.ok) throw new Error(JSON.stringify(result));
    });
    const missing = await nameMissingObjects(s.rich, 100);
    const exportId = await start(s.stub, s.owner);
    const bound = 4096;
    const seen = await withPolicy("chunkBytes", bound, () =>
      runInDurableObject(s.stub, async (i: OrgDO, state) => {
        const sizes = { state: 0, chunk: 0, missingChunks: 0 };
        orgExportHooks.beforeEffect = async () => {
          const [row] = state.storage.sql
            .exec<{ state: number | null; chunk: number | null; missing: number }>(
              `SELECT (SELECT max(length(state)) FROM export_repos WHERE export_id = ?1) AS state,
                 (SELECT max(length(text)) FROM export_chunks WHERE export_id = ?1) AS chunk,
                 (SELECT count(*) FROM export_chunks
                   WHERE export_id = ?1 AND file = 'missingObjects') AS missing`,
              exportId,
            )
            .toArray();
          sizes.state = Math.max(sizes.state, row?.state ?? 0);
          sizes.chunk = Math.max(sizes.chunk, row?.chunk ?? 0);
          sizes.missingChunks = Math.max(sizes.missingChunks, row?.missing ?? 0);
        };
        await driveIn(i, exportId);
        const left = state.storage.sql
          .exec<{ n: number }>(
            `SELECT (SELECT count(*) FROM export_chunks WHERE export_id = ?1)
               + (SELECT count(*) FROM export_repos WHERE export_id = ?1 AND state IS NOT NULL) AS n`,
            exportId,
          )
          .one().n;
        return { ...sizes, left };
      }),
    );
    // The header alone is past the bound many times over.
    expect(names.length * 60).toBeGreaterThan(4 * bound);
    expect(seen.state).toBeLessThan(bound);
    expect(seen.chunk).toBeLessThanOrEqual(bound);
    // The missing objects' lines are past the bound too: staged in more than one chunk.
    expect(missing.length * 60).toBeGreaterThan(bound);
    expect(seen.missingChunks).toBeGreaterThan(1);
    expect(seen.left).toBe(0);
    const status = await statusOf(s.stub, exportId);
    expect(status.state).toBe("published");
    const { entries } = await readArchive(status.prefix as string);
    const rich = entries.find((e) => e.sourceRepoId === s.rich.id) as ExportRepoEntry;
    expect(rich.measures.headerEntries).toBeGreaterThan(names.length);
    expect(rich.git.missingObjects.count).toBe(missing.length);
  });

  it("renews a bundle's read lease while it streams, and begins again once the lease lapsed", async () => {
    const s = await seed();
    const exportId = await start(s.stub, s.owner);
    await runInDurableObject(s.stub, async (i: OrgDO, state) => {
      at("copy", s.rich.id, async () => {
        const row = state.storage.sql
          .exec<{ state: string }>(
            "SELECT state FROM export_repos WHERE export_id = ? AND repo_id = ?",
            exportId,
            s.rich.id,
          )
          .one();
        const leaseId = JSON.parse(row.state).bundle.pack.leaseId as string;
        // The stream outlives a renewal's interval; the lease is gone by its renewal.
        await env.REPO.getByName(s.rich.id).releaseFetchLease(leaseId);
        vi.setSystemTime(Date.now() + FETCH_LEASE_TTL_MS / 2);
      });
      await driveIn(i, exportId);
    });
    const status = await statusOf(s.stub, exportId);
    expect(status.state).toBe("published");
    expect(status.repos.find((r) => r.repoId === s.rich.id)).toMatchObject({
      outcome: "kept",
      reason: "lease_lapsed",
    });
    await readArchive(status.prefix as string);
  });

  it("renews no read lease from a refusal's recheck whose slice lost its claim", async () => {
    const s = await seed();
    const exportId = await start(s.stub, s.owner);
    at("copy", s.rich.id, async () => {
      throw new ObjectTooLargeError("the bundle is past the single-part put");
    });
    const seen = await runInDurableObject(s.stub, async (i: OrgDO, state) => {
      const getByName = env.REPO.getByName.bind(env.REPO);
      let restarted = false;
      let staleRenewals = 0;
      const repos = vi.spyOn(env.REPO, "getByName").mockImplementation(((name: string) => {
        const stub = getByName(name);
        return new Proxy(stub, {
          get(target, property) {
            if (property === "renewFetchLease")
              return (leaseId: string) => {
                if (restarted) staleRenewals++;
                return target.renewFetchLease(leaseId);
              };
            const copying = () =>
              state.storage.sql
                .exec<{ phase: string }>(
                  "SELECT phase FROM export_repos WHERE export_id = ? AND repo_id = ?",
                  exportId,
                  name,
                )
                .one().phase === "copying";
            if (property === "exportHold" && !restarted && copying())
              return async (input: { exportId: string }) => {
                const hold = await target.exportHold(input);
                restarted = true;
                i.jobs.restart("org_export", exportId);
                // Its successor waits, so any renewal that follows is the old slice's.
                state.storage.sql.exec(
                  "UPDATE jobs SET next_run_at = ? WHERE job_id = ?",
                  Date.now() + 3_600_000,
                  exportId,
                );
                return hold;
              };
            return Reflect.get(target, property);
          },
        });
      }) as typeof env.REPO.getByName);
      try {
        for (let n = 0; n < 30 && !restarted; n++) {
          await i.alarm();
          const next = i.jobs.nextAt();
          if (next !== null && next > Date.now()) vi.setSystemTime(next);
        }
      } finally {
        repos.mockRestore();
      }
      return { restarted, staleRenewals };
    });
    expect(seen).toEqual({ restarted: true, staleRenewals: 0 });
    const status = await drive(s.stub, exportId);
    expect(status.state).toBe("published");
    await readArchive(status.prefix as string);
  });

  it("is refused before copying an object past R2's single-part put", async () => {
    const s = await seed();
    const exportId = await start(s.stub, s.owner);
    const was = EXPORT_PUT_LIMITS.singlePartBytes;
    EXPORT_PUT_LIMITS.singlePartBytes = 16;
    let copies = 0;
    orgExportHooks.beforeEffect = async (effect) => {
      if (effect === "copy") copies++;
    };
    try {
      const status = await drive(s.stub, exportId);
      expect(status.state).toBe("failed");
      expect(status.error).toContain("single-part put");
    } finally {
      EXPORT_PUT_LIMITS.singlePartBytes = was;
    }
    expect(copies).toBe(1);
    expect(await keysUnder(`org-exports/${s.org.id}/${exportId}/`)).toEqual([]);
  });

  it("is refused when overlapping all-reachable packs make it regenerate past its memory bound", async () => {
    const s = await seed();
    const packs = await inRepo(s.plain.stub, async ({ git }) => {
      // A second copy of each live pack: every object is in two packs, so none is sent as it is.
      const copies: string[] = [];
      for (const pack of git.registry.liveForFetch()) {
        const object = await git.bucket.get(packObjectKey(git.networkId(), pack.packId, "pack"));
        if (!object) throw new Error("a live pack is gone");
        copies.push(hexOf(new Uint8Array(await object.arrayBuffer())));
      }
      await storeFixture(git, {
        packs: copies,
        commits: [],
        refs: [],
      } as unknown as FetchFixtureRepo);
      git.context.storage.sql.exec("UPDATE packs SET all_reachable = 1 WHERE state = 'live'");
      return git.registry.liveForFetch().length;
    });
    expect(packs).toBeGreaterThan(1);
    await runInDurableObject(s.plain.stub, (i) => {
      i.exportBundlePolicy = { fallbackMemoryBytes: 1 };
    });
    const exportId = await start(s.stub, s.owner);
    const status = await drive(s.stub, exportId);
    expect(status.state).toBe("failed");
    expect(status.error).toContain("bytes to build");
  });

  it("answers a start only once its alarm is armed, and refuses it when arming fails", async () => {
    const s = await seed();
    const failed = await runInDurableObject(s.stub, async (i: OrgDO, state) => {
      await state.storage.deleteAlarm();
      const setAlarm = state.storage.setAlarm;
      state.storage.setAlarm = () => Promise.reject(new Error("arming failed"));
      try {
        await i.startExport({ deploymentId: "test-deployment", requestedBy: s.owner.principalId });
        return null;
      } catch (error) {
        return (error as Error).message;
      } finally {
        state.storage.setAlarm = setAlarm;
      }
    });
    expect(failed).toBe("arming failed");
  });

  it("runs no slice whose claim's alarm could not be armed, and fails the alarm so it runs again", async () => {
    const s = await seed();
    const exportId = await start(s.stub, s.owner);
    const seen = await runInDurableObject(s.stub, async (i: OrgDO, state) => {
      await state.storage.deleteAlarm();
      const setAlarm = state.storage.setAlarm;
      let effects = 0;
      orgExportHooks.beforeEffect = async () => {
        effects++;
      };
      state.storage.setAlarm = () => Promise.reject(new Error("arming failed"));
      let thrown: string | null = null;
      try {
        await i.alarm();
      } catch (error) {
        thrown = (error as Error).message;
      } finally {
        state.storage.setAlarm = setAlarm;
        delete orgExportHooks.beforeEffect;
      }
      return { thrown, effects, phase: i.exportStatus(exportId)?.phase };
    });
    expect(seen).toEqual({ thrown: "arming failed", effects: 0, phase: "listing" });
    const status = await drive(s.stub, exportId);
    expect(status.state).toBe("published");
  });

  it("is refused when a pull request's current head is not a commit", async () => {
    const s = await seed();
    await runInDurableObject(s.rich.stub, (_, state) => {
      state.storage.sql.exec(
        "UPDATE pull_requests SET head_sha = ? WHERE number = ?",
        fx.tag,
        s.forked,
      );
      state.storage.sql.exec(
        "INSERT OR IGNORE INTO pull_heads (pr_number, sha) VALUES (?, ?)",
        s.forked,
        fx.tag,
      );
    });
    const exportId = await start(s.stub, s.owner);
    const status = await drive(s.stub, exportId);
    expect(status.state).toBe("failed");
    expect(status.error).toContain("not a commit");
    expect(await keysUnder(`org-exports/${s.org.id}/${exportId}/`)).toEqual([]);
  });

  it("begins again when a planner's refusal finds the fence lapsed", async () => {
    const s = await seed();
    const swapHead = (sha: string) =>
      runInDurableObject(s.rich.stub, (_, state) => {
        const [row] = state.storage.sql
          .exec<{ head_sha: string }>(
            "SELECT head_sha FROM pull_requests WHERE number = ?",
            s.forked,
          )
          .toArray();
        state.storage.sql.exec(
          "UPDATE pull_requests SET head_sha = ? WHERE number = ?",
          sha,
          s.forked,
        );
        state.storage.sql.exec(
          "INSERT OR IGNORE INTO pull_heads (pr_number, sha) VALUES (?, ?)",
          s.forked,
          sha,
        );
        return row?.head_sha as string;
      });
    const head = await swapHead(fx.tag);
    const exportId = await start(s.stub, s.owner);
    let rechecked = false;
    at("recheck", s.rich.id, async () => {
      await releaseRepoExport(env, s.rich.id, `${exportId}.${s.rich.id}.1`);
      rechecked = true;
    });
    for (let n = 0; n < 20 && !rechecked; n++)
      await runInDurableObject(s.stub, (i: OrgDO) => i.alarm());
    expect(rechecked).toBe(true);
    await swapHead(head);
    await runInDurableObject(s.rich.stub, (_, state) => {
      state.storage.sql.exec(
        "DELETE FROM pull_heads WHERE pr_number = ? AND sha = ?",
        s.forked,
        fx.tag,
      );
    });
    const status = await drive(s.stub, exportId);
    expect(status.state).toBe("published");
    expect(status.repos.find((r) => r.repoId === s.rich.id)).toMatchObject({
      outcome: "kept",
      reason: "not_fenced",
    });
    await readArchive(status.prefix as string);
  });

  it("is refused when a regenerated bundle would pass its memory bound", async () => {
    const s = await seed();
    await runInDurableObject(s.rich.stub, (i) => {
      i.exportBundlePolicy = { fallbackMemoryBytes: 1 };
    });
    const exportId = await start(s.stub, s.owner);
    const status = await drive(s.stub, exportId);
    expect(status.state).toBe("failed");
    expect(status.error).toContain("bytes to build");
    expect(await marker(s.rich.id)).toEqual({ export_id: null });
  });

  it("waits for the fence another export holds, then begins under a fresh export id", async () => {
    const s = await seed();
    const held = await beginRepoExport(env, s.plain.id, {
      ownerId: s.org.id,
      exportId: uniqueId("other"),
      fenceMs: 10 * 60_000,
      assetHoldMs: 60_000,
    });
    expect(held.ok).toBe(true);
    const exportId = await start(s.stub, s.owner);
    const status = await drive(s.stub, exportId);
    expect(status.state).toBe("published");
    const attempt = await runInDurableObject(
      s.stub,
      (_, state) =>
        state.storage.sql
          .exec<{ attempt: number }>(
            "SELECT attempt FROM export_repos WHERE export_id = ? AND repo_id = ?",
            exportId,
            s.plain.id,
          )
          .one().attempt,
    );
    expect(attempt).toBe(2);
    await readArchive(status.prefix as string);
  });

  it("retries past an abandoned mixed settings registration before exhausting its attempts", async () => {
    const s = await seed();
    const exportId = await start(s.stub, s.owner);
    at("begin", s.plain.id, async () => {
      await env.DIRECTORY.prepare(
        "INSERT INTO repo_settings_writes (repo_id, expires_at, token) VALUES (?, ?, ?)",
      )
        .bind(s.plain.id, Date.now() + 60_000, uniqueId("write"))
        .run();
    });
    const status = await withPolicy("maxRepoAttempts", 1, () => drive(s.stub, exportId));
    expect(status.state).toBe("published");
    const counts = await runInDurableObject(s.stub, (_, state) =>
      state.storage.sql
        .exec(
          "SELECT attempt, settings_waits FROM export_repos WHERE export_id = ? AND repo_id = ?",
          exportId,
          s.plain.id,
        )
        .one(),
    );
    expect(counts).toEqual({ attempt: 1, settings_waits: 1 });
    expect(status.repos.find((r) => r.repoId === s.plain.id)).toMatchObject({
      outcome: "kept",
      reason: "repo_not_ready",
    });
    const { entries } = await readArchive(status.prefix as string);
    expect(entries.map((e) => e.sourceRepoId)).toContain(s.plain.id);
  });

  it("bounds the wait for a repository with a new settings registration at every begin", async () => {
    const s = await seed();
    const exportId = await start(s.stub, s.owner);
    let begins = 0;
    orgExportHooks.beforeEffect = async (effect, repo) => {
      if (effect !== "begin" || repo !== s.plain.id) return;
      begins++;
      await env.DIRECTORY.prepare(
        "INSERT INTO repo_settings_writes (repo_id, expires_at, token) VALUES (?, ?, ?)",
      )
        .bind(repo, Date.now() + 60_000, uniqueId("write"))
        .run();
    };
    const status = await drive(s.stub, exportId);
    expect(status.state).toBe("failed");
    expect(status.error).toContain("settings");
    expect(begins).toBe(ORG_EXPORT_POLICY.maxSettingsWaits + 1);
    expect(await marker(s.plain.id)).toEqual({ export_id: null });
  });

  it("leaves a stopped begin's marker for the next claim to cancel before retrying", async () => {
    const s = await seed();
    const exportId = await start(s.stub, s.owner);
    const after = await runInDurableObject(s.stub, async (i: OrgDO, state) => {
      let next: { repo: string; row: unknown; hold: unknown; marker: unknown } | undefined;
      exportHooks.afterMark = async () => {
        delete exportHooks.afterMark;
        // The job is queued afresh while the begin is under way.
        i.jobs.restart("org_export", exportId);
        orgExportHooks.beforeEffect = async (effect, repo) => {
          delete orgExportHooks.beforeEffect;
          if (effect !== "release" || !repo) throw new Error(`unexpected effect: ${effect}`);
          next = {
            repo,
            hold: await env.REPO.getByName(repo).exportHold({
              exportId: `${exportId}.${repo}.1`,
            }),
            marker: await marker(repo),
            row: state.storage.sql
              .exec(
                "SELECT phase, attempt, state FROM export_repos WHERE export_id = ? AND repo_id = ?",
                exportId,
                repo,
              )
              .one(),
          };
        };
      };
      await i.alarm();
      return next;
    });
    if (!after) throw new Error("no run reached an effect after the claim was lost");
    const attempt = `${exportId}.${after.repo}.1`;
    expect(after.row).toMatchObject({ phase: "unwinding", attempt: 1 });
    expect(after.hold).toBeNull();
    expect(after.marker).toEqual({ export_id: attempt });
    expect(JSON.parse((after.row as { state: string }).state).unwind.reason).toBe(
      "begin_interrupted",
    );
    const status = await drive(s.stub, exportId);
    expect(status.state).toBe("published");
    expect(await env.REPO.getByName(after.repo).exportHold({ exportId: attempt })).toMatchObject({
      state: "cancelled",
    });
    expect(await marker(after.repo)).toEqual({ export_id: null });
    await readArchive(status.prefix as string);
  });

  it("begins again when the fence lapsed before the bundle was planned", async () => {
    const s = await seed();
    const exportId = await start(s.stub, s.owner);
    at("plan", s.plain.id, async () => {
      await releaseRepoExport(env, s.plain.id, `${exportId}.${s.plain.id}.1`);
    });
    const status = await drive(s.stub, exportId);
    expect(status.state).toBe("published");
    expect(status.repos.find((r) => r.repoId === s.plain.id)).toMatchObject({
      outcome: "kept",
      reason: "not_fenced",
    });
    await readArchive(status.prefix as string);
  });

  const stalePut = async (key: string) => {
    const copied = await text(key);
    const stale = copied.slice();
    stale[stale.length - 1] = (stale.at(-1) ?? 0) ^ 0xff;
    await env.ASSETS.put(key, stale, { customMetadata: { attempt: "stale", token: "stale" } });
  };

  for (const verifyBatch of [ORG_EXPORT_POLICY.verifyBatch, 3])
    it(`refuses to publish a bundle a stale put overwrote after its release, checking ${verifyBatch} objects a slice`, async () => {
      const s = await seed();
      const exportId = await start(s.stub, s.owner);
      const prefix = `org-exports/${s.org.id}/${exportId}/`;
      let staled = false;
      let manifests = 0;
      orgExportHooks.beforeEffect = async (effect) => {
        if (await env.ASSETS.head(`${prefix}manifest.json`)) manifests++;
        if (effect !== "cutoff" || staled) return;
        staled = true;
        await stalePut(`${prefix}${exportPaths.bundle(s.rich.id)}`);
      };
      const status = await withPolicy("verifyBatch", verifyBatch, () => drive(s.stub, exportId));
      expect(staled).toBe(true);
      expect(manifests).toBe(0);
      expect(status.state).toBe("failed");
      expect(status.error).toContain("overwritten");
      expect(await keysUnder(prefix)).toEqual([]);
    });

  it("publishes every object checked a few a slice", async () => {
    const s = await seed();
    const exportId = await start(s.stub, s.owner);
    const status = await withPolicy("verifyBatch", 3, () => drive(s.stub, exportId));
    expect(status.state).toBe("published");
    await readArchive(status.prefix as string);
  });

  it("drops one repository's staging rows without scanning other repositories", async () => {
    const stub = env.ORG.getByName(uniqueId("org"));
    const reads = await runInDurableObject(stub, (_, state) => {
      const sql = state.storage.sql;
      const id = uniqueId("export");
      for (let n = 0; n < 200; n++) {
        sql.exec(
          "INSERT INTO export_objects (export_id, object_key, repo_id) VALUES (?, ?, ?)",
          id,
          `key${n}`,
          `repo${n}`,
        );
        sql.exec(
          "INSERT INTO export_actors (export_id, actor_id, repo_id) VALUES (?, ?, ?)",
          id,
          `actor${n}`,
          `repo${n}`,
        );
      }
      return ["export_objects", "export_actors"].map((table) => {
        const cursor = sql.exec(
          `DELETE FROM ${table} WHERE export_id = ? AND repo_id = ? RETURNING 1`,
          id,
          "repo7",
        );
        return { removed: cursor.toArray().length, read: cursor.rowsRead };
      });
    });
    for (const { removed, read } of reads) {
      expect(removed).toBe(1);
      expect(read).toBeLessThanOrEqual(5);
    }
  });

  it("reads a bounded number of object rows for each page of its checks", async () => {
    const s = await seed();
    const exportId = await start(s.stub, s.owner);
    const batch = 3;
    const reads = await withPolicy("verifyBatch", batch, () =>
      runInDurableObject(s.stub, async (i: OrgDO, state) => {
        const cursors: SqlStorageCursor<Record<string, SqlStorageValue>>[] = [];
        const exec = state.storage.sql.exec.bind(state.storage.sql);
        const spy = vi.spyOn(state.storage.sql, "exec").mockImplementation(((
          query: string,
          ...bindings: unknown[]
        ) => {
          const cursor = exec(query, ...bindings);
          if (/FROM export_objects[\s\S]*ORDER BY object_key LIMIT/.test(query))
            cursors.push(cursor);
          return cursor;
        }) as SqlStorage["exec"]);
        try {
          await driveIn(i, exportId);
        } finally {
          spy.mockRestore();
        }
        return { pages: cursors.length, most: Math.max(...cursors.map((c) => c.rowsRead)) };
      }),
    );
    expect((await statusOf(s.stub, exportId)).state).toBe("published");
    expect(reads.pages).toBeGreaterThan(4);
    expect(reads.most).toBeLessThanOrEqual(batch + 1);
  });

  it("reads a bounded number of rows to pick its next repository and its next asset, past what it finished", async () => {
    const s = await seed();
    const exportId = await start(s.stub, s.owner);
    const finished = 300;
    const reads = await runInDurableObject(s.stub, async (i: OrgDO, state) => {
      const exec = state.storage.sql.exec.bind(state.storage.sql);
      for (let n = 0; n < finished; n++)
        exec(
          `INSERT INTO export_repos (export_id, repo_id, phase, outcome, reason)
           VALUES (?, ?, 'excluded', 'excluded', 'repo_deleted')`,
          exportId,
          `rep_${String(n).padStart(26, "0")}`,
        );
      orgExportHooks.beforeEffect = async (effect, repo) => {
        if (repo !== s.rich.id) return;
        // Copied assets ahead of the one left: none of them is read to find it.
        if (effect === "copy")
          for (let n = 1; n <= finished; n++)
            exec(
              `INSERT OR IGNORE INTO export_assets (export_id, repo_id, asset_id, object_key, bytes, sha256)
               VALUES (?, ?, ?, 'copied', 0, 'copied')`,
              exportId,
              s.rich.id,
              1000 + n,
            );
        if (effect === "release")
          exec("DELETE FROM export_assets WHERE export_id = ? AND asset_id > 1000", exportId);
      };
      const picks: Record<string, SqlStorageCursor<Record<string, SqlStorageValue>>[]> = {
        repo: [],
        kept: [],
        asset: [],
        holding: [],
        staged: [],
      };
      const spy = vi.spyOn(state.storage.sql, "exec").mockImplementation(((
        query: string,
        ...bindings: unknown[]
      ) => {
        const cursor = exec(query, ...bindings);
        if (/phase NOT IN \('done', 'excluded'\) ORDER BY run_after/.test(query))
          picks.repo?.push(cursor);
        if (/outcome = 'kept' AND phase = /.test(query)) picks.kept?.push(cursor);
        if (/FROM export_assets\s+WHERE[\s\S]*sha256 IS NULL/.test(query))
          picks.asset?.push(cursor);
        if (/attempt_id IS NOT NULL/.test(query)) picks.holding?.push(cursor);
        if (/state IS NOT NULL/.test(query)) picks.staged?.push(cursor);
        return cursor;
      }) as SqlStorage["exec"]);
      try {
        await driveIn(i, exportId);
      } finally {
        spy.mockRestore();
      }
      return Object.fromEntries(
        Object.entries(picks).map(([k, cursors]) => [
          k,
          { pages: cursors.length, most: Math.max(...cursors.map((c) => c.rowsRead)) },
        ]),
      );
    });
    expect((await statusOf(s.stub, exportId)).state).toBe("published");
    for (const [name, pick] of Object.entries(reads)) {
      // The cleanup's picks run once a slice of its own; the export's, many times.
      expect(pick.pages).toBeGreaterThanOrEqual(name === "holding" || name === "staged" ? 1 : 2);
      // A few seeks and the rows it changes, none of the rows it finished.
      expect(pick.most, name).toBeLessThanOrEqual(20);
    }
  });

  it("copies only an asset again when a stale put overwrote it before its release", async () => {
    const s = await seed();
    const exportId = await start(s.stub, s.owner);
    const key = `org-exports/${s.org.id}/${exportId}/${exportPaths.asset(s.rich.id, 1)}`;
    let copies = 0;
    orgExportHooks.beforeEffect = async (effect, repo) => {
      if (repo !== s.rich.id) return;
      if (effect === "copy") copies++;
      if (effect === "verify" && copies === 2) await stalePut(key);
    };
    const status = await drive(s.stub, exportId);
    expect(status.state).toBe("published");
    expect(status.repos.find((r) => r.repoId === s.rich.id)?.reason ?? null).toBeNull();
    // The bundle's copy and the asset's, then the asset's again.
    expect(copies).toBe(3);
    const { entries } = await readArchive(status.prefix as string);
    const rich = entries.find((e) => e.sourceRepoId === s.rich.id) as ExportRepoEntry;
    expect((await assetsOf(status.prefix as string, rich))[0]?.bytes).toEqual(s.asset);
  });

  it("copies a bundle again when a stale put overwrote it before its release", async () => {
    const s = await seed();
    const exportId = await start(s.stub, s.owner);
    const key = `org-exports/${s.org.id}/${exportId}/${exportPaths.bundle(s.rich.id)}`;
    at("verify", s.rich.id, () => stalePut(key));
    const status = await drive(s.stub, exportId);
    expect(status.state).toBe("published");
    expect(status.repos.find((r) => r.repoId === s.rich.id)?.reason ?? null).toBeNull();
    await readArchive(status.prefix as string);
  });

  it("begins a repository again once stale puts overwrote its copies more times than it copies them", async () => {
    const s = await seed();
    const exportId = await start(s.stub, s.owner);
    const key = `org-exports/${s.org.id}/${exportId}/${exportPaths.bundle(s.rich.id)}`;
    let staled = 0;
    orgExportHooks.beforeEffect = async (effect, repo) => {
      if (effect !== "verify" || repo !== s.rich.id || !(await env.ASSETS.head(key))) return;
      staled++;
      await stalePut(key);
    };
    const status = await withPolicy("maxRepoAttempts", 1, () => drive(s.stub, exportId));
    expect(staled).toBe(ORG_EXPORT_POLICY.rewrites + 1);
    expect(status.state).toBe("failed");
    expect(status.repos.find((r) => r.repoId === s.rich.id)?.reason).toBe("copies_overwritten");
  });

  it("writes a repository's file again when a stale put overwrote it during assembly", async () => {
    const s = await seed();
    const exportId = await start(s.stub, s.owner);
    const key = `org-exports/${s.org.id}/${exportId}/${exportPaths.entities(s.rich.id, "pulls")}`;
    let staled = false;
    orgExportHooks.beforeEffect = async (effect, repo) => {
      if (staled || effect !== "verify" || repo !== s.rich.id) return;
      if (!(await env.ASSETS.head(key))) return;
      staled = true;
      await env.ASSETS.put(key, "{}\n", { customMetadata: { attempt: "stale", token: "stale" } });
    };
    const status = await drive(s.stub, exportId);
    expect(staled).toBe(true);
    expect(status.state).toBe("published");
    await readArchive(status.prefix as string);
  });

  it("writes principals.jsonl again when a stale put overwrote it before the manifest", async () => {
    const s = await seed();
    const exportId = await start(s.stub, s.owner);
    const key = `org-exports/${s.org.id}/${exportId}/${exportPaths.principals}`;
    let publishing = false;
    orgExportHooks.beforeEffect = async (effect, repo) => {
      if (effect === "write" && repo === null) publishing = true;
      if (effect !== "verify" || !publishing) return;
      delete orgExportHooks.beforeEffect;
      await env.ASSETS.put(key, "{}\n", { customMetadata: { attempt: "stale", token: "stale" } });
    };
    const status = await drive(s.stub, exportId);
    expect(status.state).toBe("published");
    await readArchive(status.prefix as string);
  });

  it("fails rather than publish a file stale puts keep overwriting", async () => {
    const s = await seed();
    const exportId = await start(s.stub, s.owner);
    const prefix = `org-exports/${s.org.id}/${exportId}/`;
    let publishing = false;
    let manifests = 0;
    orgExportHooks.beforeEffect = async (effect, repo) => {
      if (await env.ASSETS.head(`${prefix}manifest.json`)) manifests++;
      if (effect === "write" && repo === null) publishing = true;
      if (effect !== "verify" || !publishing) return;
      await env.ASSETS.put(`${prefix}${exportPaths.principals}`, "{}\n", {
        customMetadata: { attempt: "stale", token: "stale" },
      });
    };
    const status = await drive(s.stub, exportId);
    expect(manifests).toBe(0);
    expect(status.state).toBe("failed");
    expect(status.error).toContain("overwritten");
  });

  it("fails once a repository's attempts are spent", async () => {
    const s = await seed();
    const attempts = ORG_EXPORT_POLICY.maxRepoAttempts;
    ORG_EXPORT_POLICY.maxRepoAttempts = 1;
    try {
      await beginRepoExport(env, s.plain.id, {
        ownerId: s.org.id,
        exportId: uniqueId("other"),
        fenceMs: 60_000,
        assetHoldMs: 60_000,
      });
      const exportId = await start(s.stub, s.owner);
      const status = await drive(s.stub, exportId);
      expect(status.state).toBe("failed");
      expect(status.error).toContain("could not be exported");
    } finally {
      ORG_EXPORT_POLICY.maxRepoAttempts = attempts;
    }
  });

  it("is refused for a repository past the validation keys one step may hold", async () => {
    const s = await seed();
    const keys = ORG_EXPORT_POLICY.maxValidationKeys;
    ORG_EXPORT_POLICY.maxValidationKeys = 1;
    try {
      const exportId = await start(s.stub, s.owner);
      const status = await drive(s.stub, exportId);
      expect(status.state).toBe("failed");
      expect(status.error).toContain("too large to validate");
      expect(await keysUnder(`org-exports/${s.org.id}/${exportId}/`)).toEqual([]);
    } finally {
      ORG_EXPORT_POLICY.maxValidationKeys = keys;
    }
  });

  it("is refused for a repository whose missing objects take it past the validation keys", async () => {
    const s = await seed();
    const first = await drive(s.stub, await start(s.stub, s.owner));
    const { entries } = await readArchive(first.prefix as string);
    const keysOf = (id: string) =>
      (entries.find((e) => e.sourceRepoId === id) as ExportRepoEntry).measures.validationKeys;
    const missing = await nameMissingObjects(s.rich, 10);
    // Each named object adds 2 keys as a pull request head and 2 more once found missing: the
    // repository is under the ceiling as captured (its planning's check), past it once planned.
    const ceiling = keysOf(s.rich.id) + 3 * missing.length;
    expect(keysOf(s.plain.id)).toBeLessThanOrEqual(ceiling);
    const exportId = await start(s.stub, s.owner);
    const status = await withPolicy("maxValidationKeys", ceiling, () => drive(s.stub, exportId));
    expect(status.state).toBe("failed");
    expect(status.error).toContain("too large to validate");
    expect(await keysUnder(`org-exports/${s.org.id}/${exportId}/`)).toEqual([]);
  });

  const pastCeilingOncePlanned = async () => {
    const s = await seed();
    const first = await drive(s.stub, await start(s.stub, s.owner));
    const { entries } = await readArchive(first.prefix as string);
    const keys = (entries.find((e) => e.sourceRepoId === s.rich.id) as ExportRepoEntry).measures
      .validationKeys;
    const missing = await nameMissingObjects(s.rich, 10);
    return { s, ceiling: keys + 3 * missing.length };
  };

  it("leaves out a repository past the validation keys once planned that was deleted before its seal", async () => {
    const { s, ceiling } = await pastCeilingOncePlanned();
    const exportId = await start(s.stub, s.owner);
    at("recheck", s.rich.id, () => deleteRepo(s, s.rich));
    const status = await withPolicy("maxValidationKeys", ceiling, () => drive(s.stub, exportId));
    expect(status.state).toBe("published");
    expect(status.repos.find((r) => r.repoId === s.rich.id)).toMatchObject({
      outcome: "excluded",
      reason: "repo_deleted",
    });
    const { entries } = await readArchive(status.prefix as string);
    expect(entries.map((e) => e.sourceRepoId)).toEqual([s.plain.id]);
  });

  it("begins again a repository past the validation keys once planned whose fence lapsed before its seal", async () => {
    const { s, ceiling } = await pastCeilingOncePlanned();
    const exportId = await start(s.stub, s.owner);
    at("recheck", s.rich.id, async () => {
      await releaseRepoExport(env, s.rich.id, `${exportId}.${s.rich.id}.1`);
    });
    const status = await withPolicy("maxValidationKeys", ceiling, () => drive(s.stub, exportId));
    // Its second attempt, its fence held, is refused past the ceiling as the first was.
    expect(status.state).toBe("failed");
    expect(status.error).toContain("too large to validate");
    const holds = await runInDurableObject(s.rich.stub, (i) =>
      [1, 2, 3].map((n) => i.exportHolds.get(`${exportId}.${s.rich.id}.${n}`) !== null),
    );
    expect(holds).toEqual([true, true, false]);
  });

  it("joins several live packs into one bundle pack when they can be sent as they are", async () => {
    const s = await seed();
    await call(s.owner, "POST", `${s.plain.path}/file-commits`, {
      branch: "main",
      message: "two",
      changes: [{ path: "b.txt", content: "two\n" }],
    });
    const packs = await runInDurableObject(s.plain.stub, (_, state) => {
      state.storage.sql.exec("UPDATE packs SET all_reachable = 1 WHERE state = 'live'");
      return state.storage.sql.exec("SELECT count(*) AS n FROM packs WHERE state = 'live'").one().n;
    });
    expect(packs).toBeGreaterThan(1);
    const exportId = await start(s.stub, s.owner);
    const part = await runInDurableObject(s.stub, async (i: OrgDO, state) => {
      let kind: string | undefined;
      at("copy", s.plain.id, async () => {
        const row = state.storage.sql
          .exec<{ state: string }>(
            "SELECT state FROM export_repos WHERE export_id = ? AND repo_id = ?",
            exportId,
            s.plain.id,
          )
          .one();
        kind = JSON.parse(row.state).bundle.pack.part.kind;
      });
      await driveIn(i, exportId);
      return kind;
    });
    expect(part).toBe("stitched");
    const status = await statusOf(s.stub, exportId);
    expect(status.state).toBe("published");
    await readArchive(status.prefix as string);
  });
});

describe("an export object's check", () => {
  const metrics = { count() {} };
  it("refuses an oversized asset before opening its body", async () => {
    const get = vi.spyOn(env.ASSETS, "get");
    try {
      await expect(
        openStoredObject(
          env.ASSETS,
          uniqueId("key"),
          EXPORT_PUT_LIMITS.singlePartBytes + 1,
          metrics,
        ),
      ).rejects.toThrow(ObjectTooLargeError);
      expect(get).not.toHaveBeenCalled();
    } finally {
      get.mockRestore();
    }
  });
  const written = async (bytes: string) => {
    const key = `probe/${uniqueId("check")}`;
    const writer = { attempt: "attempt", token: uniqueId("token") };
    const body = new TextEncoder().encode(bytes);
    const put = await putHashed(
      env.ASSETS,
      key,
      body.length,
      (async function* () {
        yield body;
      })(),
      metrics,
      writer,
    );
    return { key, token: writer.token, bytes: put.bytes, md5: put.md5 };
  };

  it("holds the object its writer recorded", async () => {
    const recorded = await written("one\n");
    expect(recorded.md5).toMatch(/^[0-9a-f]{32}$/);
    expect(await holdsRecorded(env.ASSETS, recorded, metrics)).toBe(true);
  });

  it("does not hold the same bytes another writer's put left", async () => {
    const recorded = await written("one\n");
    await env.ASSETS.put(recorded.key, "one\n", { customMetadata: { token: "stale" } });
    expect(await holdsRecorded(env.ASSETS, recorded, metrics)).toBe(false);
  });

  it("does not hold other bytes of the same length under its token", async () => {
    const recorded = await written("one\n");
    await env.ASSETS.put(recorded.key, "two\n", { customMetadata: { token: recorded.token } });
    expect(await holdsRecorded(env.ASSETS, recorded, metrics)).toBe(false);
  });

  it("does not hold another length under its token, with no MD5 recorded", async () => {
    const recorded = { ...(await written("one\n")), md5: null };
    await env.ASSETS.put(recorded.key, "three\n", { customMetadata: { token: recorded.token } });
    expect(await holdsRecorded(env.ASSETS, recorded, metrics)).toBe(false);
  });

  it("does not hold a key with nothing at it", async () => {
    const recorded = await written("one\n");
    await env.ASSETS.delete(recorded.key);
    expect(await holdsRecorded(env.ASSETS, recorded, metrics)).toBe(false);
  });
});

describe("an export's account", () => {
  it("refuses a start while an export runs, naming it, and arms the running export's alarm again", async () => {
    const s = await seed();
    const exportId = await start(s.stub, s.owner);
    await runInDurableObject(s.stub, (_, state) => state.storage.deleteAlarm());
    const refused = await runInDurableObject(s.stub, (i: OrgDO) =>
      i.startExport({ deploymentId: "test-deployment", requestedBy: s.owner.principalId }),
    );
    expect(refused).toEqual({ ok: false, code: "export_running", exportId });
    expect(await runInDurableObject(s.stub, (i: OrgDO) => i.nextAlarm())).not.toBeNull();
    const exports = await runInDurableObject(
      s.stub,
      (_, state) => state.storage.sql.exec("SELECT count(*) AS n FROM exports").one().n,
    );
    expect(exports).toBe(1);
    expect((await drive(s.stub, exportId)).state).toBe("published");
    const next = await start(s.stub, s.owner);
    expect(next).not.toBe(exportId);
  });

  it("answers its status with its times, its counts, a page of its repositories and, once published, its plans' eligibility", async () => {
    const s = await seed();
    const created = Date.now();
    const exportId = await start(s.stub, s.owner);
    const running = await statusOf(s.stub, exportId);
    expect(running).toMatchObject({
      state: "running",
      createdAt: created,
      requestedBy: s.owner.principalId,
      summary: null,
    });
    const status = await drive(s.stub, exportId);
    expect(status.counts).toEqual({ repos: 2, kept: 2, excluded: 0, pending: 0 });
    expect(status.updatedAt).toBeGreaterThanOrEqual(status.createdAt);
    expect(status.summary?.eligibility.map((p) => p.plan)).toEqual(["free", "paid"]);
    expect(status.summary?.totals.assets).toBe(1);
    const { manifest } = await readArchive(status.prefix as string);
    expect(status.summary?.eligibility).toEqual(manifest.eligibility);
    const ids = [s.rich.id, s.plain.id].sort();
    const pages = await runInDurableObject(s.stub, (i: OrgDO) => [
      i.exportStatus(exportId, { offset: 0, limit: 1 })?.repos.map((r) => r.repoId),
      i.exportStatus(exportId, { offset: 1, limit: 1 })?.repos.map((r) => r.repoId),
      i.exportStatus(exportId, { offset: 2, limit: 1 })?.repos.map((r) => r.repoId),
    ]);
    expect(pages).toEqual([[ids[0]], [ids[1]], []]);
  });

  it("names an archive's object only once it is published, and only at a path the archive names", async () => {
    const s = await seed();
    const exportId = await start(s.stub, s.owner);
    const objectAt = (path: string, id = exportId) =>
      runInDurableObject(s.stub, (i: OrgDO) => i.exportArchiveObject(id, path));
    expect(await objectAt("manifest.json")).toEqual({ ok: false, code: "export_not_published" });
    expect(await objectAt("manifest.json", uniqueId("none"))).toEqual({
      ok: false,
      code: "export_not_found",
    });
    const status = await drive(s.stub, exportId);
    const prefix = status.prefix as string;
    const manifest = await objectAt("manifest.json");
    expect(manifest).toEqual({
      ok: true,
      key: `${prefix}manifest.json`,
      bytes: (await text(`${prefix}manifest.json`)).length,
      sha256: await sha256(await text(`${prefix}manifest.json`)),
    });
    const issues = exportPaths.entities(s.rich.id, "issues");
    expect(await objectAt(issues)).toMatchObject({ ok: true, key: `${prefix}${issues}` });
    for (const path of [
      issues.replace(s.rich.id, `rep_${"0".repeat(26)}`),
      `${issues}.bak`,
      `../${exportId}/manifest.json`,
      "repos",
      "",
    ])
      expect(await objectAt(path), path).toEqual({ ok: false, code: "file_not_found" });
  });

  it("records an unexpected error's failure without its text", async () => {
    const s = await seed();
    const exportId = await start(s.stub, s.owner);
    at("capture", s.rich.id, async () => {
      throw new Error("the slice stops here");
    });
    await runInDurableObject(s.stub, (i: OrgDO) => i.alarm());
    await runInDurableObject(s.stub, (_, state) => {
      state.storage.sql.exec(
        "UPDATE jobs SET state = 'running', attempts = 8, lease_expires_at = 0 WHERE job_id = ?",
        exportId,
      );
    });
    at("capture", s.rich.id, async () => {
      throw new Error(`unreadable org-exports/${s.org.id}/${exportId}/internal`);
    });
    const status = await drive(s.stub, exportId);
    expect(status).toMatchObject({
      state: "failed",
      error: "the export stopped on an unexpected error",
    });
  });
});

describe("an export object's put", () => {
  it("rejects with its source's error, writes nothing and leaves no rejection unobserved", async () => {
    const unobserved: unknown[] = [];
    const listen = (event: Event) => unobserved.push((event as PromiseRejectionEvent).reason);
    globalThis.addEventListener("unhandledrejection", listen);
    try {
      const key = `probe/${uniqueId("put")}`;
      const metrics = { count() {} };
      const answer = await putHashed(
        env.ASSETS,
        key,
        8,
        (async function* () {
          yield new Uint8Array(4);
          throw new Error("the source stopped");
        })(),
        metrics,
        { attempt: "attempt", token: "token" },
      ).then(
        () => "written",
        (error: Error) => error.message,
      );
      expect(answer).toBe("the source stopped");
      // Its read is I/O: a rejection nothing observed is reported by the time it answers.
      expect(await env.ASSETS.head(key)).toBeNull();
      expect(unobserved).toEqual([]);
    } finally {
      globalThis.removeEventListener("unhandledrejection", listen);
    }
  });
});
