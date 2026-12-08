import { describe, expect, it } from "vitest";
import type { MemoryBudget, MemoryReservation } from "../../src/ports/memory-budget.js";
import type { Zlib } from "../../src/ports/zlib.js";
import { buildPack, gitOid, makeDelta, type PackEntrySpec, text } from "../pack/pack-builder.js";
import { parseBytes } from "../pack/parse-helpers.js";
import { type Lookup, noise, regenerate, zlib } from "../pack-write/support.js";

/*
 * A regenerated pack's tables for choosing copies are taken only when they
 * fit beside the most the pack writer reserves, and never waited for:
 * otherwise each object is sent from its first copy, as before copies were
 * chosen, within the memory that writer needs. Every reservation is
 * returned however the write ends.
 */

/**
 * A budget of `total` bytes that never waits: a reservation that would
 * wait fails at once (in a Durable Object it waits until the pool's limit,
 * behind the very operation that holds the bytes). `tables: false` refuses
 * every reservation that may be refused.
 */
function strict(total: number, { tables = true } = {}) {
  let held = 0;
  let peak = 0;
  const check = (bytes: number) => {
    if (!Number.isSafeInteger(bytes) || bytes <= 0 || bytes > total)
      throw new RangeError(`bad reservation of ${bytes} bytes`);
  };
  const grant = (bytes: number): MemoryReservation => {
    held += bytes;
    peak = Math.max(peak, held);
    let released = false;
    return {
      bytes,
      release() {
        if (released) return;
        released = true;
        held -= bytes;
      },
    };
  };
  const budget: MemoryBudget = {
    async reserve(bytes) {
      check(bytes);
      if (held + bytes > total) throw new Error(`${bytes} bytes would wait`);
      return grant(bytes);
    },
    tryReserve(bytes) {
      check(bytes);
      return tables && held + bytes <= total ? grant(bytes) : undefined;
    },
  };
  return { budget, held: () => held, peak: () => peak };
}

const blob = (data: Uint8Array): PackEntrySpec => ({ kind: "blob", data });
const oidOf = (data: Uint8Array) => gitOid("blob", data);
const lookupOf = (list: readonly Uint8Array[]): Lookup =>
  new Map(list.map((data) => [oidOf(data), { type: "blob" as const, data }]));

// Unique objects in two packs, as the review's clone of 280,000 (scaled).
const unique = Array.from({ length: 4000 }, (_, i) => text(`object ${i}\n`));
const uniquePacks = [
  buildPack(unique.slice(0, 2000).map(blob)).bytes,
  buildPack(unique.slice(2000).map(blob)).bytes,
];

// Objects stored twice: newest first, C holds each X whole; O holds B and X as a delta of B.
const prefix = noise(7, 2000);
const B = Array.from({ length: 200 }, (_, i) => text(`${prefix}\nbase ${i}\n`));
const X = B.map((_, i) => text(`${prefix}\nbase ${i} changed\n`));
const twicePacks = [
  buildPack(X.map(blob)).bytes,
  buildPack(
    B.flatMap((b, i): PackEntrySpec[] => [
      blob(b),
      { kind: "ofs", base: 2 * i, delta: makeDelta(b, X[i] as Uint8Array) },
    ]),
  ).bytes,
];
const twice = [...B, ...X];

const layouts = [
  { name: "objects stored once", packs: uniquePacks, objects: unique },
  { name: "objects stored twice", packs: twicePacks, objects: twice },
];

async function refDeltas(bytes: Uint8Array): Promise<number> {
  const { pack } = await parseBytes(bytes);
  try {
    let count = 0;
    for (let i = 0; i < pack.entries.count; i++) if (pack.entries.kind(i) === "ref-delta") count++;
    return count;
  } finally {
    pack.release();
  }
}

/** Inflates `ok` entries, then fails. */
function failingZlib(ok: number): Zlib {
  let left = ok;
  return {
    deflate: (input, options) => zlib.deflate(input, options),
    inflate(input, options) {
      if (left-- <= 0) throw new Error("inflate failed");
      return zlib.inflate(input, options);
    },
  };
}

describe("a regenerated pack's memory", () => {
  for (const { name, packs, objects } of layouts) {
    it(`fits in what writing first copies needs (${name})`, async () => {
      const send = objects.map(oidOf);
      const lookup = lookupOf(objects);
      const firstCopies = strict(512 * 1024 * 1024, { tables: false });
      await regenerate(packs, lookup, send, { memory: firstCopies.budget });
      const need = firstCopies.peak();

      const exact = strict(need);
      const run = await regenerate(packs, lookup, send, { memory: exact.budget });
      expect(run.result).toMatchObject({ objectCount: objects.length, rebuilt: 0 });
      expect(exact.held()).toBe(0);
    });
  }

  it("finds held OFS_DELTA bases without loading indexes outside the selected packs", async () => {
    // O holds each B whole and X as its delta. H has a duplicate of one B.
    // Only O's offsets can be the base of its OFS_DELTAs.
    const H = buildPack(B.slice(0, 1).map(blob)).bytes;
    const packs = [twicePacks[1] as Uint8Array, H];
    const send = X.map(oidOf);
    const held = B.map(oidOf);
    const lookup = lookupOf(twice);
    const idxBytes = 1024 * 1024;
    const firstCopies = strict(512 * 1024 * 1024, { tables: false });
    const sent = await regenerate(packs, lookup, send, {
      memory: firstCopies.budget,
      idxBytes,
      held,
    });
    expect(sent.result).toMatchObject({ objectCount: 200, rebuilt: 0 });

    const exact = strict(firstCopies.peak());
    const idxRead = new Set<number>();
    const run = await regenerate(packs, lookup, send, {
      memory: exact.budget,
      idxBytes,
      held,
      idxRead,
    });
    expect([...idxRead]).toEqual([0]);
    expect(run.bytes).toEqual(sent.bytes);
    expect(exact.held()).toBe(0);
  });

  it("releases copy tables before the reader loads a completion index during writing", async () => {
    const base = text("completion base");
    const target = text("delta target");
    const sent = [...unique.slice(0, 4095), target];
    const packs = [
      buildPack([
        ...sent.slice(0, -1).map(blob),
        { kind: "ref", baseOid: oidOf(base), delta: makeDelta(base, target) },
      ]).bytes,
      buildPack([blob(base)]).bytes,
    ];
    const first = strict(512 * 1024 * 1024, { tables: false });
    const lookup = lookupOf([...sent, base]);
    const options = { idxBytes: 2 * 1024 * 1024, shareReaderMemory: true };
    const expected = await regenerate(packs, lookup, sent.map(oidOf), {
      ...options,
      memory: first.budget,
    });
    const exact = strict(first.peak());
    const actual = await regenerate(packs, lookup, sent.map(oidOf), {
      ...options,
      memory: exact.budget,
    });
    expect(actual.result).toMatchObject({ rebuilt: 1, objectCount: sent.length });
    expect(actual.bytes).toEqual(expected.bytes);
    expect(exact.held()).toBe(0);
  });

  it("releases copy tables before the reader reserves a large delta program", async () => {
    const base = text("base");
    const target = text(`${"x".repeat(2 * 1024 * 1024)}target`);
    const sent = [...unique, target];
    const packs = [
      buildPack([
        blob(base),
        ...unique.map(blob),
        { kind: "ofs", base: 0, delta: makeDelta(base, target) },
      ]).bytes,
    ];
    const lookup = lookupOf([...sent, base]);
    const first = strict(512 * 1024 * 1024, { tables: false });
    const expected = await regenerate(packs, lookup, sent.map(oidOf), {
      memory: first.budget,
      shareReaderMemory: true,
    });
    const exact = strict(first.peak());
    const actual = await regenerate(packs, lookup, sent.map(oidOf), {
      memory: exact.budget,
      shareReaderMemory: true,
    });
    expect(actual.result).toMatchObject({ rebuilt: 1, objectCount: sent.length });
    expect(actual.bytes).toEqual(expected.bytes);
    expect(exact.held()).toBe(0);
  });

  it("falls back when its tables prevent loading a first-hit index", async () => {
    const memory = strict(16 * 1024 * 1024);
    const idxBytes = 2 * 1024 * 1024;
    const budget: MemoryBudget = {
      reserve(bytes, signal) {
        if (bytes === idxBytes && memory.held() > 0 && memory.held() < idxBytes) {
          throw new Error("the first index would wait behind the planning tables");
        }
        return memory.budget.reserve(bytes, signal);
      },
      tryReserve(bytes) {
        if (bytes === idxBytes && memory.held() > 0 && memory.held() < idxBytes) return undefined;
        return memory.budget.tryReserve(bytes);
      },
    };
    const run = await regenerate(uniquePacks, lookupOf(unique), unique.map(oidOf), {
      memory: budget,
      idxBytes,
      tryLoadIdx: true,
    });
    expect(run.result).toMatchObject({ copied: unique.length, rebuilt: 0 });
    expect(memory.held()).toBe(0);
  });

  it("fits in any budget that first copies fit, when deltas are sent before their bases", async () => {
    // Newest first: N holds each B whole; O holds B and X as its delta.
    // X's only copy is O's delta, written first (oldest pack first) while
    // its base's chosen copy, N's, comes later: a REF_DELTA, each listed by
    // the writer, which first copies (rebuilding X) never write.
    const N = buildPack(B.map(blob)).bytes;
    const packs = [N, twicePacks[1] as Uint8Array];
    const send = twice.map(oidOf);
    const lookup = lookupOf(twice);
    const chosen = await regenerate(packs, lookup, send);
    expect(chosen.result).toMatchObject({ copied: 400, rebuilt: 0 });
    expect(await refDeltas(chosen.bytes)).toBe(200);
    const firstCopies = strict(512 * 1024 * 1024, { tables: false });
    await regenerate(packs, lookup, send, { memory: firstCopies.budget });
    const need = firstCopies.peak();

    for (let extra = 0; extra <= 96 * 1024; extra += 512) {
      const memory = strict(need + extra);
      const run = await regenerate(packs, lookup, send, { memory: memory.budget });
      expect(run.result.objectCount).toBe(400);
      expect(memory.held()).toBe(0);
    }
  });

  it("sends first copies when the tables for choosing do not fit", async () => {
    const lookup = lookupOf(twice);
    const send = twice.map(oidOf);
    const chosen = await regenerate(twicePacks, lookup, send);
    expect(chosen.result).toMatchObject({ copied: 400, rebuilt: 0 });
    const refused = strict(512 * 1024 * 1024, { tables: false });
    const first = await regenerate(twicePacks, lookup, send, { memory: refused.budget });
    // Each X from C's whole copy, as the reader finds it first.
    expect(first.result).toMatchObject({ copied: 400, rebuilt: 0 });
    expect(first.bytes.length).toBeGreaterThan(chosen.bytes.length + 150 * 1000);
    expect(refused.held()).toBe(0);
  });

  it.each([
    { stage: "collecting extra copies", duplicate: true },
    { stage: "allocating planning tables", duplicate: false },
  ])("reuses first-copy locations when memory runs out while $stage", async ({ duplicate }) => {
    const recent = text("recent");
    const older = text("older");
    const extra = duplicate ? recent : text("unselected");
    const packs = [buildPack([blob(recent)]).bytes, buildPack([blob(older), blob(extra)]).bytes];
    const lookup = lookupOf([recent, older, extra]);
    const send = [recent, older].map(oidOf);
    const limit = 4 * 1024 * 1024;
    const first = await regenerate(packs, lookup, send, {
      memory: strict(limit, { tables: false }).budget,
    });
    const memory = strict(limit);
    const firstCopyLookups = 3;
    let lookups = 0;
    const run = await regenerate(packs, lookup, send, {
      memory: {
        ...memory.budget,
        tryReserve(bytes) {
          if (lookups > firstCopyLookups) return undefined;
          return memory.budget.tryReserve(bytes);
        },
      },
      onIndexLookup() {
        lookups++;
      },
    });

    expect(lookups).toBe(firstCopyLookups + 1);
    expect(run.bytes).toEqual(first.bytes);
    expect(memory.held()).toBe(0);
  });

  for (const tables of [true, false]) {
    it(`returns every reservation when writing fails (${tables ? "copies chosen" : "first copies"})`, async () => {
      const memory = strict(512 * 1024 * 1024, { tables });
      const run = regenerate(twicePacks, lookupOf(twice), twice.map(oidOf), {
        memory: memory.budget,
        zlib: failingZlib(50),
      });
      await expect(run).rejects.toThrow("inflate failed");
      expect(memory.peak()).toBeGreaterThan(0);
      expect(memory.held()).toBe(0);
    });
  }
});
