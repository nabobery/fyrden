import {
  type RepoGitStorage,
  schedulePackRetire,
  scheduleReflogPrune,
} from "@fyrden/adapters-cloudflare/git";
import { DAMAGED } from "./damage.js";
import type { MaintenancePolicy } from "./policy.js";

const DAY = 24 * 60 * 60 * 1000;

export const REPACK_JOB_ID = "repack";
export const GC_JOB_ID = "gc";
export const REACHABILITY_JOB_ID = "reachability";

/**
 * Schedules what a commit calls for: a check for packs to flag
 * all-reachable and a geometric repack check, shortly after; a collection
 * after a non-fast-forward update (which may leave objects unreachable);
 * a retire pass within a day; a reflog prune once the oldest entry passes
 * the retention (at most daily).
 * A job already scheduled sooner keeps its time, so a burst of pushes is
 * handled once.
 */
export function scheduleAfterCommit(
  git: RepoGitStorage,
  policy: MaintenancePolicy,
  nonFastForward: boolean,
): void {
  const now = git.context.now();
  // At least daily on an active repository: the retire job also removes
  // what a maintenance run that died left behind.
  schedulePackRetire(git.jobs, now + DAY);
  scheduleReflogPrune(git.jobs, git.context, { retentionMs: policy.reflogRetentionMs });
  if (maintenanceStopped(git)) return;
  git.jobs.ensure("reachability", REACHABILITY_JOB_ID, { runAt: now + policy.reachabilityDelayMs });
  git.jobs.ensure("repack", REPACK_JOB_ID, { runAt: now + policy.repackDelayMs });
  if (nonFastForward) git.jobs.ensure("gc", GC_JOB_ID, { runAt: now + policy.gcDelayMs });
}

export function scheduleGc(git: RepoGitStorage, at: number): void {
  if (maintenanceStopped(git)) return;
  git.jobs.ensure("gc", GC_JOB_ID, { runAt: at });
}

/**
 * Whether repack, collection and the reachability check are stopped: one of
 * them failed on damaged storage (`damage.ts`). The failed job's row is the
 * stop; queueing that job again (`JobQueue.restart`, by a repair or an
 * operator) clears it. Rows a release without the stop wrote never match.
 */
export function maintenanceStopped(git: RepoGitStorage): boolean {
  return (
    git.context.storage.sql
      .exec(
        `SELECT 1 FROM jobs WHERE job_id IN (?, ?, ?) AND state = 'failed'
           AND substr(last_error, 1, ?) = ? LIMIT 1`,
        REPACK_JOB_ID,
        GC_JOB_ID,
        REACHABILITY_JOB_ID,
        DAMAGED.length,
        DAMAGED,
      )
      .toArray().length > 0
  );
}

/** A maintenance job that failed on damaged storage: the stop. */
export interface Stop {
  readonly jobId: typeof REPACK_JOB_ID | typeof GC_JOB_ID | typeof REACHABILITY_JOB_ID;
  readonly lastError: string;
}

/** Marks a stop the repair gave up on (`repair.ts`); it follows the error in `last_error`. */
export const NOT_REPAIRABLE = "; not repairable: ";

/** The stops the repair (`repair.ts`) has not yet tried, or has not given up on. */
export function pendingStops(git: RepoGitStorage): Stop[] {
  return git.context.storage.sql
    .exec<{ job_id: Stop["jobId"]; last_error: string }>(
      `SELECT job_id, last_error FROM jobs WHERE job_id IN (?, ?, ?) AND state = 'failed'
         AND substr(last_error, 1, ?) = ? AND instr(last_error, ?) = 0
       ORDER BY job_id`,
      REPACK_JOB_ID,
      GC_JOB_ID,
      REACHABILITY_JOB_ID,
      DAMAGED.length,
      DAMAGED,
      NOT_REPAIRABLE,
    )
    .toArray()
    .map((row) => ({ jobId: row.job_id, lastError: row.last_error }));
}

/** Records on each stop, still as read, that the repair gave up (`note` follows its error); the stop stays. */
export function concludeStop(git: RepoGitStorage, stops: readonly Stop[], note: string): void {
  for (const stop of stops)
    git.context.storage.sql
      .exec(
        `UPDATE jobs SET last_error = last_error || ? WHERE job_id = ? AND state = 'failed'
           AND last_error = ?`,
        note,
        stop.jobId,
        stop.lastError,
      )
      .toArray();
}

/**
 * Clears the stops: each stopped job is queued again from nothing, and a
 * collection is scheduled (a run a stop ended may have taken a pull
 * import's request for one).
 */
export function clearStop(
  git: RepoGitStorage,
  stops: readonly Stop[],
  policy: MaintenancePolicy,
): void {
  for (const stop of stops) git.jobs.restart(stop.jobId, stop.jobId);
  if (!stops.some((s) => s.jobId === GC_JOB_ID))
    scheduleGc(git, git.context.now() + policy.gcDelayMs);
}

/** Whether a job is part-way through a run (queued or running, with a cursor). */
export function inProgress(git: RepoGitStorage, jobId: string): boolean {
  const job = git.jobs.get(jobId);
  return (
    job !== undefined && (job.state === "queued" || job.state === "running") && job.cursor !== null
  );
}
