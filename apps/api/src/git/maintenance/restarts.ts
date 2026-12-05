import {
  FinalJobError,
  type Job,
  type RepoGitStorage,
  type SliceResult,
} from "@fyrden/adapters-cloudflare/git";
import { encodeJson } from "./storage.js";

/*
 * A repack, collection or reachability run that keeps failing is started
 * again, and each such restart counts against the run: the count rides in
 * its cursors (`restarts`). Repack and collection save a cursor holding only
 * the count (`RestartCursor`) until the next run begins; the reachability
 * check begins its next run at once. A run that would restart once more than
 * `MAX_FAILED_RESTARTS` times fails its job for good instead. A restart
 * after a changed plan (a source replaced, the flags cleared) is immediate
 * and not counted; the count carries over until a run finishes.
 */

export const MAX_FAILED_RESTARTS = 3;

export interface RestartCursor {
  readonly restarts: number;
}

export function restartsOf(saved: { readonly restarts?: unknown } | undefined): number {
  const restarts = saved?.restarts;
  return typeof restarts === "number" && Number.isSafeInteger(restarts) && restarts > 0
    ? restarts
    : 0;
}

/**
 * Why a run that kept failing is given up: the error stored for its last
 * failed attempt, or the lease lost with it.
 */
export function repeatedFailure(git: RepoGitStorage, job: Job): string {
  return (
    git.jobs.get(job.jobId)?.lastError ??
    `${job.attempts} failed attempts in a row, the last cut short`
  );
}

/**
 * The count of failed restarts the next run carries; a `FinalJobError`
 * instead once the run has restarted `MAX_FAILED_RESTARTS` times. The caller
 * gives up the run's state first.
 */
export function nextRestart(name: string, restarts: number, failure: string): number {
  if (restarts >= MAX_FAILED_RESTARTS)
    throw new FinalJobError(
      `${name} gave up: the run failed again after ${MAX_FAILED_RESTARTS} restarts (${failure})`,
    );
  return restarts + 1;
}

/** Starts the run again from nothing as a failed attempt (see `nextRestart`). */
export function restartAfterFailures(name: string, restarts: number, failure: string): SliceResult {
  const cursor: RestartCursor = { restarts: nextRestart(name, restarts, failure) };
  return { done: false, cursor: encodeJson(cursor), failure };
}
