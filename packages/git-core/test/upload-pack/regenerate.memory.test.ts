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

  it("sends first copies when a thin pack's held bases take the writer's memory", async () => {
    // Newest first: O holds each B whole and X as its delta; H holds only
    // B, the client's. Finding which deltas are against B reads H's index,
    // which choosing copies (X's only copy is in O) does not.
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
    const run = await regenerate(packs, lookup, send, { memory: exact.budget, idxBytes, held });
    expect(run.bytes).toEqual(sent.bytes);
    expect(exact.held()).toBe(0);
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
