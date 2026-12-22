// A maintenance output whose sources fit one slice is written keeping
// stored deltas, which has no checkpoint. One that still runs out of slice
// is given up: its row is discarded and the cursor names it with sequence
// 0, so the next slice writes the output again, resumable, through the
// branch that restarts a discarded output.
import { deflateSync } from "node:zlib";
import { createWorkersZlib } from "@fyrden/adapters-cloudflare";
import {
  packObjectKey,
  type RepoGitStorage,
  ResumablePackUpload,
} from "@fyrden/adapters-cloudflare/git";
import { ObjectReader, oidFromHex, type PackId, PackIdx } from "@fyrden/git-core";
import { describe, expect, it } from "vitest";
import { newRunId } from "../src/git/maintenance/ids.js";
import type { MaintenancePolicy } from "../src/git/maintenance/policy.js";
import { type RewriteState, rewriteSlice } from "../src/git/maintenance/rewrite.js";
import { findScratch } from "../src/git/maintenance/storage.js";
import {
  blobOid,
  buildPack,
  commitLive,
  type Entry,
  encoder,
  hex,
  makeDelta,
  noise,
  storePack,
} from "./helpers/hand-packs.js";
import { testPolicy } from "./helpers/maintenance.js";
import { inRepo, newRepo } from "./helpers/repo-git.js";

const prefix = noise(5, 3000);
const B = encoder.encode(`${prefix}\nversion 0\n`);
const X = encoder.encode(`${prefix}\nversion 1\n`);
/** More entries than one copy step (256), so a slice can run out before the end. */
const fillers = Array.from({ length: 300 }, (_, i) => encoder.encode(`${noise(100 + i, 200)}\n`));
const objects = new Map([B, X, ...fillers].map((data) => [blobOid(data), data] as const));
const allOids = [...objects.keys()].sort();

/** P1 holds X as a delta of B; C holds X whole; F holds the fillers. Returns [P1, C, F]. */
async function storeLayout(git: RepoGitStorage): Promise<PackId[]> {
  const p1: Entry[] = [
    { kind: "blob", data: B },
    { kind: "ofs", base: 0, delta: makeDelta(B, X) },
  ];
  const sources = [
    await storePack(git, buildPack(p1), "unit-p1", objects),
    await storePack(git, buildPack([{ kind: "blob", data: X }]), "unit-c", objects),
    await storePack(
      git,
      buildPack(fillers.map((data) => ({ kind: "blob" as const, data }))),
      "unit-f",
      objects,
    ),
  ];
  commitLive(git, sources);
  return sources;
}

/** Every object of the output, each read by a new reader over the output alone. */
async function readCold(
  git: RepoGitStorage,
  packId: PackId,
  expected: ReadonlyMap<string, Uint8Array> = objects,
): Promise<string[]> {
  const idxObject = await git.bucket.get(packObjectKey(git.networkId(), packId, "idx"));
  const idx = PackIdx.parse(new Uint8Array(await (idxObject as R2ObjectBody).arrayBuffer()));
  const bytes = git.registry.get(packId)?.bytes as number;
  const read: string[] = [];
  for (let p = 0; p < idx.count; p++) {
    const reader = await ObjectReader.open({
      view: { scope: git.networkId(), packs: [{ packId, bytes, idx }] },
      packStore: git.packStore,
      zlib: createWorkersZlib(),
      memory: git.memory,
    });
    try {
      const oid = hex(idx.oidAt(p));
      const object = await reader.readObject(oidFromHex(oid));
      if (hex(object?.bytes ?? new Uint8Array()) !== hex(expected.get(oid) ?? new Uint8Array()))
        throw new Error(`${oid} read back with other contents`);
      read.push(oid);
    } finally {
      reader.release();
    }
  }
  return read.sort();
}

function contextOf(
  git: RepoGitStorage,
  runId: string,
  options: { policy?: Partial<MaintenancePolicy>; outOfTime?: boolean } = {},
) {
  return {
    git,
    policy: testPolicy(options.policy),
    run: { runId, networkId: git.networkId() },
    holder: "test",
    counter: { calls: 0 },
    deadline: options.outOfTime ? 0 : Number.POSITIVE_INFINITY,
  };
}

/** Runs slices from `state` until the output is done. */
async function finish(
  git: RepoGitStorage,
  runId: string,
  sources: PackId[],
  state: RewriteState | undefined,
) {
  let outcome = await rewriteSlice(contextOf(git, runId), { kind: "gc", sources }, state);
  for (let slice = 0; !outcome.done; slice++) {
    if (slice > 50) throw new Error("the rewrite did not finish");
    outcome = await rewriteSlice(contextOf(git, runId), { kind: "gc", sources }, outcome.state);
  }
  return outcome;
}

/** Range reads of each pack while `run` runs. */
async function countingReads<R>(git: RepoGitStorage, run: () => Promise<R>) {
  const reads = new Map<string, number>();
  const packStore = git.packStore;
  (git as { packStore: typeof packStore }).packStore = new Proxy(packStore, {
    get(target, key) {
      if (key === "openRange")
        return (packId: PackId, offset: number, length: number) => {
          reads.set(packId, (reads.get(packId) ?? 0) + 1);
          return target.openRange(packId, offset, length);
        };
      const value = Reflect.get(target, key);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  try {
    return { reads, result: await run() };
  } finally {
    (git as { packStore: typeof packStore }).packStore = packStore;
  }
}

/** R2's smallest part but the last. */
const PART_BYTES = 5 * 1024 * 1024;

const planName = (packId: PackId) => `rw-${packId.toLowerCase()}-plan`;

describe("a rewrite whose sources fit one slice", () => {
  it("keeps the stored delta over the whole copy when it finishes in that slice", async () => {
    const { stub } = await newRepo();
    const result = await inRepo(stub, async ({ git }) => {
      const sources = await storeLayout(git);
      const once = await finish(git, newRunId(git), sources, undefined);
      // Too many entries for one slice: written resumable, keeping X's whole copy.
      const runId = newRunId(git);
      let outcome = await rewriteSlice(
        contextOf(git, runId, { policy: { sliceObjects: 100 } }),
        { kind: "gc", sources },
        undefined,
      );
      while (!outcome.done)
        outcome = await rewriteSlice(
          contextOf(git, runId, { policy: { sliceObjects: 100 } }),
          { kind: "gc", sources },
          outcome.state,
        );
      const sliced = outcome;
      return {
        saved: sliced.bytes - once.bytes,
        once: await readCold(git, once.packId),
        sliced: await readCold(git, sliced.packId),
      };
    });
    expect(result.once).toEqual(allOids);
    expect(result.sliced).toEqual(allOids);
    // The sliced output holds X whole where the other holds a delta of a few dozen bytes.
    expect(result.saved).toBeGreaterThan(deflateSync(X).length - 64);
  });

  it("writes resumable when the sources' bytes pass one slice, however few their entries", async () => {
    const { stub } = await newRepo();
    const result = await inRepo(stub, async ({ git }) => {
      const sources = await storeLayout(git);
      const once = await finish(git, newRunId(git), sources, undefined);
      const sourceBytes = sources.reduce((n, id) => n + (git.registry.get(id)?.bytes ?? 0), 0);
      const policy = { sliceBytes: sourceBytes - 1 };
      const runId = newRunId(git);
      let outcome = await rewriteSlice(
        contextOf(git, runId, { policy }),
        { kind: "gc", sources },
        undefined,
      );
      for (let slice = 0; !outcome.done; slice++) {
        if (slice > 50) throw new Error("the rewrite did not finish");
        outcome = await rewriteSlice(
          contextOf(git, runId, { policy }),
          { kind: "gc", sources },
          outcome.state,
        );
      }
      return { saved: outcome.bytes - once.bytes, read: await readCold(git, outcome.packId) };
    });
    expect(result.read).toEqual(allOids);
    expect(result.saved).toBeGreaterThan(deflateSync(X).length - 64);
  });

  it("gives up the output when it runs out of slice, and the next slice writes it resumable", async () => {
    const { stub } = await newRepo();
    const result = await inRepo(stub, async ({ git }) => {
      const sources = await storeLayout(git);
      const oneGo = await countingReads(git, () =>
        rewriteSlice(contextOf(git, newRunId(git)), { kind: "gc", sources }, undefined),
      );
      const runId = newRunId(git);
      const givingUp = await countingReads(git, () =>
        rewriteSlice(
          contextOf(git, runId, { outOfTime: true }),
          { kind: "gc", sources },
          undefined,
        ),
      );
      const given = givingUp.result;
      if (given.done) throw new Error("the slice finished");
      const givenUp = given.state.packId;
      const afterGiveUp = {
        state: git.registry.get(givenUp)?.state,
        leased: git.leases.leased([givenUp]).size,
        plan:
          (await findScratch(git, { runId, networkId: git.networkId() }, planName(givenUp), {
            calls: 0,
          })) !== undefined,
      };
      const next = await rewriteSlice(
        contextOf(git, runId, { outOfTime: true }),
        { kind: "gc", sources },
        given.state,
      );
      if (next.done) throw new Error("the restarted output finished in one step");
      // Out of time after its first read, the restarted output saves where its planning is.
      const planningSaved =
        (await findScratch(
          git,
          { runId, networkId: git.networkId() },
          `rw-${next.state.packId.toLowerCase()}-planning-1`,
          { calls: 0 },
        )) !== undefined;
      const done = await finish(git, runId, sources, next.state);
      return {
        givenState: given.state,
        afterGiveUp,
        noExtraReads: sources.every(
          (id) => (givingUp.reads.get(id) ?? 0) <= (oneGo.reads.get(id) ?? 0),
        ),
        nextState: { seq: next.state.seq, phase: next.state.phase },
        planningSaved,
        restarted: next.state.packId !== givenUp && done.packId === next.state.packId,
        read: await readCold(git, done.packId),
      };
    });
    expect(result.givenState).toMatchObject({ seq: 0, leaseId: null });
    expect(result.givenState.upload.multipartId).toBeNull();
    expect(result.afterGiveUp).toEqual({ state: "discarded", leased: 0, plan: false });
    expect(result.noExtraReads).toBe(true);
    expect(result.nextState).toEqual({ seq: 1, phase: "plan" });
    expect(result.planningSaved).toBe(true);
    expect(result.restarted).toBe(true);
    expect(result.read).toEqual(allOids);
  });

  it("gives up again when the giving-up slice's cursor is lost", async () => {
    const { stub } = await newRepo();
    const result = await inRepo(stub, async ({ git }) => {
      const sources = await storeLayout(git);
      const runId = newRunId(git);
      const slice = () =>
        rewriteSlice(
          contextOf(git, runId, { outOfTime: true }),
          { kind: "gc", sources },
          undefined,
        );
      const lost = await slice();
      const again = await slice();
      if (lost.done || again.done) throw new Error("a slice finished");
      const done = await finish(git, runId, sources, again.state);
      return {
        states: [lost, again].map((o) => git.registry.get(o.state.packId)?.state),
        distinct: new Set([lost.state.packId, again.state.packId, done.packId]).size,
        read: await readCold(git, done.packId),
      };
    });
    expect(result).toEqual({ states: ["discarded", "discarded"], distinct: 3, read: allOids });
  });

  it("starts the output again when the given-up row was reaped before the next slice", async () => {
    const { stub } = await newRepo();
    const result = await inRepo(stub, async ({ git }) => {
      const sources = await storeLayout(git);
      const runId = newRunId(git);
      const given = await rewriteSlice(
        contextOf(git, runId, { outOfTime: true }),
        { kind: "gc", sources },
        undefined,
      );
      if (given.done) throw new Error("the slice finished");
      git.context.storage.sql
        .exec("DELETE FROM packs WHERE pack_id = ? AND state = 'discarded'", given.state.packId)
        .toArray();
      const done = await finish(git, runId, sources, given.state);
      return { read: await readCold(git, done.packId) };
    });
    expect(result.read).toEqual(allOids);
  });

  it("continues a cursor naming a discarded output with no checkpoint, as the previous release does", async () => {
    // Built by hand, as the giving-up slice leaves it: the restart branch
    // that handles it is the previous release's.
    const { stub } = await newRepo();
    const result = await inRepo(stub, async ({ git }) => {
      const sources = await storeLayout(git);
      const runId = newRunId(git);
      const upload = ResumablePackUpload.begin(git, "gc");
      const given = upload.save().state;
      await upload.abort();
      const state: RewriteState = { packId: upload.packId, upload: given, seq: 0, leaseId: null };
      const done = await finish(git, runId, sources, state);
      return {
        given: git.registry.get(upload.packId)?.state,
        restarted: done.packId !== upload.packId,
        read: await readCold(git, done.packId),
      };
    });
    expect(result).toEqual({ given: "discarded", restarted: true, read: allOids });
  });

  it("aborts the multipart upload of an output begun in a slice that throws", async () => {
    const { stub } = await newRepo();
    const result = await inRepo(stub, async ({ git }) => {
      // One part's worth of bytes that do not deflate, so the output opens a multipart upload.
      const big = new Uint8Array(PART_BYTES + 64 * 1024);
      for (let at = 0; at < big.length; at += 65536)
        crypto.getRandomValues(big.subarray(at, Math.min(big.length, at + 65536)));
      const sources = [
        ...(await storeLayout(git)),
        await storePack(git, buildPack([{ kind: "blob", data: big }]), "unit-big", objects),
      ];
      commitLive(git, sources.slice(-1));
      const aborted: string[] = [];
      const bucket = git.bucket;
      (git as { bucket: R2Bucket }).bucket = new Proxy(bucket, {
        get(target, key) {
          if (key === "createMultipartUpload")
            return async (name: string) => {
              const upload = await target.createMultipartUpload(name);
              return new Proxy(upload, {
                get(inner, member) {
                  if (member === "uploadPart")
                    return () => Promise.reject(new Error("the part fails"));
                  if (member === "abort")
                    return async () => {
                      aborted.push(inner.uploadId);
                      return inner.abort();
                    };
                  const value = Reflect.get(inner, member);
                  return typeof value === "function" ? value.bind(inner) : value;
                },
              });
            };
          const value = Reflect.get(target, key);
          return typeof value === "function" ? value.bind(target) : value;
        },
      });
      const failed = await rewriteSlice(
        contextOf(git, newRunId(git), { policy: { partBytes: PART_BYTES } }),
        { kind: "gc", sources },
        undefined,
      ).then(
        () => "finished",
        (error: Error) => error.message,
      );
      (git as { bucket: R2Bucket }).bucket = bucket;
      const rows = git.context.storage.sql
        .exec<{ pack_id: PackId; state: string }>(
          "SELECT pack_id, state FROM packs WHERE kind = 'gc'",
        )
        .toArray();
      return {
        failed,
        rows: rows.map((r) => r.state),
        aborted: aborted.length,
        leased: rows.reduce((n, r) => n + git.leases.leased([r.pack_id]).size, 0),
      };
    });
    expect(result).toEqual({
      failed: "the part fails",
      rows: ["discarded"],
      aborted: 1,
      leased: 0,
    });
  });
});

describe("a rewrite of thin packs without their completion packs", () => {
  it("writes an object it cut from a delta cycle whole, read through the sources", async () => {
    // P0: C as a REF_DELTA of X. P1: B as a REF_DELTA of C, X as an
    // OFS_DELTA of that B. P2: C whole, B as a REF_DELTA of X (smaller
    // than P1's B). Each has a completion pack with its bases whole. The
    // kept copies (whole C, P2's B, P1's X) loop X -> B -> X, so X is
    // written whole.
    const base = noise(11, 3000);
    const x = encoder.encode(`${base}\nx\n`);
    const b = encoder.encode(`${base}\nb\n`);
    const c = encoder.encode(noise(12, 3000));
    const loop = new Map([x, b, c].map((data) => [blobOid(data), data] as const));
    const oid = { x: blobOid(x), b: blobOid(b), c: blobOid(c) };
    const { stub } = await newRepo();
    const result = await inRepo(stub, async ({ git }) => {
      const store = (entries: Entry[], unit: string) =>
        storePack(git, buildPack(entries), unit, loop);
      const sources = [
        await store([{ kind: "ref", baseOid: oid.x, delta: makeDelta(x, c) }], "u0"),
        await store(
          [
            { kind: "ref", baseOid: oid.c, delta: makeDelta(c, b) },
            { kind: "ofs", base: 0, delta: makeDelta(b, x) },
          ],
          "u1",
        ),
        await store(
          [
            { kind: "blob", data: c },
            { kind: "ref", baseOid: oid.x, delta: makeDelta(x, b) },
          ],
          "u2",
        ),
      ];
      const completions = [
        await store([{ kind: "blob", data: x }], "u0"),
        await store([{ kind: "blob", data: c }], "u1"),
        await store([{ kind: "blob", data: x }], "u2"),
      ];
      commitLive(git, [...sources, ...completions]);
      const outcome = await rewriteSlice(
        contextOf(git, newRunId(git)),
        { kind: "gc", sources },
        undefined,
      );
      if (!outcome.done) throw new Error("the rewrite did not finish in one slice");
      return readCold(git, outcome.packId, loop);
    });
    expect(result).toEqual([oid.x, oid.b, oid.c].sort());
  });
});
