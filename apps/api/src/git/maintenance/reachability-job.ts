import {
  FinalJobError,
  type Job,
  type JobHandler,
  type RepoGitStorage,
  type SliceResult,
  swapPacks,
} from "@fyrden/adapters-cloudflare/git";
import type { Logger } from "@fyrden/adapters-cloudflare/obs";
import type { BlockCache, PackId } from "@fyrden/git-core";
import {
  type CleanupPending,
  type DamageProbe,
  damageFound,
  looksLikeDamage,
  stopOnDamage,
  withCleanupPending,
} from "./damage.js";
import { newRunId } from "./ids.js";
import { MarkSession, markName } from "./mark.js";
import type { MaintenancePolicy } from "./policy.js";
import { attemptCleanup, nextRestart, repeatedFailure, restartsOf } from "./restarts.js";
import { decodeJson, deleteRunScratch, encodeJson, scratchRun } from "./storage.js";

/*
 * Flags packs all-reachable (every object reachable from the current refs),
 * which is what lets a clone be served from the stored packs as they are
 *. It marks, from the ref tips, the own live packs not yet
 * flagged, walking only through those packs: what it marks is certainly
 * reachable, so a pack all of whose objects it marks is flagged. A pack a
 * push just added (whose objects hang off the new tips) is flagged this way
 * at the cost of its own size; after a non-fast-forward update, which
 * clears every flag, it is a full mark. The flags are written only if no
 * non-fast-forward update happened during the run.
 */

type Cursor = CleanupPending & {
  readonly v: 1;
  readonly runId: string;
  /** The network the run began in (see `deleteRunScratch`). */
  readonly networkId?: string;
  readonly nonff: number;
  readonly sources: readonly PackId[];
  readonly seq: number;
  /** Failed restarts before this run (see `restarts.ts`); absent: none. */
  readonly restarts?: number;
};

const MARK = "reach";

export function reachabilityHandler(
  git: RepoGitStorage,
  policy: () => MaintenancePolicy,
  log: Logger,
  blocks?: () => BlockCache,
): JobHandler {
  return {
    runSlice: async (job) => {
      const marking: { cursor?: Cursor } = {};
      try {
        return await reachabilitySlice(git, policy(), log, job, blocks?.(), marking);
      } catch (error) {
        const cursor = marking.cursor ?? decodeJson<Cursor>(job.cursor);
        // A source replaced under the run: the next slice starts it again from the new packs.
        const sourcesLive = () => {
          const live = new Set(git.registry.liveForFetch().map((p) => p.packId));
          return !cursor || cursor.sources.every((id) => live.has(id));
        };
        if (!sourcesLive()) {
          if (!looksLikeDamage(error) || !cursor) throw error;
          if (!git.jobs.checkpoint(job, withCleanupPending(cursor)))
            return { done: false, cursor: null };
          await deleteRunScratch(git, cursor.runId, cursor.networkId);
          return startOver(git, restartsOf(cursor));
        }
        const probe: DamageProbe = new Set();
        if (!(await damageFound(git, error, probe))) throw error;
        const stop = await stopOnDamage(
          git,
          log,
          {
            job: "reachability",
            phase: "mark",
            packs: cursor?.sources ?? [],
            unchanged: sourcesLive,
          },
          error,
          probe,
          {
            job,
            pending: cursor ? withCleanupPending(cursor) : null,
            cleanup: async () => {
              if (cursor) await deleteRunScratch(git, cursor.runId, cursor.networkId);
            },
            restart: () => startOver(git, restartsOf(cursor)),
          },
        );
        if (stop instanceof FinalJobError) throw stop;
        return stop;
      }
    },
  };
}

async function reachabilitySlice(
  git: RepoGitStorage,
  policy: MaintenancePolicy,
  log: Logger,
  job: Job,
  blocks: BlockCache | undefined,
  marking: { cursor?: Cursor },
): Promise<SliceResult> {
  const saved = decodeJson<Cursor>(job.cursor);
  const restarts = restartsOf(saved);
  const nonff = git.refStore.state().nonffVersion;
  const live = git.registry.liveForFetch().map((p) => p.packId);
  // Its scratch was being deleted: whatever is left of it is not read.
  if (saved?.cleanupPending) {
    await deleteRunScratch(git, saved.runId, saved.networkId);
    return startOver(git, restarts);
  }
  if (saved && planChanged(git, saved)) {
    // Flags cleared meanwhile, saved by a release that recorded no network (see
    // `deleteRunScratch`), or a source replaced: start over from the current refs and packs.
    // The cursor saying its scratch goes is saved first: a delete that fails is retried from it.
    if (!git.jobs.checkpoint(job, withCleanupPending(saved))) return { done: false, cursor: null };
    await deleteRunScratch(git, saved.runId, saved.networkId);
    return startOver(git, restarts);
  }
  if (saved && saved.seq > 0 && job.attempts >= 2) {
    // Two failed attempts in a row from this checkpoint (thrown, or lost
    // with a reset): start over rather than open it a third time, as a failed restart.
    const failure = repeatedFailure(git, job);
    log.warn("reachability check restarted after repeated failures", { restarts, error: failure });
    const left = await attemptCleanup(() => deleteRunScratch(git, saved.runId, saved.networkId));
    if (planChanged(git, saved)) {
      if (left) throw left.error;
      return startOver(git, restarts);
    }
    const next = newRun(
      git,
      git.refStore.state().nonffVersion,
      nextRestart("reachability check", restarts, failure, left),
    );
    return next ? { done: false, cursor: encodeJson(next), failure } : { done: true };
  }
  const cursor = saved ?? newRun(git, nonff, 0);
  if (!cursor) return { done: true };
  marking.cursor = cursor;
  const session = await openSession(git, policy, cursor, live, blocks);
  try {
    if (cursor.seq === 0) session.mark.push([...git.refStore.readRefsSync().refs.values()]);
    if (!(await session.run())) {
      const next = { ...cursor, seq: cursor.seq + 1 };
      await session.save(markName(MARK, next.seq));
      if (cursor.seq > 1) await session.dropCheckpoint(markName(MARK, cursor.seq - 1));
      return { done: false, cursor: encodeJson(next), runAfterMs: 0, progress: true };
    }
    const full = session.sources
      .filter((p, i) => session.bits[i]?.count() === p.idx.count)
      .map((p) => p.packId);
    if (full.length > 0) {
      swapPacks(git, {
        remove: [],
        live: [],
        allReachable: { packIds: full, nonffVersion: cursor.nonff },
        respectLeases: false,
        waitForIndexing: false,
      });
      git.context.metrics.count(
        "git.maintenance",
        { job: "reachability", what: "all_reachable" },
        full.length,
      );
    }
  } finally {
    session.release();
  }
  await deleteRunScratch(git, cursor.runId, cursor.networkId);
  return { done: true };
}

function planChanged(git: RepoGitStorage, saved: Cursor): boolean {
  const live = git.registry.liveForFetch().map((p) => p.packId);
  return (
    saved.nonff !== git.refStore.state().nonffVersion ||
    saved.networkId === undefined ||
    !saved.sources.every((id) => live.includes(id))
  );
}

function startOver(git: RepoGitStorage, restarts: number): SliceResult {
  if (restarts === 0) return { done: false, cursor: null, runAfterMs: 0 };
  const next = newRun(git, git.refStore.state().nonffVersion, restarts);
  return next ? { done: false, cursor: encodeJson(next), runAfterMs: 0 } : { done: true };
}

function newRun(git: RepoGitStorage, nonff: number, restarts: number): Cursor | undefined {
  const sources = git.context.storage.sql
    .exec<{ pack_id: string }>(
      `SELECT pack_id FROM packs WHERE state = 'live' AND origin = 'own' AND all_reachable = 0
       ORDER BY created_at DESC, pack_id DESC`,
    )
    .toArray()
    .map((r) => r.pack_id as PackId);
  if (sources.length === 0) return undefined;
  return {
    v: 1,
    runId: newRunId(git),
    networkId: git.networkId(),
    nonff,
    sources,
    seq: 0,
    ...(restarts > 0 ? { restarts } : {}),
  };
}

function openSession(
  git: RepoGitStorage,
  policy: MaintenancePolicy,
  cursor: Cursor,
  live: readonly PackId[],
  blocks: BlockCache | undefined,
): Promise<MarkSession> {
  return MarkSession.open(
    {
      git,
      policy,
      run: scratchRun(git, cursor),
      counter: { calls: 0 },
      ...(blocks ? { blocks } : {}),
      deadline: git.context.now() + policy.sliceMs,
    },
    cursor.sources,
    {
      outside: "stop",
      readerPacks: live,
      ...(cursor.seq > 0 ? { from: markName(MARK, cursor.seq) } : {}),
    },
  );
}

/** Deletes the scratch objects of the run a saved cursor names. */
export async function discardReachabilityRun(
  git: RepoGitStorage,
  saved: Uint8Array,
): Promise<void> {
  const cursor = decodeJson<Cursor>(saved);
  if (cursor) await deleteRunScratch(git, cursor.runId, cursor.networkId);
}
