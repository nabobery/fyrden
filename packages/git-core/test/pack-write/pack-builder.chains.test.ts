import { describe, expect, it } from "vitest";
import { PackBuilder } from "../../src/pack-write/pack-builder.js";
import { buildPack, gitOid, makeDelta, type PackEntrySpec, text } from "../pack/pack-builder.js";
import { budget, memorySink, zlib } from "./support.js";

/*
 * Every pack the builder finishes has acyclic delta chains of at most 50
 * deltas (the reader's limit), whichever writer copied the deltas: `finish`
 * refuses a pack that breaks either rule, and a resumed writer still sees
 * the deltas written before its checkpoint.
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

  it("counts the deltas written before a checkpoint", async () => {
    const entries = chain(52);
    let sink = memorySink();
    let builder = await PackBuilder.start(52, { sink, zlib, memory: budget() });
    for (const [i, e] of entries.entries()) {
      if (i === 30) {
        const saved = await builder.checkpoint();
        builder.release();
        sink = memorySink();
        builder = await PackBuilder.resume(saved, { sink, zlib, memory: budget() });
      }
      if (i === 0) await builder.copyEntry(e);
      else
        await builder.copyEntry(e, {
          oid: (entries[i - 1] as { oid: Uint8Array }).oid,
          offset: builder.offsetOf(i - 1),
        });
    }
    await expect(builder.finish()).rejects.toMatchObject({ code: "delta-chain" });
    builder.release();
  });

  it("refuses a writer checkpoint in the previous format (no delta bases)", async () => {
    const builder = await writeChain(3);
    const saved = await builder.checkpoint();
    builder.release();
    // Format 2 adds 4 bytes of delta base per entry after the CRC32s; format 1 has none.
    const view = new DataView(saved.buffer, saved.byteOffset, saved.byteLength);
    const count = view.getUint32(10);
    expect(view.getUint32(14)).toBe(0);
    const basesAt = 30 + view.getUint32(26) + count * (20 + 8 + 4);
    const v1 = new Uint8Array(saved.length - count * 4);
    v1.set(saved.subarray(0, basesAt));
    v1.set(saved.subarray(basesAt + count * 4), basesAt);
    v1[4] = 1;
    await expect(
      PackBuilder.resume(v1, { sink: memorySink(), zlib, memory: budget() }),
    ).rejects.toMatchObject({
      code: "bad-checkpoint",
      message: expect.stringContaining("version 1"),
    });
  });
});
