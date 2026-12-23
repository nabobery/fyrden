// A view over its cap whose oldest packs, as many as the cap needs, pass the
// rewrite's source bytes: the compaction merges fewer at a time instead of
// choosing a batch its rewrite refuses.
import type { Job } from "@fyrden/adapters-cloudflare/git";
import type { BlockCache, PackId } from "@fyrden/git-core";
import { describe, expect, it } from "vitest";
import { liveViewPacks } from "../src/network/member.js";
import {
  scheduleViewCompaction,
  VIEW_COMPACT_JOB,
  viewCompactionHandler,
} from "../src/network/view-cap.js";
import { buildPack, commitLive, encoder, noise, storePack } from "./helpers/hand-packs.js";
import { testPolicy } from "./helpers/maintenance.js";
import { inRepo, newRepo } from "./helpers/repo-git.js";

describe("the view compaction under the rewrite's source bytes", () => {
  it("merges packs a few at a time within the budget and brings the view within its cap", async () => {
    const { stub } = await newRepo();
    const result = await inRepo(stub, async ({ git }) => {
      const ids: PackId[] = [];
      for (let p = 0; p < 4; p++) {
        const blobs = Array.from({ length: 8 }, (_, i) =>
          encoder.encode(`${noise(100 * p + i, 500)}\n`),
        );
        ids.push(
          await storePack(
            git,
            buildPack(blobs.map((data) => ({ kind: "blob" as const, data }))),
            `unit-${p}`,
            new Map(),
          ),
        );
      }
      commitLive(git, ids);
      git.context.storage.sql.exec("UPDATE packs SET origin = 'borrowed' WHERE state = 'live'");
      const bytes = liveViewPacks(git).map((p) => p.bytes);
      const [b0 = 0, b1 = 0, b2 = 0, b3 = 0] = bytes;
      // Two of them fit the budget, three do not: the view (cap 2) needs three merged at once.
      const maxRewriteSourceBytes = Math.max(b0 + b1, b2 + b3);
      if (Math.min(b0 + b1 + b2, b1 + b2 + b3, b0 + b2 + b3, b0 + b1 + b3) <= maxRewriteSourceBytes)
        throw new Error("three packs fit the budget");
      const handler = viewCompactionHandler({
        git,
        policy: () => testPolicy({ maxRewriteSourceBytes }),
        blocks: () => undefined as unknown as BlockCache,
        ownCap: () => 30,
        record: async () => {},
      });
      scheduleViewCompaction(git);
      let job: Job = {
        jobId: VIEW_COMPACT_JOB,
        kind: "view_compact",
        cursor: git.jobs.get(VIEW_COMPACT_JOB)?.cursor ?? null,
        attempts: 0,
        lastAttempt: false,
        claim: 0,
      };
      const failures: string[] = [];
      for (let slice = 0; ; slice++) {
        if (slice > 200) throw new Error("the compaction did not finish");
        const out = await handler.runSlice(job).catch((error: Error) => {
          failures.push(error.message);
          return { done: true as const };
        });
        if (out.done) break;
        job = { ...job, cursor: out.cursor ?? job.cursor };
      }
      return {
        failures,
        borrowed: liveViewPacks(git).filter((p) => p.origin === "borrowed").length,
      };
    });
    expect(result).toEqual({ failures: [], borrowed: 2 });
  });
});
