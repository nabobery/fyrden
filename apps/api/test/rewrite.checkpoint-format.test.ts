// A maintenance rewrite saves its checkpoints only in the format the
// previous release reads (compaction and pack writer checkpoints, version
// 1), so a rollback finds every saved run resumable. An output that keeps
// stored deltas cannot be saved that way: when it does not finish in its
// slice it is given up and written again with checkpoints.
import { packObjectKey } from "@fyrden/adapters-cloudflare/git";
import { PackIdx } from "@fyrden/git-core";
import { describe, expect, it } from "vitest";
import { newRunId } from "../src/git/maintenance/ids.js";
import { type RewriteState, rewriteSlice } from "../src/git/maintenance/rewrite.js";
import { getScratch } from "../src/git/maintenance/storage.js";
import { buildPack, commitLive, encoder, storePack } from "./helpers/hand-packs.js";
import { testPolicy } from "./helpers/maintenance.js";
import { inRepo, newRepo } from "./helpers/repo-git.js";

describe("rewrite checkpoints", () => {
  it("gives up an output that keeps deltas and does not finish, then saves version 1 checkpoints", async () => {
    const blobs = Array.from({ length: 300 }, (_, i) => encoder.encode(`blob ${i}\n`));
    const { stub } = await newRepo();
    const result = await inRepo(stub, async ({ git }) => {
      const packId = await storePack(
        git,
        buildPack(blobs.map((data) => ({ kind: "blob" as const, data }))),
        "u0",
        new Map(),
      );
      commitLive(git, [packId]);
      const runId = newRunId(git);
      // 300 entries fit `sliceObjects`; one R2 call ends each slice after
      // its first step of 256 entries.
      const policy = testPolicy({ sliceObjects: 1000, sliceR2Calls: 1 });
      const slice = (state: RewriteState | undefined) =>
        rewriteSlice(
          {
            git,
            policy,
            runId,
            holder: "test",
            counter: { calls: 0 },
            deadline: Number.POSITIVE_INFINITY,
          },
          { kind: "compact", sources: [packId] },
          state,
        );
      const first = await slice(undefined);
      if (first.done) throw new Error("the first slice finished");
      const givenUp = git.registry.get(first.state.packId)?.state;
      const second = await slice(first.state);
      if (second.done) throw new Error("the second slice finished");
      const saved = await getScratch(
        git,
        runId,
        `rw-${second.state.packId.toLowerCase()}-${second.state.seq}`,
        { calls: 0 },
      );
      // Tail length (4), the upload's tail, then "FPCC", its version, the
      // source count (2), one source (34), then "FPWC" and its version.
      const at = 4 + new DataView(saved.buffer, saved.byteOffset).getUint32(0);
      const compaction = saved[at + 4];
      const writer = saved[at + 7 + 34 + 4];
      const third = await slice(second.state);
      if (!third.done) throw new Error("the third slice did not finish");
      const idx = await git.bucket.get(packObjectKey(git.networkId(), third.packId, "idx"));
      return {
        givenUp,
        restartedAs: second.state.packId !== first.state.packId,
        compaction,
        writer,
        count: PackIdx.parse(new Uint8Array(await (idx as R2ObjectBody).arrayBuffer())).count,
      };
    });
    expect(result).toEqual({
      givenUp: "discarded",
      restartedAs: true,
      compaction: 1,
      writer: 1,
      count: 300,
    });
  });
});
