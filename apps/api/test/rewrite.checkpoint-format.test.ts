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
  it("gives up an output that keeps deltas and does not finish, saving a version 1 replacement in the same slice", async () => {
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
      // Range reads of the source: planning reads every entry header.
      const store = git.packStore;
      const openRange = store.openRange.bind(store);
      let sourceReads = 0;
      store.openRange = (id, offset, length) => {
        if (id === packId) sourceReads++;
        return openRange(id, offset, length);
      };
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
      // The pack fits one read window: the given-up output's plan and copies
      // read it once, and the replacement is planned in the next slice.
      const firstSliceReads = sourceReads;
      // The cursor names a resumable replacement with a saved checkpoint
      // (nothing copied yet), which either release can continue.
      const discarded = git.context.storage.sql
        .exec<{ n: number }>("SELECT COUNT(*) AS n FROM packs WHERE state = 'discarded'")
        .toArray()[0]?.n;
      const replacement = git.registry.get(first.state.packId)?.state;
      const saved = await getScratch(
        git,
        runId,
        `rw-${first.state.packId.toLowerCase()}-${first.state.seq}`,
        { calls: 0 },
      );
      // Tail length (4), the upload's tail, then "FPCC", its version, the
      // source count (2), one source (34), then "FPWC", its version, flags
      // (1), object count (4) and entries written (4).
      const at = 4 + new DataView(saved.buffer, saved.byteOffset).getUint32(0);
      const writerAt = at + 7 + 34;
      const checkpoint = {
        compaction: saved[at + 4],
        writer: saved[writerAt + 4],
        written: new DataView(saved.buffer, saved.byteOffset).getUint32(writerAt + 10),
      };
      let state: RewriteState = first.state;
      for (let n = 0; n < 5; n++) {
        const next = await slice(state);
        if (!next.done) {
          state = next.state;
          continue;
        }
        const idx = await git.bucket.get(packObjectKey(git.networkId(), next.packId, "idx"));
        const discardedAtEnd = git.context.storage.sql
          .exec<{ n: number }>("SELECT COUNT(*) AS n FROM packs WHERE state = 'discarded'")
          .toArray()[0]?.n;
        return {
          discarded,
          replacement,
          firstSliceReads,
          // The replacement is continued, not refused and started again.
          finished: next.packId === first.state.packId,
          discardedAtEnd,
          checkpoint,
          count: PackIdx.parse(new Uint8Array(await (idx as R2ObjectBody).arrayBuffer())).count,
        };
      }
      throw new Error("the rewrite did not finish");
    });
    expect(result).toEqual({
      discarded: 1,
      replacement: "pending",
      firstSliceReads: 1,
      finished: true,
      discardedAtEnd: 1,
      checkpoint: { compaction: 1, writer: 1, written: 0 },
      count: 300,
    });
  });
});
