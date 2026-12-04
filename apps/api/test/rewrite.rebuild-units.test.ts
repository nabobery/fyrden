// A maintenance rewrite whose sources are thin packs without their
// completion packs: an object the output cannot keep as a delta is written
// whole, read through the other packs of the sources' pack units.
import { createWorkersZlib } from "@fyrden/adapters-cloudflare";
import { packObjectKey } from "@fyrden/adapters-cloudflare/git";
import { PackIdx, parsePack } from "@fyrden/git-core";
import { describe, expect, it } from "vitest";
import { newRunId } from "../src/git/maintenance/ids.js";
import { rewriteSlice } from "../src/git/maintenance/rewrite.js";
import {
  blobOid,
  buildPack,
  commitLive,
  type Entry,
  encoder,
  hex,
  makeDelta,
  noise,
  storePack,
} from "./helpers/hand-packs.js";
import { testPolicy } from "./helpers/maintenance.js";
import { inRepo, newRepo } from "./helpers/repo-git.js";

describe("a rewrite of thin packs without their completion packs", () => {
  it("writes an object it cut from a delta cycle whole, read through the sources' pack units", async () => {
    // P0: C as a REF_DELTA of X. P1: B as a REF_DELTA of C, X as an
    // OFS_DELTA of that B. P2: C whole, B as a REF_DELTA of X (smaller
    // than P1's B). Each has a completion pack with its bases whole. The
    // kept copies (whole C, P2's B, P1's X) loop X -> B -> X, so X is
    // written whole; read over P0..P2 alone, P1's B finds C in P0, a
    // delta of X, and the read loops.
    const prefix = noise(11, 3000);
    const X = encoder.encode(`${prefix}\nx\n`);
    const B = encoder.encode(`${prefix}\nb\n`);
    const C = encoder.encode(noise(12, 3000));
    const objects = new Map([X, B, C].map((data) => [blobOid(data), data]));
    const oid = { X: blobOid(X), B: blobOid(B), C: blobOid(C) };
    const { stub } = await newRepo();
    const result = await inRepo(stub, async ({ git }) => {
      const store = (entries: Entry[], unit: string) =>
        storePack(git, buildPack(entries), unit, objects);
      const sources = [
        await store([{ kind: "ref", baseOid: oid.X, delta: makeDelta(X, C) }], "u0"),
        await store(
          [
            { kind: "ref", baseOid: oid.C, delta: makeDelta(C, B) },
            { kind: "ofs", base: 0, delta: makeDelta(B, X) },
          ],
          "u1",
        ),
        await store(
          [
            { kind: "blob", data: C },
            { kind: "ref", baseOid: oid.X, delta: makeDelta(X, B) },
          ],
          "u2",
        ),
      ];
      const completions = [
        await store([{ kind: "blob", data: X }], "u0"),
        await store([{ kind: "blob", data: C }], "u1"),
        await store([{ kind: "blob", data: X }], "u2"),
      ];
      commitLive(git, [...sources, ...completions]);
      const outcome = await rewriteSlice(
        {
          git,
          policy: testPolicy(),
          runId: newRunId(git),
          holder: "test",
          counter: { calls: 0 },
          deadline: Number.POSITIVE_INFINITY,
        },
        { kind: "compact", sources },
        undefined,
      );
      if (!outcome.done) throw new Error("the rewrite did not finish in one slice");
      const row = git.registry.get(outcome.packId);
      const bytes = new Uint8Array(
        await ((await git.bucket.get(row?.r2Key as string)) as R2ObjectBody).arrayBuffer(),
      );
      const read = new Map<string, string>();
      const parsed = await parsePack(
        (async function* () {
          yield bytes;
        })(),
        {
          zlib: createWorkersZlib(),
          memory: git.memory,
          readRange: async (offset, length) => bytes.subarray(offset, offset + length),
          onObject: (o) => {
            read.set(hex(o.oid), hex(o.data));
          },
        },
      );
      parsed.release();
      const stored = new Uint8Array(
        await (
          (await git.bucket.get(
            packObjectKey(git.networkId(), outcome.packId, "idx"),
          )) as R2ObjectBody
        ).arrayBuffer(),
      );
      return { count: PackIdx.parse(stored).count, read: Object.fromEntries(read) };
    });
    expect(result.count).toBe(3);
    expect(result.read).toEqual({ [oid.X]: hex(X), [oid.B]: hex(B), [oid.C]: hex(C) });
  });
});
