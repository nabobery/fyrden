import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { PACK_HEADER_BYTES } from "../../src/pack/entry-header.js";
import type { Zlib } from "../../src/ports/zlib.js";
import { createMemoryBudget } from "../../testing/fakes/memory-budget.js";
import { createGitSandbox, type GitSandbox } from "../../testing/git-cli.js";
import { gitIndexPack, gitObjectSet } from "../../testing/git-oracle.js";
import { gitPackRows } from "../pack/git-oracle.js";
import { buildPack, gitOid, makeDelta, type PackEntrySpec, text } from "../pack/pack-builder.js";
import { parseBytes } from "../pack/parse-helpers.js";
import {
  branchingTree,
  budget,
  compactStored,
  type Lookup,
  noise,
  regenerate,
  storePacks,
  zlib,
} from "../pack-write/support.js";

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
  const prefix = noise(11, 3000);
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
const oidOf = (data: Uint8Array) => gitOid("blob", data);
const lookupOf = (list: Uint8Array[]): Lookup =>
  new Map(list.map((data) => [oidOf(data), { type: "blob" as const, data }]));

/** V(from) whole, then V(from+1)..V(to) each an OFS_DELTA of the one before. */
function chain(v: Uint8Array[], from: number, to: number): PackEntrySpec[] {
  return [
    blob(v[from] as Uint8Array),
    ...Array.from({ length: to - from }, (_, k) =>
      ofs(k, v[from + k] as Uint8Array, v[from + k + 1] as Uint8Array),
    ),
  ];
}

/** git's view of a self-contained pack: it must hold exactly `sent`; per object, depth and base. */
async function judged(bytes: Uint8Array, sent: readonly Uint8Array[]) {
  await gitIndexPack(empty, bytes, ["--strict"]);
  expect(new Set((await gitObjectSet(empty, bytes)).keys())).toEqual(new Set(sent.map(oidOf)));
  const rows = (await gitPackRows(empty, bytes))?.rows ?? [];
  return new Map(rows.map((r) => [r.oid, { depth: r.depth, base: r.baseOid }]));
}

async function order(bytes: Uint8Array, held: Lookup = new Map()) {
  const { pack: parsed } = await parseBytes(bytes, {
    externalBase: async (oid) => held.get(Buffer.from(oid).toString("hex")),
    limits: { maxDeltaDepth: 255 },
  });
  try {
    return Array.from({ length: parsed.entries.count }, (_, i) => ({
      oid: Buffer.from(parsed.entries.oid(i)).toString("hex"),
      kind: parsed.entries.kind(i),
    }));
  } finally {
    parsed.release();
  }
}

const maxDepth = (shape: Map<string, { depth: number }>) =>
  Math.max(...[...shape.values()].map((r) => r.depth));

describe("regenerated packs reuse stored deltas", () => {
  const [B, X] = versions(2) as [Uint8Array, Uint8Array];
  const objects = lookupOf([B, X]);
  // Newest first: C (a completion pack) holds X whole; O holds X as a delta of B.
  const C = pack([blob(X)]);
  const O = pack([blob(B), ofs(0, B, X)]);

  it("sends the stored delta, not the newer whole copy", async () => {
    const run = await regenerate([C, O], objects, [B, X].map(oidOf));
    expect(await order(run.bytes)).toEqual([
      { oid: oidOf(B), kind: "blob" },
      { oid: oidOf(X), kind: "ofs-delta" },
    ]);
    expect(run.result).toMatchObject({ copied: 2, rebuilt: 0, thin: 0 });
    expect((await judged(run.bytes, [B, X])).get(oidOf(X))).toEqual({ depth: 1, base: oidOf(B) });
  });

  it("copies a delta whose base is written after it as a REF_DELTA", async () => {
    // Newest first: N holds B; the older O2 holds X as a REF_DELTA of B.
    const N = pack([blob(B)]);
    const O2 = pack([ref(B, X)]);
    const run = await regenerate([N, O2], objects, [B, X].map(oidOf));
    expect((await order(run.bytes)).map((e) => e.kind)).toEqual(["ref-delta", "blob"]);
    expect(run.result).toMatchObject({ copied: 2, rebuilt: 0 });
    expect((await judged(run.bytes, [B, X])).get(oidOf(X))).toEqual({ depth: 1, base: oidOf(B) });
  });

  it("keeps a delta against an object the client holds only in a thin pack", async () => {
    // W, first found in O, has O's other copies looked for (X's delta among them).
    const W = text("only in O\n");
    const withW = new Map([...objects, ...lookupOf([W])]);
    const OW = pack([blob(B), ofs(0, B, X), blob(W)]);
    const thin = await regenerate([C, OW], withW, [oidOf(X), oidOf(W)], { held: [oidOf(B)] });
    expect(await order(thin.bytes, lookupOf([B]))).toEqual([
      { oid: oidOf(X), kind: "ref-delta" },
      { oid: oidOf(W), kind: "blob" },
    ]);
    expect(thin.result).toMatchObject({ thin: 1, rebuilt: 0 });
    const holder = await createGitSandbox();
    sandboxes.push(holder);
    await holder.git(["init", "-q"]);
    await holder.git(["index-pack", "--stdin"], { input: pack([blob(B)]) });
    const fixed = await gitPackRows(holder, thin.bytes, { fixThin: true });
    expect(new Set(fixed?.rows.map((r) => r.oid))).toEqual(new Set([X, B, W].map(oidOf)));

    const full = await regenerate([C, O], objects, [oidOf(X)]);
    expect(await order(full.bytes)).toEqual([{ oid: oidOf(X), kind: "blob" }]);
    expect(full.result).toMatchObject({ copied: 1, rebuilt: 0 });
  });

  it("sends first copies when an extra copy's held base needs too many lookups", async () => {
    const W = text("only in O\n");
    const withW = new Map([...objects, ...lookupOf([W])]);
    const OW = pack([blob(B), ofs(0, B, X), blob(W)]);
    const held = [
      ...Array.from({ length: 65_536 }, (_, i) => oidOf(text(`held elsewhere ${i}\n`))),
      oidOf(B),
    ];
    let lookups = 0;
    const run = await regenerate([C, OW], withW, [oidOf(X), oidOf(W)], {
      held,
      onIndexLookup() {
        lookups++;
      },
    });
    expect(await order(run.bytes)).toEqual([
      { oid: oidOf(X), kind: "blob" },
      { oid: oidOf(W), kind: "blob" },
    ]);
    expect(run.result).toMatchObject({ copied: 2, rebuilt: 0, thin: 0 });
    expect(lookups).toBeLessThanOrEqual(65_536 + 6);
  });

  it("looks for other copies only in packs the first copies' search reads", async () => {
    // Twenty packs, newest first; the three objects sent are in the newest.
    const sent = [0, 1, 2].map((i) => text(`sent ${i}\n`));
    const older = Array.from({ length: 19 }, (_, i) => pack([blob(text(`older ${i}\n`)), blob(X)]));
    const all = new Map([...objects, ...lookupOf(sent)]);
    for (let i = 0; i < 19; i++)
      all.set(oidOf(text(`older ${i}\n`)), { type: "blob", data: text(`older ${i}\n`) });
    const idxRead = new Set<number>();
    const run = await regenerate([pack(sent.map(blob)), ...older], all, sent.map(oidOf), {
      idxRead,
    });
    expect(run.result).toMatchObject({ copied: 3, rebuilt: 0 });
    expect([...idxRead]).toEqual([0]);

    // X's first copy is in the second pack: the rest hold only other copies of it.
    idxRead.clear();
    const withX = await regenerate([pack(sent.map(blob)), ...older], all, [...sent, X].map(oidOf), {
      idxRead,
    });
    expect(withX.result).toMatchObject({ copied: 4, rebuilt: 0 });
    expect([...idxRead].sort((a, b) => a - b)).toEqual([0, 1]);
  });

  it("reuses first-copy locations after the extra-copy lookup cap", async () => {
    const recent = Array.from({ length: 2048 }, (_, i) => text(`recent ${i}\n`));
    const middle = Array.from({ length: 69 }, (_, i) => text(`unselected ${i}\n`));
    const oldest = Array.from({ length: 1000 }, (_, i) => text(`oldest ${i}\n`));
    const sent = [...recent, ...oldest].map(oidOf);
    const packs = [
      pack(recent.map(blob)),
      ...middle.map((data) => pack([blob(data)])),
      pack(oldest.map(blob)),
    ];
    let lookups = 0;
    const run = await regenerate(packs, lookupOf([...recent, ...middle, ...oldest]), sent, {
      onIndexLookup() {
        lookups++;
      },
    });

    const firstCopyLookups = recent.length + oldest.length * packs.length;
    expect(lookups).toBe(firstCopyLookups + 65_536);
    expect((await order(run.bytes)).map((entry) => entry.oid)).toEqual(sent);
  });

  it.each([
    { copy: "extra", failedPack: 1 },
    { copy: "first", failedPack: 0 },
  ])("handles a failed range read on the $copy copy", async ({ failedPack }) => {
    const Y = text("only in the older pack\n");
    const sent = [X, Y].map(oidOf);
    const error = new Error("injected range read failure");
    const fetch = regenerate([C, pack([blob(X), blob(Y)])], lookupOf([X, Y]), sent, {
      onRangeRead(p, offset) {
        if (p === failedPack && offset === PACK_HEADER_BYTES) throw error;
      },
    });

    if (failedPack === 0) {
      await expect(fetch).rejects.toBe(error);
    } else {
      const { bytes, result } = await fetch;
      expect(result).toMatchObject({ copied: 2, rebuilt: 0 });
      expect((await order(bytes)).map((entry) => entry.oid)).toEqual(sent);
    }
  });
});

describe("regenerated packs break loops and cut chains at 50 where a shallower stored copy allows", () => {
  it("breaks a loop of deltas across packs with a whole copy (P1: X of Z, P2: Z of X)", async () => {
    const [Z, X] = versions(2) as [Uint8Array, Uint8Array];
    const objects = lookupOf([Z, X]);
    const P1 = pack([blob(Z), ofs(0, Z, X)]);
    const P2 = pack([blob(X), ofs(0, X, Z)]);
    for (const packs of [
      [P1, P2],
      [P2, P1],
    ]) {
      const run = await regenerate(packs, objects, [Z, X].map(oidOf));
      expect(run.result).toMatchObject({ copied: 2, rebuilt: 0 });
      const shape = await judged(run.bytes, [Z, X]);
      expect([...shape.values()].map((r) => r.depth).sort()).toEqual([0, 1]);
    }
  });

  it("breaks a loop of thin pushes' deltas with a completion pack's whole copy", async () => {
    // T1 holds X as a REF_DELTA of Z (its completion C1 holds Z whole); T2
    // holds Z as a REF_DELTA of X (C2 holds X whole). The deltas are the
    // smallest copies, and loop.
    const [Z, X] = versions(2) as [Uint8Array, Uint8Array];
    const objects = lookupOf([Z, X]);
    const run = await regenerate(
      [pack([ref(X, Z)]), pack([blob(X)]), pack([ref(Z, X)]), pack([blob(Z)])],
      objects,
      [Z, X].map(oidOf),
      { units: ["u2", "u2", "u1", "u1"] },
    );
    expect(run.result).toMatchObject({ copied: 2, rebuilt: 0 });
    const shape = await judged(run.bytes, [Z, X]);
    expect([...shape.values()].map((r) => r.depth).sort()).toEqual([0, 1]);
  });

  it("sends V50 from the completion pack's whole copy when a thin V51 would be 51 deep", async () => {
    // A holds V0..V50; the thin T holds V51 against V50, and T's completion
    // pack C holds V50 whole. Newest first: C, T, A.
    const v = versions(MAX + 2);
    const objects = lookupOf(v);
    const A = pack(chain(v, 0, MAX));
    const T = pack([ref(v[MAX] as Uint8Array, v[MAX + 1] as Uint8Array)]);
    const C = pack([blob(v[MAX] as Uint8Array)]);
    const cut = await regenerate([C, T, A], objects, v.map(oidOf), {
      units: ["t", "t", undefined],
    });
    expect(cut.result).toMatchObject({ copied: MAX + 2, rebuilt: 0 });
    const shape = await judged(cut.bytes, v);
    expect(shape.get(oidOf(v[MAX] as Uint8Array))?.depth).toBe(0);
    expect(shape.get(oidOf(v[MAX + 1] as Uint8Array))).toEqual({
      depth: 1,
      base: oidOf(v[MAX] as Uint8Array),
    });
    expect(maxDepth(shape)).toBe(MAX - 1);
    // Without C no copy of the chain is whole but V0: V51 is copied 51 deep.
    const deep = await regenerate([T, A], objects, v.map(oidOf));
    expect(deep.result).toMatchObject({ copied: MAX + 2, rebuilt: 0 });
    expect(maxDepth(await judged(deep.bytes, v))).toBe(MAX + 1);
  });

  it("copies a deep chain whose forward delta cannot be rebuilt by the reader", async () => {
    const v = versions(MAX + 2);
    const objects = lookupOf(v);
    const A = pack(chain(v, 0, MAX));
    const T = pack([ref(v[MAX] as Uint8Array, v[MAX + 1] as Uint8Array)]);
    const C = pack([blob(v[0] as Uint8Array)]);
    const send = v.map(oidOf);
    await expect(
      regenerate([C, T, A], objects, send, {
        memory: { ...budget(), tryReserve: () => undefined },
      }),
    ).rejects.toMatchObject({ code: "delta-too-deep" });
    const run = await regenerate([C, T, A], objects, send);
    expect(run.result).toMatchObject({ copied: MAX + 2, rebuilt: 0 });
    expect(maxDepth(await judged(run.bytes, v))).toBe(MAX + 1);
  });

  it("counts a delta against an object the client holds as one deep", async () => {
    // A holds V0 whole and V1..V50 as a chain, T holds V51 against V50, and
    // another completion pack holds V1 whole. The client holds V0: V1 is a
    // delta one deep, V51 would be 51 deep, and V1's whole copy cuts it.
    const v = versions(MAX + 2);
    const objects = lookupOf(v);
    const A = pack(chain(v, 0, MAX));
    const T = pack([ref(v[MAX] as Uint8Array, v[MAX + 1] as Uint8Array)]);
    const C = pack([blob(v[1] as Uint8Array)]);
    const sent = v.slice(1);
    const run = await regenerate([C, T, A], objects, sent.map(oidOf), {
      held: [oidOf(v[0] as Uint8Array)],
    });
    expect(run.result).toMatchObject({ copied: MAX + 1, rebuilt: 0, thin: 0 });
    const shape = await judged(run.bytes, sent);
    expect(shape.get(oidOf(v[1] as Uint8Array))?.depth).toBe(0);
    expect(maxDepth(shape)).toBe(MAX);
  });

  /**
   * P1 starts with V100 against V99, then holds V50 of V49, ..., V1 of
   * V0, then V0 whole. The older P2 holds V99 of V98, ..., V51 of V50.
   * The first rebuild would be V100 before any base is cached.
   */
  function reversedChain() {
    const top = 2 * MAX;
    const v = versions(top + 1);
    const reversed = (from: number, to: number) =>
      Array.from({ length: to - from }, (_, k) =>
        ref(v[to - k - 1] as Uint8Array, v[to - k] as Uint8Array),
      );
    const P1 = pack([
      ref(v[top - 1] as Uint8Array, v[top] as Uint8Array),
      ...reversed(0, MAX),
      blob(v[0] as Uint8Array),
    ]);
    const P2 = pack(reversed(MAX, top - 1));
    return { top, v, objects: lookupOf(v), P1, P2 };
  }

  const rangeBytes = 4096;
  const sweep = (bytes: Uint8Array) => Math.ceil(bytes.length / rangeBytes) + 1;

  async function copiedOnce(
    packs: Uint8Array[],
    layout: ReturnType<typeof reversedChain>,
    readBytes = rangeBytes,
  ) {
    let inflations = 0;
    const counting: Zlib = {
      ...zlib,
      inflate(input, options) {
        inflations++;
        return zlib.inflate(input, options);
      },
    };
    const { top, v, objects } = layout;
    const run = await regenerate(packs, objects, v.map(oidOf), {
      rangeBytes: readBytes,
      zlib: counting,
    });
    expect(run.result).toMatchObject({ copied: top + 1, rebuilt: 0 });
    expect(inflations).toBeLessThanOrEqual(top + 1);
    expect((await order(run.bytes)).map((e) => e.kind)).toEqual([
      ...Array.from({ length: MAX - 1 }, () => "ref-delta"),
      "ofs-delta",
      ...Array.from({ length: MAX }, () => "ref-delta"),
      "blob",
    ]);
    expect(maxDepth(await judged(run.bytes, v))).toBe(top);
    return run.stats.storeReads;
  }

  it("copies a chain stored in reverse order once, reading each pack in at most two sweeps", async () => {
    const layout = reversedChain();
    // A newer completion pack also holds V0 whole: there is a copy to choose.
    const C = pack([blob(layout.v[0] as Uint8Array)]);
    const reads = await copiedOnce([C, layout.P1, layout.P2], layout);
    expect(reads).toBeLessThanOrEqual(2 * (sweep(C) + sweep(layout.P1) + sweep(layout.P2)));
  });

  it("reads a complete clone with a deep chain in one sweep when the ranges fit", async () => {
    const layout = reversedChain();
    const reads = await copiedOnce(
      [layout.P1, layout.P2],
      layout,
      layout.P1.length + layout.P2.length,
    );
    expect(reads).toBe(2);
  });

  it("reads a complete clone in one sweep when the object count bounds its depth", async () => {
    const v = versions(MAX + 1);
    const stored = pack(chain(v, 0, MAX));
    const run = await regenerate([stored], lookupOf(v), v.map(oidOf), {
      rangeBytes: stored.length,
    });
    expect(run.result).toMatchObject({ copied: v.length, rebuilt: 0 });
    expect(run.stats.storeReads).toBe(1);
    expect(maxDepth(await judged(run.bytes, v))).toBe(MAX);
  });
});

describe("a regenerated pack imported by another Fyrden", () => {
  it.each([
    { count: MAX + 1, rebuilt: 0 },
    { count: MAX + 2, rebuilt: 1 },
  ])(
    "imports a complete clone of $count objects with a forward REF_DELTA",
    async ({ count, rebuilt }) => {
      const v = versions(count);
      const [V0, V1, V2] = v as [Uint8Array, Uint8Array, Uint8Array];
      const newer = pack([ref(V0, V1), blob(V0)]);
      const older = chain(v, 2, count - 1);
      older[0] = ref(V1, V2);
      const olderPack = pack(older);
      const clone = await regenerate([newer, olderPack], lookupOf(v), v.map(oidOf), {
        rangeBytes: Math.max(newer.length, olderPack.length),
      });
      expect(clone.result).toMatchObject({ copied: count - rebuilt, rebuilt });
      if (rebuilt === 0) expect(clone.stats.storeReads).toBe(2);
      expect(maxDepth(await judged(clone.bytes, v))).toBe(MAX);
      (await parseBytes(clone.bytes)).pack.release();
    },
  );

  it("rebuilds a cross-pack base before a complete clone would exceed 50 deltas", async () => {
    const v = versions(56);
    const newer = chain(v, 30, 55);
    newer[0] = ref(v[29] as Uint8Array, v[30] as Uint8Array);
    const packs = [pack(newer), pack(chain(v, 0, 29))];
    const objects = lookupOf(v);
    const send = v.map(oidOf);
    const first = await regenerate(packs, objects, send, {
      memory: { ...budget(), tryReserve: () => undefined },
    });
    expect(maxDepth(await judged(first.bytes, v))).toBe(29);

    const clone = await regenerate(packs, objects, send);
    expect(maxDepth(await judged(clone.bytes, v))).toBe(29);
    expect(clone.result).toMatchObject({ copied: 55, rebuilt: 1 });
    (await parseBytes(clone.bytes)).pack.release();
  });

  it("rebuilds a forward delta through a base cached by an earlier rebuild", async () => {
    const v = versions(57);
    const newer = [
      ref(v[29] as Uint8Array, v[30] as Uint8Array),
      ref(v[55] as Uint8Array, v[56] as Uint8Array),
      ...v.slice(31, 56).map((data, i) => ofs(i === 0 ? 0 : i + 1, v[30 + i] as Uint8Array, data)),
    ];
    const packs = [pack(newer), pack(chain(v, 0, 29))];
    const objects = lookupOf(v);
    const send = v.map(oidOf);
    const first = await regenerate(packs, objects, send, {
      memory: { ...budget(), tryReserve: () => undefined },
    });
    expect(first.result).toMatchObject({ copied: 55, rebuilt: 2 });
    expect(maxDepth(await judged(first.bytes, v))).toBe(29);

    const clone = await regenerate(packs, objects, send);
    expect(maxDepth(await judged(clone.bytes, v))).toBe(29);
    expect(clone.result).toMatchObject({ copied: 55, rebuilt: 2 });
    (await parseBytes(clone.bytes)).pack.release();
  });

  it.each([
    {
      rangeBytes: 8 * 1024 * 1024,
      packCount: 1,
      objectCount: 52,
      lookups: 52,
      reads: 1,
      bytes: 78_252,
    },
    { rangeBytes: 64 * 1024, packCount: 1, objectCount: 52, lookups: 52, reads: 2, bytes: 78_252 },
    {
      rangeBytes: 8 * 1024 * 1024,
      packCount: 33,
      objectCount: 1032,
      lookups: 1560,
      reads: 33,
      bytes: 1_556_076,
    },
  ])(
    "reads $packCount complete packs in $reads ranges with $lookups first-hit lookups",
    async ({ rangeBytes, packCount, objectCount, lookups, reads, bytes }) => {
      const v = versions(objectCount);
      const whole = v.slice(0, objectCount - packCount + 1).map(blob);
      const packs = [pack(whole), ...v.slice(whole.length).map((data) => pack([blob(data)]))];
      let indexLookups = 0;
      const clone = await regenerate(packs, lookupOf(v), v.map(oidOf), {
        rangeBytes,
        onIndexLookup: () => {
          indexLookups++;
        },
      });
      expect(clone.result).toMatchObject({ copied: objectCount, rebuilt: 0 });
      expect({
        indexLookups,
        reads: clone.stats.storeReads,
        storeBytes: clone.stats.storeBytes,
      }).toEqual({
        indexLookups: lookups,
        reads,
        storeBytes: bytes,
      });
      await judged(clone.bytes, v);
    },
  );

  it("is refused when a chain passes 50 and no whole copy cuts it (known gap)", async () => {
    // A Fyrden importing from another reads the fetched pack with the push
    // indexer, whose parser refuses chains past the reader's limit of 50
    // (resolve.ts). A regenerated pack may copy deeper chains, and
    // rebuilding the deep object instead would need a reader past that
    // limit. The first-copy writer writes the same pack from these packs.
    const v = versions(MAX + 2);
    const objects = lookupOf(v);
    const A = pack(chain(v, 0, MAX));
    const T = pack([ref(v[MAX] as Uint8Array, v[MAX + 1] as Uint8Array)]);
    const run = await regenerate([A, T], objects, v.map(oidOf));
    expect(run.result).toMatchObject({ copied: MAX + 2, rebuilt: 0 });
    await expect(parseBytes(run.bytes)).rejects.toMatchObject({ code: "delta-too-deep" });
  });
});

function coordinatedCopies(olderHasW = true) {
  const prefix = noise(17, 2300);
  const v = Array.from({ length: 52 }, (_, i) =>
    text(`${prefix}\n${Array.from({ length: i + 1 }, (_, k) => `line ${k}`).join("\n")}\n`),
  );
  const w = text(`${prefix.slice(0, 2200)}&`);
  const olderEntries = chain(v, 0, 50);
  if (olderHasW) olderEntries.push(ofs(49, v[49] as Uint8Array, w));
  const old = pack(olderEntries);
  const newest = pack([
    blob(w),
    ofs(0, w, v[50] as Uint8Array),
    ofs(1, v[50] as Uint8Array, v[51] as Uint8Array),
  ]);
  return { packs: [newest, old], v: [...v, w] };
}

it("leaves a cold index that does not fit during planning for the first-copy rebuild", async () => {
  const { packs, v } = coordinatedCopies();
  const base = text("unselected base in a cold index");
  const target = text("selected delta with a base outside the fetch");
  const filler = Array.from({ length: 3200 }, (_, i) => text(`filler ${i}`));
  const stored = [
    pack([ref(base, target)]),
    packs[0] as Uint8Array,
    ...Array.from({ length: 19 }, (_, i) =>
      pack([...filler.map(blob), blob(text(`unselected tag ${i}`))]),
    ),
    pack([...chain(v, 0, MAX), ofs(49, v[49] as Uint8Array, v[52] as Uint8Array), blob(target)]),
    pack([blob(base)]),
  ];
  const cold = stored.length - 1;
  const objects = lookupOf([...v, ...filler, target, base]);
  const send = [...v, ...filler, target].map(oidOf);
  const options = {
    units: stored.map((_, i) => (i === 0 || i === cold ? "thin" : undefined)),
    idxBytes: (i: number) => (i === cold ? 8 * 1024 * 1024 : 100 * 1024),
    tryLoadIdx: true,
    shareReaderMemory: true,
  };
  const first = await regenerate(stored, objects, send, {
    ...options,
    memory: { ...budget(), tryReserve: () => undefined },
  });

  const total = 28 * 1024 * 1024;
  const pool = createMemoryBudget(total);
  const memory = {
    ...pool,
    async reserve(bytes: number) {
      const reservation = pool.tryReserve(bytes);
      if (!reservation) throw new Error(`${bytes} bytes would wait`);
      return reservation;
    },
  };
  const clone = await regenerate(stored, objects, send, { ...options, memory });
  expect(clone.result).toMatchObject({ objectCount: send.length, rebuilt: 1 });
  expect(clone.bytes).toEqual(first.bytes);
  (await parseBytes(clone.bytes)).pack.release();
});

function parallelBranches() {
  const prefix = noise(19, 2300);
  const root = text(prefix);
  const branch = (seed: number, name: string, count: number) =>
    Array.from({ length: count }, (_, i) =>
      text(`${prefix}${noise(seed, 600)}${name}${"x".repeat(i)}`),
    );
  const x = branch(21, "a", 30);
  const y = branch(23, "b", 30);
  const a = x[29] as Uint8Array;
  const b = y[29] as Uint8Array;
  const bText = new TextDecoder().decode(b);
  const c = Array.from({ length: 21 }, (_, i) => text(`${bText}${"c".repeat(i + 1)}`));
  const oldBranch = (v: Uint8Array[], start: number) =>
    v.map((data, i) =>
      ofs(i === 0 ? 0 : start + i - 1, i === 0 ? root : (v[i - 1] as Uint8Array), data),
    );
  const old = pack([blob(root), ...oldBranch(x, 1), ...oldBranch(y, 31)]);
  const newest = pack([
    blob(root),
    ofs(0, root, a),
    ofs(1, a, b),
    ...c.map((data, i) => ofs(i + 2, i === 0 ? b : (c[i - 1] as Uint8Array), data)),
  ]);
  return { packs: [newest, old], v: [root, ...x, ...y, ...c] };
}

it("rebuilds a forward REF_DELTA when the first copies stay within the parser depth limit", async () => {
  const { packs, v } = coordinatedCopies();
  const prefix = noise(33, 2300);
  const u = Array.from({ length: 51 }, (_, i) =>
    text(`${prefix}\n${Array.from({ length: i + 1 }, (_, k) => `line ${k}`).join("\n")}\n`),
  );
  const extra = text(`${prefix}d`);
  const forward = pack([
    ref(u[49] as Uint8Array, u[50] as Uint8Array),
    ...chain(u, 0, 49).map(
      (entry): PackEntrySpec => (entry.kind === "ofs" ? { ...entry, base: entry.base + 1 } : entry),
    ),
  ]);
  const duplicate = pack([blob(extra), ofs(0, extra, u[0] as Uint8Array)]);
  const send = [...v, ...u, extra];
  const written = await regenerate(
    [duplicate, packs[0] as Uint8Array, forward, packs[1] as Uint8Array],
    lookupOf(send),
    send.map(oidOf),
  );
  (await parseBytes(written.bytes)).pack.release();
  expect(written.result.rebuilt).toBe(2);
  expect(maxDepth(await judged(written.bytes, send))).toBe(49);
});

it("rebuilds an OFS_DELTA whose physical base is an omitted copy", async () => {
  const { packs, v } = parallelBranches();
  const revisions = Array.from({ length: 56 }, (_, i) =>
    text(`${noise(37, 2300)}\nrevision ${i}\n`),
  );
  const send = [...v, ...revisions];
  const written = await regenerate(
    [pack(chain(revisions, 0, 30)), ...packs, pack(chain(revisions, 30, 55))],
    lookupOf(send),
    send.map(oidOf),
  );
  (await parseBytes(written.bytes)).pack.release();
  expect(written.result.rebuilt).toBeGreaterThan(0);
  expect(maxDepth(await judged(written.bytes, send))).toBe(30);
});

it("counts an omitted physical base held by the client when its oid is also sent", async () => {
  const { packs, v } = parallelBranches();
  const revisions = Array.from({ length: 56 }, (_, i) =>
    text(`${noise(37, 2300)}\nrevision ${i}\n`),
  );
  const send = [...v, ...revisions];
  const written = await regenerate(
    [pack(chain(revisions, 0, 30)), ...packs, pack(chain(revisions, 30, 55))],
    lookupOf(send),
    send.map(oidOf),
    { held: [oidOf(revisions[30] as Uint8Array)] },
  );
  expect(written.result).toMatchObject({ rebuilt: 0, thin: 0 });
  expect(maxDepth(await judged(written.bytes, send))).toBe(MAX + 1);
});

it("ignores a cycle through an omitted physical OFS_DELTA base", async () => {
  const { packs, v } = parallelBranches();
  const [u, base] = versions(2) as [Uint8Array, Uint8Array];
  const send = [...v, u, base];
  const written = await regenerate(
    [pack([ref(base, u)]), ...packs, pack([blob(u), ofs(0, u, base)])],
    lookupOf(send),
    send.map(oidOf),
  );
  (await parseBytes(written.bytes)).pack.release();
  expect(written.result.rebuilt).toBeGreaterThan(0);
  expect(maxDepth(await judged(written.bytes, send))).toBe(28);
});

for (const [name, layout] of [
  ["coordinated copies", coordinatedCopies],
  ["parallel branches", parallelBranches],
] as const) {
  it(`keeps the first-copy depth bound with ${name}`, async () => {
    const { packs, v } = layout();
    const objects = lookupOf(v);
    const written = await regenerate(packs, objects, v.map(oidOf));
    const shape = await judged(written.bytes, v);
    expect(maxDepth(shape)).toBeLessThanOrEqual(MAX);
    (await parseBytes(written.bytes)).pack.release();
  });

  it(`compacts ${name} within the reader depth bound`, async () => {
    const { packs, v } = layout();
    const stored = await storePacks(packs.reverse(), lookupOf(v));
    const written = await compactStored(stored, { keepDeltas: true });
    const shape = await judged(written.bytes, v);
    expect(maxDepth(shape)).toBeLessThanOrEqual(MAX);
    (await parseBytes(written.bytes)).pack.release();
  });
}

it("keeps the first-copy depth bound when the newer delta's base is outside the fetch", async () => {
  const { packs, v } = coordinatedCopies(false);
  const send = v.slice(0, -1);
  const written = await regenerate(packs, lookupOf(v), send.map(oidOf));
  expect(maxDepth(await judged(written.bytes, send))).toBeLessThanOrEqual(MAX);
  (await parseBytes(written.bytes)).pack.release();
});

describe("regenerated packs keep chains within 50 with the copies they have", () => {
  it("sends a shallower stored delta over a smaller one that would chain past 50", async () => {
    // Each version adds a line, so V50 is a small delta of V49 and a large one of V0.
    // Newest first: N holds V0, V50 of V0, V51 of V50; O holds V0..V50 as a chain.
    const prefix = noise(17, 2000);
    const v = Array.from({ length: MAX + 2 }, (_, i) =>
      text(`${prefix}\n${Array.from({ length: i + 1 }, (_, k) => `line ${k}`).join("\n")}\n`),
    );
    const N = pack([
      blob(v[0] as Uint8Array),
      ofs(0, v[0] as Uint8Array, v[MAX] as Uint8Array),
      ofs(1, v[MAX] as Uint8Array, v[MAX + 1] as Uint8Array),
    ]);
    const O = pack(chain(v, 0, MAX));
    const run = await regenerate([N, O], lookupOf(v), v.map(oidOf));
    expect(run.result.rebuilt).toBe(0);
    const shape = await judged(run.bytes, v);
    expect(maxDepth(shape)).toBeLessThanOrEqual(MAX);
    expect(shape.get(oidOf(v[MAX] as Uint8Array))).toEqual({
      depth: 1,
      base: oidOf(v[0] as Uint8Array),
    });
    const { pack: parsed } = await parseBytes(run.bytes);
    parsed.release();
  });

  it("uses a branch's depth from its root once a copy below it is switched", async () => {
    // X (30 deep) is switched to its whole copy for C21; B10's whole copy is
    // then not needed to keep D (a delta of B20) within 50.
    const tree = branchingTree();
    const run = await regenerate(
      [tree.wholes(["X", "B10"]), tree.T, tree.O],
      tree.objects,
      tree.names.map(tree.oid),
    );
    expect(run.result.rebuilt).toBe(0);
    const kinds = new Map((await order(run.bytes)).map((e) => [e.oid, e.kind]));
    expect(kinds.get(tree.oid("X"))).toBe("blob");
    expect(kinds.get(tree.oid("B10"))).toBe("ofs-delta");
    const shape = await judged(run.bytes, tree.names.map(tree.data));
    expect(shape.get(tree.oid("D"))?.depth).toBe(21);
  });
});
