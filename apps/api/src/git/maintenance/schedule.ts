import {
  type RepoGitStorage,
  schedulePackRetire,
  scheduleReflogPrune,
} from "@fyrden/adapters-cloudflare/git";
import { DAMAGED, withCleanupPending } from "./damage.js";
import type { MaintenancePolicy } from "./policy.js";
import { decodeJson } from "./storage.js";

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
 * stop; queueing that job again (`clearMaintenanceStop`, or a repair)
 * clears it. Rows a release without the stop wrote never match.
 */
export function maintenanceStopped(git: RepoGitStorage): boolean {
  return maintenanceStops(git).length > 0;
}

export type MaintenanceJobId = typeof REPACK_JOB_ID | typeof GC_JOB_ID | typeof REACHABILITY_JOB_ID;

export interface MaintenanceStop {
  readonly job: MaintenanceJobId;
  /** The failed job's claim: another stop of the job, after a clear, has another. */
  readonly stop: number;
  readonly error: string;
  readonly stoppedAt: number;
}

/** The repository's maintenance stops, the oldest first. */
export function maintenanceStops(git: RepoGitStorage): MaintenanceStop[] {
  return git.context.storage.sql
    .exec<{ job_id: MaintenanceJobId; claim: number; last_error: string; updated_at: number }>(
      `SELECT job_id, claim, last_error, updated_at FROM jobs
       WHERE job_id IN (?, ?, ?) AND state = 'failed' AND substr(last_error, 1, ?) = ?
       ORDER BY updated_at, job_id`,
      REPACK_JOB_ID,
      GC_JOB_ID,
      REACHABILITY_JOB_ID,
      DAMAGED.length,
      DAMAGED,
    )
    .toArray()
    .map((row) => ({
      job: row.job_id,
      stop: row.claim,
      error: row.last_error,
      stoppedAt: row.updated_at,
    }));
}

/**
 * Clears the stop `stop` of `job` only while it is that stop: the job is
 * queued again from its run marked `cleanupPending` (what is left of the run
 * is given up first, never read), its count of failed restarts dropped. With
 * no stop left, the repack and the reachability check are queued too, as a
 * commit would; a collection waits for what asks for one.
 */
export function clearMaintenanceStop(
  git: RepoGitStorage,
  job: MaintenanceJobId,
  stop: number,
): "cleared" | "not_stopped" | "stop_changed" {
  const current = maintenanceStops(git).find((s) => s.job === job);
  if (!current) return "not_stopped";
  if (current.stop !== stop) return "stop_changed";
  const cleared = git.jobs.restartFailed(job, job, {
    claim: stop,
    errorPrefix: DAMAGED,
    cursor: cleanupOf,
  });
  if (!cleared) return "stop_changed";
  if (!maintenanceStopped(git)) {
    for (const other of [REACHABILITY_JOB_ID, REPACK_JOB_ID] as const)
      if (other !== job) git.jobs.ensure(other, other);
  }
  return "cleared";
}

/** A stopped run's cursor, marked to be given up; null when it names no run. */
function cleanupOf(saved: Uint8Array | null): Uint8Array | null {
  const cursor = decodeJson<{ readonly v?: unknown; readonly restarts?: unknown }>(saved);
  if (cursor?.v !== 1) return null;
  const { restarts: _dropped, ...run } = cursor;
  return withCleanupPending(run);
}

/**
 * Whether a job is part-way through a run (queued or running, with a cursor
 * naming one; not a `RestartCursor` between runs).
 */
export function inProgress(git: RepoGitStorage, jobId: string): boolean {
  const job = git.jobs.get(jobId);
  return (
    job !== undefined &&
    (job.state === "queued" || job.state === "running") &&
    decodeJson<{ readonly v?: unknown }>(job.cursor)?.v === 1
  );
}
