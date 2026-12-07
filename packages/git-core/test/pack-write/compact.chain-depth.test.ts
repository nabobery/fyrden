import fc from "fast-check";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { BitSet } from "../../src/graph/bitset.js";
import { createSha1Hasher, Sha1 } from "../../src/hash/sha1.js";
import { concatBytes } from "../../src/object/bytes.js";
import { oidFromHex } from "../../src/object/oid.js";
import { decodeEntryHeader } from "../../src/pack/entry-header.js";
import { PackIdx } from "../../src/pack/idx-read.js";
import { writeIdx } from "../../src/pack/idx-write.js";
import { DEFAULT_PACK_LIMITS } from "../../src/pack/parse.js";
import {
  Compaction,
  type CompactionSource,
  RESOLVE_MAX_DELTA_DEPTH,
} from "../../src/pack-write/compact.js";
import { CompactionPlan } from "../../src/pack-write/compaction-plan.js";
import { PackBuilder } from "../../src/pack-write/pack-builder.js";
import { WindowReader } from "../../src/pack-write/window-reader.js";
import { ObjectReader } from "../../src/reader/object-reader.js";
import { createMemoryRepoStore } from "../../testing/fakes/memory-repo-store.js";
import { createGitSandbox, type GitSandbox } from "../../testing/git-cli.js";
import { gitIndexPack, hex } from "../../testing/git-oracle.js";
import { buildPack, gitOid, makeDelta, type PackEntrySpec, text } from "../pack/pack-builder.js";
import { parseBytes } from "../pack/parse-helpers.js";
import { budget, memorySink, zlib } from "./support.js";

/*
 * The reader refuses a delta chain longer than `maxDeltaDepth` (50), so a
 * compacted pack must never hold one. Layout: pack A holds V0 whole and
 * V1..V50 as an OFS_DELTA chain (50 deep, the most the reader takes); a
 * thin pack T holds V51 as a REF_DELTA of V50. T's completion pack (V50
 * whole) is not a source, as when GC rewrites only packs holding
 * unreachable objects. Copied as is, V51 would sit 51 deep.
 */

const MAX = DEFAULT_PACK_LIMITS.maxDeltaDepth;

const versions = Array.from({ length: MAX + 2 }, (_, i) =>
  text(`${"line of the file\n".repeat(40)}version ${i}\n`),
);
const oids = versions.map((v) => gitOid("blob", v));
/** Blobs a keep set leaves out (unreachable, as GC finds them). */
const unreachable = [text("left out of the first pack\n"), text("left out of the thin pack\n")];
/** Many objects, each a REF_DELTA of V50 in one thin pack: each one is cut. */
const branches = Array.from({ length: 40 }, (_, k) =>
  text(`${"line of the file\n".repeat(40)}version 51, branch ${k}\n`),
);
const objects = new Map(
  [...versions, ...unreachable, ...branches].map((data) => [
    gitOid("blob", data),
    { type: "blob" as const, data },
  ]),
);

/** V0 whole, then V1..V(n) each an OFS_DELTA of the one before, then `extra` whole. */
function chainPack(n: number, extra: readonly Uint8Array[] = []) {
  const entries: PackEntrySpec[] = [{ kind: "blob", data: versions[0] as Uint8Array }];
  for (let i = 1; i <= n; i++) {
    entries.push({
      kind: "ofs",
      base: i - 1,
      delta: makeDelta(versions[i - 1] as Uint8Array, versions[i] as Uint8Array),
    });
  }
  for (const data of extra) entries.push({ kind: "blob", data });
  return buildPack(entries);
}

const delta = (from: number, to: number) =>
  makeDelta(versions[from] as Uint8Array, versions[to] as Uint8Array);

const builtA = chainPack(MAX);
const builtT = buildPack([
  {
    kind: "ref",
    baseOid: oids[MAX] as string,
    delta: makeDelta(versions[MAX] as Uint8Array, versions[MAX + 1] as Uint8Array),
  },
]);
const A = builtA.bytes;
const T = builtT.bytes;
/** As A and T, each with a blob the keep sets leave out. */
const AU = chainPack(MAX, [unreachable[0] as Uint8Array]).bytes;
const TU = buildPack([
  { kind: "ref", baseOid: oids[MAX] as string, delta: delta(MAX, MAX + 1) },
  { kind: "blob", data: unreachable[1] as Uint8Array },
]).bytes;
/**
 * The cut lands on an OFS_DELTA: A49 holds V0..V49; T2 holds V50 as a
 * REF_DELTA of V49 (50 deep once copied) and V51 as an OFS_DELTA of V50.
 */
const A49 = chainPack(MAX - 1).bytes;
const T2 = buildPack([
  { kind: "ref", baseOid: oids[MAX - 1] as string, delta: delta(MAX - 1, MAX) },
  { kind: "ofs", base: 0, delta: delta(MAX, MAX + 1) },
]).bytes;
/** The branches, stored in an order unrelated to their `.idx` (oid) order. */
const TB = buildPack(
  branches.map((data) => ({
    kind: "ref" as const,
    baseOid: oids[MAX] as string,
    delta: makeDelta(versions[MAX] as Uint8Array, data),
  })),
).bytes;
const B = buildPack([{ kind: "blob", data: unreachable[0] as Uint8Array }]).bytes;
/** T's completion pack: V50 whole. */
const C = buildPack([{ kind: "blob", data: versions[MAX] as Uint8Array }]).bytes;
const leftOut = new Set(unreachable.map((data) => gitOid("blob", data)));

async function storePacks(packs: readonly Uint8Array[]) {
  const repo = createMemoryRepoStore();
  const sources: CompactionSource[] = [];
  for (const bytes of packs) {
    const { pack } = await parseBytes(bytes, {
      externalBase: async (oid) => objects.get(hex(oid)),
    });
    const idx = await writeIdx(pack.entries, pack.checksum, {
      createHasher: () => createSha1Hasher({ detectCollisions: false }),
    });
    pack.release();
    const writer = repo.packStore.beginPack();
    await writer.write(bytes);
    const info = await writer.finish();
    sources.push({ packId: info.packId, packLength: bytes.length, idx: PackIdx.parse(idx.bytes) });
  }
  return { repo, sources };
}

/**
 * Compacts in one go, or in slices of `slice` entries through checkpoints.
 * `drop`: objects the sources' keep sets leave out. `plan`: each resume
 * gets the plan saved at the start, or recomputes it.
 */
async function compact(
  packs: readonly Uint8Array[],
  slice = Number.POSITIVE_INFINITY,
  drop: ReadonlySet<string> = new Set(),
  plan: "saved" | "recomputed" = "saved",
) {
  const stored = await storePacks(packs);
  const { repo } = stored;
  const sources = stored.sources.map((source) => {
    if (drop.size === 0) return source;
    const keep = new BitSet(source.idx.count);
    for (let p = 0; p < source.idx.count; p++) if (!drop.has(hex(source.idx.oidAt(p)))) keep.set(p);
    return { ...source, keep };
  });
  const parts: Uint8Array[] = [];
  let sink = memorySink();
  let reader: Promise<ObjectReader> | undefined;
  const options = () => ({
    read: repo.packStore.openRange.bind(repo.packStore),
    sink,
    zlib,
    memory: budget(),
    resolveObject: async (oid: Uint8Array) => {
      // As maintenance does: an object reader over the sources alone.
      reader ??= ObjectReader.open({
        view: {
          scope: "net-chain-depth",
          packs: sources.map((s) => ({ packId: s.packId, bytes: s.packLength, idx: s.idx })),
        },
        packStore: repo.packStore,
        zlib,
        memory: budget(),
        limits: { maxDeltaDepth: RESOLVE_MAX_DELTA_DEPTH },
      });
      const found = await (await reader).readObject(oid);
      return found && { type: found.type, data: found.bytes };
    },
  });
  let job = await Compaction.start(sources, options());
  const savedPlan = plan === "saved" ? job.savePlan() : undefined;
  while (!(await job.run(slice))) {
    const saved = await job.checkpoint();
    job.release();
    parts.push(sink.bytes());
    sink = memorySink();
    job = await Compaction.resume(sources, saved, {
      ...options(),
      ...(savedPlan ? { plan: savedPlan } : {}),
    });
  }
  const done = await job.finish();
  parts.push(sink.bytes());
  return { bytes: concatBytes(parts), idx: done.idx.bytes };
}

/**
 * Reads every object of the pack, each through a new reader (no delta base
 * cached), and checks the pack holds exactly `expected` (hex oids).
 */
async function readEachCold(
  bytes: Uint8Array,
  idxBytes: Uint8Array,
  expected: readonly string[],
): Promise<void> {
  const repo = createMemoryRepoStore();
  const writer = repo.packStore.beginPack();
  await writer.write(bytes);
  const { packId } = await writer.finish();
  const idx = PackIdx.parse(idxBytes);
  const held = Array.from({ length: idx.count }, (_, p) => hex(idx.oidAt(p)));
  expect(new Set(held)).toEqual(new Set(expected));
  for (const oid of held) {
    const reader = await ObjectReader.open({
      view: { scope: "net-chain-depth", packs: [{ packId, bytes: bytes.length, idx }] },
      packStore: repo.packStore,
      zlib,
      memory: budget(),
    });
    try {
      const object = await reader.readObject(oidFromHex(oid));
      expect(object?.type, oid).toBe("blob");
      expect(hex(object?.bytes ?? new Uint8Array()), oid).toBe(
        hex(objects.get(oid)?.data ?? new Uint8Array()),
      );
    } finally {
      reader.release();
    }
  }
}

/** The number of delta entries in the pack. */
function deltaCount(bytes: Uint8Array, idxBytes: Uint8Array): number {
  const idx = PackIdx.parse(idxBytes);
  let n = 0;
  for (let p = 0; p < idx.count; p++) {
    const header = decodeEntryHeader(bytes, idx.offsetAt(p), idx.offsetAt(p), bytes.length);
    if (header?.kind === "ofs-delta" || header?.kind === "ref-delta") n++;
  }
  return n;
}

const sandboxes: GitSandbox[] = [];
afterAll(() => Promise.all(sandboxes.map((s) => s.dispose())));

describe("compaction never writes a delta chain longer than the reader takes", () => {
  let empty: GitSandbox;
  beforeAll(async () => {
    empty = await createGitSandbox();
    sandboxes.push(empty);
    await empty.git(["init", "-q"]);
  });

  const all = oids;
  const layouts: Record<string, { packs: Uint8Array[]; drop?: Set<string>; expected: string[] }> = {
    "A T": { packs: [A, T], expected: all },
    "T A": { packs: [T, A], expected: all },
    "A T, keep sets": { packs: [AU, TU], drop: leftOut, expected: all },
    "T A, keep sets": { packs: [TU, AU], drop: leftOut, expected: all },
    "A49 T2 (cut on an OFS_DELTA)": { packs: [A49, T2], expected: all },
    "T2 A49 (cut on an OFS_DELTA)": { packs: [T2, A49], expected: all },
  };
  for (const [name, { packs, drop, expected }] of Object.entries(layouts)) {
    it(`${name}: every object reads back through a cold reader, one delta written whole`, async () => {
      const { bytes, idx } = await compact(packs, Number.POSITIVE_INFINITY, drop);
      await readEachCold(bytes, idx, expected);
      expect(deltaCount(bytes, idx)).toBe(MAX);
      expect(hex(await gitIndexPack(empty, bytes, ["--strict"]))).toBe(hex(idx));
    });

    it(`${name}: the same bytes across checkpoints, with the plan saved or recomputed`, async () => {
      const once = await compact(packs, Number.POSITIVE_INFINITY, drop);
      for (const plan of ["saved", "recomputed"] as const) {
        for (const slice of [1, 10]) {
          const { bytes, idx } = await compact(packs, slice, drop, plan);
          expect(hex(bytes), `${plan} plan, slice ${slice}`).toBe(hex(once.bytes));
          await readEachCold(bytes, idx, expected);
        }
      }
    });
  }

  it("a checkpoint the previous release saved past the 51st delta is refused", async () => {
    for (const [name, packs] of Object.entries({ "A T": [A, T], "T A": [T, A] })) {
      const { repo, sources } = await storePacks(packs);
      const saved = await previousReleaseCheckpoint(name === "A T", sources);
      await expect(
        Compaction.resume(sources, saved, {
          read: repo.packStore.openRange.bind(repo.packStore),
          sink: memorySink(),
          zlib,
          memory: budget(),
        }),
        name,
      ).rejects.toMatchObject({
        code: "bad-checkpoint",
        message: expect.stringContaining(`copied as a delta that passes ${MAX} deltas`),
      });
    }
  });

  it("checks a checkpoint's cut entries with a read per window, not per entry", async () => {
    const { repo, sources } = await storePacks([A, TB, B]);
    const openRange = repo.packStore.openRange.bind(repo.packStore);
    let reads = 0;
    const read = (packId: string, offset: number, length: number) => {
      reads++;
      return openRange(packId as never, offset, length);
    };
    const options = (sink: ReturnType<typeof memorySink>) => ({
      read,
      sink,
      zlib,
      memory: budget(),
      resolveObject: async (oid: Uint8Array) => objects.get(hex(oid)),
    });
    const job = await Compaction.start(sources, options(memorySink()));
    // A and every branch are written (the branches whole); B is left.
    expect(await job.run(MAX + 1 + branches.length)).toBe(false);
    const saved = await job.checkpoint();
    job.release();
    reads = 0;
    const resumed = await Compaction.resume(sources, saved, options(memorySink()));
    resumed.release();
    // One window per source for the plan's headers, one for the branches' check.
    expect(reads).toBeLessThanOrEqual(sources.length + 1);
  });

  it("a saved plan keeps the same copy of an object stored twice, one copy a delta", async () => {
    // V50 is a delta in A and whole in C: the whole copy is kept, and V51
    // is copied as a delta of it. A plan that lost which entries are
    // deltas would keep A's copy instead.
    const packs = [A, T, C];
    const once = await compact(packs);
    expect(deltaCount(once.bytes, once.idx)).toBe(MAX);
    for (const slice of [1, 10]) {
      const { bytes, idx } = await compact(packs, slice);
      expect(hex(bytes), `slice ${slice}`).toBe(hex(once.bytes));
      await readEachCold(bytes, idx, oids);
    }
  });

  it("resumes from a saved plan without reading the sources", async () => {
    const { repo, sources } = await storePacks([A, TB, B]);
    const openRange = repo.packStore.openRange.bind(repo.packStore);
    let reads = 0;
    const read = (packId: string, offset: number, length: number) => {
      reads++;
      return openRange(packId as never, offset, length);
    };
    const options = () => ({
      read,
      sink: memorySink(),
      zlib,
      memory: budget(),
      resolveObject: async (oid: Uint8Array) => objects.get(hex(oid)),
    });
    const job = await Compaction.start(sources, options());
    const plan = job.savePlan();
    // Past every cut branch: without a saved plan, resuming reads them again.
    expect(await job.run(MAX + 1 + branches.length)).toBe(false);
    const saved = await job.checkpoint();
    job.release();
    reads = 0;
    const resumed = await Compaction.resume(sources, saved, { ...options(), plan });
    expect(reads).toBe(0);
    resumed.release();
    reads = 0;
    (await Compaction.resume(sources, saved, options())).release();
    expect(reads).toBeGreaterThan(0);
  });

  it("refuses a saved plan that does not match the sources, before reading them", async () => {
    const { repo, sources } = await storePacks([A, T]);
    let reads = 0;
    const read = (packId: string, offset: number, length: number) => {
      reads++;
      return repo.packStore.openRange(packId as never, offset, length);
    };
    const options = () => ({
      read,
      sink: memorySink(),
      zlib,
      memory: budget(),
      resolveObject: async (oid: Uint8Array) => objects.get(hex(oid)),
    });
    const job = await Compaction.start(sources, options());
    const plan = job.savePlan();
    expect(await job.run(10)).toBe(false);
    const saved = await job.checkpoint();
    job.release();
    const planOf = async (other: readonly CompactionSource[]) => {
      const started = await Compaction.start(other, options());
      const bytes = started.savePlan();
      started.release();
      return bytes;
    };
    /** `plan` with one bit changed and its checksum made to match. */
    const flipped = (i: number, bit = 0) => {
      const bytes = new Uint8Array(plan);
      bytes[i] = (bytes[i] as number) ^ (1 << bit);
      return resigned(bytes);
    };
    const first = sources[0] as CompactionSource;
    const cutsAt = plan.length - 20 - 8;
    expect(plan.subarray(cutsAt, cutsAt + 8).some((b) => b !== 0)).toBe(true);
    // V0 (whole) is entry `v0` of A, the first source.
    const v0 = Array.from({ length: first.idx.count }, (_, p) => hex(first.idx.oidAt(p))).indexOf(
      oids[0] as string,
    );
    const allButFirst = new BitSet(first.idx.count);
    for (let p = 1; p < first.idx.count; p++) allButFirst.set(p);
    // Layout: magic (4), version (1), source count (2), then per source its
    // pack id (26), length (8) and entry count (4); then the object count
    // (4), three bit sets and a 20-byte checksum.
    const mismatched: Record<string, Uint8Array> = {
      empty: new Uint8Array(),
      "another version": flipped(4),
      "another pack id": flipped(7),
      "another pack length": flipped(7 + 26 + 7),
      truncated: plan.subarray(0, plan.length - 1),
      "for the sources in another order": await planOf([...sources].reverse()),
      "for another keep set": await planOf([{ ...first, keep: allButFirst }, ...sources.slice(1)]),
      // The last bit set (cuts) is 8 bytes for 52 entries, little-endian 32-bit words.
      "a cut on an entry written whole": flipped(cutsAt + (v0 >> 5) * 4 + ((v0 & 31) >> 3), v0 & 7),
      // V51's cut is needed, and cannot be told from the indexes: the checksum catches it.
      "V51's cut lost in storage": (() => {
        const bytes = new Uint8Array(plan);
        bytes.fill(0, cutsAt, cutsAt + 8);
        return bytes;
      })(),
    };
    for (const [name, bad] of Object.entries(mismatched)) {
      reads = 0;
      await expect(
        Compaction.resume(sources, saved, { ...options(), plan: bad }),
        name,
      ).rejects.toMatchObject({ code: "bad-checkpoint", message: expect.stringContaining("plan") });
      expect(reads, name).toBe(0);
    }
  });

  it("keeps a chain of exactly the limit as deltas", async () => {
    const { bytes, idx } = await compact([A]);
    expect(deltaCount(bytes, idx)).toBe(MAX);
    await readEachCold(bytes, idx, oids.slice(0, MAX + 1));
  });
});

describe("saved compaction plans", () => {
  const packs = [AU, TU, C, A49];
  const planOptions = (repo: Awaited<ReturnType<typeof storePacks>>["repo"]) => ({
    reader: new WindowReader(repo.packStore.openRange.bind(repo.packStore), 1 << 20, budget()),
  });
  const keepSets = fc.array(fc.option(fc.array(fc.boolean(), { minLength: 60, maxLength: 60 })), {
    minLength: packs.length,
    maxLength: packs.length,
  });

  it("restore gives the plan build gives, for any keep sets", async () => {
    const { repo, sources } = await storePacks(packs);
    await fc.assert(
      fc.asyncProperty(keepSets, async (keeps) => {
        const kept = sources.map((source, s) => {
          const bits = keeps[s];
          if (!bits) return source;
          const keep = new BitSet(source.idx.count);
          for (let p = 0; p < source.idx.count; p++) if (bits[p]) keep.set(p);
          return { ...source, keep };
        });
        const { reader } = planOptions(repo);
        const built = await CompactionPlan.build(kept, reader, budget());
        reader.release();
        const restored = await CompactionPlan.restore(kept, built.serialize(), budget());
        try {
          expect(hex(restored.serialize())).toBe(hex(built.serialize()));
          expect(restored.objectCount).toBe(built.objectCount);
          expect([...restored.outIndex]).toEqual([...built.outIndex]);
          expect([...restored.canonical]).toEqual([...built.canonical]);
          for (let g = 0; g < built.total; g++) {
            expect(restored.isCut(g), `entry ${g}`).toBe(built.isCut(g));
            expect(restored.isKnownDelta(g), `entry ${g}`).toBe(built.isKnownDelta(g));
          }
        } finally {
          built.release();
          restored.release();
        }
      }),
      { numRuns: 40 },
    );
  });

  it("refuses any changed byte or any shorter or longer copy", async () => {
    const { repo, sources } = await storePacks(packs);
    const { reader } = planOptions(repo);
    const built = await CompactionPlan.build(sources, reader, budget());
    reader.release();
    const plan = built.serialize();
    built.release();
    const changed = fc.oneof(
      fc
        .record({
          at: fc.integer({ min: 0, max: plan.length - 1 }),
          xor: fc.integer({ min: 1, max: 255 }),
        })
        .map(({ at, xor }) => {
          const bytes = new Uint8Array(plan);
          bytes[at] = (bytes[at] as number) ^ xor;
          return bytes;
        }),
      fc.integer({ min: 0, max: plan.length - 1 }).map((n) => plan.slice(0, n)),
      fc.uint8Array({ minLength: 1, maxLength: 8 }).map((extra) => concatBytes([plan, extra])),
    );
    await fc.assert(
      fc.asyncProperty(changed, async (bytes) => {
        await expect(CompactionPlan.restore(sources, bytes, budget())).rejects.toMatchObject({
          code: "bad-checkpoint",
        });
      }),
      { numRuns: 200 },
    );
  });
});

/** A saved plan whose last 20 bytes are made the SHA-1 of the rest again. */
function resigned(bytes: Uint8Array): Uint8Array {
  const at = bytes.length - 20;
  bytes.set(new Sha1({ detectCollisions: false }).update(bytes.subarray(0, at)).digest(), at);
  return bytes;
}

/** An entry of a built pack, as compaction copies it. */
function entryOf(built: ReturnType<typeof buildPack>, i: number, oid: string) {
  const offset = built.offsets[i] as number;
  const end = built.offsets[i + 1] ?? built.trailerOffset;
  return { oid: oidFromHex(oid), offset, bytes: built.bytes.subarray(offset, end) };
}

/**
 * The checkpoint the previous release saves once it has copied V51 as a
 * REF_DELTA of V50: with A first, after all 52 entries but the trailer;
 * with T first, after V51 alone. Its compaction header names `sources`.
 */
async function previousReleaseCheckpoint(
  aFirst: boolean,
  sources: readonly CompactionSource[],
): Promise<Uint8Array> {
  const builder = await PackBuilder.start(MAX + 2, {
    sink: memorySink(),
    zlib,
    memory: budget(),
  });
  const v51 = entryOf(builtT, 0, oids[MAX + 1] as string);
  if (aFirst) {
    const at: number[] = [];
    for (let i = 0; i <= MAX; i++) {
      const entry = entryOf(builtA, i, oids[i] as string);
      at.push(
        i === 0
          ? await builder.copyEntry(entry)
          : await builder.copyEntry(entry, {
              oid: oidFromHex(oids[i - 1] as string),
              offset: at[i - 1],
            }),
      );
    }
  }
  await builder.copyEntry(v51, { oid: oidFromHex(oids[MAX] as string) });
  const writer = await builder.checkpoint();
  builder.release();
  const header = new Uint8Array(7 + sources.length * 34);
  const view = new DataView(header.buffer);
  header.set([0x46, 0x50, 0x43, 0x43, 1]);
  view.setUint16(5, sources.length);
  sources.forEach((source, i) => {
    for (let c = 0; c < 26; c++) header[7 + i * 34 + c] = source.packId.charCodeAt(c);
    view.setFloat64(7 + i * 34 + 26, source.packLength);
  });
  return concatBytes([header, writer]);
}
