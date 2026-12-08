import fc from "fast-check";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { BitSet } from "../../src/graph/bitset.js";
import { PackIdx } from "../../src/pack/idx-read.js";
import { Compaction, type CompactionSource } from "../../src/pack-write/compact.js";
import { createGitSandbox, type GitSandbox } from "../../testing/git-cli.js";
import { gitIndexPack, gitObjectSet, hex } from "../../testing/git-oracle.js";
import { gitPackRows } from "../pack/git-oracle.js";
import { buildPack, gitOid, makeDelta, type PackEntrySpec, text } from "../pack/pack-builder.js";
import { parseBytes } from "../pack/parse-helpers.js";
import {
  budget,
  compactStored,
  type Lookup,
  memorySink,
  readerWalk,
  regenerate,
  storePacks,
  zlib,
} from "./support.js";

/*
 * Random multi-pack layouts shaped like a store after thin pushes: each
 * unit is a pushed pack (whole entries, deltas of the version before it
 * in the pack, REF_DELTAs of versions in other packs, deltas of the next
 * version) and the completion pack holding whole copies of the bases it
 * lacks. Compacting the units, and regenerating a clone or a thin fetch
 * from them, always gives a pack git indexes with `--strict`, whose chains
 * are acyclic and at most 50 deltas deep, holding exactly the objects
 * expected. Compactions (chains of at most 50) also read back byte for
 * byte through the engine's reader; regenerated packs, which only git
 * reads, may hold longer chains.
 */

const sandboxes: GitSandbox[] = [];
afterAll(() => Promise.all(sandboxes.map((s) => s.dispose())));
let empty: GitSandbox;
beforeAll(async () => {
  empty = await createGitSandbox();
  sandboxes.push(empty);
  await empty.git(["init", "-q"]);
});

const RUNS = Number(process.env.FYRDEN_PROPERTY_RUNS ?? 25);

/**
 * `prev2`: a delta of the version two before, in the same pack (a branch).
 * `ref-back`: a REF_DELTA of the version `BACK` before (larger, and
 * usually shallower, than a delta of the version before).
 */
type Rep = "whole" | "prev" | "prev2" | "ref-prev" | "ref-next" | "ref-back";
const BACK = 17;

const rep = fc.oneof(
  { arbitrary: fc.constant<Rep>("prev"), weight: 40 },
  { arbitrary: fc.constant<Rep>("prev2"), weight: 4 },
  { arbitrary: fc.constant<Rep>("ref-back"), weight: 2 },
  { arbitrary: fc.constant<Rep>("whole"), weight: 1 },
  { arbitrary: fc.constant<Rep>("ref-prev"), weight: 2 },
  { arbitrary: fc.constant<Rep>("ref-next"), weight: 2 },
);
const reps = fc.array(rep, { minLength: 45, maxLength: 45 });

/**
 * Pushes cover the versions in order (each push's first version is a
 * REF_DELTA of the one before it, like small pushes, so chains run across
 * units), and a few more units cover random stretches again.
 */
const layout = fc.record({
  versions: fc.integer({ min: 2, max: 160 }),
  pushes: fc.array(fc.record({ length: fc.integer({ min: 1, max: 45 }), reps }), {
    minLength: 1,
    maxLength: 12,
  }),
  extra: fc.array(fc.record({ start: fc.nat(), length: fc.integer({ min: 1, max: 45 }), reps }), {
    maxLength: 3,
  }),
  keepSeed: fc.option(fc.nat(), { nil: undefined }),
  sendSeed: fc.nat(),
});

/** A stored entry: its version, its base version (none when whole), and the size in its header. */
interface Stored {
  readonly version: number;
  readonly base: number | undefined;
  readonly size: number;
}

/** Every unit's packs, oldest first, the unit of each pack, and each pack's entries. */
function packsOf(
  l: LayoutValue,
  v: Uint8Array[],
): { packs: Uint8Array[]; units: string[]; stored: Stored[][] } {
  const packs: Uint8Array[] = [];
  const units: string[] = [];
  const stored: Stored[][] = [];
  const add = (unit: { bytes: Uint8Array; stored: Stored[] }[]) => {
    const id = `unit-${units.length}`;
    for (const pack of unit) {
      packs.push(pack.bytes);
      units.push(id);
      stored.push(pack.stored);
    }
  };
  let at = 0;
  for (const push of l.pushes) {
    if (at >= v.length) break;
    add(unitPacks(v, at, push.length, ["ref-prev", ...push.reps.slice(1)]));
    at += push.length;
  }
  for (const u of l.extra) add(unitPacks(v, u.start, u.length, u.reps));
  return { packs, units, stored };
}

type LayoutValue = typeof layout extends fc.Arbitrary<infer T> ? T : never;

function versionsOf(count: number): Uint8Array[] {
  let x = 99;
  let prefix = "";
  for (let i = 0; i < 2500; i++) {
    x = (x * 1103515245 + 12345) >>> 0;
    prefix += String.fromCharCode(97 + (x % 26));
  }
  // Each version adds a line: a delta of a version further back is larger.
  let lines = "";
  return Array.from({ length: count }, (_, i) => {
    lines += `line ${i}\n`;
    return text(`${prefix}\n${lines}`);
  });
}

/** A pushed pack and its completion pack (whole copies of the bases it does not hold). */
function unitPacks(
  v: Uint8Array[],
  start: number,
  length: number,
  reps: Rep[],
): { bytes: Uint8Array; stored: Stored[] }[] {
  const from = start % v.length;
  const to = Math.min(v.length - 1, from + length - 1);
  const entries: PackEntrySpec[] = [];
  const stored: Stored[] = [];
  const outside = new Set<number>();
  for (let i = from; i <= to; i++) {
    const data = v[i] as Uint8Array;
    let rep = reps[i - from] as Rep;
    if (rep === "prev2" && i - 2 < from) rep = "prev";
    if (rep === "ref-back" && i < BACK) rep = "prev";
    if (rep === "prev" && i === from) rep = "ref-prev";
    if (rep === "ref-prev" && i === 0) rep = "whole";
    // A delta of the next version only when that version is outside this pack.
    if (rep === "ref-next" && (i !== to || i + 1 >= v.length)) rep = i === from ? "whole" : "prev";
    if (rep === "whole") {
      entries.push({ kind: "blob", data });
      stored.push({ version: i, base: undefined, size: data.length });
    } else if (rep === "prev" || rep === "prev2") {
      const b = rep === "prev" ? i - 1 : i - 2;
      const delta = makeDelta(v[b] as Uint8Array, data);
      entries.push({ kind: "ofs", base: b - from, delta });
      stored.push({ version: i, base: b, size: delta.length });
    } else {
      const b = rep === "ref-prev" ? i - 1 : rep === "ref-back" ? i - BACK : i + 1;
      const base = v[b] as Uint8Array;
      const delta = makeDelta(base, data);
      entries.push({ kind: "ref", baseOid: gitOid("blob", base), delta });
      stored.push({ version: i, base: b, size: delta.length });
      if (b < from || b > to) outside.add(b);
    }
  }
  const packs = [{ bytes: buildPack(entries).bytes, stored }];
  if (outside.size > 0) {
    packs.push({
      bytes: buildPack([...outside].map((b) => ({ kind: "blob", data: v[b] as Uint8Array }))).bytes,
      stored: [...outside].map((b) => ({
        version: b,
        base: undefined,
        size: (v[b] as Uint8Array).length,
      })),
    });
  }
  return packs;
}

/**
 * The deepest chain when every version is sent from the copy `pick`
 * chooses among its stored copies (newest pack first), each delta against
 * its stored base; Infinity when the chosen deltas loop.
 */
function deepestWith(view: readonly Stored[][], pick: (copies: Stored[]) => Stored): number {
  const copies = new Map<number, Stored[]>();
  for (const pack of view) {
    for (const entry of pack)
      copies.set(entry.version, [...(copies.get(entry.version) ?? []), entry]);
  }
  const chosen = new Map([...copies].map(([version, list]) => [version, pick(list)]));
  const depth = new Map<number, number>();
  let deepest = 0;
  for (const version of chosen.keys()) {
    const path: number[] = [];
    let at: number | undefined = version;
    while (at !== undefined && !depth.has(at)) {
      if (path.includes(at)) return Number.POSITIVE_INFINITY;
      path.push(at);
      at = chosen.get(at)?.base;
    }
    let d = at === undefined ? -1 : (depth.get(at) as number);
    for (const e of path.reverse()) depth.set(e, ++d);
    deepest = Math.max(deepest, d);
  }
  return deepest;
}

function random(seed: number) {
  let x = seed + 1;
  return () => {
    x = (x * 1103515245 + 12345) >>> 0;
    return x / 2 ** 32;
  };
}

/** The longest delta chain git reports (`gitPackRows` needs at least one entry). */
async function maxDepth(bytes: Uint8Array, objects: number): Promise<number> {
  if (objects === 0) return 0;
  const rows = (await gitPackRows(empty, bytes))?.rows ?? [];
  return Math.max(0, ...rows.map((r) => r.depth));
}

describe("pack reuse over random layouts", () => {
  it("compaction output is self-contained, acyclic and at most 50 deltas deep", async () => {
    await fc.assert(
      fc.asyncProperty(layout, async (l) => {
        const v = versionsOf(l.versions);
        const objects: Lookup = new Map(
          v.map((data) => [gitOid("blob", data), { type: "blob" as const, data }]),
        );
        const { packs } = packsOf(l, v);
        const stored = await storePacks(packs, objects);
        const expected = new Set<string>();
        let sources: CompactionSource[] = stored.sources;
        if (l.keepSeed !== undefined) {
          const next = random(l.keepSeed);
          sources = stored.sources.map((s) => {
            const keep = new BitSet(s.idx.count);
            for (let p = 0; p < s.idx.count; p++) if (next() < 0.8) keep.set(p);
            return { ...s, keep };
          });
        }
        for (const s of sources) {
          for (let p = 0; p < s.idx.count; p++)
            if (!s.keep || s.keep.has(p)) expected.add(hex(s.idx.oidAt(p)));
        }
        const { bytes, idx } = await compactStored(stored, { sources, keepDeltas: true });
        expect(hex(idx)).toBe(hex(await gitIndexPack(empty, bytes, ["--strict"])));
        expect(await readerWalk(bytes, idx, objects)).toBe(expected.size);
        const written = [...PackIdx.parse(idx).entries()].map((e) => hex(e.oid));
        expect(new Set(written)).toEqual(expected);
        expect(await maxDepth(bytes, expected.size)).toBeLessThanOrEqual(50);
      }),
      { numRuns: RUNS },
    );
  });

  it("a resumable compaction, across checkpoints, is self-contained, acyclic and at most 50 deltas deep", async () => {
    await fc.assert(
      fc.asyncProperty(layout, fc.integer({ min: 1, max: 80 }), async (l, slice) => {
        const v = versionsOf(l.versions);
        const objects: Lookup = new Map(
          v.map((data) => [gitOid("blob", data), { type: "blob" as const, data }]),
        );
        const { packs } = packsOf(l, v);
        const stored = await storePacks(packs, objects);
        const expected = new Set<string>();
        for (const s of stored.sources) {
          for (let p = 0; p < s.idx.count; p++) expected.add(hex(s.idx.oidAt(p)));
        }
        const parts: Uint8Array[] = [];
        let sink = memorySink();
        const options = () => ({
          read: stored.read,
          sink,
          zlib,
          memory: budget(),
          resolveObject: stored.resolveObject,
        });
        let job = await Compaction.start(stored.sources, options());
        while (!(await job.run(slice))) {
          const saved = await job.checkpoint();
          job.release();
          parts.push(sink.bytes());
          sink = memorySink();
          job = await Compaction.resume(stored.sources, saved, options());
        }
        const done = await job.finish();
        parts.push(sink.bytes());
        const bytes = Buffer.concat(parts);
        expect(hex(done.idx.bytes)).toBe(hex(await gitIndexPack(empty, bytes, ["--strict"])));
        expect(await readerWalk(bytes, done.idx.bytes, objects)).toBe(expected.size);
        expect(await maxDepth(bytes, expected.size)).toBeLessThanOrEqual(50);
        done.release();
      }),
      { numRuns: RUNS },
    );
  });

  it("a regenerated clone or thin fetch holds exactly the objects sent and git accepts it", async () => {
    await fc.assert(
      fc.asyncProperty(layout, async (l) => {
        const v = versionsOf(l.versions);
        const objects: Lookup = new Map(
          v.map((data) => [gitOid("blob", data), { type: "blob" as const, data }]),
        );
        // The view is newest first: the last unit pushed comes first.
        const layout = packsOf(l, v);
        const packs = layout.packs.reverse();
        const units = layout.units.reverse();
        const view = layout.stored.reverse();
        const stored = new Set<string>();
        for (const s of (await storePacks(packs, objects)).sources)
          for (let p = 0; p < s.idx.count; p++) stored.add(hex(s.idx.oidAt(p)));
        const all = [...stored].sort();
        const clone = await regenerate(packs, objects, all, { units });
        expect(clone.result.rebuilt).toBe(0);
        await gitIndexPack(empty, clone.bytes, ["--strict"]);
        expect([...(await gitObjectSet(empty, clone.bytes)).keys()].sort()).toEqual(all);
        // Choosing smaller copies never chains past 50 where the first copies stay within it.
        if (deepestWith(view, (copies) => copies[0] as Stored) <= 50) {
          expect(await maxDepth(clone.bytes, all.length)).toBeLessThanOrEqual(50);
        }
        // A fetch: the client holds a random part, and is sent the rest.
        const next = random(l.sendSeed);
        const held = all.filter(() => next() < 0.5);
        const send = all.filter((o) => !held.includes(o));
        if (send.length === 0) return;
        const fetch = await regenerate(packs, objects, send, { held, units });
        const heldOids = new Set(held);
        const payload = await parseBytes(fetch.bytes, {
          externalBase: async (oid) => {
            const id = hex(oid);
            return heldOids.has(id) ? objects.get(id) : undefined;
          },
          limits: { maxDeltaDepth: 255 },
        });
        try {
          expect([...payload.objects.keys()].sort()).toEqual(send);
        } finally {
          payload.pack.release();
        }
        const client = await createGitSandbox();
        try {
          await client.git(["init", "-q"]);
          const heldPack = buildPack(
            held.map((o) => ({ kind: "blob" as const, data: objects.get(o)?.data as Uint8Array })),
          ).bytes;
          await client.git(["index-pack", "--stdin"], { input: heldPack });
          const fixed = await gitPackRows(client, fetch.bytes, { fixThin: true });
          const got = new Set(fixed?.rows.map((r) => r.oid));
          for (const o of send) expect(got.has(o)).toBe(true);
          for (const o of got) expect(send.includes(o) || held.includes(o)).toBe(true);
        } finally {
          await client.dispose();
        }
      }),
      { numRuns: RUNS },
    );
  });
});
