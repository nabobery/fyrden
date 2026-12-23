// The view compaction's batches: whole units, within a run's limits, enough to
// bring the view within its cap when they fit.
import { describe, expect, it } from "vitest";
import { MAINTENANCE_DEFAULTS } from "../src/git/maintenance/policy.js";
import { overRewriteBudget } from "../src/git/maintenance/rewrite.js";
import type { ViewPack } from "../src/network/types.js";
import { admission, batchOf, fitsAfterCompaction } from "../src/network/view-cap.js";

const pack = (id: number, objects: number, unit: string | null = null, bytes = 1): ViewPack => ({
  packId: `p${id}`,
  networkId: "net",
  r2Key: `k${id}`,
  kind: "receive",
  origin: "borrowed",
  bytes,
  objectCount: objects,
  unitId: unit,
  createdAt: id,
});

const budget = (objects: number, bytes = Number.MAX_SAFE_INTEGER) => ({
  maxRewriteSources: MAINTENANCE_DEFAULTS.maxRewriteSources,
  maxRewriteObjects: objects,
  maxRewriteSourceBytes: bytes,
});

describe("batchOf", () => {
  it("is nothing when the view is within its cap", () => {
    expect(batchOf([pack(1, 1), pack(2, 1)], { limit: 2, maxPacks: 16, ...budget(100) })).toEqual(
      [],
    );
  });

  it("takes the oldest packs needed to bring the view within its cap", () => {
    const packs = [1, 2, 3, 4, 5].map((i) => pack(i, 1));
    expect(batchOf(packs, { limit: 3, maxPacks: 16, ...budget(100) }).map((p) => p.packId)).toEqual(
      ["p1", "p2", "p3"],
    );
  });

  it("skips old packs too large to merge, taking newer small ones", () => {
    const packs = [pack(1, 300), pack(2, 300), ...[3, 4, 5, 6].map((i) => pack(i, 1))];
    expect(batchOf(packs, { limit: 4, maxPacks: 16, ...budget(500) }).map((p) => p.packId)).toEqual(
      ["p1", "p3", "p4"],
    );
  });

  it("keeps a unit whole and within the pack limit", () => {
    const packs = [pack(1, 1, "u"), pack(2, 1, "u"), pack(3, 1), pack(4, 1), pack(5, 1)];
    expect(batchOf(packs, { limit: 1, maxPacks: 3, ...budget(100) }).map((p) => p.packId)).toEqual([
      "p1",
      "p2",
      "p3",
    ]);
  });

  it("keeps a unit whole when its packs are not next to each other", () => {
    // A thin pack, another push's pack, then the thin pack's completion.
    const packs = [pack(1, 1, "u"), pack(2, 1), pack(3, 1, "u")];
    expect(batchOf(packs, { limit: 2, maxPacks: 16, ...budget(100) }).map((p) => p.packId)).toEqual(
      ["p1", "p3"],
    );
  });

  it("starts past an old pack that pairs with nothing", () => {
    const packs = [pack(1, 499_999), pack(2, 2), pack(3, 2)];
    expect(
      batchOf(packs, { limit: 2, maxPacks: 16, ...budget(500_000) }).map((p) => p.packId),
    ).toEqual(["p2", "p3"]);
  });

  it("is nothing when no two packs fit", () => {
    expect(
      batchOf([pack(1, 600), pack(2, 600), pack(3, 600)], {
        limit: 1,
        maxPacks: 16,
        ...budget(500),
      }),
    ).toEqual([]);
  });
});

describe("batchOf within the rewrite budget", () => {
  const GiB = 1024 ** 3;

  it("takes fewer packs than the view needs when more would pass the source bytes", () => {
    // A view at its cap of 16 adopting five more: six would bring it within, but six 3 GiB packs
    // are 18 GiB, past 16 GiB. Five are taken; a second run takes two more.
    const view = Array.from({ length: 21 }, (_, i) => pack(i + 1, 1, null, 3 * GiB));
    const limits = { limit: 16, maxPacks: 16, ...budget(500_000, 16 * GiB) };
    expect(batchOf(view, limits)).toHaveLength(5);
    expect(admission(view, view.slice(0, 16), limits)).toBe("admit");
  });

  it("refuses an import when no two packs fit the source bytes", () => {
    const view = Array.from({ length: 17 }, (_, i) => pack(i + 1, 1, null, 9 * GiB));
    const limits = { limit: 16, maxPacks: 16, ...budget(500_000, 16 * GiB) };
    expect(batchOf(view, limits)).toEqual([]);
    expect(admission(view, view.slice(0, 16), limits)).toBe("full");
  });

  it("sizes outputs not written yet by their sources' bytes or none, and a written one at its size", () => {
    // Two runs of 2 + 2 packs of 4 bytes: their outputs (8 bytes each, upper) do not merge
    // within 10 bytes; taken as holding no bytes (lower) they do.
    const packs = [1, 2, 3, 4].map((i) => pack(i, 1, null, 4));
    const limits = { limit: 1, maxPacks: 16, ...budget(500, 10) };
    expect(fitsAfterCompaction(packs, limits, "upper")).toBe(false);
    expect(fitsAfterCompaction(packs, limits, "lower")).toBe(true);
    // The first run wrote 11 bytes: past the budget, it pairs with nothing.
    const run = { sources: ["p1", "p2"], objects: 2, bytes: 11 };
    expect(fitsAfterCompaction(packs, limits, "lower", run)).toBe(false);
  });

  it("never chooses a batch the rewrite refuses", () => {
    // A seeded walk over views of mixed units, object counts and sizes.
    let seed = 7;
    const next = (n: number) => {
      seed = (seed * 1_103_515_245 + 12_345) % 2 ** 31;
      return seed % n;
    };
    let chosen = 0;
    for (let round = 0; round < 500; round++) {
      const view = Array.from({ length: 2 + next(40) }, (_, i) =>
        pack(i + 1, next(300), next(4) === 0 ? `u${next(5)}` : null, 1 + next(1000)),
      );
      const limits = {
        limit: 1 + next(20),
        maxPacks: 2 + next(16),
        maxRewriteSources: 2 + next(16),
        maxRewriteObjects: 1 + next(2000),
        maxRewriteSourceBytes: 1 + next(5000),
      };
      const batch = batchOf(view, limits);
      if (batch.length === 0) continue;
      chosen++;
      const objects = batch.reduce((n, p) => n + (p.objectCount ?? 0), 0);
      const bytes = batch.reduce((n, p) => n + p.bytes, 0);
      expect(overRewriteBudget(limits, batch.length, objects, bytes)).toBeUndefined();
    }
    expect(chosen).toBeGreaterThan(100);
  });
});

describe("fitsAfterCompaction", () => {
  it("holds a view within its cap", () => {
    const limits = { limit: 1, maxPacks: 16, ...budget(500) };
    expect(fitsAfterCompaction([pack(1, 600)], limits, "upper")).toBe(true);
  });

  it("holds a view the compaction's runs bring within its cap, one after another", () => {
    // Three packs a run: two runs, then their outputs merged.
    const packs = [1, 2, 3, 4, 5, 6].map((i) => pack(i, 1));
    expect(fitsAfterCompaction(packs, { limit: 1, maxPacks: 3, ...budget(100) }, "upper")).toBe(
      true,
    );
  });

  it("refuses a view whose smallest pair is over the rewrite budget, however outputs are sized", () => {
    const packs = [pack(1, 300), pack(2, 300), pack(3, 300)];
    const limits = { limit: 2, maxPacks: 16, ...budget(500) };
    expect(fitsAfterCompaction(packs, limits, "upper")).toBe(false);
    expect(fitsAfterCompaction(packs, limits, "lower")).toBe(false);
  });

  it("sizes outputs as every source object (upper) or the largest source's (lower)", () => {
    // Two runs of 400 objects each: their outputs merge only if they hold 200 each.
    const packs = [1, 2, 3, 4].map((i) => pack(i, 200));
    const limits = { limit: 1, maxPacks: 16, ...budget(500) };
    expect(fitsAfterCompaction(packs, limits, "upper")).toBe(false);
    expect(fitsAfterCompaction(packs, limits, "lower")).toBe(true);
  });

  it("takes the run under way first, at its written size", () => {
    // The run of the first two wrote 9 objects; the pack added after it pairs with nothing.
    // Chosen afresh, the three would fit.
    const packs = [pack(1, 3), pack(2, 6), pack(3, 3)];
    const limits = { limit: 1, maxPacks: 16, ...budget(10) };
    expect(fitsAfterCompaction(packs, limits, "lower")).toBe(true);
    const run = { sources: ["p1", "p2"], objects: 9 };
    expect(fitsAfterCompaction(packs, limits, "lower", run)).toBe(false);
  });

  it("sizes a run under way not written yet by the bound", () => {
    const packs = [pack(1, 3), pack(2, 6), pack(3, 3)];
    const limits = { limit: 1, maxPacks: 16, ...budget(10) };
    const run = { sources: ["p1", "p2"] };
    expect(fitsAfterCompaction(packs, limits, "lower", run)).toBe(true);
    expect(fitsAfterCompaction(packs, limits, "upper", run)).toBe(false);
  });

  it("chooses afresh when a run's sources left the view (the run is discarded)", () => {
    const packs = [pack(2, 6), pack(3, 3)];
    const limits = { limit: 1, maxPacks: 16, ...budget(10) };
    const run = { sources: ["p1", "p2"], objects: 9 };
    expect(fitsAfterCompaction(packs, limits, "upper", run)).toBe(true);
  });
});

describe("admission", () => {
  const limits = { limit: 16, maxPacks: 16, ...budget(500_000) };
  const disjoint = (n: number) => Array.from({ length: n }, (_, i) => pack(i + 1, 200_000));

  it("never admits disjoint packs past the cap: compacted first, then refused", () => {
    // 33 packs of 200,000 objects: two fit a run, three do not. Were every pair's objects
    // shared, they would merge down; were none, 17 outputs of 400,000 would never merge.
    const view = disjoint(33);
    const current = view.slice(0, 32);
    expect(admission(view, current, limits)).toBe("learn");
    // Compacted with nothing shared: 16 outputs of 400,000; the 33rd pack fits no run.
    const compacted = Array.from({ length: 16 }, (_, i) => pack(100 + i, 400_000));
    expect(admission([...compacted, pack(33, 200_000)], compacted, limits)).toBe("full");
  });

  it("admits what fits were nothing shared", () => {
    const view = disjoint(17);
    expect(admission(view, view.slice(0, 16), limits)).toBe("admit");
  });

  it("refuses what cannot fit even were everything shared", () => {
    const big = { limit: 1, maxPacks: 16, ...budget(500) };
    const view = [pack(1, 300), pack(2, 300)];
    expect(admission(view, view.slice(0, 1), big)).toBe("full");
  });

  it("waits for a run under way to tell its size", () => {
    const small = { limit: 1, maxPacks: 16, ...budget(10) };
    const view = [pack(1, 3), pack(2, 6), pack(3, 3)];
    const current = view.slice(0, 2);
    expect(admission(view, current, small, { sources: ["p1", "p2"] })).toBe("learn");
    // Written: 9 (nothing shared) leaves no room; 6 (all shared) does.
    expect(admission(view, current, small, { sources: ["p1", "p2"], objects: 9 })).toBe("full");
    expect(admission(view, current, small, { sources: ["p1", "p2"], objects: 6 })).toBe("admit");
  });

  it("waits for a run under way whose output may keep the smaller copies of its sources", () => {
    // Duplicate packs of 1 and 7 GiB merging, then a 10 GiB pack: were the output as large as
    // its larger source it would not pair with the new pack, but it may hold the 1 GiB copies.
    const GiB = 1024 ** 3;
    const bytes = { limit: 1, maxPacks: 16, ...budget(500_000, 16 * GiB) };
    const current = [pack(1, 1, null, GiB), pack(2, 1, null, 7 * GiB)];
    const view = [...current, pack(3, 1, null, 10 * GiB)];
    const run = { sources: ["p1", "p2"] };
    expect(admission(view, current, bytes, run)).toBe("learn");
    expect(admission(view, current, bytes, { ...run, objects: 1, bytes: GiB })).toBe("admit");
    expect(admission(view, current, bytes, { ...run, objects: 1, bytes: 7 * GiB })).toBe("full");
  });

  it("does not admit packs the run under way's output sorts before", () => {
    // Fourteen large packs, then 32,000, 128,000 and 64,000 objects; the run merges the first two
    // of those into an output begun before the import's three packs. In storage order the next
    // run merges 64,000 + 160,000 + 64,000, leaving 17 packs no pair of which fits (taken as
    // the newest, the output would pair with a 288,000 one: 16).
    const large = Array.from({ length: 14 }, (_, i) => pack(i + 1, 500_000));
    const current = [...large, pack(15, 32_000), pack(16, 128_000), pack(17, 64_000)];
    const view = [...current, pack(19, 64_000), pack(20, 288_000), pack(21, 288_000)];
    const run = { sources: ["p15", "p16"], output: { packId: "p18", createdAt: 18 } };
    expect(admission(view, current, limits, { ...run, objects: 160_000 })).toBe("learn");
    expect(admission(view, current, limits, run)).toBe("learn");
  });

  it("refuses when only shared objects could make room and nothing is left to compact", () => {
    // Merged two by two, 4 + 4 + 4 fits one run only were objects shared; the current view (one
    // pack) is within its cap, so compacting it tells nothing.
    const small = { limit: 1, maxPacks: 16, ...budget(10) };
    const view = [pack(1, 4), pack(2, 4), pack(3, 4)];
    expect(admission(view, view.slice(0, 1), small)).toBe("full");
  });
});
