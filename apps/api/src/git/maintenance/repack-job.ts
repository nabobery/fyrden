import {
  FinalJobError,
  type Job,
  type JobHandler,
  LOCK_REF_COMMIT,
  type RepoGitStorage,
  type SliceResult,
  schedulePackRetire,
  swapPacks,
} from "@fyrden/adapters-cloudflare/git";
import type { Logger } from "@fyrden/adapters-cloudflare/obs";
import type { BlockCache, PackId } from "@fyrden/git-core";
import {
  type CleanupPending,
  type DamageProbe,
  damageFound,
  damageStillInView,
  looksLikeDamage,
  stopOnDamage,
  withCleanupPending,
} from "./damage.js";
import { inUnitWithBorrowedPack } from "./gc-units.js";
import { newRunId } from "./ids.js";
import type { MaintenancePolicy } from "./policy.js";
import { selectGeometricRepack } from "./repack-plan.js";
import {
  type RestartCursor,
  repeatedFailure,
  restartAfterFailures,
  restartsOf,
} from "./restarts.js";
import {
  discardRewrite,
  RewriteRefusedError,
  type RewriteState,
  refusedRewriteFailure,
  releaseOutputLease,
  rewriteSlice,
} from "./rewrite.js";
import { GC_JOB_ID, inProgress, REPACK_JOB_ID } from "./schedule.js";
import {
  attemptEach,
  type CallCounter,
  decodeJson,
  deleteRunScratch,
  discardOutput,
  encodeJson,
  scratchRun,
  swapped,
} from "./storage.js";
import { liveCapUnits } from "./tail-merge.js";

/*
 * The geometric repack job: chooses own live packs by the
 * geometric rule, compacts them into one `compact` pack across alarm slices
 * (resumable from the job cursor and scratch checkpoints), then swaps it in
 * with one transaction under the commit lock: the new pack goes live, the
 * sources are superseded (deleted 30 days later by the retire job). The
 * swap waits for leases on the sources (a clone streaming from them), and
 * for pushes being indexed, up to the policy's limits.
 */

type Cursor = CleanupPending &
  (
    | {
        readonly v: 1;
        readonly phase: "write";
        readonly runId: string;
        /** The network the run began in (see `deleteRunScratch`). */
        readonly networkId?: string;
        readonly sources: readonly PackId[];
        readonly rewrite?: RewriteState;
        /** Failed restarts before this run (see `restarts.ts`); absent: none. */
        readonly restarts?: number;
      }
    | {
        readonly v: 1;
        readonly phase: "swap";
        readonly runId: string;
        readonly networkId?: string;
        readonly sources: readonly PackId[];
        readonly output: PackId;
        readonly objects: number;
        readonly bytes: number;
        readonly waitingSince: number;
        readonly restarts?: number;
      }
  );

/** How long the swap holds the commit lock (a few synchronous statements). */
const SWAP_LOCK_MS = 30_000;
/** Retry delay when the commit lock is busy. */
const BUSY_RETRY_MS = 5_000;

export function repackHandler(
  git: RepoGitStorage,
  policy: () => MaintenancePolicy,
  log: Logger,
  blocks?: () => BlockCache,
): JobHandler {
  return { runSlice: (job) => new RepackSlice(git, policy(), log, blocks?.()).run(job) };
}

class RepackSlice {
  readonly #counter: CallCounter = { calls: 0 };

  constructor(
    private readonly git: RepoGitStorage,
    private readonly policy: MaintenancePolicy,
    private readonly log: Logger,
    private readonly blocks: BlockCache | undefined,
  ) {}

  async run(job: Job): Promise<SliceResult> {
    // A collection part-way through owns the packs it read; repack after it.
    if (inProgress(this.git, GC_JOB_ID)) return this.#later(job.cursor, this.policy.retryMs);
    const cursor = decodeJson<Cursor>(job.cursor);
    if (cursor?.v !== 1) return this.#plan(restartsOf(cursor));
    // Its state was being given up: whatever is left of it is not read.
    if (cursor.cleanupPending) {
      await this.#release(cursor, outputOf(cursor));
      return this.#restarted(cursor);
    }
    // Saved by a release that recorded no network (see `deleteRunScratch`): started again.
    if (cursor.phase === "write" && cursor.networkId === undefined)
      return this.#abandon(job, cursor, cursor.rewrite?.packId);
    // A plan the previous release saved may hold the own pack of a unit with a borrowed pack.
    if (
      cursor.phase === "write" &&
      (!this.#sourcesLive(cursor) || inUnitWithBorrowedPack(this.git, cursor.sources))
    )
      return this.#abandon(job, cursor, cursor.rewrite?.packId);
    if (cursor.phase === "write") {
      // Two failed attempts in a row from this checkpoint (thrown, or lost
      // with a reset, a completed upload): start the run again rather than
      // open it a third time, as a failed restart.
      if (job.attempts >= 2) return this.#restartAfterFailures(job, cursor);
      return this.#write(job, cursor);
    }
    return this.#swap(job, cursor);
  }

  #plan(restarts: number): SliceResult {
    const units = selectGeometricRepack(
      liveCapUnits(this.git),
      this.policy.geometricFactor,
      this.policy.maxRewriteObjects,
    );
    if (units.length === 0) return { done: true };
    const chosen = new Set(units.flatMap((u) => u.packIds));
    // Oldest first, so the new pack keeps history order.
    const sources = this.git.registry
      .liveOwn()
      .filter((p) => chosen.has(p.packId))
      .map((p) => p.packId);
    return this.#next({
      v: 1,
      phase: "write",
      runId: newRunId(this.git),
      networkId: this.git.networkId(),
      sources,
      ...(restarts > 0 ? { restarts } : {}),
    });
  }

  async #write(job: Job, cursor: Extract<Cursor, { phase: "write" }>): Promise<SliceResult> {
    let outcome: Awaited<ReturnType<typeof rewriteSlice>>;
    try {
      outcome = await rewriteSlice(
        {
          git: this.git,
          policy: this.policy,
          run: scratchRun(this.git, cursor),
          holder: REPACK_JOB_ID,
          counter: this.#counter,
          ...(this.blocks ? { blocks: this.blocks } : {}),
          deadline: this.git.context.now() + this.policy.sliceMs,
        },
        { kind: "compact", sources: cursor.sources },
        cursor.rewrite,
      );
    } catch (error) {
      if (error instanceof RewriteRefusedError) {
        await this.#release(cursor, cursor.rewrite?.packId);
        throw refusedRewriteFailure(error, "repack", this.log);
      }
      // A corrupt entry in a pack still live is damage, whatever else the run's view lost.
      const unchanged = () => damageStillInView(this.git, error, () => this.#sourcesLive(cursor));
      if (looksLikeDamage(error) && !unchanged())
        return this.#abandon(job, cursor, cursor.rewrite?.packId);
      const probe: DamageProbe = new Set();
      if (!(await damageFound(this.git, error, probe))) throw error;
      const stop = await stopOnDamage(
        this.git,
        this.log,
        { job: "repack", phase: "write", packs: cursor.sources, unchanged },
        error,
        probe,
        {
          job,
          pending: withCleanupPending(cursor),
          cleanup: () => this.#release(cursor, cursor.rewrite?.packId),
          restart: () => this.#restarted(cursor),
        },
      );
      if (stop instanceof FinalJobError) throw stop;
      return stop;
    }
    if (!outcome.done) return this.#next({ ...cursor, rewrite: outcome.state });
    return this.#next({
      v: 1,
      phase: "swap",
      runId: cursor.runId,
      ...(cursor.networkId === undefined ? {} : { networkId: cursor.networkId }),
      sources: cursor.sources,
      output: outcome.packId,
      objects: outcome.objectCount,
      bytes: outcome.bytes,
      waitingSince: this.git.context.now(),
      ...(cursor.restarts === undefined ? {} : { restarts: cursor.restarts }),
    });
  }

  async #swap(job: Job, cursor: Extract<Cursor, { phase: "swap" }>): Promise<SliceResult> {
    const { git, policy } = this;
    // A plan the previous release saved may hold the own pack of a unit with a borrowed pack.
    if (inUnitWithBorrowedPack(git, cursor.sources))
      return swapped(git, cursor.output)
        ? this.#finished(cursor)
        : this.#abandon(job, cursor, cursor.output);
    const lock = git.locks.tryAcquire(LOCK_REF_COMMIT, REPACK_JOB_ID, SWAP_LOCK_MS);
    if (!lock) return this.#later(encodeJson(cursor), BUSY_RETRY_MS);
    const waited = git.context.now() - cursor.waitingSince;
    let result: ReturnType<typeof swapPacks>;
    try {
      result = swapPacks(git, {
        remove: cursor.sources,
        live: [cursor.output],
        inheritAllReachable: true,
        respectLeases: waited < policy.leaseWaitMs,
        waitForIndexing: waited < policy.indexingWaitMs,
      });
    } finally {
      git.locks.release(lock);
    }
    if (!result.ok) {
      // Swapped already (the cursor saying so was lost): finish the run.
      if (result.reason === "packs-changed" && swapped(git, cursor.output))
        return this.#finished(cursor);
      if (result.reason === "packs-changed") return this.#abandon(job, cursor, cursor.output);
      return this.#later(encodeJson(cursor), policy.retryMs);
    }
    this.#count("packs_in", cursor.sources.length);
    this.#count("packs_out", 1);
    this.#count("objects", cursor.objects);
    this.#count(
      "bytes_in",
      cursor.sources.reduce((n, id) => n + (git.registry.get(id)?.bytes ?? 0), 0),
    );
    this.#count("bytes_out", cursor.bytes);
    return this.#finished(cursor);
  }

  async #finished(cursor: Extract<Cursor, { phase: "swap" }>): Promise<SliceResult> {
    const { git } = this;
    schedulePackRetire(git.jobs, git.context.now());
    git.leases.releaseHolder(REPACK_JOB_ID);
    await deleteRunScratch(git, cursor.runId, cursor.networkId);
    // Another roll-up may be due now that the progression changed.
    return { done: false, cursor: null, runAfterMs: 0, progress: true };
  }

  /**
   * Starts the run again from nothing after a changed plan: its count of
   * failed restarts kept. Its state is given up first, the cursor saying so
   * saved before: a cleanup that fails is retried from it, never the run.
   */
  async #abandon(job: Job, cursor: Cursor, output: PackId | undefined): Promise<SliceResult> {
    this.git.jobs.checkpoint(job, withCleanupPending(cursor));
    await this.#release(cursor, output);
    return this.#restarted(cursor);
  }

  #restarted(cursor: Cursor): SliceResult {
    this.#count("restarts", 1);
    const restarts = restartsOf(cursor);
    const next: RestartCursor | null = restarts > 0 ? { restarts } : null;
    return { done: false, cursor: next && encodeJson(next), runAfterMs: 0 };
  }

  /** Starts the run again from nothing after repeated failures: a failed attempt and a failed restart. */
  async #restartAfterFailures(
    job: Job,
    cursor: Extract<Cursor, { phase: "write" }>,
  ): Promise<SliceResult> {
    const failure = repeatedFailure(this.git, job);
    this.#count("restarts", 1);
    this.log.warn("repack restarted after repeated failures", {
      restarts: restartsOf(cursor),
      error: failure,
    });
    return restartAfterFailures("repack", restartsOf(cursor), failure, () =>
      this.#release(cursor, cursor.rewrite?.packId),
    );
  }

  #sourcesLive(cursor: Cursor): boolean {
    return cursor.sources.every((id) => this.git.registry.get(id)?.state === "live");
  }

  #release(cursor: Cursor, output: PackId | undefined): Promise<void> {
    return releaseRun(this.git, cursor, output);
  }

  #next(cursor: Cursor): SliceResult {
    return { done: false, cursor: encodeJson(cursor), runAfterMs: 0, progress: true };
  }

  #later(cursor: Uint8Array | null, ms: number): SliceResult {
    return { done: false, cursor, runAfterMs: ms };
  }

  #count(what: string, n: number): void {
    if (n > 0) this.git.context.metrics.count("git.maintenance", { job: "repack", what }, n);
  }
}

function releaseRun(
  git: RepoGitStorage,
  cursor: Cursor,
  output: PackId | undefined,
): Promise<void> {
  if (cursor.phase === "write") releaseOutputLease(git, cursor.rewrite);
  git.leases.releaseHolder(REPACK_JOB_ID);
  return attemptEach([
    async () => {
      if (cursor.phase === "write" && cursor.rewrite) await discardRewrite(git, cursor.rewrite);
      else if (output) await discardOutput(git, output);
    },
    () => deleteRunScratch(git, cursor.runId, cursor.networkId),
  ]);
}

function outputOf(cursor: Cursor): PackId | undefined {
  return cursor.phase === "write" ? cursor.rewrite?.packId : cursor.output;
}

/** Gives up what the run a saved cursor names holds: its output's lease, its output, its scratch objects. */
export async function discardRepackRun(git: RepoGitStorage, saved: Uint8Array): Promise<void> {
  const cursor = decodeJson<Cursor>(saved);
  if (cursor?.v !== 1) return;
  await releaseRun(git, cursor, outputOf(cursor));
}
