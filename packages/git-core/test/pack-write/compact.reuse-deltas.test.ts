import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { BitSet } from "../../src/graph/bitset.js";
import { Compaction, type CompactionSource, compactPacks } from "../../src/pack-write/compact.js";
import { PackWriteError } from "../../src/pack-write/errors.js";
import { PackBuilder } from "../../src/pack-write/pack-builder.js";
import { createGitSandbox, type GitSandbox } from "../../testing/git-cli.js";
import { gitPackRows } from "../pack/git-oracle.js";
import { buildPack, gitOid, makeDelta, type PackEntrySpec, text } from "../pack/pack-builder.js";
import {
  budget,
  compact,
  gitIndexStrict,
  hex,
  type Lookup,
  memorySink,
  readerWalk,
  storePacks,
  zlib,
} from "./support.js";

/*
 * Compaction keeps a stored delta when the same object is also stored
 * whole (a thin push's completion pack holds whole copies of objects that
 * older packs hold as deltas), as long as the result stays self-contained,
 * acyclic and at most 50 deltas deep. git's `index-pack --strict` judges
 * every output, and the engine's reader reads every object back.
 */

const sandboxes: GitSandbox[] = [];
afterAll(() => Promise.all(sandboxes.map((s) => s.dispose())));

/** Text that deflates poorly, so a whole copy is far larger than a delta. */
function noise(seed: number, bytes: number): string {
  let x = seed * 2654435761;
  let out = "";
  for (let i = 0; i < bytes; i++) {
    x = (x * 1103515245 + 12345) >>> 0;
    out += String.fromCharCode(97 + (x % 26));
  }
  return out;
}

/** Versions of one file: a shared prefix and a short tail, so each is a small delta of any other. */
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
const pack = (entries: PackEntrySpec[]) => buildPack(entries).bytes;
const lookupOf = (list: Uint8Array[]): Lookup =>
  new Map(list.map((data) => [gitOid("blob", data), { type: "blob" as const, data }]));

/** Per object, as git reports it: delta depth and base (undefined when whole). */
async function shape(empty: GitSandbox, bytes: Uint8Array) {
  const rows = (await gitPackRows(empty, bytes))?.rows ?? [];
  return new Map(rows.map((r) => [r.oid, { depth: r.depth, base: r.baseOid }]));
}

describe("compaction keeps stored deltas", () => {
  const [B, X, D] = versions(3) as [Uint8Array, Uint8Array, Uint8Array];
  const objects = lookupOf([B, X, D]);
  const oid = { B: gitOid("blob", B), X: gitOid("blob", X), D: gitOid("blob", D) };
  let empty: GitSandbox;
  beforeAll(async () => {
    empty = await createGitSandbox();
    sandboxes.push(empty);
    await empty.git(["init", "-q"]);
  });

  async function check(packs: Uint8Array[], keep?: (BitSet | undefined)[]) {
    const stored = await storePacks(packs, objects);
    const sources: CompactionSource[] = stored.sources.map((s, i) =>
      keep?.[i] ? { ...s, keep: keep[i] as BitSet } : s,
    );
    const { bytes, done } = await compact({ ...stored, sources });
    expect(hex(done.idx.bytes)).toBe(hex(await gitIndexStrict(empty, bytes)));
    await readerWalk(bytes, done.idx.bytes, objects);
    return { bytes, shape: await shape(empty, bytes) };
  }

  // P1 holds X as a delta of B; C (a completion pack) holds X whole.
  const P1 = pack([blob(B), ofs(0, B, X)]);
  const C = pack([blob(X)]);

  for (const [name, packs] of Object.entries({ "P1 C": [P1, C], "C P1": [C, P1] })) {
    it(`keeps the delta copy over the whole copy (${name})`, async () => {
      const { bytes, shape: s } = await check(packs);
      expect(s.get(oid.X)).toEqual({ depth: 1, base: oid.B });
      // B whole and X as its delta: P1's entries, nothing of C.
      expect(bytes.length).toBe(P1.length);
    });
  }

  // P2 holds X whole and D as a delta of that whole copy, which is dropped.
  const P2 = pack([blob(X), ofs(0, X, D)]);

  for (const [name, packs] of Object.entries({ "P1 P2": [P1, P2], "P2 P1": [P2, P1] })) {
    it(`moves the dependants of the dropped copy onto the kept delta (${name})`, async () => {
      const { shape: s } = await check(packs);
      expect(s.get(oid.X)).toEqual({ depth: 1, base: oid.B });
      expect(s.get(oid.D)).toEqual({ depth: 2, base: oid.X });
    });
  }

  it("keeps the whole copy in a resumable compaction (the copies the previous release keeps)", async () => {
    const stored = await storePacks([P1, C], objects);
    const sink = memorySink();
    const done = await compactPacks(stored.sources, {
      read: stored.read,
      sink,
      zlib,
      memory: budget(),
      resolveObject: stored.resolveObject,
      resumable: true,
    });
    const bytes = sink.bytes();
    expect(hex(done.idx.bytes)).toBe(hex(await gitIndexStrict(empty, bytes)));
    const s = await shape(empty, bytes);
    expect(s.get(oid.X)).toEqual({ depth: 0, base: undefined });
    expect(s.get(oid.B)).toEqual({ depth: 0, base: undefined });
  });

  it("resumes a version 2 checkpoint keeping stored deltas", async () => {
    const stored = await storePacks([P1, C], objects);
    const options = (sink: ReturnType<typeof memorySink>) => ({
      read: stored.read,
      sink,
      zlib,
      memory: budget(),
      resolveObject: stored.resolveObject,
    });
    const head = memorySink();
    const first = await Compaction.start(stored.sources, {
      ...options(head),
      resumable: true,
    });
    const saved = await first.checkpoint();
    first.release();
    // Nothing written yet: versions 1 and 2 differ only in their version bytes.
    const writerAt = 7 + 2 * 34;
    saved[4] = 2;
    saved[writerAt + 4] = 2;
    const sink = memorySink();
    const job = await Compaction.resume(stored.sources, saved, options(sink));
    expect(job.resumable).toBe(false);
    expect(await job.run()).toBe(true);
    (await job.finish()).release();
    // The pack header went to the first sink.
    expect(hex(head.bytes()) + hex(sink.bytes())).toBe(hex((await compact(stored)).bytes));
  });

  it("keeps the whole copy when the delta's base is left out by the keep set", async () => {
    // P1's .idx is in oid order: keep every position but B's.
    const stored = await storePacks([P1], objects);
    const idx = (stored.sources[0] as CompactionSource).idx;
    const keep = new BitSet(idx.count);
    const left = idx.find(Buffer.from(oid.B, "hex"));
    for (let p = 0; p < idx.count; p++) if (p !== left) keep.set(p);
    const { shape: s } = await check([P1, C], [keep, undefined]);
    expect(s.has(oid.B)).toBe(false);
    expect(s.get(oid.X)).toEqual({ depth: 0, base: undefined });
  });

  it("keeps the whole copy when the delta's base is in no source", async () => {
    // T holds X as a delta of B, which only another (unlisted) pack holds.
    const T = pack([{ kind: "ref", baseOid: oid.B, delta: makeDelta(B, X) }]);
    const { shape: s } = await check([T, C]);
    expect(s.has(oid.B)).toBe(false);
    expect(s.get(oid.X)).toEqual({ depth: 0, base: undefined });
  });
});

describe("compaction keeps every chain acyclic and at most 50 deltas deep", () => {
  let empty: GitSandbox;
  beforeAll(async () => {
    empty = await createGitSandbox();
    sandboxes.push(empty);
    await empty.git(["init", "-q"]);
  });

  it("breaks a cycle across sources (P1: X of Z, P2: Z of X) and keeps one delta", async () => {
    const [Z, X] = versions(2) as [Uint8Array, Uint8Array];
    const objects = lookupOf([Z, X]);
    const P1 = pack([blob(Z), ofs(0, Z, X)]);
    const P2 = pack([blob(X), ofs(0, X, Z)]);
    for (const packs of [
      [P1, P2],
      [P2, P1],
    ]) {
      const stored = await storePacks(packs, objects);
      const { bytes, done } = await compact(stored);
      expect(hex(done.idx.bytes)).toBe(hex(await gitIndexStrict(empty, bytes)));
      expect(await readerWalk(bytes, done.idx.bytes, objects)).toBe(2);
      const depths = [...(await shape(empty, bytes)).values()].map((r) => r.depth).sort();
      expect(depths).toEqual([0, 1]);
    }
  });

  /**
   * Pa: V0 whole, V1..V30 each a delta of the one before (V30 at depth 30).
   * Pb: V30 whole, then V31..V(top) the same way. Keeping Pa's delta copy
   * of V30 puts V(top) at depth `top`.
   */
  function layout(top: number) {
    const v = versions(top + 1);
    const chain = (from: number, to: number) => [
      blob(v[from] as Uint8Array),
      ...Array.from({ length: to - from }, (_, k) =>
        ofs(k, v[from + k] as Uint8Array, v[from + k + 1] as Uint8Array),
      ),
    ];
    return { v, packs: [pack(chain(0, 30)), pack(chain(30, top))], objects: lookupOf(v) };
  }

  it("keeps a chain of exactly 50 deltas", async () => {
    const { v, packs, objects } = layout(50);
    const stored = await storePacks(packs, objects);
    const { bytes, done } = await compact(stored);
    expect(hex(done.idx.bytes)).toBe(hex(await gitIndexStrict(empty, bytes)));
    expect(await readerWalk(bytes, done.idx.bytes, objects)).toBe(51);
    const s = await shape(empty, bytes);
    expect(s.get(gitOid("blob", v[30] as Uint8Array))?.depth).toBe(30);
    expect(s.get(gitOid("blob", v[50] as Uint8Array))?.depth).toBe(50);
  });

  it("cuts a chain that would reach 51 deltas, using a whole copy it already has", async () => {
    const { v, packs, objects } = layout(51);
    const stored = await storePacks(packs, objects);
    const { bytes, done } = await compact(stored);
    expect(hex(done.idx.bytes)).toBe(hex(await gitIndexStrict(empty, bytes)));
    expect(await readerWalk(bytes, done.idx.bytes, objects)).toBe(52);
    const s = await shape(empty, bytes);
    expect(Math.max(...[...s.values()].map((r) => r.depth))).toBeLessThanOrEqual(50);
    // The cut uses Pb's whole V30, so no object is rebuilt: only V0 and V30 are whole.
    const whole = [...s.entries()].filter(([, r]) => r.depth === 0).map(([o]) => o);
    expect(new Set(whole)).toEqual(
      new Set([gitOid("blob", v[0] as Uint8Array), gitOid("blob", v[30] as Uint8Array)]),
    );
  });

  it("cuts a chain that only the output makes too deep (a unit split, no object stored twice)", async () => {
    // Pa: V0 whole, V1..V50 a chain (V50 at depth 50). T is a thin pack:
    // V51 as a REF_DELTA of V50, whose completion pack (V50 whole) is not
    // a source. Read as stored, T's unit gives V51 depth 1; written
    // against Pa's V50, it would be at depth 51.
    const v = versions(52);
    const objects = lookupOf(v);
    const Pa = pack([
      blob(v[0] as Uint8Array),
      ...Array.from({ length: 50 }, (_, k) => ofs(k, v[k] as Uint8Array, v[k + 1] as Uint8Array)),
    ]);
    const T = pack([
      {
        kind: "ref",
        baseOid: gitOid("blob", v[50] as Uint8Array),
        delta: makeDelta(v[50] as Uint8Array, v[51] as Uint8Array),
      },
    ]);
    const stored = await storePacks([Pa, T], objects);
    const { bytes, done } = await compact(stored);
    expect(hex(done.idx.bytes)).toBe(hex(await gitIndexStrict(empty, bytes)));
    expect(await readerWalk(bytes, done.idx.bytes, objects)).toBe(52);
    const s = await shape(empty, bytes);
    expect(Math.max(...[...s.values()].map((r) => r.depth))).toBeLessThanOrEqual(50);
  });

  it("bounds that chain in a resumable compaction too, also across a checkpoint", async () => {
    // As above, with the plan the previous release keeps (whole copies
    // first): its copy rules write V51 against Pa's V50, at depth 51.
    const v = versions(52);
    const objects = lookupOf(v);
    const Pa = pack([
      blob(v[0] as Uint8Array),
      ...Array.from({ length: 50 }, (_, k) => ofs(k, v[k] as Uint8Array, v[k + 1] as Uint8Array)),
    ]);
    const T = pack([
      {
        kind: "ref",
        baseOid: gitOid("blob", v[50] as Uint8Array),
        delta: makeDelta(v[50] as Uint8Array, v[51] as Uint8Array),
      },
    ]);
    const stored = await storePacks([Pa, T], objects);
    for (const slice of [52, 51, 10]) {
      const parts: Uint8Array[] = [];
      let sink = memorySink();
      const options = () => ({
        read: stored.read,
        sink,
        zlib,
        memory: budget(),
        resolveObject: stored.resolveObject,
        resumable: true,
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
      expect(hex(done.idx.bytes)).toBe(hex(await gitIndexStrict(empty, bytes)));
      expect(await readerWalk(bytes, done.idx.bytes, objects)).toBe(52);
      done.release();
    }
  });

  /**
   * A compaction checkpoint as the previous release saves it (version 1)
   * after copying `copies` in order, with that release's copy rules: each
   * entry copied as stored, a delta against the output entry `base`. That
   * release does not bound chains, so it copies the entry this plan cuts.
   * `ref`: the base object of a delta copied as a REF_DELTA (its kept copy
   * comes later). Returns the checkpoint and the bytes written before it.
   */
  async function previousCheckpoint(
    stored: Awaited<ReturnType<typeof storePacks>>,
    packs: Uint8Array[],
    objectCount: number,
    copies: { source: number; entry: number; base?: number; ref?: Uint8Array }[],
  ): Promise<{ saved: Uint8Array; written: Uint8Array }> {
    const sink = memorySink();
    const builder = await PackBuilder.start(objectCount, {
      sink,
      zlib,
      memory: budget(),
    });
    const oids: Uint8Array[] = [];
    for (const { source, entry, base, ref } of copies) {
      const { idx, packLength } = stored.sources[source] as CompactionSource;
      const byOffset = [...idx.entries()].sort((a, b) => a.offset - b.offset);
      const at = byOffset[entry] as (typeof byOffset)[number];
      const end = byOffset[entry + 1]?.offset ?? packLength - 20;
      const bytes = (packs[source] as Uint8Array).subarray(at.offset, end);
      await builder.copyEntry(
        { oid: at.oid, bytes, offset: at.offset, crc32: at.crc32 },
        ref !== undefined
          ? { oid: ref }
          : base === undefined
            ? undefined
            : { oid: oids[base] as Uint8Array, offset: builder.offsetOf(base) },
      );
      oids.push(at.oid);
    }
    const writer = await builder.checkpoint();
    builder.release();
    const { sources } = stored;
    const out = new Uint8Array(7 + sources.length * 34 + writer.length);
    const view = new DataView(out.buffer);
    out.set([0x46, 0x50, 0x43, 0x43, 1]);
    view.setUint16(5, sources.length);
    sources.forEach((source, i) => {
      out.set(Buffer.from(source.packId, "latin1"), 7 + i * 34);
      view.setFloat64(7 + i * 34 + 26, source.packLength);
    });
    out.set(writer, 7 + sources.length * 34);
    return { saved: out, written: sink.bytes() };
  }

  /** Runs a resumable compaction from `from` (or the start) to the end, `slice` entries a slice. */
  async function resumableRun(
    stored: Awaited<ReturnType<typeof storePacks>>,
    from: { saved: Uint8Array; written: Uint8Array } | undefined,
    slice: number,
  ) {
    const parts: Uint8Array[] = from === undefined ? [] : [from.written];
    let sink = memorySink();
    const options = () => ({
      read: stored.read,
      sink,
      zlib,
      memory: budget(),
      resolveObject: stored.resolveObject,
      resumable: true,
    });
    let job =
      from === undefined
        ? await Compaction.start(stored.sources, options())
        : await Compaction.resume(stored.sources, from.saved, options());
    while (!(await job.run(slice))) {
      const next = await job.checkpoint();
      job.release();
      parts.push(sink.bytes());
      sink = memorySink();
      job = await Compaction.resume(stored.sources, next, options());
    }
    const done = await job.finish();
    parts.push(sink.bytes());
    const bytes = Buffer.concat(parts);
    const idx = done.idx.bytes.slice();
    done.release();
    return { bytes, idx };
  }

  /**
   * The chain above (V51 written 51 deep by the previous release's copy
   * rules), alone or after a pack holding V0 whole and another blob: then
   * V0's whole copy there is kept, and V1, the entry this plan cuts, is
   * copied with a new OFS_DELTA distance. Third: the thin pack holds V51
   * and V52, and a later pack holds V1 whole, so V52 is 51 deep and the cut
   * entry, V2, is copied as a REF_DELTA of V1 (written later); the
   * checkpoint ends right after it.
   */
  function previousReleaseLayouts() {
    const v = versions(53);
    const other = text("another file\n");
    const Pa = pack([
      blob(v[0] as Uint8Array),
      ...Array.from({ length: 50 }, (_, k) => ofs(k, v[k] as Uint8Array, v[k + 1] as Uint8Array)),
    ]);
    const T = pack([
      {
        kind: "ref",
        baseOid: gitOid("blob", v[50] as Uint8Array),
        delta: makeDelta(v[50] as Uint8Array, v[51] as Uint8Array),
      },
    ]);
    const chain = (source: number, from: number, to: number) =>
      Array.from({ length: to - from }, (_, k) => ({
        source,
        entry: from + k,
        base: from + k - 1,
      }));
    return {
      objects: lookupOf([...v, other]),
      layouts: [
        {
          name: "copied unchanged",
          packs: [Pa, T],
          objectCount: 52,
          // V0, then V1 to V9 each against the entry before.
          before: [{ source: 0, entry: 0 }],
          past: [{ source: 0, entry: 0 }, ...chain(0, 1, 10)],
        },
        {
          name: "copied with a new distance",
          packs: [pack([blob(v[0] as Uint8Array), blob(other)]), Pa, T],
          objectCount: 53,
          before: [
            { source: 0, entry: 0 },
            { source: 0, entry: 1 },
          ],
          // Pa's V0 is not written: V1 goes against the first pack's V0.
          past: [
            { source: 0, entry: 0 },
            { source: 0, entry: 1 },
            { source: 1, entry: 1, base: 0 },
            ...chain(1, 2, 9).map((c) => ({ ...c, base: c.entry })),
          ],
        },
        {
          name: "copied as a REF_DELTA, the last entry saved",
          packs: [
            Pa,
            pack([
              {
                kind: "ref",
                baseOid: gitOid("blob", v[50] as Uint8Array),
                delta: makeDelta(v[50] as Uint8Array, v[51] as Uint8Array),
              },
              ofs(0, v[51] as Uint8Array, v[52] as Uint8Array),
            ]),
            pack([blob(v[1] as Uint8Array)]),
          ],
          objectCount: 53,
          before: [{ source: 0, entry: 0 }],
          // Pa's V1 is not written (the last pack's whole copy is kept).
          past: [
            { source: 0, entry: 0 },
            { source: 0, entry: 2, ref: Buffer.from(gitOid("blob", v[1] as Uint8Array), "hex") },
          ],
        },
      ],
    };
  }

  it("refuses a previous release's checkpoint that already copied the entry the plan cuts", async () => {
    const { objects, layouts } = previousReleaseLayouts();
    for (const layout of layouts) {
      const stored = await storePacks(layout.packs, objects);
      const { saved } = await previousCheckpoint(
        stored,
        layout.packs,
        layout.objectCount,
        layout.past,
      );
      const resumed = Compaction.resume(stored.sources, saved, {
        read: stored.read,
        sink: memorySink(),
        zlib,
        memory: budget(),
        resolveObject: stored.resolveObject,
        resumable: true,
      });
      await expect(resumed, layout.name).rejects.toThrow(PackWriteError);
      await expect(resumed, layout.name).rejects.toMatchObject({ code: "bad-checkpoint" });
      // Written again from the start, the output is readable.
      const { bytes, idx } = await resumableRun(stored, undefined, 10);
      expect(hex(idx), layout.name).toBe(hex(await gitIndexStrict(empty, bytes)));
      const s = await shape(empty, bytes);
      expect(Math.max(...[...s.values()].map((r) => r.depth)), layout.name).toBeLessThanOrEqual(50);
    }
  });

  it("resumes a previous release's checkpoint saved before the cut, and its own past the cut", async () => {
    const { objects, layouts } = previousReleaseLayouts();
    for (const layout of layouts) {
      const stored = await storePacks(layout.packs, objects);
      const before = await previousCheckpoint(
        stored,
        layout.packs,
        layout.objectCount,
        layout.before,
      );
      for (const run of [
        await resumableRun(stored, before, 10),
        await resumableRun(stored, undefined, 10),
      ]) {
        expect(hex(run.idx), layout.name).toBe(hex(await gitIndexStrict(empty, run.bytes)));
        const s = await shape(empty, run.bytes);
        expect(Math.max(...[...s.values()].map((r) => r.depth)), layout.name).toBeLessThanOrEqual(
          50,
        );
      }
    }
  });

  it("gives up a compaction that keeps deltas for a resumable one without planning it again", async () => {
    const { packs, objects } = layout(51);
    const { layouts, objects: more } = previousReleaseLayouts();
    const second = layouts[1] as (typeof layouts)[number];
    for (const [name, input, lookup, keepSet] of [
      ["a cut that keeps a whole copy", packs, objects, false],
      ["a stored duplicate", second.packs, more, false],
      ["a keep set", packs, objects, true],
    ] as const) {
      const stored = await storePacks([...input], lookup);
      const sources: CompactionSource[] = stored.sources.map((s, i) => {
        if (!keepSet || i !== 1) return s;
        // Leave out Pb's entry at the largest offset (a delta nothing is made against).
        const last = [...s.idx.entries()].reduce((a, b) => (b.offset > a.offset ? b : a));
        const position = s.idx.find(last.oid);
        const kept = new BitSet(s.idx.count);
        for (let p = 0; p < s.idx.count; p++) if (p !== position) kept.set(p);
        return { ...s, keep: kept };
      });
      const options = (sink: ReturnType<typeof memorySink>, resumable: boolean) => ({
        read: stored.read,
        sink,
        zlib,
        memory: budget(),
        resolveObject: stored.resolveObject,
        resumable,
      });
      const fresh = memorySink();
      const reference = await Compaction.start(sources, options(fresh, true));
      const expected = await reference.checkpoint();
      reference.release();
      for (const copied of [0, 5]) {
        const kept = await Compaction.start(sources, options(memorySink(), false));
        expect(kept.resumable, name).toBe(false);
        await kept.run(copied);
        const sink = memorySink();
        const saved = await kept.restartCheckpoint(sink);
        kept.release();
        expect(hex(saved), name).toBe(hex(expected));
        expect(hex(sink.bytes()), name).toBe(hex(fresh.bytes()));
        const job = await Compaction.resume(sources, saved, options(sink, true));
        expect(await job.run(), name).toBe(true);
        const done = await job.finish();
        const bytes = sink.bytes();
        expect(hex(done.idx.bytes), name).toBe(hex(await gitIndexStrict(empty, bytes)));
        done.release();
      }
    }
  });
});
