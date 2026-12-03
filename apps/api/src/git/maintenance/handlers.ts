import {
  type JobHandler,
  type JobKind,
  type PackRetireOptions,
  packRetireHandler,
  type RepoGitStorage,
} from "@fyrden/adapters-cloudflare/git";
import type { Logger } from "@fyrden/adapters-cloudflare/obs";
import type { BlockCache, Oid } from "@fyrden/git-core";
import { type GcHooks, gcHandler } from "./gc-job.js";
import type { MaintenancePolicy } from "./policy.js";
import { reachabilityHandler } from "./reachability-job.js";
import { repackHandler } from "./repack-job.js";
import { maintenanceStopped } from "./schedule.js";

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
}

export function maintenanceHandlers(
  git: RepoGitStorage,
  wiring: MaintenanceWiring,
): Partial<Record<JobKind, JobHandler>> {
  return {
    repack: unlessStopped(git, repackHandler(git, wiring.policy, wiring.log, wiring.blocks)),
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
      ),
    ),
    reachability: unlessStopped(
      git,
      reachabilityHandler(git, wiring.policy, wiring.log, wiring.blocks),
    ),
    retire_packs: packRetireHandler(git, wiring.retire),
  };
}

/** Ends a job queued before maintenance stopped (`maintenanceStopped`) without running it. */
function unlessStopped(git: RepoGitStorage, handler: JobHandler): JobHandler {
  return {
    ...handler,
    runSlice: (job) =>
      maintenanceStopped(git) ? Promise.resolve({ done: true }) : handler.runSlice(job),
  };
}
