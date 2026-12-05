import { FinalJobError, type RepoGitStorage } from "@fyrden/adapters-cloudflare/git";
import type { Logger } from "@fyrden/adapters-cloudflare/obs";
import {
  MissingObjectError,
  type Oid,
  oidFromHex,
  PackError,
  PackWriteError,
} from "@fyrden/git-core";
import { LoadedPacks } from "./storage.js";

/*
 * Stored data a maintenance run found damaged: a delta whose base no live
 * pack holds, an entry whose bytes fail their check, a reachable object no
 * live pack holds. Retrying reads the same bytes, and starting the run again reads
 * them too, so the job ends `failed` at once and the repository's repack,
 * collection and reachability check stop (see `maintenanceStopped`) until
 * the stop is cleared.
 */

/** The start of a job's `last_error` when it stopped on damaged storage. */
export const DAMAGED = "storage damaged";

/** Whether `error` reports damaged stored data (`damageFound` confirms a missing object). */
export function looksLikeDamage(error: unknown): boolean {
  if (error instanceof MissingObjectError) return true;
  if (error instanceof PackWriteError)
    return error.code === "missing-base" || error.code === "corrupt-source";
  return error instanceof PackError && error.code === "missing-base";
}

/**
 * Whether `error` is damage in the stored data, rather than a failure a
 * retry may mend. An object reported missing that a live pack holds is not:
 * the run read too few packs (a thin pack's base in another live pack, a
 * pack a push added meanwhile, during this check too). Only that case reads
 * anything (one `.idx` per live pack, up to 500; past them it is not damage).
 */
export async function damageFound(git: RepoGitStorage, error: unknown): Promise<boolean> {
  if (!looksLikeDamage(error)) return false;
  if (error instanceof PackWriteError && error.code === "corrupt-source") return true;
  const oids =
    error instanceof MissingObjectError
      ? [...error.oids]
      : ((error as Error).message.match(/\b[0-9a-f]{40}\b/g) ?? []).map(oidFromHex);
  if (oids.length === 0) return true;
  return !(await liveHoldsAny(git, oids));
}

const MOST_INDEX_READS = 500;

async function liveHoldsAny(git: RepoGitStorage, oids: readonly Oid[]): Promise<boolean> {
  const counter = { calls: 0 };
  const probed = new Set<string>();
  for (;;) {
    const unprobed = git.registry.liveForFetch().filter((pack) => !probed.has(pack.packId));
    if (unprobed.length === 0) return false;
    if (probed.size + unprobed.length > MOST_INDEX_READS) return true;
    for (const pack of unprobed) {
      probed.add(pack.packId);
      let loaded: LoadedPacks;
      try {
        loaded = await LoadedPacks.load(git, [pack.packId], counter);
      } catch {
        // Unreadable now: it cannot vouch for the object either way.
        return true;
      }
      try {
        const idx = (loaded.packs[0] as (typeof loaded.packs)[number]).idx;
        if (oids.some((oid) => idx.find(oid) >= 0)) return true;
      } finally {
        loaded.release();
      }
    }
  }
}

export interface DamageSite {
  readonly job: "repack" | "gc" | "reachability";
  readonly phase: string;
  /** The packs the run was reading. */
  readonly packs: readonly string[];
}

const SHOWN_PACKS = 8;

/**
 * Runs `cleanup` (what the run holds: leases, outputs, scratch objects; its
 * failure is logged, never in place of the damage), then looks at the live
 * packs again: a push may have published the object meanwhile. Still
 * damaged, it logs and counts the damage and returns the error that ends
 * the job; otherwise `error` itself, an ordinary failure the job retries.
 */
export async function stopOnDamage(
  git: RepoGitStorage,
  log: Logger,
  site: DamageSite,
  error: unknown,
  cleanup: () => Promise<void>,
): Promise<unknown> {
  try {
    await cleanup();
  } catch (cleanupError) {
    log.warn("maintenance cleanup failed after damage was found", {
      job: site.job,
      error: cleanupError,
    });
  }
  const message = error instanceof Error ? error.message : String(error);
  if (!(await damageFound(git, error))) {
    log.warn("maintenance damage not confirmed after cleanup: a live pack now holds the object", {
      job: site.job,
      phase: site.phase,
      error: message,
    });
    return error;
  }
  const packs = site.packs.slice(0, SHOWN_PACKS).join(", ");
  const more =
    site.packs.length > SHOWN_PACKS ? ` and ${site.packs.length - SHOWN_PACKS} more` : "";
  log.error("maintenance stopped: storage is damaged", {
    job: site.job,
    phase: site.phase,
    packs: site.packs.slice(0, SHOWN_PACKS),
    packCount: site.packs.length,
    error: message,
  });
  git.context.metrics.count("git.maintenance", { job: site.job, what: "damaged" }, 1);
  return new FinalJobError(
    `${DAMAGED}: ${site.job} ${site.phase}, reading packs ${packs}${more}: ${message}`,
  );
}
