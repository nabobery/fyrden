import {
  type JobHandler,
  type JobKind,
  type PackRetireOptions,
  packRetireHandler,
  type RepoGitStorage,
} from "@fyrden/adapters-cloudflare/git";
import type { Logger } from "@fyrden/adapters-cloudflare/obs";
import type { BlockCache, Oid } from "@fyrden/git-core";
import { discardGcRun, type GcCursor, type GcHooks, gcHandler } from "./gc-job.js";
import type { MaintenancePolicy } from "./policy.js";
import { discardReachabilityRun, reachabilityHandler } from "./reachability-job.js";
import { discardRepackRun, repackHandler } from "./repack-job.js";
import { repairStops } from "./repair.js";
import { maintenanceStopped, pendingStops } from "./schedule.js";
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
   * Called as a collection run begins, before it reads the packs it
   * collects: requests for a run due by then are answered by this one.
   */
  readonly collectionBegins: () => void;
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
        wiring.collectionBegins,
      ),
      discardSavedGcRun,
    ),
    reachability: unlessStopped(
      git,
      reachabilityHandler(git, wiring.policy, wiring.log, wiring.blocks),
      discardReachabilityRun,
    ),
    retire_packs: repairingFirst(
      git,
      wiring,
      packRetireHandler(git, {
        ...wiring.retire,
        keepCondemned: () => pendingStops(git).length > 0,
      }),
    ),
  };
}

/** Delay before the retire job tries again a repair that failed. Proposed. */
const REPAIR_RETRY_MS = 10 * 60_000;

/**
 * The retire job repairs a repository maintenance stopped on damaged
 * storage (`repair.ts`) before it retires anything: it runs while
 * maintenance is stopped, and it is what deletes the bytes a repair reads,
 * which it keeps while the repair waits. A repair that fails is tried again
 * on a later slice; the retire pass goes on meanwhile.
 */
function repairingFirst(
  git: RepoGitStorage,
  wiring: MaintenanceWiring,
  retire: JobHandler,
): JobHandler {
  return {
    ...retire,
    runSlice: async (job) => {
      let waiting = false;
      try {
        await repairStops({
          git,
          policy: wiring.policy(),
          log: wiring.log,
          ...(wiring.blocks ? { blocks: wiring.blocks() } : {}),
        });
      } catch (error) {
        wiring.log.warn("repair of damaged storage failed; it is tried again later", { error });
        waiting = true;
      }
      const result = await retire.runSlice(job);
      if (!waiting) return result;
      if (result.done) return { done: false, cursor: null, runAfterMs: REPAIR_RETRY_MS };
      return {
        ...result,
        runAfterMs: Math.min(result.runAfterMs ?? REPAIR_RETRY_MS, REPAIR_RETRY_MS),
      };
    },
  };
}

/**
 * Ends a job queued before maintenance stopped (`maintenanceStopped`)
 * without running it, giving up the run its cursor names (kept for a retry
 * if that fails).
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
      if (job.cursor) await discard(git, job.cursor);
      return { done: true };
    },
  };
}

async function discardSavedGcRun(git: RepoGitStorage, saved: Uint8Array): Promise<void> {
  const cursor = decodeJson<GcCursor>(saved);
  if (cursor?.v === 1) await discardGcRun(git, cursor);
}
