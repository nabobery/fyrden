import { describe, expect, it } from "vitest";
import { oidFromHex } from "../../src/object/oid.js";
import { PackError } from "../../src/pack/errors.js";
import type { PackIdx } from "../../src/pack/idx-read.js";
import { compactPacks } from "../../src/pack-write/compact.js";
import { ObjectReader } from "../../src/reader/object-reader.js";
import type { ViewPack } from "../../src/reader/view.js";
import { createMemoryBudget } from "../../testing/fakes/memory-budget.js";
import { createMemoryRepoStore } from "../../testing/fakes/memory-repo-store.js";
import { createNodeZlib } from "../../testing/node-zlib.js";
import { buildPack, gitOid, makeDelta, type PackEntrySpec, text } from "../pack/pack-builder.js";
import { parseBytes, rowsOf } from "../pack/parse-helpers.js";
import { memorySink } from "../pack-write/support.js";
import { countingPackStore, hex, idxOids, loadPack, MiB } from "./support.js";

/*
 * A thin pack's REF_DELTA bases are in its completion pack: the two are one
 * self-contained unit. git lets a thin pack's chains run 50 deltas deep on
 * an external base, so the chain is within the depth limit only on the
 * unit's own whole copy of that base. A newer pack (a compaction of other
 * packs, say) may hold the same base as a delta; following that copy makes
 * the chain one longer than the limit.
 */

const DEPTH = 50;
const blob = (i: number) => text(`${"p".repeat(3000)}\nv${i}\n`);
const W = blob(0);
const Y = blob(1);
const chain = Array.from({ length: DEPTH }, (_, i) => blob(i + 2));
const top = chain.at(-1) as Uint8Array;
const yOid = oidFromHex(gitOid("blob", Y));
const topOid = oidFromHex(gitOid("blob", top));
const zlib = createNodeZlib();

/** Y as a delta on W in an older push, compacted with an unrelated pack into the newest pack. */
async function compactedWithBaseAsDelta(store: ReturnType<typeof countingPackStore>) {
  const older = buildPack([
    { kind: "blob", data: W },
    { kind: "ofs", base: 0, delta: makeDelta(W, Y) },
  ]).bytes;
  const unrelated = buildPack([{ kind: "blob", data: text("unrelated\n") }]).bytes;
  const sources = [];
  for (const bytes of [older, unrelated]) {
    const pack = await loadPack(store, bytes);
    sources.push({ packId: pack.packId, packLength: pack.bytes, idx: pack.idx as PackIdx });
  }
  const sink = memorySink();
  await compactPacks(sources, {
    read: store.openRange.bind(store),
    sink,
    zlib,
    memory: createMemoryBudget(64 * MiB),
  });
  const bytes = sink.bytes();
  const { pack } = await parseBytes(bytes);
  const rows = rowsOf(pack);
  pack.release();
  // The compaction's only copy of Y is a delta.
  expect(rows.filter((r) => r.oid === hex(yOid)).map((r) => r.depth)).toEqual([1]);
  return loadPack(store, bytes);
}

/** A thin pack whose chain is DEPTH deltas on Y, and its completion pack holding Y whole. */
async function thinUnit(store: ReturnType<typeof countingPackStore>) {
  const thin = buildPack([
    { kind: "ref", baseOid: hex(yOid), delta: makeDelta(Y, chain[0] as Uint8Array) },
    ...chain.slice(1).map(
      (data, k): PackEntrySpec => ({
        kind: "ofs",
        base: k,
        delta: makeDelta(chain[k] as Uint8Array, data),
      }),
    ),
  ]).bytes;
  const completion = await loadPack(store, buildPack([{ kind: "blob", data: Y }]).bytes);
  const thinPack = await loadPack(store, thin, async (oid) =>
    hex(oid) === hex(yOid) ? { type: "blob", data: Y } : undefined,
  );
  return { thin: thinPack, completion };
}

async function setup() {
  const store = countingPackStore(createMemoryRepoStore().packStore);
  const compacted = await compactedWithBaseAsDelta(store);
  const { thin, completion } = await thinUnit(store);
  store.calls.length = 0;
  return { store, compacted, thin, completion };
}

function open(store: ReturnType<typeof countingPackStore>, packs: ViewPack[]) {
  return ObjectReader.open({
    view: { scope: "net-unit", packs },
    packStore: store,
    zlib,
    memory: createMemoryBudget(64 * MiB),
  });
}

const unit = (pack: ViewPack, unitId: string): ViewPack => ({ ...pack, unitId });

describe("reader: a thin unit next to a newer pack holding its base as a delta", () => {
  for (const thinFirst of [false, true]) {
    const order = thinFirst ? "thin pack first" : "completion pack first";

    it(`reads the top of a ${DEPTH}-delta thin chain from the unit's base (${order})`, async () => {
      const { store, compacted, thin, completion } = await setup();
      const mates = thinFirst
        ? [unit(thin, "u1"), unit(completion, "u1")]
        : [unit(completion, "u1"), unit(thin, "u1")];
      const reader = await open(store, [compacted, ...mates]);
      try {
        const found = await reader.readObject(topOid);
        expect(hex(found?.bytes as Uint8Array)).toBe(hex(top));
        expect(await reader.readHeader(topOid)).toEqual({ type: "blob", size: top.length });
        // The base came from the completion pack, never from the newer pack's delta copy.
        expect(store.calls.some((c) => c.packId === compacted.packId)).toBe(false);
      } finally {
        reader.release();
      }
    });

    it(`resolves the unit's base after the base was looked up through the view (${order})`, async () => {
      const { store, compacted, thin, completion } = await setup();
      const mates = thinFirst
        ? [unit(thin, "u1"), unit(completion, "u1")]
        : [unit(completion, "u1"), unit(thin, "u1")];
      const reader = await open(store, [compacted, ...mates]);
      try {
        // A plain lookup of Y finds the newer pack's copy first, as the view orders it.
        expect(await reader.has(yOid)).toBe(true);
        expect(await reader.readHeader(topOid)).toEqual({ type: "blob", size: top.length });
        expect(hex((await reader.readObject(topOid))?.bytes as Uint8Array)).toBe(hex(top));
        // A plain read still follows the view: the unit's lookup is not remembered for it.
        store.calls.length = 0;
        expect(hex((await reader.readObject(yOid))?.bytes as Uint8Array)).toBe(hex(Y));
        expect(store.calls.map((c) => c.packId)).toContain(compacted.packId);
      } finally {
        reader.release();
      }
    });

    it(`resolves the unit's base after prefetch (${order})`, async () => {
      const { store, compacted, thin, completion } = await setup();
      const mates = thinFirst
        ? [unit(thin, "u1"), unit(completion, "u1")]
        : [unit(completion, "u1"), unit(thin, "u1")];
      const reader = await open(store, [compacted, ...mates]);
      try {
        await reader.prefetch([yOid, ...idxOids(thin.idx as PackIdx)]);
        expect(await reader.readHeader(topOid)).toEqual({ type: "blob", size: top.length });
        expect(hex((await reader.readObject(topOid))?.bytes as Uint8Array)).toBe(hex(top));
      } finally {
        reader.release();
      }
    });

    it(`resolves the unit's base in a walk (${order})`, async () => {
      const { store, compacted, thin, completion } = await setup();
      const mates = thinFirst
        ? [unit(thin, "u1"), unit(completion, "u1")]
        : [unit(completion, "u1"), unit(thin, "u1")];
      const reader = await open(store, [compacted, ...mates]);
      try {
        const oids = [yOid, ...idxOids(thin.idx as PackIdx)];
        const walked = new Map<string, string>();
        await reader.walk(oids, ({ oid, bytes }) => {
          walked.set(hex(oid), hex(bytes));
        });
        expect(walked.size).toBe(oids.length);
        expect(walked.get(hex(topOid))).toBe(hex(top));
        expect(walked.get(hex(yOid))).toBe(hex(Y));
      } finally {
        reader.release();
      }
    });

    it(`looks a shared base up in the unit once (${order})`, async () => {
      const store = countingPackStore(createMemoryRepoStore().packStore);
      const targets = Array.from({ length: 20 }, (_, i) => blob(200 + i));
      const thin = await loadPack(
        store,
        buildPack(targets.map((t) => ({ kind: "ref", baseOid: hex(yOid), delta: makeDelta(Y, t) })))
          .bytes,
        async (oid) => (hex(oid) === hex(yOid) ? { type: "blob", data: Y } : undefined),
      );
      const completion = await loadPack(store, buildPack([{ kind: "blob", data: Y }]).bytes);
      let lookups = 0;
      const counted: ViewPack = {
        ...unit(completion, "u1"),
        idx: {
          lookup: (oid, at, budget) => {
            if (hex(oid) === hex(yOid)) lookups++;
            return completion.idx.lookup(oid, at, budget);
          },
          crc32At: (position, budget) => completion.idx.crc32At(position, budget),
        },
      };
      const packs = thinFirst ? [unit(thin, "u1"), counted] : [counted, unit(thin, "u1")];
      const reader = await open(store, packs);
      try {
        for (const t of targets) {
          const found = await reader.readObject(oidFromHex(gitOid("blob", t)));
          expect(hex(found?.bytes as Uint8Array)).toBe(hex(t));
        }
        expect(lookups).toBe(1);
      } finally {
        reader.release();
      }
    });
  }

  it("without unit ids, follows the newer pack's copy as before", async () => {
    const { store, compacted, thin, completion } = await setup();
    const reader = await open(store, [compacted, completion, thin]);
    try {
      const error = await reader.readObject(topOid).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(PackError);
      expect((error as PackError).code).toBe("delta-too-deep");
    } finally {
      reader.release();
    }
  });

  it("finds a base outside the unit in view order", async () => {
    const { store, compacted } = await setup();
    const Q = blob(99);
    const thin = await loadPack(
      store,
      buildPack([{ kind: "ref", baseOid: hex(yOid), delta: makeDelta(Y, Q) }]).bytes,
      async (oid) => (hex(oid) === hex(yOid) ? { type: "blob", data: Y } : undefined),
    );
    const mate = await loadPack(store, buildPack([{ kind: "blob", data: text("mate\n") }]).bytes);
    const reader = await open(store, [compacted, unit(mate, "u2"), unit(thin, "u2")]);
    try {
      const found = await reader.readObject(oidFromHex(gitOid("blob", Q)));
      expect(hex(found?.bytes as Uint8Array)).toBe(hex(Q));
    } finally {
      reader.release();
    }
  });
});

describe("reader: REF_DELTA bases of packs outside any unit", () => {
  it("come from the first pack of the view that holds them", async () => {
    const store = countingPackStore(createMemoryRepoStore().packStore);
    const Q = blob(99);
    const first = await loadPack(store, buildPack([{ kind: "blob", data: Y }]).bytes);
    const second = await loadPack(store, buildPack([{ kind: "blob", data: Y }]).bytes);
    const thin = await loadPack(
      store,
      buildPack([{ kind: "ref", baseOid: hex(yOid), delta: makeDelta(Y, Q) }]).bytes,
      async (oid) => (hex(oid) === hex(yOid) ? { type: "blob", data: Y } : undefined),
    );
    for (const [packs, used, unused] of [
      [[first, second, thin], first, second],
      [[second, first, thin], second, first],
      // Packs of different units are not mates.
      [[unit(first, "a"), unit(second, "b"), unit(thin, "b")], second, first],
    ] as const) {
      store.calls.length = 0;
      const reader = await open(store, [...packs]);
      try {
        const found = await reader.readObject(oidFromHex(gitOid("blob", Q)));
        expect(hex(found?.bytes as Uint8Array)).toBe(hex(Q));
        expect(store.calls.some((c) => c.packId === used.packId)).toBe(true);
        expect(store.calls.some((c) => c.packId === unused.packId)).toBe(false);
      } finally {
        reader.release();
      }
    }
  });
});
