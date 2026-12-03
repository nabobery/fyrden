import { FinalJobError, type RepoGitStorage } from "@fyrden/adapters-cloudflare/git";
import type { Logger } from "@fyrden/adapters-cloudflare/obs";
import { MissingObjectError, PackError, PackWriteError } from "@fyrden/git-core";

/*
 * Stored data a maintenance run found damaged: a delta whose base no pack
 * holds, an entry whose bytes fail their check, a reachable object no pack
 * holds. Retrying reads the same bytes, and starting the run again reads
 * them too, so the job ends `failed` at once and the repository's repack,
 * collection and reachability check stop (see `maintenanceStopped`) until
 * the stop is cleared.
 */

/** The start of a job's `last_error` when it stopped on damaged storage. */
export const DAMAGED = "storage damaged";

/** Whether `error` is damage in the stored data, rather than a failure a retry may mend. */
export function isDamage(error: unknown): boolean {
  if (error instanceof MissingObjectError) return true;
  if (error instanceof PackWriteError)
    return error.code === "missing-base" || error.code === "corrupt-source";
  return error instanceof PackError && error.code === "missing-base";
}

export interface DamageSite {
  readonly job: "repack" | "gc" | "reachability";
  readonly phase: string;
  /** The packs the run was reading. */
  readonly packs: readonly string[];
}

const SHOWN_PACKS = 8;

/**
 * Logs and counts the damage, runs `cleanup` (what the run holds: leases,
 * outputs, scratch objects; its failure is logged, never in place of the
 * damage), and returns the error that ends the job.
 */
export async function stopOnDamage(
  git: RepoGitStorage,
  log: Logger,
  site: DamageSite,
  error: unknown,
  cleanup: () => Promise<void>,
): Promise<FinalJobError> {
  const message = error instanceof Error ? error.message : String(error);
  const packs = site.packs.slice(0, SHOWN_PACKS).join(", ");
  const more =
    site.packs.length > SHOWN_PACKS ? ` and ${site.packs.length - SHOWN_PACKS} more` : "";
  log.error("maintenance stopped: storage is damaged", {
    job: site.job,
    phase: site.phase,
    packs: site.packs,
    error,
  });
  git.context.metrics.count("git.maintenance", { job: site.job, what: "damaged" }, 1);
  try {
    await cleanup();
  } catch (cleanupError) {
    log.warn("maintenance cleanup failed after damage was found", {
      job: site.job,
      error: cleanupError,
    });
  }
  return new FinalJobError(
    `${DAMAGED}: ${site.job} ${site.phase}, reading packs ${packs}${more}: ${message}`,
  );
}
