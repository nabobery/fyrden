// Collection, repack and the reachability mark each keep a checkpoint
// between slices. Two failed attempts in a row on one (thrown, or lost with
// the slice's lease) and the next slice discards it before using it, then
// starts again from a clean state; the discard clears the count.
import { describe, expect, inject, it } from "vitest";
import { loadFixture } from "./helpers/fetch-repo.js";
import { gcRepo } from "./helpers/gc.js";
import { runJob, setPolicy } from "./helpers/maintenance.js";
import { inRepo, newRepo } from "./helpers/repo-git.js";

const fetchFixtures = inject("fetchFixtures");
const gcFixtures = inject("gcFixtures");

type Stub = Awaited<ReturnType<typeof newRepo>>["stub"];
type JobId = "repack" | "gc" | "reachability";

const phaseOf = (cursor: Uint8Array | null | undefined) =>
  cursor
    ? (JSON.parse(new TextDecoder().decode(cursor)) as { phase?: string; seq?: number })
    : null;

/** Runs slices of `jobId` until its cursor matches `ready`. */
async function runUntil(
  stub: Stub,
  jobId: JobId,
  ready: (cursor: ReturnType<typeof phaseOf>) => boolean,
) {
  for (let i = 0; i < 50; i++) {
    await runJob(stub, jobId, { max: 1 });
    const cursor = await inRepo(stub, ({ git }) => phaseOf(git.jobs.get(jobId)?.cursor));
    if (ready(cursor)) return cursor;
  }
  throw new Error(`${jobId} never reached the state wanted`);
}

/** Records two failed attempts in a row on the job's checkpoint, runs one slice, and reports the job after it. */
async function afterTwoFailures(stub: Stub, jobId: JobId) {
  await inRepo(stub, ({ git }) => {
    git.context.storage.sql.exec("UPDATE jobs SET attempts = 2 WHERE job_id = ?", jobId);
  });
  await runJob(stub, jobId, { max: 1 });
  return inRepo(stub, ({ git }) => {
    const job = git.jobs.get(jobId);
    return { attempts: job?.attempts, cursor: job?.cursor ?? null };
  });
}

describe("a checkpoint that failed twice in a row", () => {
  it("is discarded by repack before a third attempt opens it", async () => {
    const { stub } = await newRepo();
    await setPolicy(stub, { geometricFactor: 1000, sliceObjects: 3 });
    await loadFixture(stub, fetchFixtures.split, { allReachable: true });
    await runUntil(stub, "repack", (c) => c?.phase === "write");
    await runJob(stub, "repack", { max: 1 });
    expect(await afterTwoFailures(stub, "repack")).toEqual({ attempts: 0, cursor: null });
  });

  it("is discarded by collection before a third attempt opens it", async () => {
    const { stub } = await gcRepo(gcFixtures.packs);
    await setPolicy(stub, { sliceObjects: 3 });
    await runUntil(stub, "gc", (c) => c?.phase === "mark-refs" || c?.phase === "mark-all");
    expect(await afterTwoFailures(stub, "gc")).toEqual({ attempts: 0, cursor: null });
  });

  it("is discarded by the reachability mark before a third attempt opens it", async () => {
    const { stub } = await newRepo();
    await setPolicy(stub, { sliceObjects: 3 });
    await loadFixture(stub, fetchFixtures.split, { allReachable: false });
    await runUntil(stub, "reachability", (c) => (c?.seq ?? 0) > 0);
    expect(await afterTwoFailures(stub, "reachability")).toEqual({ attempts: 0, cursor: null });
  });
});
