import { describe, expect, it } from "vitest";
import { PackBuilder } from "../../src/pack-write/pack-builder.js";
import { buildPack, gitOid, makeDelta, type PackEntrySpec, text } from "../pack/pack-builder.js";
import { budget, memorySink, zlib } from "./support.js";

/*
 * Every pack the builder finishes has acyclic delta chains of at most 50
 * deltas (the reader's limit), whichever writer copied the deltas: `finish`
 * refuses a pack that breaks either rule. A writer resumed from a version
 * 2 checkpoint still sees the deltas written before it; one resumed from
 * version 1 (no delta bases) checks the chains written since.
 */

const versions = (n: number) =>
  Array.from({ length: n }, (_, i) => text(`${"shared line\n".repeat(40)}version ${i}\n`));

interface Copied {
  oid: Uint8Array;
  bytes: Uint8Array;
  offset: number;
}

/** One source pack holding `entries`: each entry's bytes, as `copyEntry` takes them. */
function source(entries: PackEntrySpec[], objects: Uint8Array[]): Copied[] {
  const built = buildPack(entries);
  return entries.map((_, i) => {
    const offset = built.offsets[i] as number;
    const end = (built.offsets[i + 1] as number | undefined) ?? built.trailerOffset;
    return {
      oid: Buffer.from(gitOid("blob", objects[i] as Uint8Array), "hex"),
      bytes: built.bytes.subarray(offset, end),
      offset,
    };
  });
}

/** V0 whole, then V1..V(n-1) each an OFS_DELTA of the one before. */
function chain(n: number) {
  const v = versions(n);
  return source(
    v.map((data, i) =>
      i === 0
        ? { kind: "blob", data }
        : { kind: "ofs", base: i - 1, delta: makeDelta(v[i - 1] as Uint8Array, data) },
    ),
    v,
  );
}

async function writeChain(n: number) {
  const entries = chain(n);
  const builder = await PackBuilder.start(n, { sink: memorySink(), zlib, memory: budget() });
  for (const [i, e] of entries.entries()) {
    if (i === 0) await builder.copyEntry(e);
    else
      await builder.copyEntry(e, {
        oid: (entries[i - 1] as { oid: Uint8Array }).oid,
        offset: builder.offsetOf(i - 1),
      });
  }
  return builder;
}

describe("PackBuilder delta chains", () => {
  it("accepts a chain of 50 deltas", async () => {
    const finished = await (await writeChain(51)).finish();
    expect(finished.objectCount).toBe(51);
    finished.release();
  });

  it("refuses a chain of 51 deltas", async () => {
    const builder = await writeChain(52);
    await expect(builder.finish()).rejects.toMatchObject({ code: "delta-chain" });
    builder.release();
  });

  it("refuses a cycle of REF_DELTAs (X of Z, Z of X)", async () => {
    const [X, Z] = versions(2) as [Uint8Array, Uint8Array];
    const [x, z] = source(
      [
        { kind: "ref", baseOid: gitOid("blob", Z), delta: makeDelta(Z, X) },
        { kind: "ref", baseOid: gitOid("blob", X), delta: makeDelta(X, Z) },
      ],
      [X, Z],
    ) as [Copied, Copied];
    const builder = await PackBuilder.start(2, { sink: memorySink(), zlib, memory: budget() });
    await builder.copyEntry(x, { oid: z.oid });
    await builder.copyEntry(z, { oid: x.oid, offset: builder.offsetOf(0) });
    await expect(builder.finish()).rejects.toMatchObject({ code: "delta-chain" });
    builder.release();
  });

  /** Writes `chain(n)`, checkpointing before entry `at` and resuming from `convert(saved)`. */
  async function writeChainAcross(
    n: number,
    at: number,
    convert: (saved: Uint8Array) => Uint8Array = (saved) => saved,
  ) {
    const entries = chain(n);
    let builder = await PackBuilder.start(n, { sink: memorySink(), zlib, memory: budget() });
    for (const [i, e] of entries.entries()) {
      if (i === at) {
        const saved = await builder.checkpoint();
        builder.release();
        builder = await PackBuilder.resume(convert(saved), {
          sink: memorySink(),
          zlib,
          memory: budget(),
        });
      }
      if (i === 0) await builder.copyEntry(e);
      else
        await builder.copyEntry(e, {
          oid: (entries[i - 1] as { oid: Uint8Array }).oid,
          offset: builder.offsetOf(i - 1),
        });
    }
    return builder;
  }

  it("saves its checkpoint in version 1, without delta bases (what the previous release reads)", async () => {
    const builder = await writeChain(3);
    const saved = await builder.checkpoint();
    builder.release();
    const view = new DataView(saved.buffer, saved.byteOffset, saved.byteLength);
    expect(saved[4]).toBe(1);
    // Fixed fields (30 bytes), hasher state, then 20 + 8 + 4 bytes per entry and 20 per REF_DELTA base.
    const count = view.getUint32(10);
    expect(count).toBe(3);
    expect(saved.length).toBe(30 + view.getUint32(26) + count * 32 + view.getUint32(14) * 20);
    const resumed = await PackBuilder.resume(saved, { sink: memorySink(), zlib, memory: budget() });
    expect(resumed.count).toBe(3);
    resumed.release();
  });

  it("checks the chains written after a version 1 checkpoint", async () => {
    // Entry 0 is restored without its base; entries 1..52 make 52 deltas after it.
    const builder = await writeChainAcross(53, 1);
    await expect(builder.finish()).rejects.toMatchObject({ code: "delta-chain" });
    builder.release();
  });

  it("counts the deltas written before a version 2 checkpoint", async () => {
    const builder = await writeChainAcross(52, 30, (saved) => toVersion2(saved, (i) => i - 1));
    await expect(builder.finish()).rejects.toMatchObject({ code: "delta-chain" });
    builder.release();
  });

  it("refuses a writer checkpoint in a version it does not read", async () => {
    const builder = await writeChain(3);
    const saved = await builder.checkpoint();
    builder.release();
    saved[4] = 3;
    await expect(
      PackBuilder.resume(saved, { sink: memorySink(), zlib, memory: budget() }),
    ).rejects.toMatchObject({
      code: "bad-checkpoint",
      message: expect.stringContaining("version 3"),
    });
  });
});

/**
 * A version 2 writer checkpoint from a version 1 one with no REF_DELTA
 * bases: the delta base of entry `i` is `baseOf(i)` (below 0: whole).
 */
function toVersion2(saved: Uint8Array, baseOf: (i: number) => number): Uint8Array {
  const view = new DataView(saved.buffer, saved.byteOffset, saved.byteLength);
  const count = view.getUint32(10);
  if (view.getUint32(14) !== 0) throw new Error("only without REF_DELTA bases");
  const basesAt = 30 + view.getUint32(26) + count * 32;
  const out = new Uint8Array(saved.length + count * 4);
  out.set(saved);
  out[4] = 2;
  const outView = new DataView(out.buffer);
  for (let i = 0; i < count; i++) {
    const base = baseOf(i);
    outView.setUint32(basesAt + i * 4, base < 0 ? 0xffffffff : base);
  }
  return out;
}
