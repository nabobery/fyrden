// Collection, repack and the reachability mark each keep a checkpoint
// between slices. Two failed attempts in a row on one (thrown, or lost with
// the slice's lease) and the next slice discards it before using it, then
// starts the run again from a clean state: a third failed attempt, and the
// run's first restart, which the cursor carries to the next run.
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
    ? (JSON.parse(new TextDecoder().decode(cursor)) as {
        phase?: string;
        seq?: number;
        v?: number;
        restarts?: number;
        gcRewrite?: unknown;
        runId?: string;
      })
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
    return { attempts: job?.attempts, cursor: phaseOf(job?.cursor) };
  });
}

describe("a checkpoint that failed twice in a row", () => {
  it("is discarded by repack before a third attempt opens it", async () => {
    const { stub } = await newRepo();
    await setPolicy(stub, { geometricFactor: 1000, sliceObjects: 3 });
    await loadFixture(stub, fetchFixtures.split, { allReachable: true });
    await runUntil(stub, "repack", (c) => c?.phase === "write");
    await runJob(stub, "repack", { max: 1 });
    expect(await afterTwoFailures(stub, "repack")).toEqual({
      attempts: 3,
      cursor: { restarts: 1 },
    });
  });

  it("is discarded by collection before a third attempt opens it", async () => {
    const { stub } = await gcRepo(gcFixtures.packs);
    await setPolicy(stub, { sliceObjects: 3 });
    await runUntil(stub, "gc", (c) => c?.phase === "mark-refs" || c?.phase === "mark-all");
    expect(await afterTwoFailures(stub, "gc")).toEqual({ attempts: 3, cursor: { restarts: 1 } });
  });

  it("costs collection's output, not its run, when it is a rewrite in progress: a restart the run carries", async () => {
    const { stub } = await gcRepo(gcFixtures.packs);
    await setPolicy(stub, { sliceObjects: 3 });
    await runUntil(stub, "gc", (c) => c?.phase === "write-gc" && "gcRewrite" in c);
    const after = await afterTwoFailures(stub, "gc");
    expect(after).toMatchObject({ attempts: 0, cursor: { phase: "write-gc", restarts: 1 } });
    expect(after.cursor).not.toHaveProperty("gcRewrite");
  });

  it("is not a failed restart for repack when a source was replaced meanwhile", async () => {
    const { stub } = await newRepo();
    await setPolicy(stub, { geometricFactor: 1000, sliceObjects: 3 });
    await loadFixture(stub, fetchFixtures.split, { allReachable: true });
    const write = await runUntil(stub, "repack", (c) => c?.phase === "write");
    await inRepo(stub, ({ git }) => {
      const cursor = { ...write, restarts: 3 } as unknown as { sources: string[] };
      git.context.storage.sql.exec(
        "UPDATE jobs SET cursor = ? WHERE job_id = 'repack'",
        new TextEncoder().encode(JSON.stringify(cursor)),
      );
      git.context.storage.sql.exec(
        "UPDATE packs SET state = 'superseded' WHERE pack_id = ?",
        cursor.sources[0],
      );
    });
    // At the cap, but the plan changed: started again at once, the count kept, nothing failed.
    expect(await afterTwoFailures(stub, "repack")).toEqual({
      attempts: 2,
      cursor: { restarts: 3 },
    });
    expect(await inRepo(stub, ({ git }) => git.jobs.get("repack")?.state)).toBe("queued");
  });

  it("ends collection's run, not a failed restart, when its swap committed before the cursor saying so was saved", async () => {
    const { stub } = await gcRepo(gcFixtures.packs);
    await setPolicy(stub, { sliceObjects: 3 });
    const swap = await runUntil(stub, "gc", (c) => c?.phase === "swap");
    expect(swap).toHaveProperty("gcOutput");
    await runJob(stub, "gc", { max: 1 });
    expect(await inRepo(stub, ({ git }) => git.jobs.get("gc")?.cursor ?? null)).toBeNull();
    // A reset lost the swap's result: the job holds the swap cursor again, at the cap.
    await inRepo(stub, ({ git }) => {
      git.context.storage.sql.exec(
        "UPDATE jobs SET state = 'queued', cursor = ?, next_run_at = ? WHERE job_id = 'gc'",
        new TextEncoder().encode(JSON.stringify({ ...swap, restarts: 3 })),
        git.context.now(),
      );
    });
    const after = await afterTwoFailures(stub, "gc");
    expect(after).toEqual({ attempts: 0, cursor: null });
    expect(await inRepo(stub, ({ git }) => git.jobs.get("gc")?.state)).not.toBe("failed");
  });

  it("is discarded by the reachability mark before a third attempt opens it", async () => {
    const { stub } = await newRepo();
    await setPolicy(stub, { sliceObjects: 3 });
    await loadFixture(stub, fetchFixtures.split, { allReachable: false });
    await runUntil(stub, "reachability", (c) => (c?.seq ?? 0) > 0);
    const before = await inRepo(stub, ({ git }) => phaseOf(git.jobs.get("reachability")?.cursor));
    const after = await afterTwoFailures(stub, "reachability");
    // Its next run begins at once, from no checkpoint, carrying the restart.
    expect(after).toMatchObject({ attempts: 3, cursor: { v: 1, seq: 0, restarts: 1 } });
    expect(after.cursor).not.toMatchObject({ runId: (before as { runId: string }).runId });
  });
});
