// A tail merge keeps a stored delta when its object is also stored whole
// (a thin push's completion pack holds whole copies of objects older packs
// hold as deltas).
import { packObjectKey } from "@fyrden/adapters-cloudflare/git";
import { decodeEntryHeader, oidFromHex, PackIdx } from "@fyrden/git-core";
import { expect, it } from "vitest";
import { prepareTailMerge } from "../src/git/maintenance/tail-merge.js";
import { PACK_CAP_DEFAULTS } from "../src/git/maintenance/tail-merge-plan.js";
import {
  blobOid,
  buildPack,
  commitLive,
  encoder,
  makeDelta,
  noise,
  storePack,
} from "./helpers/hand-packs.js";
import { inRepo, newRepo } from "./helpers/repo-git.js";

const prefix = noise(9, 3000);
const B = encoder.encode(`${prefix}\nversion 0\n`);
const X = encoder.encode(`${prefix}\nversion 1\n`);
const objects = new Map([B, X].map((data) => [blobOid(data), data] as const));

it("keeps X as a delta of B over the completion pack's whole copy of X", async () => {
  const { stub } = await newRepo();
  const merged = await inRepo(stub, async ({ git }) => {
    const p1 = buildPack([
      { kind: "blob", data: B },
      { kind: "ofs", base: 0, delta: makeDelta(B, X) },
    ]);
    commitLive(git, [
      await storePack(git, p1, "unit-p1", objects),
      await storePack(git, buildPack([{ kind: "blob", data: X }]), "unit-c", objects),
    ]);
    const outcome = await prepareTailMerge(git, {
      policy: { ...PACK_CAP_DEFAULTS, cap: 2 },
      target: 1,
    });
    if (outcome.kind !== "merged") throw new Error(`no merge: ${outcome.kind}`);
    const at = (file: "pack" | "idx") =>
      git.bucket.get(packObjectKey(git.networkId(), outcome.merge.packId, file));
    const idx = PackIdx.parse(
      new Uint8Array(await ((await at("idx")) as R2ObjectBody).arrayBuffer()),
    );
    const pack = new Uint8Array(await ((await at("pack")) as R2ObjectBody).arrayBuffer());
    const kindOf = (data: Uint8Array) => {
      const hit = idx.lookup(oidFromHex(blobOid(data)));
      if (!hit) throw new Error("an object is missing from the merge");
      return decodeEntryHeader(pack, hit.offset, hit.offset, 1 << 25)?.kind;
    };
    return { objects: idx.count, B: kindOf(B), X: kindOf(X) };
  });
  expect(merged).toEqual({ objects: 2, B: "blob", X: "ofs-delta" });
});
