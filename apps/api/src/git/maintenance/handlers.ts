import {
  type JobHandler,
  type JobKind,
  type PackRetireOptions,
  packRetireHandler,
  type RepoGitStorage,
} from "@fyrden/adapters-cloudflare/git";
import type { Logger } from "@fyrden/adapters-cloudflare/obs";
import type { BlockCache, Oid } from "@fyrden/git-core";
import { withCleanupPending } from "./damage.js";
import { discardGcRun, type GcCursor, type GcHooks, gcHandler } from "./gc-job.js";
import type { MaintenancePolicy } from "./policy.js";
import { discardReachabilityRun, reachabilityHandler } from "./reachability-job.js";
import { discardRepackRun, repackHandler } from "./repack-job.js";
import { maintenanceStopped } from "./schedule.js";
import { decodeJson } from "./storage.js";

export interface MaintenanceWiring {
  readonly policy: () => MaintenancePolicy;
  readonly log: Logger;
  /** The object's in-memory pack block tier. */
  readonly blocks?: () => BlockCache;
  readonly retire?: PackRetireOptions;
  readonly gc?: GcHooks;
  /** What garbage collection keeps besides what the refs and the reflog reach. */
  readonly roots: () => readonly Oid[];
  /**
   * Further roots kept only if the repository holds them (its CI runs'
   * commits, some of which may be gone): one missing is skipped, never
   * stopping the collection.
   */
  readonly heldRoots?: () => readonly Oid[];
  /**
   * Called as a collection run completes, with when it began reading the
   * packs it collected: requests for a run due by then are answered by this
   * one. A run given up before it completes (a stop ends it, or it fails)
   * answers none.
   */
  readonly collectionCompletes: (beganAt: number) => void;
}

export function maintenanceHandlers(
  git: RepoGitStorage,
  wiring: MaintenanceWiring,
): Partial<Record<JobKind, JobHandler>> {
  return {
    repack: unlessStopped(
      git,
      repackHandler(git, wiring.policy, wiring.log, wiring.blocks),
      discardRepackRun,
    ),
    gc: unlessStopped(
      git,
      gcHandler(
        git,
        wiring.policy,
        wiring.log,
        wiring.blocks,
        wiring.gc,
        wiring.roots,
        wiring.heldRoots,
        wiring.collectionCompletes,
      ),
      discardSavedGcRun,
    ),
    reachability: unlessStopped(
      git,
      reachabilityHandler(git, wiring.policy, wiring.log, wiring.blocks),
      discardReachabilityRun,
    ),
    retire_packs: packRetireHandler(git, wiring.retire),
  };
}

/**
 * Ends a job queued before maintenance stopped (`maintenanceStopped`)
 * without running it, giving up the run its cursor names. The cursor is
 * marked first (`withCleanupPending`): if the cleanup fails and the stop is
 * cleared before the retry, the handler finishes the cleanup instead of
 * resuming the run.
 */
function unlessStopped(
  git: RepoGitStorage,
  handler: JobHandler,
  discard: (git: RepoGitStorage, saved: Uint8Array) => Promise<void>,
): JobHandler {
  return {
    ...handler,
    runSlice: async (job) => {
      if (!maintenanceStopped(git)) return handler.runSlice(job);
      const saved = decodeJson<{ readonly v?: unknown }>(job.cursor);
      if (saved?.v === 1) {
        const pending = withCleanupPending(saved);
        if (!git.jobs.checkpoint(job, pending)) return { done: false, cursor: job.cursor };
        await discard(git, pending);
      }
      return { done: true };
    },
  };
}

async function discardSavedGcRun(git: RepoGitStorage, saved: Uint8Array): Promise<void> {
  const cursor = decodeJson<GcCursor>(saved);
  if (cursor?.v === 1) await discardGcRun(git, cursor);
}
