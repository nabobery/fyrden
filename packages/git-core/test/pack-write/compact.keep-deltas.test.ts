import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { BitSet } from "../../src/graph/bitset.js";
import { Compaction, type CompactionSource } from "../../src/pack-write/compact.js";
import { CompactionPlan } from "../../src/pack-write/compaction-plan.js";
import { WindowReader } from "../../src/pack-write/window-reader.js";
import { createGitSandbox, type GitSandbox } from "../../testing/git-cli.js";
import { gitIndexPack, hex } from "../../testing/git-oracle.js";
import { gitPackRows } from "../pack/git-oracle.js";
import { buildPack, gitOid, makeDelta, type PackEntrySpec, text } from "../pack/pack-builder.js";
import {
  branchingTree,
  budget,
  compactStored,
  type Lookup,
  memorySink,
  noise,
  readerWalk,
  storePacks,
  zlib,
} from "./support.js";

/*
 * With `keepDeltas`, compaction keeps a stored delta when the same object
 * is also stored whole (a thin push's completion pack holds whole copies
 * of objects older packs hold as deltas). git's `index-pack --strict` and
 * the engine's reader (chains of at most 50) judge every output.
 */

const MAX = 50;

const sandboxes: GitSandbox[] = [];
afterAll(() => Promise.all(sandboxes.map((s) => s.dispose())));
let empty: GitSandbox;
beforeAll(async () => {
  empty = await createGitSandbox();
  sandboxes.push(empty);
  await empty.git(["init", "-q"]);
});

function versions(count: number): Uint8Array[] {
  const prefix = noise(7, 3000);
  return Array.from({ length: count }, (_, i) => text(`${prefix}\nversion ${i}\n`));
}

const blob = (data: Uint8Array) => ({ kind: "blob" as const, data });
const ofs = (base: number, from: Uint8Array, to: Uint8Array): PackEntrySpec => ({
  kind: "ofs",
  base,
  delta: makeDelta(from, to),
});
const ref = (from: Uint8Array, to: Uint8Array): PackEntrySpec => ({
  kind: "ref",
  baseOid: gitOid("blob", from),
  delta: makeDelta(from, to),
});
const pack = (entries: PackEntrySpec[]) => buildPack(entries).bytes;
const lookupOf = (list: Uint8Array[]): Lookup =>
  new Map(list.map((data) => [gitOid("blob", data), { type: "blob" as const, data }]));
const oidOf = (data: Uint8Array) => gitOid("blob", data);

/** V(from) whole, then V(from+1)..V(to) each an OFS_DELTA of the one before. */
function chain(v: Uint8Array[], from: number, to: number): PackEntrySpec[] {
  return [
    blob(v[from] as Uint8Array),
    ...Array.from({ length: to - from }, (_, k) =>
      ofs(k, v[from + k] as Uint8Array, v[from + k + 1] as Uint8Array),
    ),
  ];
}

/** Compacts keeping deltas; checks git and the reader accept the output. Per object, git's depth and base. */
async function judged(packs: Uint8Array[], objects: Lookup, keep?: (BitSet | undefined)[]) {
  const stored = await storePacks(packs, objects);
  const sources: CompactionSource[] = stored.sources.map((s, i) =>
    keep?.[i] ? { ...s, keep: keep[i] as BitSet } : s,
  );
  const { bytes, idx } = await compactStored(stored, { sources, keepDeltas: true });
  expect(hex(await gitIndexPack(empty, bytes, ["--strict"]))).toBe(hex(idx));
  const read = await readerWalk(bytes, idx, objects);
  const rows = (await gitPackRows(empty, bytes))?.rows ?? [];
  const shape = new Map(rows.map((r) => [r.oid, { depth: r.depth, base: r.baseOid }]));
  return { bytes, shape, read, resolved: stored.resolved };
}

const maxDepth = (shape: Map<string, { depth: number }>) =>
  Math.max(...[...shape.values()].map((r) => r.depth));

describe("compaction that keeps stored deltas", () => {
  const [B, X, D] = versions(3) as [Uint8Array, Uint8Array, Uint8Array];
  const objects = lookupOf([B, X, D]);
  // P1 holds X as a delta of B; C (a completion pack) holds X whole.
  const P1 = pack([blob(B), ofs(0, B, X)]);
  const C = pack([blob(X)]);
  // P2 holds X whole and D as a delta of that whole copy, which is dropped.
  const P2 = pack([blob(X), ofs(0, X, D)]);

  for (const [name, packs] of Object.entries({ "P1 C": [P1, C], "C P1": [C, P1] })) {
    it(`keeps the delta copy over the whole copy (${name})`, async () => {
      const { bytes, shape, resolved } = await judged(packs, objects);
      expect(shape.get(oidOf(X))).toEqual({ depth: 1, base: oidOf(B) });
      expect(bytes.length).toBe(P1.length);
      expect(resolved).toEqual([]);
    });
  }

  for (const [name, packs] of Object.entries({ "P1 P2": [P1, P2], "P2 P1": [P2, P1] })) {
    it(`moves the dependants of the dropped copy onto the kept delta (${name})`, async () => {
      const { shape, resolved } = await judged(packs, objects);
      expect(shape.get(oidOf(X))).toEqual({ depth: 1, base: oidOf(B) });
      expect(shape.get(oidOf(D))).toEqual({ depth: 2, base: oidOf(X) });
      expect(resolved).toEqual([]);
    });
  }

  it("keeps the first whole copy without the option", async () => {
    const stored = await storePacks([P1, C], objects);
    const { bytes } = await compactStored(stored);
    const rows = (await gitPackRows(empty, bytes))?.rows ?? [];
    expect(rows.find((r) => r.oid === oidOf(X))?.depth).toBe(0);
  });

  it("keeps the whole copy when the delta's base is left out by the keep set", async () => {
    const stored = await storePacks([P1], objects);
    const idx = (stored.sources[0] as CompactionSource).idx;
    const keep = new BitSet(idx.count);
    const left = idx.find(Buffer.from(oidOf(B), "hex"));
    for (let p = 0; p < idx.count; p++) if (p !== left) keep.set(p);
    const { shape } = await judged([P1, C], objects, [keep, undefined]);
    expect(shape.has(oidOf(B))).toBe(false);
    expect(shape.get(oidOf(X))).toEqual({ depth: 0, base: undefined });
  });

  it("keeps the whole copy when the delta's base is in no source", async () => {
    const T = pack([ref(B, X)]);
    const { shape } = await judged([T, C], objects);
    expect(shape.has(oidOf(B))).toBe(false);
    expect(shape.get(oidOf(X))).toEqual({ depth: 0, base: undefined });
  });

  it("has no checkpoint and no saved plan", async () => {
    const stored = await storePacks([P1, C], objects);
    const job = await Compaction.start(stored.sources, {
      read: stored.read,
      sink: memorySink(),
      zlib,
      memory: budget(),
      resolveObject: stored.resolveObject,
      keepDeltas: true,
    });
    try {
      expect(job.resumable).toBe(false);
      await expect(job.checkpoint()).rejects.toThrow("no checkpoint");
      expect(() => job.savePlan()).toThrow("cannot be saved");
    } finally {
      job.release();
    }
  });
});

describe("compaction that keeps stored deltas breaks cycles across sources", () => {
  const [Z, X] = versions(2) as [Uint8Array, Uint8Array];
  const objects = lookupOf([Z, X]);

  it("switches a member to its whole copy (P1: X of Z, P2: Z of X)", async () => {
    const P1 = pack([blob(Z), ofs(0, Z, X)]);
    const P2 = pack([blob(X), ofs(0, X, Z)]);
    for (const packs of [
      [P1, P2],
      [P2, P1],
    ]) {
      const { shape, read, resolved } = await judged(packs, objects);
      expect(read).toBe(2);
      expect([...shape.values()].map((r) => r.depth).sort()).toEqual([0, 1]);
      expect(resolved).toEqual([]);
    }
  });

  it("writes one member whole when no member has a whole copy (T1: X of Z, T2: Z of X)", async () => {
    const T1 = pack([ref(Z, X)]);
    const T2 = pack([ref(X, Z)]);
    const { shape, resolved } = await judged([T1, T2], objects);
    expect([...shape.values()].map((r) => r.depth).sort()).toEqual([0, 1]);
    expect(resolved).toHaveLength(1);
  });
});

describe("compaction that keeps stored deltas bounds chains at 50 deltas", () => {
  it("keeps a chain of exactly 50 deltas", async () => {
    const v = versions(MAX + 1);
    const objects = lookupOf(v);
    const { shape, read, resolved } = await judged(
      [pack(chain(v, 0, 30)), pack(chain(v, 30, MAX))],
      objects,
    );
    expect(read).toBe(MAX + 1);
    expect(shape.get(oidOf(v[MAX] as Uint8Array))?.depth).toBe(MAX);
    expect(resolved).toEqual([]);
  });

  it("cuts a chain that would reach 51 at the nearest ancestor with a whole copy", async () => {
    // Pa: V0..V30 (V30 a delta); Pb: V30 whole, V31..V51. Pa's V30 is kept,
    // which puts V51 at 51 until V30 switches to Pb's whole copy.
    const v = versions(MAX + 2);
    const objects = lookupOf(v);
    const { shape, resolved } = await judged(
      [pack(chain(v, 0, 30)), pack(chain(v, 30, MAX + 1))],
      objects,
    );
    expect(maxDepth(shape)).toBeLessThanOrEqual(MAX);
    const whole = [...shape.entries()].filter(([, r]) => r.depth === 0).map(([o]) => o);
    expect(new Set(whole)).toEqual(
      new Set([oidOf(v[0] as Uint8Array), oidOf(v[30] as Uint8Array)]),
    );
    expect(resolved).toEqual([]);
  });

  it("switches V50 to the completion pack's whole copy when a thin V51 would be 51 deep", async () => {
    // Fyrden's layout: A holds V0..V50, thin T holds V51 against V50, and
    // T's completion pack C holds V50 whole.
    const v = versions(MAX + 2);
    const objects = lookupOf(v);
    const A = pack(chain(v, 0, MAX));
    const T = pack([ref(v[MAX] as Uint8Array, v[MAX + 1] as Uint8Array)]);
    const C = pack([blob(v[MAX] as Uint8Array)]);
    const { shape, resolved } = await judged([A, T, C], objects);
    expect(resolved).toEqual([]);
    expect(shape.get(oidOf(v[MAX] as Uint8Array))?.depth).toBe(0);
    expect(shape.get(oidOf(v[MAX + 1] as Uint8Array))).toEqual({
      depth: 1,
      base: oidOf(v[MAX] as Uint8Array),
    });
    // Without C, V51 has no whole copy anywhere: it alone is written whole.
    const split = await judged([A, T], objects);
    expect(split.resolved).toEqual([oidOf(v[MAX + 1] as Uint8Array)]);
    expect(maxDepth(split.shape)).toBe(MAX);
  });

  /** Thin packs continuing V50: T1 holds V51..V100, T2 holds V101 and V102. */
  function thinChain(v: Uint8Array[]) {
    const T1 = pack([
      ref(v[MAX] as Uint8Array, v[MAX + 1] as Uint8Array),
      ...Array.from({ length: MAX - 1 }, (_, k) =>
        ofs(k, v[MAX + 1 + k] as Uint8Array, v[MAX + 2 + k] as Uint8Array),
      ),
    ]);
    const T2 = pack([
      ref(v[2 * MAX] as Uint8Array, v[2 * MAX + 1] as Uint8Array),
      ofs(0, v[2 * MAX + 1] as Uint8Array, v[2 * MAX + 2] as Uint8Array),
    ]);
    return { T1, T2 };
  }

  async function planCuts(packs: Uint8Array[], objects: Lookup) {
    const stored = await storePacks(packs, objects);
    const reader = new WindowReader(stored.read, 1 << 20, budget());
    const plan = await CompactionPlan.build(stored.sources, reader, budget(), true);
    reader.release();
    try {
      let cuts = 0;
      for (let g = 0; g < plan.total; g++) if (plan.isCut(g)) cuts++;
      return cuts;
    } finally {
      plan.release();
    }
  }

  it("writes whole only every 51st delta of a 102-delta chain with no whole copies", async () => {
    const top = 2 * MAX + 2;
    const v = versions(top + 1);
    const objects = lookupOf(v);
    // A holds V0..V50; thin packs T1 (V51..V100) and T2 (V101, V102) continue it.
    const { T1, T2 } = thinChain(v);
    const packs = [pack(chain(v, 0, MAX)), T1, T2];
    expect(await planCuts(packs, objects)).toBe(2);
    const { shape, read, resolved } = await judged(packs, objects);
    expect(read).toBe(top + 1);
    expect(new Set(resolved)).toEqual(
      new Set([oidOf(v[MAX + 1] as Uint8Array), oidOf(v[2 * MAX + 2] as Uint8Array)]),
    );
    expect(maxDepth(shape)).toBe(MAX);
  });

  it("writes nothing whole for a 102-delta chain whose cut ancestors have whole copies", async () => {
    const top = 2 * MAX + 2;
    const v = versions(top + 1);
    const objects = lookupOf(v);
    const { T1, T2 } = thinChain(v);
    // Completion packs: V50 for T1, V101 for T2.
    const C1 = pack([blob(v[MAX] as Uint8Array)]);
    const C2 = pack([blob(v[top - 1] as Uint8Array)]);
    const packs = [pack(chain(v, 0, MAX)), T1, C1, T2, C2];
    expect(await planCuts(packs, objects)).toBe(0);
    const { shape, resolved } = await judged(packs, objects);
    expect(resolved).toEqual([]);
    expect(maxDepth(shape)).toBeLessThanOrEqual(MAX);
    const whole = [...shape.entries()].filter(([, r]) => r.depth === 0).map(([o]) => o);
    expect(new Set(whole)).toEqual(
      new Set([0, MAX, top - 1].map((i) => oidOf(v[i] as Uint8Array))),
    );
  });
});

describe("compaction that keeps stored deltas measures a branch from its root", () => {
  it("keeps D, a delta of a branch whose base was switched to a whole copy", async () => {
    // X (30 deep) is switched to C's whole copy for C21, which makes B20 20
    // deep: D, its delta, is 21 deep and stays a delta.
    const tree = branchingTree();
    const { shape, resolved } = await judged([tree.O, tree.T, tree.wholes(["X"])], tree.objects);
    expect(resolved).toEqual([]);
    expect(shape.get(tree.oid("X"))?.depth).toBe(0);
    expect(shape.get(tree.oid("D"))).toEqual({ depth: 21, base: tree.oid("B20") });
  });
});
