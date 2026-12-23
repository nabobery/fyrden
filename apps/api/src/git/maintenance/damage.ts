import {
  FinalJobError,
  type Job,
  type RepoGitStorage,
  type SliceResult,
} from "@fyrden/adapters-cloudflare/git";
import type { Logger } from "@fyrden/adapters-cloudflare/obs";
import {
  MissingObjectError,
  type Oid,
  oidFromHex,
  PackError,
  type PackId,
  PackWriteError,
} from "@fyrden/git-core";
import { encodeJson, LoadedPacks } from "./storage.js";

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

/** The live packs a damage check read, so a second check reads only packs published since. */
export type DamageProbe = Set<string>;

/**
 * The source pack a `corrupt-source` entry was read from, when compaction
 * named one. Other damage (a missing base or object) is in no single pack.
 */
export function damagedPack(error: unknown): PackId | undefined {
  return error instanceof PackWriteError && error.code === "corrupt-source"
    ? error.packId
    : undefined;
}

/**
 * Whether the packs `error` was read from are still the run's view: the
 * pack a corrupt entry is in still in the view (live, or garbage for a
 * collection), whatever else changed; for damage no single pack holds,
 * `sourcesUnchanged`.
 */
export function damageStillInView(
  git: RepoGitStorage,
  error: unknown,
  sourcesUnchanged: () => boolean,
): boolean {
  const pack = damagedPack(error);
  if (pack === undefined) return sourcesUnchanged();
  const state = git.registry.get(pack)?.state;
  return state === "live" || state === "garbage";
}

/** The objects a damage check looks for in the live packs; none for a corrupt entry. */
function objectsToFind(error: unknown): Oid[] {
  if (error instanceof PackWriteError && error.code === "corrupt-source") return [];
  return error instanceof MissingObjectError
    ? [...error.oids]
    : ((error as Error).message.match(/\b[0-9a-f]{40}\b/g) ?? []).map(oidFromHex);
}

/**
 * Whether `error` is damage in the stored data, rather than a failure a
 * retry may mend. An object reported missing that a live pack holds is not:
 * the run read too few packs (a thin pack's base in another live pack, a
 * pack a push added meanwhile, during this check too). Only that case reads
 * anything: one `.idx` per live pack not in `probe`, up to 500 across every
 * check sharing `probe`; past them it is not damage.
 */
export async function damageFound(
  git: RepoGitStorage,
  error: unknown,
  probe: DamageProbe = new Set(),
): Promise<boolean> {
  if (!looksLikeDamage(error)) return false;
  const oids = objectsToFind(error);
  if (oids.length === 0) return true;
  return !(await liveHoldsAny(git, oids, probe));
}

const MOST_INDEX_READS = 500;

async function liveHoldsAny(
  git: RepoGitStorage,
  oids: readonly Oid[],
  probed: DamageProbe,
): Promise<boolean> {
  const counter = { calls: 0 };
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

/** Whether a pack went live that the check of `error` did not read (it may hold the object). */
function unreadLivePack(git: RepoGitStorage, error: unknown, probe: DamageProbe): boolean {
  return (
    objectsToFind(error).length > 0 &&
    git.registry.liveForFetch().some((pack) => !probe.has(pack.packId))
  );
}

export interface DamageSite {
  readonly job: "repack" | "gc" | "reachability";
  readonly phase: string;
  /** The packs the run was reading. */
  readonly packs: readonly string[];
  /** Whether those packs are still the run's view (none replaced, by a detach say). Synchronous. */
  readonly unchanged: () => boolean;
}

/** What a run holds, to give up before it stops or starts again. */
export interface DamagedRun {
  /** The slice's job: `pending` is saved under its claim. */
  readonly job: Job;
  /**
   * The run's cursor marked `cleanupPending` (see `withCleanupPending`),
   * saved before `cleanup` starts: a retry, or a reset during it, finishes
   * the cleanup before anything reads the run's state. Null for a run that
   * saved nothing.
   */
  readonly pending: Uint8Array | null;
  readonly cleanup: () => Promise<void>;
  /** What starts the run again from nothing, uncounted; synchronous. */
  readonly restart: () => SliceResult;
}

/** A cursor that names a run whose state is being given up (`DamagedRun.pending`). */
export interface CleanupPending {
  readonly cleanupPending?: true;
}

export function withCleanupPending(cursor: object): Uint8Array {
  return encodeJson({ ...cursor, cleanupPending: true });
}

const SHOWN_PACKS = 8;

/**
 * Gives up the run (`DamagedRun`), then looks again: the run's packs may
 * have been replaced, or a push may have published the object meanwhile
 * (only packs `probe` did not read are read). Still damaged, it returns the
 * error that ends the job, whose recheck the queue runs as it records the
 * stop: a pack gone live since this look, or the run's packs replaced,
 * starts the run again instead. Otherwise it returns the slice's result:
 * the run started again from nothing, uncounted; or, when the cleanup
 * failed, a failed attempt from `pending`, whose retry finishes it.
 */
export async function stopOnDamage(
  git: RepoGitStorage,
  log: Logger,
  site: DamageSite,
  error: unknown,
  probe: DamageProbe,
  run: DamagedRun,
): Promise<SliceResult | FinalJobError> {
  if (run.pending) git.jobs.checkpoint(run.job, run.pending);
  let cleanupFailed: { readonly error: unknown } | undefined;
  try {
    await run.cleanup();
  } catch (cleanupError) {
    cleanupFailed = { error: cleanupError };
    log.warn("maintenance cleanup failed after damage was found", {
      job: site.job,
      error: cleanupError,
    });
  }
  const message = error instanceof Error ? error.message : String(error);
  const inView = () => damageStillInView(git, error, site.unchanged);
  const notConfirmed = () =>
    log.warn("maintenance damage not confirmed after cleanup: the packs changed", {
      job: site.job,
      phase: site.phase,
      error: message,
    });
  const otherwise = (): SliceResult =>
    cleanupFailed
      ? { done: false, cursor: run.pending, failure: cleanupFailed.error }
      : run.restart();
  if (!(await damageFound(git, error, probe)) || !inView()) {
    notConfirmed();
    return otherwise();
  }
  const packs = site.packs.slice(0, SHOWN_PACKS).join(", ");
  const more =
    site.packs.length > SHOWN_PACKS ? ` and ${site.packs.length - SHOWN_PACKS} more` : "";
  return new FinalJobError(
    `${DAMAGED}: ${site.job} ${site.phase}, reading packs ${packs}${more}: ${message}`,
    {
      holds: () => {
        if (unreadLivePack(git, error, probe) || !inView()) {
          notConfirmed();
          return false;
        }
        log.error("maintenance stopped: storage is damaged", {
          job: site.job,
          phase: site.phase,
          stop: run.job.claim,
          packs: site.packs.slice(0, SHOWN_PACKS),
          packCount: site.packs.length,
          error: message,
        });
        git.context.metrics.count("git.maintenance", { job: site.job, what: "damaged" }, 1);
        return true;
      },
      otherwise: () => {
        const result = otherwise();
        return result.done ? null : result.cursor;
      },
    },
  );
}
