import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Zlib } from "../../src/ports/zlib.js";
import { createGitSandbox, type GitSandbox } from "../../testing/git-cli.js";
import { gitPackRows } from "../pack/git-oracle.js";
import { buildPack, gitOid, makeDelta, type PackEntrySpec, text } from "../pack/pack-builder.js";
import {
  gitIndexStrict,
  type Lookup,
  readerWalk,
  regenerate as regeneratePack,
  zlib,
} from "../pack-write/support.js";

/*
 * A regenerated fetch pack reuses stored deltas: of an object's stored
 * copies it sends the smallest one it can (a delta whose base is also
 * sent, or for a thin pack held by the client), writes every base before
 * its deltas, and keeps chains acyclic and at most 50 deltas deep. git's
 * `index-pack --strict` and the engine's reader judge each output.
 */

const sandboxes: GitSandbox[] = [];
afterAll(() => Promise.all(sandboxes.map((s) => s.dispose())));
let empty: GitSandbox;
beforeAll(async () => {
  empty = await createGitSandbox();
  sandboxes.push(empty);
  await empty.git(["init", "-q"]);
});

function noise(seed: number, bytes: number): string {
  let x = seed * 2654435761;
  let out = "";
  for (let i = 0; i < bytes; i++) {
    x = (x * 1103515245 + 12345) >>> 0;
    out += String.fromCharCode(97 + (x % 26));
  }
  return out;
}

function versions(count: number): Uint8Array[] {
  const prefix = noise(11, 3000);
  return Array.from({ length: count }, (_, i) => text(`${prefix}\nversion ${i}\n`));
}

const blob = (data: Uint8Array) => ({ kind: "blob" as const, data });
const ofs = (base: number, from: Uint8Array, to: Uint8Array): PackEntrySpec => ({
  kind: "ofs",
  base,
  delta: makeDelta(from, to),
});
const lookupOf = (list: Uint8Array[]): Lookup =>
  new Map(list.map((data) => [gitOid("blob", data), { type: "blob" as const, data }]));

/** Regenerates a pack of `send` from packs given newest first (view order). */
const regenerate = (
  packs: PackEntrySpec[][],
  objects: Lookup,
  send: Uint8Array[],
  held?: Uint8Array[],
) =>
  regeneratePack(
    packs.map((entries) => buildPack(entries).bytes),
    objects,
    send.map((data) => gitOid("blob", data)),
    held?.map((data) => gitOid("blob", data)),
  );

/** A self-contained output: git and the reader accept it; per object, depth and base. */
async function judged(bytes: Uint8Array, objects: Lookup) {
  const idx = await gitIndexStrict(empty, bytes);
  await readerWalk(bytes, idx, objects);
  const rows = (await gitPackRows(empty, bytes))?.rows ?? [];
  return new Map(rows.map((r) => [r.oid, { depth: r.depth, base: r.baseOid }]));
}

describe("regenerated packs reuse stored deltas", () => {
  const [B, X] = versions(2) as [Uint8Array, Uint8Array];
  const objects = lookupOf([B, X]);
  const oid = { B: gitOid("blob", B), X: gitOid("blob", X) };
  // Newest first: C (a completion pack) holds X whole; O holds X as a delta of B.
  const C = [blob(X)];
  const O = [blob(B), ofs(0, B, X)];

  it("sends the stored delta, not the newer whole copy, with its base first", async () => {
    const { bytes, result, order } = await regenerate([C, O], objects, [B, X]);
    expect(order).toEqual([
      { oid: oid.B, kind: "blob" },
      { oid: oid.X, kind: "ofs-delta" },
    ]);
    expect(result.rebuilt).toBe(0);
    expect((await judged(bytes, objects)).get(oid.X)).toEqual({ depth: 1, base: oid.B });
  });

  it("writes a base stored in a newer pack before the older delta made against it", async () => {
    // O2 holds X as a REF_DELTA of B; only the newer N holds B.
    const N = [blob(B)];
    const O2: PackEntrySpec[] = [{ kind: "ref", baseOid: oid.B, delta: makeDelta(B, X) }];
    const { bytes, result, order } = await regenerate([N, O2], objects, [B, X]);
    expect(order.map((e) => e.kind)).toEqual(["blob", "ofs-delta"]);
    expect(result.rebuilt).toBe(0);
    await judged(bytes, objects);
  });

  it("keeps a delta against an object the client holds only in a thin pack", async () => {
    const thin = await regenerate([C, O], objects, [X], [B]);
    expect(thin.order).toEqual([{ oid: oid.X, kind: "ref-delta" }]);
    expect(thin.result.thin).toBe(1);
    const full = await regenerate([C, O], objects, [X]);
    expect(full.order).toEqual([{ oid: oid.X, kind: "blob" }]);
    expect(full.result.rebuilt).toBe(0);
  });
});

describe("regenerated packs keep chains acyclic and at most 50 deltas deep", () => {
  it("breaks a cycle across packs (P1: X of Z, P2: Z of X)", async () => {
    const [Z, X] = versions(2) as [Uint8Array, Uint8Array];
    const objects = lookupOf([Z, X]);
    const P1 = [blob(Z), ofs(0, Z, X)];
    const P2 = [blob(X), ofs(0, X, Z)];
    for (const packs of [
      [P1, P2],
      [P2, P1],
    ]) {
      const { bytes, order } = await regenerate(packs, objects, [Z, X]);
      expect(order.map((e) => e.kind).sort()).toEqual(["blob", "ofs-delta"]);
      await judged(bytes, objects);
    }
  });

  it("cuts a chain that would reach 51 deltas", async () => {
    const v = versions(52);
    const chain = (from: number, to: number) => [
      blob(v[from] as Uint8Array),
      ...Array.from({ length: to - from }, (_, k) =>
        ofs(k, v[from + k] as Uint8Array, v[from + k + 1] as Uint8Array),
      ),
    ];
    const objects = lookupOf(v);
    // Newest first: Pb holds V30 whole and V31..V51; Pa holds V0..V30 as a chain.
    const { bytes } = await regenerate([chain(30, 51), chain(0, 30)], objects, v);
    const shape = await judged(bytes, objects);
    expect(Math.max(...[...shape.values()].map((r) => r.depth))).toBeLessThanOrEqual(50);
    expect([...shape.values()].filter((r) => r.depth === 0)).toHaveLength(2);
  });
});

describe("a regenerated pack reads a waiting delta once", () => {
  it("inflates each entry of a chain stored in reverse order about once", async () => {
    // One pack: V50 as a REF_DELTA of V49, ..., V1 of V0, then V0 whole.
    // Each pass writes one more delta; a delta still waiting for its base
    // is not read again.
    const v = versions(51);
    const objects = lookupOf(v);
    const entries: PackEntrySpec[] = [];
    for (let k = 50; k >= 1; k--) {
      entries.push({
        kind: "ref",
        baseOid: gitOid("blob", v[k - 1] as Uint8Array),
        delta: makeDelta(v[k - 1] as Uint8Array, v[k] as Uint8Array),
      });
    }
    entries.push({ kind: "blob", data: v[0] as Uint8Array });
    let inflations = 0;
    const counting: Zlib = {
      ...zlib,
      inflate(input, options) {
        inflations++;
        return zlib.inflate(input, options);
      },
    };
    const send = v.map((data) => gitOid("blob", data));
    const { bytes, result } = await regeneratePack(
      [buildPack(entries).bytes],
      objects,
      send,
      undefined,
      undefined,
      counting,
    );
    expect(result).toMatchObject({ objectCount: 51, copied: 51, rebuilt: 0 });
    await gitIndexStrict(empty, bytes);
    expect(inflations).toBeLessThanOrEqual(2 * 51);
  });
});
