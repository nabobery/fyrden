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

/** What giving up a run's state threw; undefined when it did not throw. */
export type CleanupFailure = { readonly error: unknown } | undefined;

export async function attemptCleanup(cleanup: () => Promise<void>): Promise<CleanupFailure> {
  try {
    await cleanup();
    return undefined;
  } catch (error) {
    return { error };
  }
}

/**
 * The count of failed restarts the next run carries; a `FinalJobError`
 * instead once the run has restarted `MAX_FAILED_RESTARTS` times, naming a
 * failed `cleanup` too. Below the cap a failed `cleanup` is thrown, so the
 * attempt is retried before a new run opens.
 */
export function nextRestart(
  name: string,
  restarts: number,
  failure: string,
  cleanup?: CleanupFailure,
): number {
  if (restarts >= MAX_FAILED_RESTARTS) {
    const left = cleanup
      ? `; giving up its state failed too: ${cleanup.error instanceof Error ? cleanup.error.message : String(cleanup.error)}`
      : "";
    throw new FinalJobError(
      `${name} gave up: the run failed again after ${MAX_FAILED_RESTARTS} restarts (${failure})${left}`,
    );
  }
  if (cleanup) throw cleanup.error;
  return restarts + 1;
}

/** Gives up the run's state and starts it again from nothing as a failed attempt (see `nextRestart`). */
export async function restartAfterFailures(
  name: string,
  restarts: number,
  failure: string,
  cleanup: () => Promise<void>,
): Promise<SliceResult> {
  const left = await attemptCleanup(cleanup);
  const cursor: RestartCursor = { restarts: nextRestart(name, restarts, failure, left) };
  return { done: false, cursor: encodeJson(cursor), failure };
}
