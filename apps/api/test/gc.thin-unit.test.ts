// A thin pack's deltas name bases that only its completion pack (or an
// older pack) holds. Collection keeps the two together: when the bases
// become unreachable while the thin pack's objects stay reachable, every
// reachable object still reads after the collection.
import { env } from "cloudflare:workers";
import { createClockBlockCache, createWorkersZlib } from "@fyrden/adapters-cloudflare";
import { type PackRow, packObjectKey, type RepoGitStorage } from "@fyrden/adapters-cloudflare/git";
import { createLogger } from "@fyrden/adapters-cloudflare/obs";
import {
  createSha1Hasher,
  hashObject,
  ObjectReader,
  oidFromHex,
  oidToHex,
  type PackId,
  PackIdx,
} from "@fyrden/git-core";
import { uniqueId } from "@fyrden/testing";
import { describe, expect, inject, it } from "vitest";
import type { RepoDO } from "../src/do/RepoDO.js";
import { openRequestBlockCache } from "../src/git/cache/pack-blocks.js";
import { openLiveReader } from "../src/git/live-reader.js";
import type { GcCursor } from "../src/git/maintenance/gc-job.js";
import { decodeJson, encodeJson } from "../src/git/maintenance/storage.js";
import { packCapCompactionHandler } from "../src/git/maintenance/tail-merge-job.js";
import { PACK_CAP_DEFAULTS } from "../src/git/maintenance/tail-merge-plan.js";
import { liveView } from "../src/git/pack-view.js";
import { api, json, user } from "./helpers/api.js";
import { DAY, moveRef, objectsIn, objectsOf } from "./helpers/gc.js";
import { createRepo } from "./helpers/git-http.js";
import { advance, now, packStates, runJob, setPolicy } from "./helpers/maintenance.js";
import { fork } from "./helpers/network.js";
import { principalWithToken } from "./helpers/principals.js";
import { pushBody, reportLines, ZERO } from "./helpers/push-fixtures.js";
import { inRepo, newRepo } from "./helpers/repo-git.js";

type Stub = DurableObjectStub<RepoDO>;

const fx = inject("pushFixtures");
const MAIN = "refs/heads/main";
const sha1 = () => createSha1Hasher({ detectCollisions: false });
const REWRITE = "refs/heads/rewrite";

async function push(stub: Stub, bytes: Uint8Array, principal = "usr_thin") {
  const begun = await stub.beginPush({ principal, tokenId: "tok_thin" });
  if (!begun.ok) throw new Error(begun.error);
  await env.GIT.put(begun.bodyKey, bytes);
  let progress = await stub.runPush(begun.uploadId, bytes.length, 10_000);
  for (let i = 0; progress.state === "indexing" && i < 100; i++)
    progress = await stub.pushStatus(begun.uploadId, 10_000);
  const response =
    progress.state === "done"
      ? progress.response
      : await stub.finalizePush(begun.uploadId, {
          tokenId: "tok_thin",
          decidedAt: await now(stub),
        });
  return reportLines(response).report;
}

const ok = (ref: string) => ["unpack ok\n", `ok ${ref}\n`, "0000"];

/** Reads each object through the live view: its type, or the error's message. */
const readAll = (stub: Stub, oids: readonly string[]) =>
  inRepo(stub, async (repo) => {
    const reader = await openLiveReader(
      { git: repo.git, memoryBlocks: createClockBlockCache() },
      { deltaBaseCacheBytes: 1 << 20, maxCacheCalls: 0 },
    );
    if (!reader) throw new Error("no live packs");
    try {
      const out: Record<string, string> = {};
      for (const oid of oids) {
        out[oid] = await reader.readObject(oidFromHex(oid)).then(
          (found) => found?.type ?? "missing",
          (error: unknown) => (error instanceof Error ? error.message : String(error)),
        );
      }
      return out;
    } finally {
      reader.release();
    }
  });

/** The oids a pack's `.idx` lists (a thin pack's too, which cannot be parsed alone). */
async function indexed(git: RepoGitStorage, pack: PackRow): Promise<string[]> {
  const object = await git.bucket.get(packObjectKey(pack.networkId, pack.packId, "idx"));
  if (!object) throw new Error(`no index for ${pack.packId}`);
  const idx = PackIdx.parse(new Uint8Array(await object.arrayBuffer()));
  return Array.from({ length: idx.count }, (_, i) => oidToHex(idx.oidAt(i)));
}

/**
 * Every object of every live pack, read with its own pack first in the view
 * (the reader takes the first pack holding an oid): those that fail, with the error.
 */
const unreadable = (stub: Stub) =>
  inRepo(stub, async ({ git }) => {
    const failed: string[] = [];
    for (const pack of git.registry.inState("live")) {
      const idxObject = await git.bucket.get(packObjectKey(pack.networkId, pack.packId, "idx"));
      if (!idxObject) throw new Error(`no index for ${pack.packId}`);
      const idx = PackIdx.parse(new Uint8Array(await idxObject.arrayBuffer()));
      const view = liveView(git);
      const packs = [
        ...view.packs.filter((p) => p.packId === pack.packId),
        ...view.packs.filter((p) => p.packId !== pack.packId),
      ];
      const blocks = await openRequestBlockCache(createClockBlockCache(), {
        scope: view.scope,
        maxCalls: 0,
      });
      const reader = await ObjectReader.open({
        view: { ...view, packs },
        packStore: git.packStore,
        zlib: createWorkersZlib(),
        memory: git.memory,
        blockCache: blocks.cache,
        limits: { deltaBaseCacheBytes: 1 << 20 },
      });
      try {
        for (let i = 0; i < idx.count; i++) {
          const oid = idx.oidAt(i);
          const error = await reader.readObject(oid).then(
            (found) => (found ? undefined : "missing"),
            (e: unknown) => (e instanceof Error ? e.message : String(e)),
          );
          if (error !== undefined)
            failed.push(`${pack.kind} ${pack.packId} ${oidToHex(oid)}: ${error}`);
        }
      } finally {
        reader.release();
      }
    }
    return failed;
  });

/**
 * A repository with c2 on main (or `wide`, with `wide` set) and `pack` (thin
 * on main, not its descendant) pushed to `rewrite` at `tip`.
 */
async function rewritten(
  pack: string,
  tip: string,
  { stub, wide = false, pusher }: { stub?: Stub; wide?: boolean; pusher?: string } = {},
) {
  stub ??= (await newRepo()).stub;
  await setPolicy(stub);
  expect(
    await push(stub, pushBody([{ old: ZERO, new: fx.c2, ref: MAIN }], { pack: fx.packC2 }), pusher),
  ).toEqual(ok(MAIN));
  if (wide)
    expect(
      await push(
        stub,
        pushBody([{ old: fx.c2, new: fx.wide, ref: MAIN }], { pack: fx.packWideOnC2 }),
        pusher,
      ),
    ).toEqual(ok(MAIN));
  expect(
    await push(stub, pushBody([{ old: ZERO, new: tip, ref: REWRITE }], { pack }), pusher),
  ).toEqual(ok(REWRITE));
  expect((await packStates(stub)).filter((p) => p.state === "live").map((p) => p.kind)).toContain(
    "completion",
  );
  return stub;
}

/** Drops main (at `tip`), then collects past the reflog's retention (90 days). */
async function collectWithoutMain(stub: Stub, tip = fx.c2) {
  await moveRef(stub, MAIN, tip, null);
  await advance(stub, 91 * DAY);
  await collect(stub);
}

const orphanObjects = () => ({
  [fx.orphan]: "commit",
  [fx.orphanTree]: "tree",
  [fx.orphanBlob]: "blob",
});

async function expectOrphanReadable(stub: Stub) {
  expect(await readAll(stub, Object.keys(orphanObjects()))).toEqual(orphanObjects());
  expect(await unreadable(stub)).toEqual([]);
}

async function collect(stub: Stub) {
  expect(["done", "scheduled"]).toContain((await runJob(stub, "gc")).state);
}

/**
 * A fork of a repository holding `pack` at `tip` on `rewrite`, whose unit's
 * `ownKind` pack is its own: the state a pull import leaves when it takes
 * one retained pack of a unit back and borrows the other.
 */
async function forkWithMixedUnit(ownKind: string, pack: string, tip: string, wide = false) {
  const owner = await principalWithToken("user", "git");
  const parent = await createRepo(owner.principalId);
  await rewritten(pack, tip, { stub: parent.stub, wide });
  const { repo } = await fork(owner, parent, owner);
  await setPolicy(repo.stub);
  await inRepo(repo.stub, ({ git }) => {
    git.context.storage.sql
      .exec("UPDATE packs SET origin = 'own' WHERE kind = ? AND unit_id IS NOT NULL", ownKind)
      .toArray();
  });
  return repo.stub;
}

/** The kind, origin and state of each pack of the completion pack's unit. */
const unitStates = (stub: Stub) =>
  inRepo(stub, ({ git }) =>
    git.context.storage.sql
      .exec<{ kind: string; origin: string; state: string }>(
        `SELECT kind, origin, state FROM packs
         WHERE unit_id = (SELECT unit_id FROM packs WHERE kind = 'completion') ORDER BY kind`,
      )
      .toArray()
      .map((p) => [p.kind, p.origin, p.state]),
  );

const mixedLive = (ownKind: string) =>
  ["completion", "receive"].map((kind) => [kind, kind === ownKind ? "own" : "borrowed", "live"]);

/** Runs the collection with `edit` applied to its cursor once `when` holds; the slices after it. */
async function collectEditing(
  stub: Stub,
  when: (cursor: GcCursor) => boolean,
  edit: (cursor: GcCursor, thin: number) => GcCursor,
) {
  let edited = false;
  const after: (GcCursor | undefined)[] = [];
  const run = await runJob(stub, "gc", {
    between: () =>
      inRepo(stub, ({ git }) => {
        const cursor = decodeJson<GcCursor>(git.jobs.get("gc")?.cursor ?? null);
        if (edited) {
          after.push(cursor);
          return;
        }
        if (!cursor || !when(cursor)) return;
        const thin = git.registry
          .inState("live")
          .find((p) => p.kind === "receive" && git.registry.unitOf(p).length > 1);
        const index = cursor.sources.findIndex((s) => s.id === thin?.packId);
        git.context.storage.sql.exec(
          "UPDATE jobs SET cursor = ? WHERE job_id = 'gc'",
          encodeJson(edit(cursor, index)).buffer,
        );
        edited = true;
      }),
  });
  expect(edited).toBe(true);
  expect(["done", "scheduled"]).toContain(run.state);
  return after;
}

/**
 * A repository holding the orphan thin pack on `rewrite` whose unit a pull import left with
 * packs of both origins: its `taken` pack ("thin" or "completion") own, the other borrowed from a fork.
 * Built by the real sequence: the unit is repacked away, retired past retention while a reader
 * holds the `taken` pack, and a pull request from the fork imports the other back. `pusher`
 * may push to it.
 */
async function importedMixedUnit(taken: string): Promise<{ stub: Stub; pusher: string }> {
  const owner = await user();
  const contributor = await user();
  const made = await json<{ id: string; name: string }>(
    api("POST", "/user/repos", owner.token, { name: uniqueId("base") }),
  );
  const basePath = `/repos/${owner.handle}/${made.body.name}`;
  const stub = await rewritten(fx.packOrphanThinOnC2, fx.orphan, {
    stub: env.REPO.getByName(made.body.id),
    pusher: owner.principalId,
  });
  await api("PUT", `${basePath}/collaborators/${contributor.handle}`, owner.token, {
    permission: "pull",
  });
  const forked = await json<{ id: string; name: string }>(
    api("POST", `${basePath}/forks`, contributor.token, { name: uniqueId("fork") }),
  );
  expect(forked.status).toBe(201);
  const unit = await inRepo(stub, ({ git }) => {
    const completion = git.registry.inState("live").find((p) => p.kind === "completion");
    const thin = completion && git.registry.unitOf(completion).find((p) => p.kind === "receive");
    return { thin: thin?.packId as string, completion: completion?.packId as string };
  });
  // The base repacks the unit away; retiring releases one pack (the fork reads it) while a
  // reader still holds the other.
  expect((await runJob(stub, "repack")).state).not.toBe("failed");
  await inRepo(stub, ({ git }) => {
    git.leases.grant("read", [unit[taken as keyof typeof unit] as never], "test-reader", 60 * DAY);
  });
  // Past the retention of condemned packs (30 days).
  await advance(stub, 31 * DAY);
  expect(["done", "scheduled"]).toContain((await runJob(stub, "retire-packs")).state);
  const rows = async () =>
    inRepo(stub, ({ git }) =>
      git.context.storage.sql
        .exec<{ pack_id: string; origin: string; state: string }>(
          "SELECT pack_id, origin, state FROM packs WHERE pack_id IN (?, ?) ORDER BY kind",
          unit.completion,
          unit.thin,
        )
        .toArray()
        .map((r) => [r.pack_id === unit.thin ? "thin" : "completion", r.origin, r.state]),
    );
  expect((await rows()).map(([kind]) => kind)).toEqual([taken]);
  // Main leaves c2 (a pull request's base stays a root of the collection).
  await moveRef(stub, MAIN, fx.c2, fx.orphan);
  const forkPath = `/repos/${contributor.handle}/${forked.body.name}`;
  const committed = await json(
    api("POST", `${forkPath}/file-commits`, contributor.token, {
      branch: "rewrite",
      message: "change",
      changes: [{ path: "z.txt", content: "z\n" }],
    }),
  );
  expect(committed.status).toBe(201);
  const opened = await json(
    api("POST", `${basePath}/pulls`, contributor.token, {
      title: "From a fork",
      head: `${contributor.handle}:rewrite`,
      base: "main",
    }),
  );
  expect(opened.status).toBe(201);
  for (const id of [made.body.id, forked.body.id, made.body.id])
    for (let i = 0; i < 3; i++) await inRepo(env.REPO.getByName(id), (r: RepoDO) => r.alarm());
  const origin = (kind: string) => (kind === taken ? "own" : "borrowed");
  expect(await rows()).toEqual([
    ["completion", origin("completion"), "live"],
    ["thin", origin("thin"), "live"],
  ]);
  return { stub, pusher: owner.principalId };
}

describe("collection of a thin pack's unit", () => {
  it("keeps reachable deltas readable when only the completion pack held their base", async () => {
    const stub = await rewritten(fx.packOrphanThinOnC2, fx.orphan);
    await collectWithoutMain(stub);
    await expectOrphanReadable(stub);
    expect(await objectsIn(stub, "garbage")).toContain(fx.c2);
    const kinds = (await packStates(stub)).filter((p) => p.state === "live").map((p) => p.kind);
    expect(kinds).toEqual(["gc"]);
  });

  it("counts the whole unit against the rewrite budget", async () => {
    const stub = await rewritten(fx.packOrphanThinOnC2, fx.orphan);
    // Objects of every live pack but the thin one (the receive pack in the completion's unit).
    const outsideThin = await inRepo(stub, async ({ git }) => {
      const live = git.registry.inState("live");
      const thin = live.find(
        (p) =>
          p.kind === "receive" &&
          live.some((q) => q.kind === "completion" && q.unitId === p.unitId),
      );
      let objects = 0;
      for (const p of live) if (p !== thin) objects += (await objectsOf(git, p.packId)).length;
      return objects;
    });
    // Room for main's pack and the completion pack, not for the thin pack as well.
    await setPolicy(stub, { maxRewriteObjects: outsideThin });
    const before = await packStates(stub);
    await collectWithoutMain(stub);
    expect((await packStates(stub)).map((p) => [p.pack_id, p.state])).toEqual(
      before.map((p) => [p.pack_id, p.state]),
    );
    await expectOrphanReadable(stub);
  });

  it("leaves a unit alone while everything in it is reachable", async () => {
    const { stub } = await newRepo();
    await setPolicy(stub);
    expect(
      await push(stub, pushBody([{ old: ZERO, new: fx.c2, ref: MAIN }], { pack: fx.packC2 })),
    ).toEqual(ok(MAIN));
    expect(
      await push(
        stub,
        pushBody([{ old: fx.c2, new: fx.c3, ref: MAIN }], { pack: fx.packC3ThinOnC2 }),
      ),
    ).toEqual(ok(MAIN));
    const before = await packStates(stub);
    await advance(stub, 91 * DAY);
    expect(["done", "scheduled"]).toContain((await runJob(stub, "gc")).state);
    const after = await packStates(stub);
    expect(after.map((p) => [p.pack_id, p.kind, p.state])).toEqual(
      before.map((p) => [p.pack_id, p.kind, p.state]),
    );
    expect(after.map((p) => p.kind).sort()).toEqual(["completion", "receive", "receive"]);
  });

  it("keeps reachable deltas readable when the thin pack is split too", async () => {
    const stub = await rewritten(fx.packOrphanChildThinOnC2, fx.orphanChild);
    await moveRef(stub, REWRITE, fx.orphanChild, fx.orphan);
    await collectWithoutMain(stub);
    await expectOrphanReadable(stub);
    const garbage = await objectsIn(stub, "garbage");
    expect(garbage).toContain(fx.orphanChild);
    expect(garbage).toContain(fx.c2);
    expect(await objectsIn(stub, "live")).not.toContain(fx.orphanChild);
  });

  it("keeps a fork's borrowed unit in its view while the unit's deltas are reachable", async () => {
    const owner = await principalWithToken("user", "git");
    const parent = await createRepo(owner.principalId);
    await rewritten(fx.packOrphanThinOnC2, fx.orphan, { stub: parent.stub });
    const { repo } = await fork(owner, parent, owner);
    await setPolicy(repo.stub);
    await collectWithoutMain(repo.stub);
    await expectOrphanReadable(repo.stub);
    const states = (await packStates(repo.stub)).map((p) => [p.kind, p.state]);
    expect(states.sort()).toEqual([
      ["completion", "live"],
      ["receive", "garbage"],
      ["receive", "live"],
    ]);
  });

  it("brings a fork's borrowed unit back whole when its deltas are reached again", async () => {
    const owner = await principalWithToken("user", "git");
    const parent = await createRepo(owner.principalId);
    await rewritten(fx.packOrphanThinOnC2, fx.orphan, { stub: parent.stub });
    const { repo } = await fork(owner, parent, owner);
    await setPolicy(repo.stub);
    // Only b.txt (in main's pack, reaching nothing else) stays reachable: the unit leaves the view.
    const two = oidToHex(await hashObject(sha1, "blob", new TextEncoder().encode("two\n")));
    await moveRef(repo.stub, "refs/tags/two", null, two);
    await moveRef(repo.stub, REWRITE, fx.orphan, null);
    await collectWithoutMain(repo.stub);
    const kinds = async (state: string) =>
      (await packStates(repo.stub))
        .filter((p) => p.state === state)
        .map((p) => p.kind)
        .sort();
    expect(await kinds("garbage")).toEqual(["completion", "receive"]);
    await moveRef(repo.stub, REWRITE, null, fx.orphan);
    expect(["done", "scheduled"]).toContain((await runJob(repo.stub, "gc")).state);
    expect(await kinds("live")).toEqual(["completion", "receive", "receive"]);
    await expectOrphanReadable(repo.stub);
  });

  // A pull import takes a retained pack of a unit back as the base's own and borrows the other
  // (released): one unit, two origins.
  it.each(["thin", "completion"])(
    "keeps a unit readable whose %s pack a pull import took back and whose other pack it borrowed",
    async (taken) => {
      const { stub } = await importedMixedUnit(taken);
      await moveRef(stub, REWRITE, fx.orphan, null);
      await advance(stub, 91 * DAY);
      await collect(stub);
      expect(await objectsIn(stub, "garbage")).toContain(fx.c2);
      await expectOrphanReadable(stub);
    },
  );

  it.each(["receive", "completion"])(
    "keeps a unit with packs of both origins readable once nothing reaches it (own %s pack)",
    async (ownKind) => {
      const stub = await forkWithMixedUnit(ownKind, fx.packOrphanThinOnC2, fx.orphan);
      await moveRef(stub, REWRITE, fx.orphan, null);
      await collectWithoutMain(stub);
      // Past the garbage's time to live: condemned, then retired.
      await advance(stub, 2 * DAY);
      await collect(stub);
      expect(["done", "scheduled"]).toContain((await runJob(stub, "retire-packs")).state);
      await collect(stub);
      expect(await unitStates(stub)).toEqual(mixedLive(ownKind));
      expect(await unreadable(stub)).toEqual([]);
    },
  );

  it("brings a borrowed pack back from garbage while its unit has an own pack", async () => {
    const stub = await forkWithMixedUnit("receive", fx.packOrphanThinOnC2, fx.orphan);
    // Where a collection deciding pack by pack left it.
    await inRepo(stub, ({ git }) => {
      git.context.storage.sql
        .exec("UPDATE packs SET state = 'garbage' WHERE kind = 'completion'")
        .toArray();
    });
    await moveRef(stub, REWRITE, fx.orphan, null);
    await collectWithoutMain(stub);
    expect(await unitStates(stub)).toEqual(mixedLive("receive"));
    expect(await unreadable(stub)).toEqual([]);
  });

  it("keeps a borrowed thin pack readable when one base of its own completion pack is reached again", async () => {
    const stub = await forkWithMixedUnit(
      "completion",
      fx.packTwoBasesThinOnWide,
      fx.twoBases,
      true,
    );
    await moveRef(stub, REWRITE, fx.twoBases, null);
    await collectWithoutMain(stub, fx.wide);
    await moveRef(stub, "refs/tags/detail", null, fx.wideDetail);
    await collect(stub);
    expect(await unitStates(stub)).toEqual(mixedLive("completion"));
    expect(await unreadable(stub)).toEqual([]);
  });

  it("keeps reachable deltas readable when only some of the completion pack's bases stay reachable", async () => {
    const stub = await rewritten(fx.packTwoBasesThinOnWide, fx.twoBases, { wide: true });
    const completion = await inRepo(stub, async ({ git }) => {
      const pack = git.registry.inState("live").find((p) => p.kind === "completion");
      return pack ? objectsOf(git, pack.packId) : [];
    });
    expect(completion).toEqual([fx.aBlob, fx.wideDetail].sort());
    await moveRef(stub, "refs/tags/detail", null, fx.wideDetail);
    await collectWithoutMain(stub, fx.wide);
    expect(
      await readAll(stub, [
        fx.twoBases,
        fx.twoBasesTree,
        fx.orphanBlob,
        fx.twoBasesDetail,
        fx.wideDetail,
      ]),
    ).toEqual({
      [fx.twoBases]: "commit",
      [fx.twoBasesTree]: "tree",
      [fx.orphanBlob]: "blob",
      [fx.twoBasesDetail]: "blob",
      [fx.wideDetail]: "blob",
    });
    expect(await unreadable(stub)).toEqual([]);
    const garbage = await objectsIn(stub, "garbage");
    expect(garbage).toContain(fx.aBlob);
    expect(garbage).not.toContain(fx.wideDetail);
  });

  // The previous release decided pack by pack: the packs with unreachable objects split, the
  // thin pack not.
  it("starts again, before writing, a run planned pack by pack that splits a unit", async () => {
    const stub = await rewritten(fx.packOrphanThinOnC2, fx.orphan);
    await moveRef(stub, MAIN, fx.c2, null);
    await advance(stub, 91 * DAY);
    const after = await collectEditing(
      stub,
      (cursor) => cursor.phase.startsWith("write-"),
      (cursor, thin) => ({
        ...cursor,
        phase: "write-garbage",
        gcSources: [],
        splitSources: cursor.sources.flatMap((_, i) => (i === thin ? [] : [i])),
      }),
    );
    expect(after[0]).toBeUndefined();
    await expectOrphanReadable(stub);
  });

  it("starts again, before swapping, a run whose saved plan splits a unit in part", async () => {
    const stub = await rewritten(fx.packOrphanThinOnC2, fx.orphan);
    await moveRef(stub, MAIN, fx.c2, null);
    await advance(stub, 91 * DAY);
    const after = await collectEditing(
      stub,
      (cursor) => cursor.phase === "swap" && cursor.garbageOutput !== undefined,
      (cursor, thin) => ({
        ...cursor,
        splitSources: (cursor.splitSources ?? []).filter((i) => i !== thin),
      }),
    );
    expect(after[0]).toBeUndefined();
    await expectOrphanReadable(stub);
  });
});

/**
 * The own live packs outside the unit, after pushing one more (the annotated tag on c2, which
 * holds none of c2's objects): at least two to merge.
 */
async function ordinaryPacks(stub: Stub, pusher: string): Promise<string[]> {
  const body = pushBody([{ old: ZERO, new: fx.tag, ref: "refs/tags/extra" }], {
    pack: fx.packTagOnC2,
  });
  expect(await push(stub, body, pusher)).toEqual(ok("refs/tags/extra"));
  const packs = await ownOutsideUnit(stub);
  expect(packs.length).toBeGreaterThanOrEqual(2);
  return packs;
}

const ownOutsideUnit = (stub: Stub) =>
  inRepo(stub, ({ git }) => {
    const unit = git.context.storage.sql
      .exec<{ unit_id: string }>("SELECT unit_id FROM packs WHERE kind = 'completion'")
      .one().unit_id;
    return git.registry
      .liveOwn()
      .filter((p) => p.unitId === null || p.unitId !== unit)
      .map((p) => p.packId as string);
  });

async function expectMerged(stub: Stub, before: readonly string[]) {
  const after = await ownOutsideUnit(stub);
  expect(after).toHaveLength(1);
  expect(before).not.toContain(after[0]);
  const kind = await inRepo(stub, ({ git }) => git.registry.get(after[0] as PackId)?.kind);
  expect(kind).toBe("compact");
}

/** Rolls every own pack it may into one (a high geometric factor), the reader's lease gone. */
async function repackAll(stub: Stub, pusher: string, between?: (slice: number) => Promise<void>) {
  await setPolicy(stub, { geometricFactor: 1000 });
  await inRepo(stub, ({ git }) => git.leases.releaseHolder("test-reader"));
  const before = await ordinaryPacks(stub, pusher);
  expect((await runJob(stub, "repack", between ? { between } : {})).state).toBe("done");
  return before;
}

function ownUnitPack(git: RepoGitStorage): PackId {
  const row = git.context.storage.sql
    .exec<{ pack_id: string }>(
      `SELECT pack_id FROM packs WHERE origin = 'own' AND state = 'live' AND unit_id =
         (SELECT unit_id FROM packs WHERE kind = 'completion')`,
    )
    .toArray()[0];
  if (!row) throw new Error("the unit has no own live pack");
  return row.pack_id as PackId;
}

/** Adds the unit's own pack to the repack's saved sources once its cursor is in `phase`; records the phase of each cursor after. */
function addOwnUnitPackAt(stub: Stub, phase: string, edits: (string | undefined)[]) {
  return () =>
    inRepo(stub, ({ git }) => {
      const cursor = decodeJson<{ phase: string; sources: PackId[] }>(
        git.jobs.get("repack")?.cursor ?? null,
      );
      if (edits.length > 0) {
        edits.push(cursor?.phase);
        return;
      }
      if (cursor?.phase !== phase) return;
      git.context.storage.sql.exec(
        "UPDATE jobs SET cursor = ? WHERE job_id = 'repack'",
        encodeJson({ ...cursor, sources: [...cursor.sources, ownUnitPack(git)] }).buffer,
      );
      edits.push("edited");
    });
}

describe("repack and tail merge of a unit with packs of both origins", () => {
  const ownKind = (taken: string) => (taken === "thin" ? "receive" : "completion");

  it.each(["thin", "completion"])(
    "a repack leaves the unit whole and its deltas readable (%s pack own)",
    async (taken) => {
      const { stub, pusher } = await importedMixedUnit(taken);
      const before = await repackAll(stub, pusher);
      await expectMerged(stub, before);
      expect(await unitStates(stub)).toEqual(mixedLive(ownKind(taken)));
      expect(await unreadable(stub)).toEqual([]);
      await moveRef(stub, REWRITE, fx.orphan, null);
      await advance(stub, 91 * DAY);
      await collect(stub);
      await expectOrphanReadable(stub);
    },
  );

  it("a repack after a collection left the thin pack's bases only in its borrowed completion pack", async () => {
    const { stub, pusher } = await importedMixedUnit("thin");
    await moveRef(stub, REWRITE, fx.orphan, null);
    await advance(stub, 91 * DAY);
    await collect(stub);
    expect(await objectsIn(stub, "garbage")).toContain(fx.c2);
    await setPolicy(stub, { geometricFactor: 1000 });
    const before = await ordinaryPacks(stub, pusher);
    const holders = await inRepo(stub, async ({ git }) => {
      const out: string[] = [];
      for (const p of git.registry.inState("live"))
        if ((await indexed(git, p)).includes(fx.aBlob)) out.push(p.kind);
      return out;
    });
    expect(holders).toEqual(["completion"]);
    expect((await runJob(stub, "repack")).state).toBe("done");
    await expectMerged(stub, before);
    expect(await unitStates(stub)).toEqual(mixedLive("receive"));
    await expectOrphanReadable(stub);
  });

  it.each(["thin", "completion"])(
    "the pack-count compaction leaves the unit whole (%s pack own)",
    async (taken) => {
      const { stub, pusher } = await importedMixedUnit(taken);
      await inRepo(stub, ({ git }) => git.leases.releaseHolder("test-reader"));
      const before = await ordinaryPacks(stub, pusher);
      const own = await inRepo(stub, ({ git }) => ownUnitPack(git));
      const ran = await inRepo(stub, ({ git }) =>
        packCapCompactionHandler(
          git,
          () => ({ ...PACK_CAP_DEFAULTS, cap: 3 }),
          createLogger({ test: "thin-unit" }),
        ).runSlice({} as never),
      );
      expect(ran.done).toBe(true);
      await expectMerged(stub, before);
      expect(await unitStates(stub)).toEqual(mixedLive(ownKind(taken)));
      // Counted against the cap though not merged: below the cap, one pack besides it is left.
      const live = await inRepo(stub, ({ git }) =>
        git.registry.liveOwn().map((p) => p.packId as string),
      );
      expect(live.sort()).toEqual([own, ...(await ownOutsideUnit(stub))].sort());
      await moveRef(stub, REWRITE, fx.orphan, null);
      await advance(stub, 91 * DAY);
      await collect(stub);
      await expectOrphanReadable(stub);
    },
  );

  it("a push's tail merge leaves the unit whole while its borrowed pack is in garbage", async () => {
    const { stub, pusher } = await importedMixedUnit("thin");
    await inRepo(stub, (repo) => {
      repo.git.leases.releaseHolder("test-reader");
      repo.git.context.storage.sql
        .exec(
          "UPDATE packs SET state = 'garbage' WHERE kind = 'completion' AND origin = 'borrowed'",
        )
        .toArray();
      repo.packCap = { ...PACK_CAP_DEFAULTS, cap: 2 };
    });
    const before = await ownOutsideUnit(stub);
    expect(before).toHaveLength(1);
    const body = pushBody([{ old: ZERO, new: fx.c2, ref: "refs/heads/extra" }], {
      pack: fx.packC2,
    });
    expect(await push(stub, body, pusher)).toEqual(ok("refs/heads/extra"));
    const own = await inRepo(stub, ({ git }) => ownUnitPack(git));
    const after = await ownOutsideUnit(stub);
    expect(after).toHaveLength(1);
    expect(before).not.toContain(after[0]);
    const live = await inRepo(stub, ({ git }) =>
      git.registry.liveOwn().map((p) => p.packId as string),
    );
    expect(live.sort()).toEqual([own, ...after].sort());
    expect(await unitStates(stub)).toEqual([
      ["completion", "borrowed", "garbage"],
      ["receive", "own", "live"],
    ]);
  });

  // A run the previous release planned may hold the unit's own pack.
  it.each([
    ["writing", "write"],
    ["swapping", "swap"],
  ])("starts again, before %s, a saved repack that holds the unit's own pack", async (_, phase) => {
    const { stub, pusher } = await importedMixedUnit("completion");
    const edits: (string | undefined)[] = [];
    const before = await repackAll(stub, pusher, addOwnUnitPackAt(stub, phase, edits));
    expect(edits[0]).toBe("edited");
    // The run was reset (no cursor) instead of going on with the edited one.
    expect(edits[1]).toBeUndefined();
    await expectMerged(stub, before);
    expect(await unitStates(stub)).toEqual(mixedLive("completion"));
    expect(await unreadable(stub)).toEqual([]);
  });
});
