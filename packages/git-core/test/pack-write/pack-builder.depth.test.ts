import { describe, expect, it } from "vitest";
import { oidFromHex } from "../../src/object/oid.js";
import { DEFAULT_PACK_LIMITS } from "../../src/pack/parse.js";
import {
  GIT_MAX_DELTA_DEPTH,
  MAX_DELTA_DEPTH,
  PackBuilder,
} from "../../src/pack-write/pack-builder.js";
import { buildPack, gitOid, makeDelta, type PackEntrySpec, text } from "../pack/pack-builder.js";
import { budget, memorySink, zlib } from "./support.js";

/*
 * The writer measures the delta chains it writes and refuses, at `finish`,
 * a pack with a chain longer than the reader takes, whichever caller chose
 * the deltas.
 */

const versions = Array.from({ length: MAX_DELTA_DEPTH + 2 }, (_, i) =>
  text(`${"line of the file\n".repeat(40)}version ${i}\n`),
);
const oids = versions.map((v) => oidFromHex(gitOid("blob", v)));

/** A source pack: V0 whole, then V1..V(n) each an OFS_DELTA of the one before. */
function source(n: number) {
  const entries: PackEntrySpec[] = [{ kind: "blob", data: versions[0] as Uint8Array }];
  for (let i = 1; i <= n; i++) {
    entries.push({
      kind: "ofs",
      base: i - 1,
      delta: makeDelta(versions[i - 1] as Uint8Array, versions[i] as Uint8Array),
    });
  }
  const built = buildPack(entries);
  return built.offsets.map((offset, i) => ({
    oid: oids[i] as Uint8Array,
    offset,
    bytes: built.bytes.subarray(offset, built.offsets[i + 1] ?? built.trailerOffset),
  }));
}

/** Copies V0..V(n) as a chain; returns the builder, open. */
async function copyChain(n: number, options: { ofsDelta?: boolean; maxDeltaDepth?: number } = {}) {
  const entries = source(n);
  const builder = await PackBuilder.start(n + 1, {
    sink: memorySink(),
    zlib,
    memory: budget(),
    ...options,
  });
  const at: number[] = [];
  for (const [i, entry] of entries.entries()) {
    at.push(
      i === 0
        ? await builder.copyEntry(entry)
        : await builder.copyEntry(entry, { oid: oids[i - 1] as Uint8Array, offset: at[i - 1] }),
    );
  }
  return { builder, at };
}

describe("pack builder delta chains", () => {
  it("takes the reader's limit", () => {
    expect(MAX_DELTA_DEPTH).toBe(DEFAULT_PACK_LIMITS.maxDeltaDepth);
  });

  for (const ofsDelta of [true, false]) {
    it(`finishes a chain of exactly the limit (ofsDelta ${ofsDelta})`, async () => {
      const { builder } = await copyChain(MAX_DELTA_DEPTH, { ofsDelta });
      const done = await builder.finish();
      done.release();
    });

    it(`refuses a chain one past the limit (ofsDelta ${ofsDelta})`, async () => {
      const { builder } = await copyChain(MAX_DELTA_DEPTH + 1, { ofsDelta });
      await expect(builder.finish()).rejects.toMatchObject({ code: "delta-chain" });
    });
  }

  it("takes a longer limit for a pack only git reads", async () => {
    const { builder } = await copyChain(MAX_DELTA_DEPTH + 1, {
      maxDeltaDepth: GIT_MAX_DELTA_DEPTH,
    });
    const done = await builder.finish();
    done.release();
    for (const maxDeltaDepth of [0, GIT_MAX_DELTA_DEPTH + 1, 1.5]) {
      await expect(
        PackBuilder.start(1, { sink: memorySink(), zlib, memory: budget(), maxDeltaDepth }),
      ).rejects.toThrow(RangeError);
    }
  });

  it("checks the chains written since a resume", async () => {
    const entries = source(MAX_DELTA_DEPTH + 1);
    const options = { zlib, memory: budget() };
    let builder = await PackBuilder.start(entries.length, { ...options, sink: memorySink() });
    const at: number[] = [];
    const copy = async (i: number) => {
      const entry = entries[i] as (typeof entries)[number];
      at.push(
        i === 0
          ? await builder.copyEntry(entry)
          : await builder.copyEntry(entry, { oid: oids[i - 1] as Uint8Array, offset: at[i - 1] }),
      );
    };
    for (let i = 0; i < 10; i++) await copy(i);
    const saved = await builder.checkpoint();
    builder.release();
    builder = await PackBuilder.resume(saved, { ...options, sink: memorySink() });
    for (let i = 10; i < entries.length; i++) await copy(i);
    // 42 deltas since the resume: within the limit as far as this writer can tell.
    const done = await builder.finish();
    done.release();
  });

  it("tells whether a restored entry holds a given copy", async () => {
    const entries = source(2);
    const options = { zlib, memory: budget() };
    let builder = await PackBuilder.start(3, { ...options, sink: memorySink() });
    const first = await builder.copyEntry(entries[0] as (typeof entries)[number]);
    const second = await builder.copyEntry(entries[1] as (typeof entries)[number], {
      oid: oids[0] as Uint8Array,
      offset: first,
    });
    const saved = await builder.checkpoint();
    builder.release();
    builder = await PackBuilder.resume(saved, { ...options, sink: memorySink() });
    const entry = entries[1] as (typeof entries)[number];
    expect(builder.holdsCopy(1, entry, { oid: oids[0] as Uint8Array, offset: first })).toBe(true);
    // As a REF_DELTA it would be longer.
    expect(builder.holdsCopy(1, entry, { oid: oids[0] as Uint8Array })).toBe(false);
    const whole = entries[0] as (typeof entries)[number];
    expect(builder.holdsCopy(0, whole)).toBe(true);
    expect(builder.holdsCopy(1, whole)).toBe(false);
    expect(second).toBeGreaterThan(first);
    builder.release();
  });
});
