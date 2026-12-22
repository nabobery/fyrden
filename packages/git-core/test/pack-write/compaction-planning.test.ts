import fc from "fast-check";
import { afterAll, describe, expect, it } from "vitest";
import { BitSet } from "../../src/graph/bitset.js";
import { concatBytes } from "../../src/object/bytes.js";
import { DEFAULT_PACK_LIMITS } from "../../src/pack/parse.js";
import { Compaction, type CompactionSource } from "../../src/pack-write/compact.js";
import { CompactionPlanning } from "../../src/pack-write/compaction-planning.js";
import type { MemoryBudget, MemoryReservation } from "../../src/ports/memory-budget.js";
import { createGitSandbox, type GitSandbox } from "../../testing/git-cli.js";
import { gitIndexPack, hex } from "../../testing/git-oracle.js";
import { buildPack, gitOid, makeDelta, type PackEntrySpec, text } from "../pack/pack-builder.js";
import { budget, compactStored, memorySink, noise, storePacks, zlib } from "./support.js";

/*
 * Planning a compaction reads the header of every entry not left out. Done
 * in steps, it stops before a range read once its caller says so, saves
 * its place, and continues from it without reading again what it read.
 * The plan it ends with is the one `Compaction.start` would have made, so
 * the pack written from it is byte for byte the same.
 *
 * Layout: A holds V0 whole and V1..V50 as an OFS_DELTA chain (the most the
 * reader takes); T holds V51 as a REF_DELTA of V50 (cut once copied) and
 * a blob left out by keep sets; C holds V50 whole (a duplicate) and the
 * fillers; D holds a REF_DELTA whose base no source holds.
 */

const MAX = DEFAULT_PACK_LIMITS.maxDeltaDepth;
const versions = Array.from({ length: MAX + 2 }, (_, i) =>
  text(`${noise(7, 600)}\n${"line of the file\n".repeat(20)}version ${i}\n`),
);
const oids = versions.map((v) => gitOid("blob", v));
const fillers = Array.from({ length: 40 }, (_, i) => text(`${noise(100 + i, 300)}\n`));
const outside = text(`${noise(3, 600)}\nbase no source holds\n`);
const onOutside = text(`${noise(3, 600)}\nbase no source holds, changed\n`);
const leftOut = text("left out by the keep sets\n");
const objects = new Map(
  [...versions, ...fillers, outside, onOutside, leftOut].map((data) => [
    gitOid("blob", data),
    { type: "blob" as const, data },
  ]),
);

const chain: PackEntrySpec[] = [{ kind: "blob", data: versions[0] as Uint8Array }];
for (let i = 1; i <= MAX; i++)
  chain.push({
    kind: "ofs",
    base: i - 1,
    delta: makeDelta(versions[i - 1] as Uint8Array, versions[i] as Uint8Array),
  });
const A = buildPack(chain).bytes;
const T = buildPack([
  {
    kind: "ref",
    baseOid: oids[MAX] as string,
    delta: makeDelta(versions[MAX] as Uint8Array, versions[MAX + 1] as Uint8Array),
  },
  { kind: "blob", data: leftOut },
]).bytes;
const C = buildPack([
  { kind: "blob", data: versions[MAX] as Uint8Array },
  ...fillers.map((data) => ({ kind: "blob" as const, data })),
]).bytes;
const D = buildPack([
  { kind: "ref", baseOid: gitOid("blob", outside), delta: makeDelta(outside, onOutside) },
]).bytes;
const PACKS = [A, T, C, D];
const LEFT_OUT = gitOid("blob", leftOut);

/** A budget that tells how many bytes its reservations hold. */
function tracked(): MemoryBudget & { held(): number } {
  const inner = budget();
  let held = 0;
  const wrap = (r: MemoryReservation): MemoryReservation => {
    held += r.bytes;
    let released = false;
    return {
      bytes: r.bytes,
      release() {
        if (released) return;
        released = true;
        held -= r.bytes;
        r.release();
      },
    };
  };
  return {
    held: () => held,
    reserve: async (bytes, signal) => wrap(await inner.reserve(bytes, signal)),
    tryReserve: (bytes) => {
      const r = inner.tryReserve(bytes);
      return r && wrap(r);
    },
  };
}

type Stored = Awaited<ReturnType<typeof storePacks>>;

async function stored(packs: readonly Uint8Array[] = PACKS): Promise<Stored> {
  return storePacks(packs, objects);
}

/** The sources, each left out of the entries `drop` names. */
function withKeep(sources: readonly CompactionSource[], drop: ReadonlySet<string>) {
  return sources.map((source) => {
    if (drop.size === 0) return source;
    const keep = new BitSet(source.idx.count);
    for (let p = 0; p < source.idx.count; p++) if (!drop.has(hex(source.idx.oidAt(p)))) keep.set(p);
    return { ...source, keep };
  });
}

/** A range read that counts its calls. */
function counted(store: Stored) {
  const counter = { reads: 0 };
  return {
    counter,
    read: (packId: string, offset: number, length: number) => {
      counter.reads++;
      return store.read(packId as never, offset, length);
    },
  };
}

/** The plan `Compaction.start` makes, and the range reads it took. */
async function oneShot(store: Stored, sources: readonly CompactionSource[], readBytes: number) {
  const { counter, read } = counted(store);
  const job = await Compaction.start(sources, {
    read,
    sink: memorySink(),
    zlib,
    memory: budget(),
    readBytes,
  });
  const plan = job.savePlan();
  job.release();
  return { plan, reads: counter.reads };
}

/** Plans in steps of at most `perStep[i]` range reads, each step resumed from the last checkpoint. */
async function planInSteps(
  store: Stored,
  sources: readonly CompactionSource[],
  readBytes: number,
  perStep: readonly number[],
) {
  const { counter, read } = counted(store);
  const options = { read, memory: budget(), readBytes };
  let planning = await CompactionPlanning.start(sources, options);
  const stepReads: number[] = [];
  let steps = 0;
  for (;;) {
    const limit = perStep[steps % perStep.length] as number;
    const before = counter.reads;
    const done = await planning.run(() => counter.reads - before >= limit);
    stepReads.push(counter.reads - before);
    steps++;
    if (done) break;
    if (steps > 10_000) throw new Error("planning did not finish");
    const saved = planning.checkpoint();
    planning.release();
    planning = await CompactionPlanning.resume(sources, saved, options);
  }
  const plan = planning.finish();
  return { plan, reads: counter.reads, stepReads, steps };
}

const sandboxes: GitSandbox[] = [];
afterAll(() => Promise.all(sandboxes.map((s) => s.dispose())));

describe("compaction planning in steps", () => {
  it("ends with the plan Compaction.start makes, reading each window about once", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.shuffledSubarray([0, 1, 2, 3], { minLength: 1 }),
        fc.boolean(),
        fc.constantFrom(64, 200, 1024, 8 * 1024 * 1024),
        fc.array(fc.integer({ min: 1, max: 4 }), { minLength: 1, maxLength: 4 }),
        async (which, dropSome, readBytes, perStep) => {
          const store = await stored(which.map((i) => PACKS[i] as Uint8Array));
          const sources = withKeep(store.sources, new Set(dropSome ? [LEFT_OUT] : []));
          const once = await oneShot(store, sources, readBytes);
          const stepped = await planInSteps(store, sources, readBytes, perStep);
          expect(hex(stepped.plan)).toBe(hex(once.plan));
          // A step stops before the read past its limit.
          stepped.stepReads.forEach((n, i) => {
            expect(n).toBeLessThanOrEqual(perStep[i % perStep.length] as number);
          });
          // Nothing read again but the window a resumed step starts in.
          expect(stepped.reads).toBeLessThanOrEqual(once.reads + stepped.steps - 1);
        },
      ),
      { numRuns: 60 },
    );
  });

  it("saves a checkpoint that resumes to the same checkpoint", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: 0, max: 40 }),
        fc.constantFrom(64, 333),
        async (reads, readBytes) => {
          const store = await stored();
          const sources = withKeep(store.sources, new Set([LEFT_OUT]));
          const { counter, read } = counted(store);
          const options = { read, memory: budget(), readBytes };
          const planning = await CompactionPlanning.start(sources, options);
          await planning.run(() => counter.reads >= reads);
          const saved = planning.checkpoint();
          planning.release();
          const before = counter.reads;
          const resumed = await CompactionPlanning.resume(sources, saved, options);
          expect(counter.reads).toBe(before);
          expect(hex(resumed.checkpoint())).toBe(hex(saved));
          resumed.release();
        },
      ),
      { numRuns: 40 },
    );
  });

  it("refuses a damaged or truncated checkpoint before reading anything", async () => {
    const store = await stored();
    const sources = store.sources;
    const { counter, read } = counted(store);
    const options = { read, memory: budget(), readBytes: 200 };
    const planning = await CompactionPlanning.start(sources, options);
    await planning.run(() => counter.reads >= 6);
    const saved = planning.checkpoint();
    planning.release();
    await fc.assert(
      fc.asyncProperty(
        fc.oneof(
          fc
            .tuple(fc.nat({ max: saved.length - 1 }), fc.integer({ min: 0, max: 7 }))
            .map(([at, bit]) => {
              const bytes = new Uint8Array(saved);
              bytes[at] = (bytes[at] as number) ^ (1 << bit);
              return bytes;
            }),
          fc.nat({ max: saved.length - 1 }).map((n) => saved.subarray(0, n)),
          fc.uint8Array({ minLength: 1, maxLength: 64 }).map((tail) => concatBytes([saved, tail])),
        ),
        async (bad) => {
          const before = counter.reads;
          await expect(CompactionPlanning.resume(sources, bad, options)).rejects.toMatchObject({
            code: "bad-checkpoint",
          });
          expect(counter.reads).toBe(before);
        },
      ),
      { numRuns: 200 },
    );
  });

  it("refuses a checkpoint of other sources or keep sets", async () => {
    const store = await stored();
    const { counter, read } = counted(store);
    const options = { read, memory: budget(), readBytes: 200 };
    const planning = await CompactionPlanning.start(store.sources, options);
    await planning.run(() => counter.reads >= 3);
    const saved = planning.checkpoint();
    planning.release();
    const others: Record<string, readonly CompactionSource[]> = {
      "in another order": [...store.sources].reverse(),
      "fewer sources": store.sources.slice(1),
      "another keep set": withKeep(store.sources, new Set([LEFT_OUT])),
      "another length": [
        { ...(store.sources[0] as CompactionSource), packLength: A.length + 1 },
        ...store.sources.slice(1),
      ],
    };
    for (const [name, other] of Object.entries(others)) {
      await expect(CompactionPlanning.resume(other, saved, options), name).rejects.toMatchObject({
        code: "bad-checkpoint",
      });
    }
  });

  it("makes no progress when told to stop at once, and saves where it is", async () => {
    const store = await stored();
    const { counter, read } = counted(store);
    const options = { read, memory: budget(), readBytes: 200 };
    const planning = await CompactionPlanning.start(store.sources, options);
    expect(await planning.run(() => true)).toBe(false);
    expect(counter.reads).toBe(0);
    expect(() => planning.finish()).toThrow("not done");
    const saved = planning.checkpoint();
    planning.release();
    const resumed = await CompactionPlanning.resume(store.sources, saved, options);
    expect(await resumed.run()).toBe(true);
    const once = await oneShot(store, store.sources, 200);
    expect(hex(resumed.finish())).toBe(hex(once.plan));
  });

  it("plans sources with no entries to read", async () => {
    const store = await stored([C]);
    const sources = withKeep(store.sources, new Set([...objects.keys()]));
    const planning = await CompactionPlanning.start(sources, {
      read: store.read,
      memory: budget(),
    });
    expect(await planning.run(() => true)).toBe(true);
    const plan = planning.finish();
    expect(hex(plan)).toBe(hex((await oneShot(store, sources, 1024)).plan));
  });

  it("holds no memory when its read size is refused", async () => {
    const store = await stored();
    const memory = tracked();
    const options = { read: store.read, memory, readBytes: 0 };
    await expect(CompactionPlanning.start(store.sources, options)).rejects.toThrow(RangeError);
    const planning = await CompactionPlanning.start(store.sources, { read: store.read, memory });
    const saved = planning.checkpoint();
    planning.release();
    await expect(CompactionPlanning.resume(store.sources, saved, options)).rejects.toThrow(
      RangeError,
    );
    expect(memory.held()).toBe(0);
  });

  it("returns its memory when released or finished", async () => {
    const store = await stored();
    const memory = tracked();
    const planning = await CompactionPlanning.start(store.sources, { read: store.read, memory });
    expect(memory.held()).toBeGreaterThan(0);
    await planning.run(() => false);
    planning.finish();
    expect(memory.held()).toBe(0);
    const again = await CompactionPlanning.start(store.sources, { read: store.read, memory });
    await again.run(() => false);
    again.release();
    expect(memory.held()).toBe(0);
  });
});

describe("a compaction started from a finished plan", () => {
  it("writes the pack Compaction.start writes, reading no source to plan, and git indexes it", async () => {
    const git = await createGitSandbox();
    sandboxes.push(git);
    await git.git(["init", "-q"]);
    for (const drop of [new Set<string>(), new Set([LEFT_OUT])]) {
      const store = await stored();
      const sources = withKeep(store.sources, drop);
      const expected = await compactStored(store, { sources, readBytes: 200 });
      const stepped = await planInSteps(store, sources, 200, [2]);
      expect(stepped.steps).toBeGreaterThan(5);
      const { counter, read } = counted(store);
      const sink = memorySink();
      const job = await Compaction.start(sources, {
        read,
        sink,
        zlib,
        memory: budget(),
        readBytes: 200,
        resolveObject: store.resolveObject,
        plan: stepped.plan,
      });
      expect(counter.reads).toBe(0);
      expect(hex(job.savePlan())).toBe(hex(stepped.plan));
      expect(await job.run()).toBe(true);
      const done = await job.finish();
      expect(hex(sink.bytes())).toBe(hex(expected.bytes));
      expect(hex(done.idx.bytes)).toBe(hex(expected.idx));
      expect(hex(done.idx.bytes)).toBe(hex(await gitIndexPack(git, sink.bytes(), ["--strict"])));
    }
  });

  it("refuses a plan for other sources, and a plan with keepDeltas", async () => {
    const store = await stored();
    const stepped = await planInSteps(store, store.sources, 200, [3]);
    const options = { read: store.read, sink: memorySink(), zlib, memory: budget() };
    await expect(
      Compaction.start(store.sources.slice(1), { ...options, plan: stepped.plan }),
    ).rejects.toMatchObject({ code: "bad-checkpoint" });
    await expect(
      Compaction.start(store.sources, { ...options, plan: stepped.plan, keepDeltas: true }),
    ).rejects.toThrow("keepDeltas");
  });
});
