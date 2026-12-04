import { describe, expect, it } from "vitest";
import { ObjectReader } from "../../src/reader/object-reader.js";
import type { ViewPack } from "../../src/reader/view.js";
import { createMemoryRepoStore } from "../../testing/fakes/memory-repo-store.js";
import { buildPack, gitOid, makeDelta, text } from "../pack/pack-builder.js";
import { budget, compact, type Lookup, readerWalk, storePacks, zlib } from "./support.js";

/*
 * Three thin packs whose kept copies form a cycle the plan must cut by
 * writing one object whole. The whole object is read through
 * `resolveObject`, a reader over packs the caller chooses: each thin pack's
 * deltas resolve within its own pack unit (the pack and its completion
 * pack), so a reader that holds every source's whole unit reads it, and
 * one over the sources alone loops.
 *
 *   P0 (unit u0): C as a REF_DELTA of X         completion: X whole
 *   P1 (unit u1): B as a REF_DELTA of C,        completion: C whole
 *                 X as an OFS_DELTA of that B
 *   P2 (unit u2): C whole, B as a REF_DELTA of X completion: X whole
 *
 * Kept copies: C whole (P2), B as P2's delta of X (smaller than P1's delta
 * of C), X as P1's delta of B: X -> B -> X, cut at X.
 */

/** Text that deflates poorly. */
function noise(seed: number, bytes: number): string {
  let x = seed * 2654435761;
  let out = "";
  for (let i = 0; i < bytes; i++) {
    x = (x * 1103515245 + 12345) >>> 0;
    out += String.fromCharCode(97 + (x % 26));
  }
  return out;
}

function threePackLayout() {
  const prefix = noise(11, 3000);
  const X = text(`${prefix}\nx\n`);
  const B = text(`${prefix}\nb\n`);
  const C = text(noise(12, 3000));
  const oid = { X: gitOid("blob", X), B: gitOid("blob", B), C: gitOid("blob", C) };
  const objects: Lookup = new Map(
    [X, B, C].map((data) => [gitOid("blob", data), { type: "blob" as const, data }]),
  );
  const packs = {
    P0: buildPack([{ kind: "ref", baseOid: oid.X, delta: makeDelta(X, C) }]).bytes,
    P1: buildPack([
      { kind: "ref", baseOid: oid.C, delta: makeDelta(C, B) },
      { kind: "ofs", base: 0, delta: makeDelta(B, X) },
    ]).bytes,
    P2: buildPack([
      { kind: "blob", data: C },
      { kind: "ref", baseOid: oid.X, delta: makeDelta(X, B) },
    ]).bytes,
    CP0: buildPack([{ kind: "blob", data: X }]).bytes,
    CP1: buildPack([{ kind: "blob", data: C }]).bytes,
    CP2: buildPack([{ kind: "blob", data: X }]).bytes,
  };
  return { oid, objects, packs };
}

describe("a cycle cut writes an object whole through the caller's reader", () => {
  const { objects, packs } = threePackLayout();

  /** Compacts P0 P1 P2, resolving whole objects through a reader over `view` (pack names). */
  async function compactWith(view: (keyof typeof packs)[]) {
    const units: Record<keyof typeof packs, string> = {
      P0: "u0",
      P1: "u1",
      P2: "u2",
      CP0: "u0",
      CP1: "u1",
      CP2: "u2",
    };
    const names = Object.keys(packs) as (keyof typeof packs)[];
    const stored = await storePacks(
      names.map((n) => packs[n]),
      objects,
    );
    const repo = createMemoryRepoStore();
    const viewPacks: ViewPack[] = [];
    for (const name of view) {
      const source = stored.sources[names.indexOf(name)];
      if (!source) throw new Error(name);
      const bytes = packs[name];
      const writer = repo.packStore.beginPack();
      await writer.write(bytes);
      const info = await writer.finish();
      viewPacks.push({
        packId: info.packId,
        bytes: bytes.length,
        idx: source.idx,
        unitId: units[name],
      });
    }
    const reader = await ObjectReader.open({
      view: { scope: "rebuild", packs: viewPacks },
      packStore: repo.packStore,
      zlib,
      memory: budget(),
    });
    try {
      const sources = stored.sources.slice(0, 3);
      return await compact(
        {
          ...stored,
          sources,
          resolveObject: async (o: Uint8Array) => {
            const found = await reader.readObject(o);
            return found && { type: found.type, data: found.bytes };
          },
        },
        {},
      );
    } finally {
      reader.release();
    }
  }

  it("reads the cut object through a reader that holds each source's whole unit", async () => {
    const { bytes, done } = await compactWith(["P0", "P1", "P2", "CP0", "CP1", "CP2"]);
    expect(await readerWalk(bytes, done.idx.bytes, objects)).toBe(3);
  });

  it("loops in a reader over the sources alone", async () => {
    await expect(compactWith(["P0", "P1", "P2"])).rejects.toMatchObject({ code: "delta-too-deep" });
  });
});
