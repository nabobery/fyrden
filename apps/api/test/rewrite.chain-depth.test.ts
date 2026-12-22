// A maintenance rewrite never writes a delta chain longer than the reader
// takes (50). Pack A holds V0 whole and V1..V50 as a chain; thin pack T
// holds V51 as a REF_DELTA of V50, and its completion pack C (same pack
// unit, V50 whole) is live but not a source, as when garbage collection
// rewrites only the packs holding unreachable objects. Copied as is, V51
// would be 51 deep: the rewrite writes it whole, rebuilt from the sources.
import { createHash } from "node:crypto";
import { deflateSync } from "node:zlib";
import { createWorkersZlib } from "@fyrden/adapters-cloudflare";
import { packObjectKey, type RepoGitStorage } from "@fyrden/adapters-cloudflare/git";
import { createLogger } from "@fyrden/adapters-cloudflare/obs";
import {
  createSha1Hasher,
  ObjectReader,
  oidFromHex,
  type PackId,
  PackIdx,
  parsePack,
  writeIdx,
} from "@fyrden/git-core";
import { describe, expect, it } from "vitest";
import { type GcCursor, gcHandler } from "../src/git/maintenance/gc-job.js";
import { newRunId } from "../src/git/maintenance/ids.js";
import { repackHandler } from "../src/git/maintenance/repack-job.js";
import { type RewriteState, rewriteSlice } from "../src/git/maintenance/rewrite.js";
import {
  findScratch,
  getScratch,
  putScratch,
  scratchKey as scratchKeyOf,
} from "../src/git/maintenance/storage.js";
import { testPolicy } from "./helpers/maintenance.js";
import { inRepo, newRepo } from "./helpers/repo-git.js";

const MAX = 50;
const encoder = new TextEncoder();
const hex = (bytes: Uint8Array) => Buffer.from(bytes).toString("hex");
const versions = Array.from({ length: MAX + 2 }, (_, i) =>
  encoder.encode(`${"line of the file\n".repeat(40)}version ${i}\n`),
);
const blobOid = (data: Uint8Array) =>
  createHash("sha1").update(`blob ${data.length}\0`).update(data).digest("hex");
const oids = versions.map(blobOid);
const unreachable = [
  encoder.encode("left out of the first pack\n"),
  encoder.encode("left out of the thin pack\n"),
];
const objects = new Map(
  [...versions, ...unreachable].map((data) => [blobOid(data), data] as const),
);

const varint = (value: number): number[] => {
  const out: number[] = [];
  do {
    let byte = value % 128;
    value = Math.floor(value / 128);
    if (value > 0) byte |= 0x80;
    out.push(byte);
  } while (value > 0);
  return out;
};

/** A git delta (patch-delta.c) from V`from` to V`to`: copy the common prefix, insert the rest. */
function delta(from: number, to: number): Uint8Array {
  const base = versions[from] as Uint8Array;
  const target = versions[to] as Uint8Array;
  let common = 0;
  while (common < base.length && common < target.length && base[common] === target[common])
    common++;
  const out = [...varint(base.length), ...varint(target.length)];
  if (common > 0) out.push(0x80 | 0x10 | 0x20, common & 0xff, (common >> 8) & 0xff);
  for (let i = common; i < target.length; i += 127) {
    const piece = target.subarray(i, Math.min(i + 127, target.length));
    out.push(piece.length, ...piece);
  }
  return new Uint8Array(out);
}

type Entry =
  | { kind: "blob"; data: Uint8Array }
  | { kind: "ofs"; base: number; delta: Uint8Array }
  | { kind: "ref"; baseOid: string; delta: Uint8Array };

/** A version 2 pack (gitformat-pack) of `entries`. */
function buildPack(entries: Entry[]): Uint8Array {
  const header = new Uint8Array(12);
  header.set(encoder.encode("PACK"));
  new DataView(header.buffer).setUint32(4, 2);
  new DataView(header.buffer).setUint32(8, entries.length);
  const parts: Uint8Array[] = [header];
  const offsets: number[] = [];
  let offset = 12;
  for (const entry of entries) {
    offsets.push(offset);
    const body = entry.kind === "blob" ? entry.data : entry.delta;
    const type = entry.kind === "blob" ? 3 : entry.kind === "ofs" ? 6 : 7;
    const head: number[] = [];
    let c = (type << 4) | (body.length % 16);
    let rest = Math.floor(body.length / 16);
    while (rest > 0) {
      head.push(c | 0x80);
      c = rest % 128;
      rest = Math.floor(rest / 128);
    }
    head.push(c);
    if (entry.kind === "ofs") {
      const distance = offset - (offsets[entry.base] as number);
      const bytes = [distance & 0x7f];
      for (let r = Math.floor(distance / 128); r > 0; r = Math.floor(r / 128)) {
        r -= 1;
        bytes.unshift(0x80 | (r & 0x7f));
      }
      head.push(...bytes);
    }
    if (entry.kind === "ref") head.push(...Buffer.from(entry.baseOid, "hex"));
    const raw = Buffer.concat([new Uint8Array(head), deflateSync(body)]);
    parts.push(raw);
    offset += raw.length;
  }
  const body = Buffer.concat(parts);
  return new Uint8Array(Buffer.concat([body, createHash("sha1").update(body).digest()]));
}

/** Stores a pack in pack unit `unitId` (a thin pack's bases resolve from `objects`). */
async function storePack(git: RepoGitStorage, bytes: Uint8Array, unitId: string): Promise<PackId> {
  const parsed = await parsePack(
    (async function* () {
      yield bytes;
    })(),
    {
      zlib: createWorkersZlib(),
      memory: git.memory,
      readRange: async (offset, length) => bytes.subarray(offset, offset + length),
      externalBase: async (oid) => {
        const data = objects.get(hex(oid));
        return data && { type: "blob" as const, data };
      },
    },
  );
  const idx = await writeIdx(parsed.entries, parsed.checksum, {
    createHasher: () => createSha1Hasher({ detectCollisions: false }),
  });
  const count = parsed.entries.count;
  parsed.release();
  const writer = git.packStore.beginPack();
  await writer.write(bytes);
  await writer.finish();
  await git.bucket.put(packObjectKey(git.networkId(), writer.packId, "idx"), idx.bytes);
  idx.release();
  git.context.storage.sql.exec(
    "UPDATE packs SET object_count = ?, unit_id = ? WHERE pack_id = ?",
    count,
    unitId,
    writer.packId,
  );
  return writer.packId;
}

/** Stores A, T and C, all live; returns the sources a collection would rewrite. */
async function storeLayout(
  git: RepoGitStorage,
  order: "A T" | "T A",
  /** Adds a blob no ref reaches to A and to T, so a collection rewrites both. */
  withGarbage = false,
): Promise<PackId[]> {
  const chain: Entry[] = [{ kind: "blob", data: versions[0] as Uint8Array }];
  for (let i = 1; i <= MAX; i++) chain.push({ kind: "ofs", base: i - 1, delta: delta(i - 1, i) });
  const garbage = (n: number): Entry[] =>
    withGarbage ? [{ kind: "blob", data: unreachable[n] as Uint8Array }] : [];
  const a = await storePack(git, buildPack([...chain, ...garbage(0)]), "unit-a");
  const t = await storePack(
    git,
    buildPack([
      { kind: "ref", baseOid: oids[MAX] as string, delta: delta(MAX, MAX + 1) },
      ...garbage(1),
    ]),
    "unit-t",
  );
  const c = await storePack(
    git,
    buildPack([{ kind: "blob", data: versions[MAX] as Uint8Array }]),
    "unit-t",
  );
  const result = git.refStore.commitSync({
    addPacks: [a, t, c],
    removePacks: [],
    refUpdates: [],
    expectedVersion: git.refStore.readRefsSync().version,
  });
  if (!result.ok) throw new Error(`commit failed: ${JSON.stringify(result)}`);
  return order === "A T" ? [a, t] : [t, a];
}

/** Every object of the output, each read by a new reader over the output alone. */
async function readCold(git: RepoGitStorage, packId: PackId): Promise<string[]> {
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
      if (hex(object?.bytes ?? new Uint8Array()) !== hex(objects.get(oid) ?? new Uint8Array()))
        throw new Error(`${oid} read back with other contents`);
      read.push(oid);
    } finally {
      reader.release();
    }
  }
  return read.sort();
}

/** Runs slices until the output is done; `between` may change the saved state. */
async function rewrite(
  git: RepoGitStorage,
  sources: PackId[],
  sliceObjects: number,
  between?: (state: RewriteState, slice: number, runId: string) => Promise<void>,
) {
  const runId = newRunId(git);
  const context = {
    git,
    policy: testPolicy({ sliceObjects }),
    run: { runId, networkId: git.networkId() },
    holder: "test",
    counter: { calls: 0 },
    deadline: Number.POSITIVE_INFINITY,
  };
  let state: RewriteState | undefined;
  for (let slice = 0; slice < 200; slice++) {
    const outcome = await rewriteSlice(context, { kind: "gc", sources }, state);
    if (outcome.done) return { packId: outcome.packId, slices: slice + 1, runId };
    state = outcome.state;
    await between?.(state, slice, runId);
  }
  throw new Error("the rewrite did not finish");
}

describe("maintenance rewrite delta chains", () => {
  for (const order of ["A T", "T A"] as const) {
    it(`${order}: in one slice and across slices, every object reads back cold`, async () => {
      const { stub } = await newRepo();
      const result = await inRepo(stub, async ({ git }) => {
        const sources = await storeLayout(git, order);
        const once = await rewrite(git, sources, 1_000);
        const sliced = await rewrite(git, sources, 10);
        return {
          once: await readCold(git, once.packId),
          sliced: await readCold(git, sliced.packId),
          slices: sliced.slices,
        };
      });
      expect(result.once).toEqual([...oids].sort());
      expect(result.sliced).toEqual([...oids].sort());
      expect(result.slices).toBeGreaterThan(5);
    });
  }

  it("starts the output again when the slice cannot continue its checkpoint", async () => {
    const { stub } = await newRepo();
    const result = await inRepo(stub, async ({ git }) => {
      const sources = await storeLayout(git, "A T");
      let refused: PackId | undefined;
      const done = await rewrite(git, sources, 10, async (state, slice, runId) => {
        if (slice !== 1) return;
        // Turn the saved compaction checkpoint into a version this release refuses.
        const name = `rw-${state.packId.toLowerCase()}-${state.seq}`;
        const saved = await getScratch(git, { runId, networkId: git.networkId() }, name, {
          calls: 0,
        });
        const at = 4 + new DataView(saved.buffer, saved.byteOffset).getUint32(0);
        const changed = new Uint8Array(saved);
        changed[at + 4] = 0xee;
        await putScratch(git, { runId, networkId: git.networkId() }, name, changed, { calls: 0 });
        refused = state.packId;
      });
      return {
        refusedState: refused && git.registry.get(refused)?.state,
        restarted: refused !== undefined && done.packId !== refused,
        read: await readCold(git, done.packId),
      };
    });
    expect(result).toEqual({
      refusedState: "discarded",
      restarted: true,
      read: [...oids].sort(),
    });
  });

  it("aborts the multipart upload of an output restarted by a slice that was then lost", async () => {
    const { stub } = await newRepo();
    const result = await inRepo(stub, async ({ git }) => {
      const sources = await storeLayout(git, "A T");
      const context = {
        git,
        policy: testPolicy({ sliceObjects: 10 }),
        run: { runId: newRunId(git), networkId: git.networkId() },
        holder: "test",
        counter: { calls: 0 },
        deadline: Number.POSITIVE_INFINITY,
      };
      const first = await rewriteSlice(context, { kind: "gc", sources }, undefined);
      if (first.done) throw new Error("the first slice finished");
      // The restart discarded the output, but its multipart abort failed
      // and the slice ended before saving the new cursor.
      git.registry.transition(first.state.packId, ["pending"], "discarded");
      const lost: RewriteState = {
        ...first.state,
        upload: { ...first.state.upload, multipartId: "upload-of-the-restarted-output" },
      };
      const aborted: string[] = [];
      const bucket = git.bucket;
      (git as { bucket: R2Bucket }).bucket = new Proxy(bucket, {
        get(target, key) {
          if (key === "resumeMultipartUpload")
            return (_: string, uploadId: string) => ({
              abort: async () => {
                aborted.push(uploadId);
              },
            });
          const value = Reflect.get(target, key);
          return typeof value === "function" ? value.bind(target) : value;
        },
      });
      let next = await rewriteSlice(context, { kind: "gc", sources }, lost);
      (git as { bucket: R2Bucket }).bucket = bucket;
      while (!next.done) next = await rewriteSlice(context, { kind: "gc", sources }, next.state);
      return { aborted, read: await readCold(git, next.packId) };
    });
    expect(result).toEqual({ aborted: ["upload-of-the-restarted-output"], read: [...oids].sort() });
  });
});

const planName = (packId: PackId) => `rw-${packId.toLowerCase()}-plan`;

/** The packs `openRange` reads in each slice of `rewrite` while `run` runs. */
async function withSliceReads<R>(
  git: RepoGitStorage,
  run: (nextSlice: () => void) => Promise<R>,
): Promise<{ reads: PackId[][]; result: R }> {
  const reads: PackId[][] = [[]];
  const packStore = git.packStore;
  (git as { packStore: typeof packStore }).packStore = new Proxy(packStore, {
    get(target, key) {
      if (key === "openRange")
        return (packId: PackId, offset: number, length: number) => {
          reads.at(-1)?.push(packId);
          return target.openRange(packId, offset, length);
        };
      const value = Reflect.get(target, key);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  try {
    return { reads, result: await run(() => reads.push([])) };
  } finally {
    (git as { packStore: typeof packStore }).packStore = packStore;
  }
}

/** The number of saved-plan PUTs while `run` runs. */
async function withPlanPuts<R>(git: RepoGitStorage, run: () => Promise<R>) {
  let puts = 0;
  const bucket = git.bucket;
  (git as { bucket: R2Bucket }).bucket = new Proxy(bucket, {
    get(target, key) {
      if (key === "put")
        return (name: string, ...rest: unknown[]) => {
          if (name.endsWith("-plan")) puts++;
          return (target.put as (...args: unknown[]) => unknown)(name, ...rest);
        };
      const value = Reflect.get(target, key);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  try {
    const result = await run();
    return { puts, result };
  } finally {
    (git as { bucket: R2Bucket }).bucket = bucket;
  }
}

describe("a rewrite's saved plan", () => {
  // Layout A T, 10 objects a slice: slices 0..4 copy A's V0..V49, slice 5
  // copies V50 and V51. Planning reads T's header; copying slices 1..4 does
  // not read T.
  const copiesOnlyA = [1, 2, 3, 4];

  it("is saved by the slice that starts the output, read by the others, and deleted at the end", async () => {
    const { stub } = await newRepo();
    const result = await inRepo(stub, async ({ git }) => {
      const sources = await storeLayout(git, "A T");
      const thin = sources[1] as PackId;
      let planned: PackId | undefined;
      let savedAfterFirstSlice = false;
      const { puts, result: sliced } = await withPlanPuts(git, () =>
        withSliceReads(git, (nextSlice) =>
          rewrite(git, sources, 10, async (state, slice, runId) => {
            nextSlice();
            if (slice !== 0) return;
            planned = state.packId;
            savedAfterFirstSlice =
              (await findScratch(
                git,
                { runId, networkId: git.networkId() },
                planName(state.packId),
                { calls: 0 },
              )) !== undefined;
          }),
        ),
      );
      const { reads, result: done } = sliced;
      return {
        planPuts: puts,
        firstSliceReadsThin: reads[0]?.includes(thin),
        thinReadsWhileCopyingA: copiesOnlyA.map((s) => reads[s]?.filter((p) => p === thin).length),
        savedAfterFirstSlice,
        samePack: done.packId === planned,
        planLeft:
          (await findScratch(
            git,
            { runId: done.runId, networkId: git.networkId() },
            planName(done.packId),
            { calls: 0 },
          )) !== undefined,
        read: await readCold(git, done.packId),
      };
    });
    expect(result).toEqual({
      planPuts: 1,
      firstSliceReadsThin: true,
      thinReadsWhileCopyingA: [0, 0, 0, 0],
      savedAfterFirstSlice: true,
      samePack: true,
      planLeft: false,
      read: [...oids].sort(),
    });
  });

  it("is computed again once when the checkpoint has none, as one saved before plans were, then saved", async () => {
    const { stub } = await newRepo();
    const result = await inRepo(stub, async ({ git }) => {
      const sources = await storeLayout(git, "A T");
      const thin = sources[1] as PackId;
      let planned: PackId | undefined;
      const planFound: boolean[] = [];
      const { reads, result: done } = await withSliceReads(git, (nextSlice) =>
        rewrite(git, sources, 10, async (state, slice, runId) => {
          nextSlice();
          const name = planName(state.packId);
          if (slice === 0) {
            planned = state.packId;
            // As when the output began in the previous release: its checkpoint has no plan.
            await git.bucket.delete(scratchKeyOf({ runId, networkId: git.networkId() }, name));
          } else {
            planFound.push(
              (await findScratch(git, { runId, networkId: git.networkId() }, name, {
                calls: 0,
              })) !== undefined,
            );
          }
        }),
      );
      return {
        planFound,
        thinReadsWhileCopyingA: copiesOnlyA.map((s) => (reads[s] ?? []).includes(thin)),
        samePack: done.packId === planned,
        read: await readCold(git, done.packId),
      };
    });
    // The slice that resumes the checkpoint without a plan plans again and checks the copies
    // already written; it saves the plan, and the slices after it read the thin pack no more.
    expect(result.planFound.slice(0, 4)).toEqual([true, true, true, true]);
    expect({ ...result, planFound: undefined }).toEqual({
      planFound: undefined,
      thinReadsWhileCopyingA: [true, false, false, false],
      samePack: true,
      read: [...oids].sort(),
    });
  });

  it("starts the output again when the saved plan does not match the sources", async () => {
    const { stub } = await newRepo();
    const result = await inRepo(stub, async ({ git }) => {
      const sources = await storeLayout(git, "A T");
      let refused: PackId | undefined;
      let refusedRunId = "";
      const done = await rewrite(git, sources, 10, async (state, slice, runId) => {
        if (slice !== 1) return;
        // Damage the saved plan.
        const name = planName(state.packId);
        const changed = new Uint8Array(
          await getScratch(git, { runId, networkId: git.networkId() }, name, { calls: 0 }),
        );
        changed[7 + 26 + 7] = (changed[7 + 26 + 7] as number) ^ 1;
        await putScratch(git, { runId, networkId: git.networkId() }, name, changed, { calls: 0 });
        refused = state.packId;
        refusedRunId = runId;
      });
      return {
        refusedState: refused && git.registry.get(refused)?.state,
        restarted: refused !== undefined && done.packId !== refused,
        refusedPlanLeft:
          refused !== undefined &&
          (await findScratch(
            git,
            { runId: refusedRunId, networkId: git.networkId() },
            planName(refused),
            { calls: 0 },
          )) !== undefined,
        read: await readCold(git, done.packId),
      };
    });
    expect(result).toEqual({
      refusedState: "discarded",
      restarted: true,
      refusedPlanLeft: false,
      read: [...oids].sort(),
    });
  });
});

/** Refs to every version, so a collection keeps them and drops only the unreachable blobs. */
function refEveryVersion(git: RepoGitStorage): void {
  const result = git.refStore.commitSync({
    addPacks: [],
    removePacks: [],
    refUpdates: oids.map((oid, i) => ({
      name: `refs/tags/v${i}`,
      oldOid: null,
      newOid: oidFromHex(oid),
    })),
    expectedVersion: git.refStore.state().version,
  });
  if (!result.ok) throw new Error(`ref update failed: ${JSON.stringify(result)}`);
}

/** Aborts of multipart uploads, which all fail, and object deletes while `run` runs. */
async function withFailingAborts<R>(git: RepoGitStorage, run: () => Promise<R>) {
  const aborted: string[] = [];
  const deleted: string[][] = [];
  const bucket = git.bucket;
  (git as { bucket: R2Bucket }).bucket = new Proxy(bucket, {
    get(target, key) {
      if (key === "resumeMultipartUpload")
        return (_: string, uploadId: string) => ({
          abort: async () => {
            aborted.push(uploadId);
            throw new Error("abort failed");
          },
        });
      if (key === "delete")
        return (keys: string | string[]) => {
          deleted.push(Array.isArray(keys) ? keys : [keys]);
          return target.delete(keys);
        };
      const value = Reflect.get(target, key);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  try {
    return { aborted, deleted, result: await run() };
  } finally {
    (git as { bucket: R2Bucket }).bucket = bucket;
  }
}

/** Makes the saved checkpoint of `state` one this release refuses (another version). */
async function refuseCheckpoint(git: RepoGitStorage, runId: string, state: RewriteState) {
  const name = `rw-${state.packId.toLowerCase()}-${state.seq}`;
  const saved = await getScratch(git, { runId, networkId: git.networkId() }, name, { calls: 0 });
  const at = 4 + new DataView(saved.buffer, saved.byteOffset).getUint32(0);
  const changed = new Uint8Array(saved);
  changed[at + 4] = 0xee;
  await putScratch(git, { runId, networkId: git.networkId() }, name, changed, { calls: 0 });
}

const log = createLogger({ test: "chain-depth" });

const withMultipart = (state: RewriteState): RewriteState => ({
  ...state,
  upload: { ...state.upload, multipartId: "upload-of-the-dropped-output" },
});

describe("an output dropped after its upload's abort failed", () => {
  it("has its multipart upload aborted again when a repack gives it up", async () => {
    const { stub } = await newRepo();
    const result = await inRepo(stub, async ({ git }) => {
      const policy = testPolicy({ sliceObjects: 10 });
      const handler = repackHandler(git, () => policy, log);
      const sources = await storeLayout(git, "A T");
      const runId = newRunId(git);
      const job = (cursor: unknown, attempts: number) => ({
        jobId: "repack",
        kind: "repack" as const,
        cursor: new TextEncoder().encode(JSON.stringify(cursor)),
        attempts,
        claim: 0,
        lastAttempt: false,
      });
      const networkId = git.networkId();
      const first = await handler.runSlice(
        job({ v: 1, phase: "write", runId, networkId, sources }, 0),
      );
      if (first.done || !first.cursor) throw new Error("the first slice ended the run");
      const written = JSON.parse(new TextDecoder().decode(first.cursor)) as {
        rewrite: RewriteState;
      };
      // Its parts so far fit the saved tail; as if one part had been uploaded.
      const saved = withMultipart(written.rewrite);
      await refuseCheckpoint(git, runId, saved);
      const resumed = { ...written, rewrite: saved };
      const { aborted, deleted, result } = await withFailingAborts(git, async () => {
        await expect(handler.runSlice(job(resumed, 1))).rejects.toThrow("abort failed");
        return handler.runSlice(job(resumed, 2));
      });
      const r2Key = git.registry.get(saved.packId)?.r2Key;
      return {
        aborted,
        deletes: deleted.filter((keys) => keys.includes(r2Key as string)).length,
        output: git.registry.get(saved.packId)?.state,
        // Started again from no run, as a failed restart the next run carries.
        restarted:
          !result.done &&
          result.cursor !== null &&
          new TextDecoder().decode(result.cursor) === JSON.stringify({ restarts: 1 }),
      };
    });
    // Once by the refused checkpoint's restart, whose abort fails and fails the slice, then by
    // the discard that the second failure in a row brings.
    expect(result).toEqual({
      aborted: ["upload-of-the-dropped-output", "upload-of-the-dropped-output"],
      deletes: 1,
      output: "discarded",
      restarted: true,
    });
  });

  it("has its multipart upload aborted again when a collection gives it up", async () => {
    const { stub } = await newRepo();
    const result = await inRepo(stub, async ({ git }) => {
      const policy = testPolicy({ sliceObjects: 10 });
      const handler = gcHandler(git, () => policy, log);
      await storeLayout(git, "A T", true);
      refEveryVersion(git);
      const job = (cursor: Uint8Array | null, attempts: number) => ({
        jobId: "gc",
        kind: "gc" as const,
        cursor,
        attempts,
        claim: 0,
        lastAttempt: false,
      });
      let cursor: Uint8Array | null = null;
      let decoded: GcCursor | undefined;
      for (let slice = 0; slice < 50 && !decoded?.gcRewrite; slice++) {
        const next = await handler.runSlice(job(cursor, 0));
        if (next.done) throw new Error("the collection ended before writing");
        cursor = next.cursor;
        decoded = cursor ? (JSON.parse(new TextDecoder().decode(cursor)) as GcCursor) : undefined;
      }
      if (!decoded?.gcRewrite) throw new Error("the collection wrote no output across slices");
      const saved = withMultipart(decoded.gcRewrite);
      await refuseCheckpoint(git, decoded.runId, saved);
      const resumed = new TextEncoder().encode(JSON.stringify({ ...decoded, gcRewrite: saved }));
      const { aborted, result } = await withFailingAborts(git, async () => {
        await expect(handler.runSlice(job(resumed, 1))).rejects.toThrow("abort failed");
        return handler.runSlice(job(resumed, 2));
      });
      const after =
        !result.done && result.cursor
          ? (JSON.parse(new TextDecoder().decode(result.cursor)) as GcCursor)
          : undefined;
      return {
        aborted,
        output: git.registry.get(saved.packId)?.state,
        restarted: after !== undefined && after.gcRewrite === undefined,
      };
    });
    expect(result).toEqual({
      aborted: ["upload-of-the-dropped-output", "upload-of-the-dropped-output"],
      output: "discarded",
      restarted: true,
    });
  });
});
