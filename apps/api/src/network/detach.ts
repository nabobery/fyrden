import {
  DETACH_FREEZE_HOLDER,
  FinalJobError,
  isUlid,
  type Job,
  type JobHandler,
  LOCK_REF_COMMIT,
  type LockHandle,
  newUlid,
  type RepoGitStorage,
  type SliceResult,
  schedulePackRetire,
} from "@fyrden/adapters-cloudflare/git";
import type { Logger } from "@fyrden/adapters-cloudflare/obs";
import {
  BitSet,
  type BlockCache,
  MissingObjectError,
  type Oid,
  oidFromBytes,
  oidToHex,
  type PackId,
} from "@fyrden/git-core";
import { newRunId } from "../git/maintenance/ids.js";
import { decodeBitSets, encodeBitSets, MarkSession, markName } from "../git/maintenance/mark.js";
import type { MaintenancePolicy } from "../git/maintenance/policy.js";
import { reflogRoots } from "../git/maintenance/reflog-roots.js";
import {
  RewriteRefusedError,
  type RewriteState,
  rewriteSlice,
} from "../git/maintenance/rewrite.js";
import {
  type CallCounter,
  decodeJson,
  deleteRun,
  discardOutput,
  encodeJson,
  getScratch,
  LoadedPacks,
  putScratch,
  type ScratchRun,
} from "../git/maintenance/storage.js";
import { NETWORK_RECLAIM_JOB } from "./reclaim.js";

/*
 * Detach: a repository leaves its fork network by
 * rewriting its reachable closure into packs of its own under a new
 * network, never by copying shared packs (a shared pack holds other
 * members' objects, private ones included). As one resumable job:
 *
 * 1. Mark, from the refs and the reflog entries within the retention (which
 *    garbage collection and run registration rely on), every object
 *    reachable through the current view, one bit set per pack.
 * 2. Write the marked objects that only packs of the old network hold into
 *    a new pack under the new network (an object some pack of the new
 *    network already holds, written by a push since the detach began or by
 *    an earlier round, is not copied again).
 * 3. Verify, slice by slice within the slice budget, that the new
 *    network's packs hold the whole closure (a mark through them alone),
 *    noting which CI runs' commits and reflog ids it covered;
 *    then list, again slice by slice, the commit-graph rows of commits they
 *    do not hold (they leave with the old network) into scratch objects.
 * 4. Swap, under the commit lock (a write freeze: pushes wait, then are
 *    refused as busy): if the refs moved since the mark, or a pack of the
 *    mark was replaced, run another round (a catch-up: only objects not yet
 *    in the new network are written); after a few rounds the freeze is kept
 *    across the catch-up so it ends. Otherwise, in one transaction (which
 *    checks the lock and the refs again, and goes back to the verify for a
 *    run recorded since whose commit that did not cover): the outputs go
 *    live, every pack
 *    of the old network leaves the view (superseded; the retire job
 *    releases the network's claims or deletes unshared bytes after the
 *    retention), the commit graph keeps only commits the new packs hold,
 *    and the job's cursor moves to the next step, so a replay after any
 *    failure from here on never swaps again. The intent records the swap
 *    too: started again without its cursor, the detach only notifies.
 * 5. Clean up the run's scratch objects and leases, and tell the networks
 *    (the old one: detached; the new one: its root) and the directory,
 *    retried without a limit at a capped interval; every part of it is safe
 *    to repeat.
 *
 * Packs pushed while the job runs go to the new network already (the
 * repository's network id changed when the detach began).
 *
 * Once the repository accepted the start there is no undo, only forward:
 * before the swap, a detach that cannot go on is `blocked` (its job failed,
 * its intent unresolved): the write freeze is released, the cursor is kept
 * with the reason, and `resumeDetach` continues it. The write freeze lasts
 * until a deadline fixed when it begins; past it the lock is released, the
 * round goes on unfrozen after a back-off, and after a few such lapses the
 * detach blocks as too busy.
 */

export const DETACH_JOB_ID = "detach";

const MiB = 1024 * 1024;

/**
 * The largest repository a detach starts for: each round marks the whole
 * closure, and the swap drops commit-graph rows in one transaction. All
 * Proposed, the same on every plan; not measured.
 */
export interface DetachLimits {
  /** Bytes of the live packs it reads (own and borrowed). */
  readonly packBytes: number;
  /** Objects in those packs. */
  readonly objects: number;
  /** Commit-graph rows. */
  readonly commits: number;
}

export const DETACH_LIMITS: DetachLimits = Object.freeze({
  packBytes: 256 * MiB,
  objects: 250_000,
  commits: 50_000,
});

/**
 * Refusals: `detach_conflict` means the repository is detaching under
 * another operation; every other refusal is final for its operation (a
 * later delivery of it is refused too), so the network may undo it. A
 * failure that may pass is thrown, never refused.
 */
export type BeginDetachResult =
  | { readonly ok: true }
  | {
      readonly ok: false;
      readonly code?: "too_large" | "detach_conflict" | "detach_stale";
      readonly error: string;
    };

export type DetachRefusal = Extract<BeginDetachResult, { ok: false }>;

/** The network object's id for a detach start, sent with it so a retry is recognised. */
export interface DetachOperation {
  readonly id: string;
  /** The network the repository leaves: the start is refused when it is in another one. */
  readonly oldNetworkId: string;
  /**
   * Increases with each start the old network makes: a start at or below
   * one the repository already accepted or refused is refused
   * (`detach_stale`), so a request delivered after its operation was undone
   * starts nothing.
   */
  readonly seq: number;
}

interface DetachIntent {
  readonly operationId: string;
  readonly oldNetworkId: string;
  readonly newNetworkId: string;
  readonly begunAt: number;
  readonly resolvedAt: number | null;
  readonly resolved: boolean;
  readonly runId: string | null;
  readonly swappedAt: number | null;
}

function savedIntent(git: RepoGitStorage): DetachIntent | undefined {
  const row = git.context.storage.sql
    .exec<{
      operation_id: string;
      old_network_id: string;
      new_network_id: string;
      begun_at: number;
      resolved_at: number | null;
      run_id: string | null;
      swapped_at: number | null;
    }>(
      `SELECT operation_id, old_network_id, new_network_id, begun_at, resolved_at, run_id,
         swapped_at
       FROM detach_intent`,
    )
    .toArray()[0];
  return row
    ? {
        operationId: row.operation_id,
        oldNetworkId: row.old_network_id,
        newNetworkId: row.new_network_id,
        begunAt: row.begun_at,
        resolvedAt: row.resolved_at,
        resolved: row.resolved_at !== null,
        runId: row.run_id,
        swappedAt: row.swapped_at,
      }
    : undefined;
}

/**
 * Whether the repository accepted a detach not yet resolved: true from the
 * start until the old network and the directory were told of the swap,
 * whatever state its job is in.
 */
export function hasUnresolvedDetach(git: RepoGitStorage): boolean {
  const intent = savedIntent(git);
  return intent !== undefined && !intent.resolved;
}

/**
 * The answer to a start the repository already decided: ok for the saved
 * operation (resolved or not), a conflict while another is unresolved;
 * undefined for a new start. A start without an operation (from an older
 * network object) is the saved one when its target is.
 */
export function startedDetach(
  git: RepoGitStorage,
  newNetworkId: string,
  operation?: DetachOperation,
): BeginDetachResult | undefined {
  const intent = savedIntent(git);
  if (intent) {
    const same =
      intent.newNetworkId === newNetworkId &&
      (operation === undefined || intent.operationId === operation.id);
    if (same) return { ok: true };
    if (!intent.resolved)
      return {
        ok: false,
        code: "detach_conflict",
        error: "the repository is detaching under another operation",
      };
  }
  if (operation && operation.seq <= fenceOf(git, operation.oldNetworkId))
    return {
      ok: false,
      code: "detach_stale",
      error: "a later start of a detach was already answered",
    };
  return undefined;
}

function fenceOf(git: RepoGitStorage, networkId: string): number {
  return (
    git.context.storage.sql
      .exec<{ seq: number }>("SELECT seq FROM detach_fence WHERE network_id = ?", networkId)
      .toArray()[0]?.seq ?? Number.NEGATIVE_INFINITY
  );
}

function raiseFence(git: RepoGitStorage, operation: DetachOperation): void {
  git.context.storage.sql.exec(
    `INSERT INTO detach_fence (network_id, seq) VALUES (?, ?)
     ON CONFLICT (network_id) DO UPDATE SET seq = max(seq, excluded.seq)`,
    operation.oldNetworkId,
    operation.seq,
  );
}

/** Refuses `operation` for good (see `DetachOperation.seq`). */
export function refuseDetach(
  git: RepoGitStorage,
  refusal: DetachRefusal,
  operation?: DetachOperation,
): BeginDetachResult {
  if (operation) raiseFence(git, operation);
  return refusal;
}

/** The detach into `newNetworkId` is over: the repository no longer counts as detaching. */
function resolveDetach(git: RepoGitStorage, newNetworkId: string): void {
  git.context.storage.sql.exec(
    `UPDATE detach_intent SET resolved_at = ?
     WHERE new_network_id = ? AND resolved_at IS NULL`,
    git.context.now(),
    newNetworkId,
  );
}

/** Why the repository is too large to detach, or undefined. Reads at most `limits.commits + 1` commit rows. */
export function detachTooLarge(
  git: RepoGitStorage,
  limits: DetachLimits,
): DetachRefusal | undefined {
  const { sql } = git.context.storage;
  const packs = sql
    .exec<{ bytes: number | null; objects: number | null; uncounted: number | null }>(
      `SELECT sum(bytes) AS bytes, sum(object_count) AS objects,
         sum(object_count IS NULL) AS uncounted
       FROM packs WHERE state = 'live'`,
    )
    .one();
  const refuse = (error: string) => ({ ok: false as const, code: "too_large" as const, error });
  if ((packs.uncounted ?? 0) > 0)
    return refuse("a live pack has no object count, so the repository's size is not known");
  if ((packs.bytes ?? 0) > limits.packBytes)
    return refuse(`live pack bytes ${packs.bytes} are over the limit of ${limits.packBytes}`);
  if ((packs.objects ?? 0) > limits.objects)
    return refuse(`objects ${packs.objects} are over the limit of ${limits.objects}`);
  const overCommits =
    sql.exec("SELECT 1 AS one FROM commits LIMIT 1 OFFSET ?", limits.commits).toArray().length > 0;
  if (overCommits) return refuse(`commits are over the limit of ${limits.commits}`);
  return undefined;
}
/** Rounds before the swap keeps the write freeze across a catch-up. Proposed. */
const FREEZE_AFTER_ROUNDS = 3;
/**
 * How long a write freeze lasts in all, from when it begins: renewed at
 * each slice up to this deadline, never past it. Proposed.
 */
export const DETACH_FREEZE_MS = 2 * 60 * 1000;
/** How long a round goes on unfrozen after its freeze lapsed, for pushes to land. Proposed. */
export const DETACH_FREEZE_BACKOFF_MS = 60 * 1000;
/** Freezes that may lapse before the detach blocks as `too_busy`. Proposed. */
export const DETACH_FREEZE_LAPSES = 3;
const SWAP_LOCK_MS = 30_000;
const BUSY_RETRY_MS = 5_000;
/** How soon a block that failed on the job's last attempt is tried again. Proposed. */
const BLOCK_RETRY_MS = 10_000;
/** Failed attempts in a row from one saved state before its round starts again. Proposed. */
const RESTART_AFTER_FAILURES = 2;
/** Rounds started again after failures, per detach, before failures run out its attempts. Proposed. */
const MAX_FAILED_RESTARTS = 2;
/** After the swap, how soon a failed notification is tried again: doubling per failure, capped. Proposed. */
const NOTIFY_RETRY_MS = 10_000;
const NOTIFY_RETRY_MAX_MS = 15 * 60 * 1000;
/** Proposed. */
const RECLAIM_WAIT_MS = 30_000;

/**
 * Why a detach stopped before its swap, waiting for `resumeDetach`:
 * - `unreadable_cursor`: this version cannot read the job's cursor (none,
 *   one another version wrote, or one whose run id is not a ULID).
 * - `missing_object`: the closure names an object no pack it reads holds.
 * - `too_large`: a round would rewrite more than garbage collection may
 *   (objects, source packs, their bytes, or a slice's R2 calls).
 * - `retries_exhausted`: a step kept failing (an outage, say).
 * - `too_busy`: its write freeze lapsed `DETACH_FREEZE_LAPSES` times.
 * - `stopped`: its job ended without saying why (stopped by the
 *   repository's deletion, or by an older version).
 */
export type DetachBlockReason =
  | "unreadable_cursor"
  | "missing_object"
  | "too_large"
  | "retries_exhausted"
  | "too_busy"
  | "stopped";

export interface DetachBlock {
  readonly reason: DetachBlockReason;
  readonly at: number;
  readonly phase: DetachCursor["phase"];
  readonly error?: string | undefined;
}

interface Source {
  readonly id: PackId;
  readonly count: number;
  /** Stored under the network being left. */
  readonly old: boolean;
}

export interface DetachCursor {
  readonly v: 1;
  readonly runId: string;
  readonly phase: "mark" | "write" | "verify" | "prune" | "swap" | "notify";
  readonly oldNetworkId: string;
  readonly newNetworkId: string;
  readonly round: number;
  readonly version: number;
  readonly sources: readonly Source[];
  readonly seq: number;
  /** Finished outputs of earlier rounds and this one (new network, waiting for the swap). */
  readonly outputs: readonly PackId[];
  readonly rewrite?: RewriteState | undefined;
  /** The write freeze kept across slices in the last rounds. */
  readonly freeze?: LockHandle | undefined;
  /** Verify: the checkpoint the closure mark continues from (0: not started). */
  readonly check?: number | undefined;
  /** Prune: the last commit-graph row scanned (hex), and the scratch objects listing rows to drop. */
  readonly after?: string | undefined;
  readonly drops?: number | undefined;
  /**
   * The last round whose mark read the CI runs' commits and the reflog's
   * entries as roots. Another than `round` (a round another version began,
   * copying this cursor or not) is started again before its swap.
   */
  readonly rootsRound?: number | undefined;
  /** Verify: how many held roots it covers, listed in a scratch object (none: not written). */
  readonly held?: number | undefined;
  /** When the write freeze (`freeze`) ends for good, fixed when it begins. */
  readonly freezeUntil?: number | undefined;
  readonly freezeLapses?: number | undefined;
  /** The lease that keeps `outputs` from being reclaimed, and when it expires. */
  readonly outputsLease?: string | undefined;
  readonly outputsLeaseUntil?: number | undefined;
  /** How many outputs (the first ones) `outputsLease` covers. */
  readonly outputsLeased?: number | undefined;
  readonly restarts?: number | undefined;
  readonly notifyFailures?: number | undefined;
  /** Set while the detach is blocked (its job failed). */
  readonly blocked?: DetachBlock | undefined;
}

export type DetachNotifyStep = "register_root" | "complete_detach" | "directory";

export interface DetachHooks {
  /** At the start of each slice, with its cursor. For tests. */
  readonly onSlice?: (cursor: DetachCursor) => Promise<void> | void;
  /** Right after the swap transaction committed; throwing fails the slice. For tests. */
  readonly afterSwap?: () => Promise<void> | void;
  /** Before and after each call of the notification; throwing fails it there. For tests. */
  readonly onNotify?: (step: DetachNotifyStep, when: "before" | "after") => Promise<void> | void;
}

export interface DetachWiring {
  readonly policy: () => MaintenancePolicy;
  readonly log: Logger;
  readonly blocks?: () => BlockCache;
  readonly hooks?: () => DetachHooks;
  /** What the fork keeps besides what its refs and reflog reach (published releases' tags and commits). */
  readonly roots: () => readonly Oid[];
  /**
   * Further roots kept only if a pack it reads holds them (its CI runs'
   * commits, some of which may be gone): one missing is skipped.
   */
  readonly heldRoots?: () => readonly Oid[];
  /** After the swap: tell both networks and the directory. Throws to be retried. */
  readonly notify: (oldNetworkId: string, newNetworkId: string) => Promise<void>;
}

const MARK = "dmark";
const BITS = "dbits";
const KEEP = "dkeep";
const VERIFY = "dverify";
const DROP = "ddrop";
const HELD = markName("dheld", 1);
const PRUNE_PAGE = 1_000;
const OID_BYTES = 20;

/**
 * Starts a detach into `newNetworkId`, saved as `operation` (a new id when
 * absent); new packs go there from now on. Answers ok again for the saved
 * operation without starting anything.
 */
export function beginDetach(
  git: RepoGitStorage,
  newNetworkId: string,
  operation?: DetachOperation,
): BeginDetachResult {
  const decided = startedDetach(git, newNetworkId, operation);
  if (decided) return decided;
  const job = git.jobs.get(DETACH_JOB_ID);
  if (job && (job.state === "queued" || job.state === "running"))
    return { ok: false, code: "detach_conflict", error: "a detach is already running" };
  const oldNetworkId = git.networkId();
  if (operation && operation.oldNetworkId !== oldNetworkId)
    return refuseDetach(
      git,
      { ok: false, error: "the repository is not in the network it would leave" },
      operation,
    );
  if (oldNetworkId === newNetworkId)
    return refuseDetach(git, { ok: false, error: "already in that network" }, operation);
  const runId = newRunId(git);
  const cursor: DetachCursor = {
    v: 1,
    runId,
    phase: "mark",
    oldNetworkId,
    newNetworkId,
    round: 0,
    version: -1,
    sources: [],
    seq: 0,
    outputs: [],
  };
  git.context.storage.transactionSync(() => {
    git.initialize(newNetworkId);
    git.jobs.ensure("detach", DETACH_JOB_ID, { cursor: encodeJson(cursor) });
    git.context.storage.sql.exec(
      `INSERT OR REPLACE INTO detach_intent
         (id, operation_id, old_network_id, new_network_id, begun_at, resolved_at, run_id)
       VALUES (1, ?, ?, ?, ?, NULL, ?)`,
      operation?.id ?? newUlid(),
      oldNetworkId,
      newNetworkId,
      git.context.now(),
      runId,
    );
    if (operation) raiseFence(git, operation);
  });
  return { ok: true };
}

const PHASES: readonly DetachCursor["phase"][] = [
  "mark",
  "write",
  "verify",
  "prune",
  "swap",
  "notify",
];

function readCursor(bytes: Uint8Array | null | undefined): DetachCursor | undefined {
  const cursor = decodeJson<Partial<DetachCursor> | null>(bytes ?? null);
  if (typeof cursor !== "object" || cursor === null) return undefined;
  const readable =
    cursor.v === 1 &&
    cursor.phase !== undefined &&
    PHASES.includes(cursor.phase) &&
    typeof cursor.runId === "string" &&
    isUlid(cursor.runId) &&
    typeof cursor.oldNetworkId === "string" &&
    typeof cursor.newNetworkId === "string" &&
    Number.isInteger(cursor.round) &&
    Number.isInteger(cursor.version) &&
    Number.isInteger(cursor.seq) &&
    Array.isArray(cursor.sources) &&
    Array.isArray(cursor.outputs);
  return readable ? (cursor as DetachCursor) : undefined;
}

class DetachTooLargeError extends Error {
  override readonly name = "DetachTooLargeError";
}

/** A round begun with no source packs while its roots name objects: blocks with that round's cursor. */
class RootsUnheldError extends Error {
  override readonly name = "RootsUnheldError";
  constructor(
    readonly cursor: DetachCursor,
    readonly missing: MissingObjectError,
  ) {
    super(missing.message);
  }
}

const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));

const blockedError = (reason: DetachBlockReason, error?: string) =>
  `detach blocked (${reason})${error ? `: ${error}` : ""}`;

export function detachHandler(git: RepoGitStorage, wiring: DetachWiring): JobHandler {
  return {
    runSlice: async (job) => {
      const intent = savedIntent(git);
      if (intent?.resolved) return { done: true };
      const cursor = readCursor(job.cursor);
      if (!cursor) {
        wiring.log.error("a detach cursor this version cannot read; the detach is blocked", {
          cursorBytes: job.cursor?.length ?? 0,
        });
        try {
          releaseFreezeUnderClaim(git, job);
        } catch (error) {
          if (!job.lastAttempt || !git.jobs.isClaimed(job)) throw error;
          return retryBlockLater(git, wiring, error);
        }
        git.context.metrics.count(
          "git.maintenance",
          { job: "detach", what: "blocked_unreadable_cursor" },
          1,
        );
        throw new FinalJobError(blockedError("unreadable_cursor"));
      }
      if (cursor.blocked) throw new FinalJobError(blockedError(cursor.blocked.reason));
      backfillRunId(git, intent, cursor);
      const slice = new DetachSlice(git, wiring, wiring.blocks?.());
      try {
        await wiring.hooks?.().onSlice?.(cursor);
        return await slice.run(job, cursor);
      } catch (error) {
        return slice.failed(job, cursor, error);
      }
    },
    // Slices lost with their lease (the object reset) `maxAttempts` times in a row: before the
    // swap the detach blocks; after it the job is queued afresh, as its notification never fails.
    exhausted: async (job) => {
      const intent = savedIntent(git);
      if (intent?.resolved) return;
      const cursor = readCursor(git.jobs.get(DETACH_JOB_ID)?.cursor);
      if (!cursor) {
        releaseFreezeUnderClaim(git, job);
        return;
      }
      backfillRunId(git, intent, cursor);
      if (cursor.phase === "notify") {
        git.jobs.restart("detach", DETACH_JOB_ID, { cursor: encodeJson(cursor) });
        return;
      }
      blockCursor(git, wiring, job, cursor, "retries_exhausted", "slices lost with their lease");
    },
  };
}

function releaseFreezeUnderClaim(git: RepoGitStorage, job: Job): void {
  git.context.storage.transactionSync(() => {
    if (git.jobs.isClaimed(job)) git.locks.releaseHolder(LOCK_REF_COMMIT, DETACH_FREEZE_HOLDER);
  });
}

function retryBlockLater(git: RepoGitStorage, wiring: DetachWiring, error: unknown): SliceResult {
  git.context.metrics.count("git.maintenance", { job: "detach", what: "block_retried" }, 1);
  wiring.log.warn("blocking the detach failed on its last attempt; trying again", {
    error: errorText(error),
  });
  return {
    done: false,
    cursor: git.jobs.get(DETACH_JOB_ID)?.cursor ?? null,
    runAfterMs: BLOCK_RETRY_MS,
  };
}

/**
 * Saves `cursor` as blocked and releases the detach's commit lock, its
 * freeze or a lock a swap took since, in one transaction under the job's
 * claim (a slice that lost its claim releases nothing its successor may
 * hold). Throws, saving nothing, when the claim is lost or the release
 * fails.
 */
function blockCursor(
  git: RepoGitStorage,
  wiring: DetachWiring,
  job: Job,
  cursor: DetachCursor,
  reason: DetachBlockReason,
  message: string | undefined,
): void {
  const blocked: DetachCursor = {
    ...cursor,
    freeze: undefined,
    freezeUntil: undefined,
    blocked: { reason, at: git.context.now(), phase: cursor.phase, error: message },
  };
  const saved = git.context.storage.transactionSync(() => {
    if (!git.jobs.checkpoint(job, encodeJson(blocked))) return false;
    git.locks.releaseHolder(LOCK_REF_COMMIT, DETACH_FREEZE_HOLDER);
    return true;
  });
  if (!saved) throw new Error("the detach job was taken over while it blocked");
  git.context.metrics.count("git.maintenance", { job: "detach", what: `blocked_${reason}` }, 1);
  wiring.log.warn("detach blocked", {
    reason,
    phase: cursor.phase,
    round: cursor.round,
    error: message,
  });
}

export interface DetachStatus {
  /** `blocked`: the job stopped before the detach resolved; `resumeDetach` continues it. */
  readonly state: "detaching" | "blocked" | "detached";
  readonly operationId: string | null;
  readonly oldNetworkId: string | null;
  readonly newNetworkId: string | null;
  readonly begunAt: number | null;
  readonly resolvedAt: number | null;
  readonly swappedAt: number | null;
  readonly job: {
    readonly state: string;
    readonly attempts: number;
    readonly lastError: string | null;
  } | null;
  readonly phase: DetachCursor["phase"] | null;
  readonly round: number | null;
  readonly outputs: number | null;
  readonly freezeUntil: number | null;
  readonly freezeLapses: number;
  readonly notifyFailures: number;
  readonly blocked: {
    readonly reason: DetachBlockReason;
    readonly at: number | null;
    readonly phase: DetachCursor["phase"] | null;
    readonly error: string | null;
  } | null;
  /** The job's cursor as stored, also when this version cannot read it. */
  readonly cursor: Uint8Array | null;
}

/** Where the repository's detach stands; undefined when it never began one. */
export function detachStatus(git: RepoGitStorage): DetachStatus | undefined {
  const intent = savedIntent(git);
  const job = git.jobs.get(DETACH_JOB_ID);
  if (!intent && !job) return undefined;
  const cursor = readCursor(job?.cursor);
  const active = job?.state === "queued" || job?.state === "running";
  const resolved = intent ? intent.resolved : job?.state === "done";
  const state = resolved ? "detached" : active ? "detaching" : "blocked";
  const reason: DetachBlockReason =
    !job || job.state === "done"
      ? "stopped"
      : !cursor
        ? "unreadable_cursor"
        : (cursor.blocked?.reason ?? "stopped");
  return {
    state,
    operationId: intent?.operationId ?? null,
    oldNetworkId: intent?.oldNetworkId ?? cursor?.oldNetworkId ?? null,
    newNetworkId: intent?.newNetworkId ?? cursor?.newNetworkId ?? null,
    begunAt: intent?.begunAt ?? null,
    resolvedAt: intent?.resolvedAt ?? null,
    swappedAt: intent?.swappedAt ?? null,
    job: job ? { state: job.state, attempts: job.attempts, lastError: job.lastError } : null,
    phase: cursor?.phase ?? null,
    round: cursor?.round ?? null,
    outputs: cursor?.outputs.length ?? null,
    freezeUntil: cursor?.freezeUntil ?? null,
    freezeLapses: cursor?.freezeLapses ?? 0,
    notifyFailures: cursor?.notifyFailures ?? 0,
    blocked:
      state === "blocked"
        ? {
            reason,
            at: cursor?.blocked?.at ?? null,
            phase: cursor?.blocked?.phase ?? cursor?.phase ?? null,
            error: cursor?.blocked?.error ?? job?.lastError ?? null,
          }
        : null,
    cursor: job?.cursor ?? null,
  };
}

export type ResumeDetachResult =
  | { readonly ok: true; readonly fromStart: boolean }
  | {
      readonly ok: false;
      readonly code: "not_blocked" | "unreadable_cursor";
      readonly error: string;
    };

/**
 * Continues a blocked detach from its saved cursor, what blocked it
 * cleared: a round blocked as `missing_object` or `too_large` is begun
 * again, and a `too_busy` one gets its freeze lapses back. A cursor this
 * version cannot read is kept unless `fromStart`: then the detach starts
 * again from its intent (its networks and its run), and a missing cursor
 * does too. Before the swap that begins its rounds again (`fromStart` in
 * the result); once the intent recorded the swap, it only sends the
 * notification. A cursor this version reads past the swap is continued.
 */
export function resumeDetach(
  git: RepoGitStorage,
  options: { readonly fromStart?: boolean } = {},
): ResumeDetachResult {
  const status = detachStatus(git);
  if (status?.state !== "blocked")
    return { ok: false, code: "not_blocked", error: "the repository has no blocked detach" };
  const stored = git.jobs.get(DETACH_JOB_ID)?.cursor ?? null;
  const saved = readCursor(stored);
  const intent = savedIntent(git);
  const swapped = intent !== undefined && intent.swappedAt !== null;
  let cursor: DetachCursor;
  const fromStart = !saved || (options.fromStart === true && saved.phase !== "notify");
  if (!fromStart) cursor = resumed(saved);
  else {
    if (stored !== null && !saved && !options.fromStart)
      return {
        ok: false,
        code: "unreadable_cursor",
        error: "the detach cursor is of another version: upgrade, or resume from the start",
      };
    const { oldNetworkId, newNetworkId } = status;
    if (!oldNetworkId || newNetworkId !== git.networkId())
      return {
        ok: false,
        code: "unreadable_cursor",
        error: "the detach's networks are not known: it cannot start again",
      };
    cursor = {
      v: 1,
      runId: intent?.runId ?? saved?.runId ?? storedRunId(stored) ?? newRunId(git),
      phase: swapped ? "notify" : "mark",
      oldNetworkId,
      newNetworkId,
      round: saved?.round ?? 0,
      version: -1,
      sources: [],
      seq: 0,
      outputs: [],
    };
  }
  git.context.storage.transactionSync(() => {
    git.jobs.restart("detach", DETACH_JOB_ID, { cursor: encodeJson(cursor) });
    recordRunId(git, cursor.runId);
  });
  git.context.metrics.count("git.maintenance", { job: "detach", what: "resumed" }, 1);
  return { ok: true, fromStart: fromStart && !swapped };
}

function backfillRunId(
  git: RepoGitStorage,
  intent: DetachIntent | undefined,
  cursor: DetachCursor,
): void {
  if (intent && intent.runId === null) recordRunId(git, cursor.runId);
}

function recordRunId(git: RepoGitStorage, runId: string): void {
  git.context.storage.sql.exec("UPDATE detach_intent SET run_id = ? WHERE run_id IS NULL", runId);
}

function storedRunId(bytes: Uint8Array | null): string | undefined {
  const runId = decodeJson<{ runId?: unknown } | null>(bytes)?.runId;
  return typeof runId === "string" && isUlid(runId) ? runId : undefined;
}

function resumed(cursor: DetachCursor): DetachCursor {
  const next: DetachCursor = { ...cursor, blocked: undefined, notifyFailures: undefined };
  switch (cursor.blocked?.reason) {
    case "missing_object":
    case "too_large":
      return { ...next, rootsRound: undefined };
    case "too_busy":
      return { ...next, freezeLapses: undefined };
    default:
      return next;
  }
}

/**
 * In the transaction taking a restore generation: a detach not yet
 * resolved (blocked or not) is queued again with its round begun again and
 * its outputs dropped (their bytes, and its scratch objects, may be gone or
 * of a later state than the restored cursor); its slices wait for
 * `network_reclaim`. After the swap, its notification is sent again. A
 * cursor this version cannot read is left as it is.
 */
export function restartDetachAfterRestore(git: RepoGitStorage): void {
  if (savedIntent(git)?.resolved) return;
  const job = git.jobs.get(DETACH_JOB_ID);
  const cursor = job?.state === "done" ? undefined : readCursor(job?.cursor);
  if (!cursor) return;
  if (cursor.freeze) git.locks.release(cursor.freeze);
  if (cursor.phase !== "notify") {
    git.leases.releaseHolder(DETACH_JOB_ID);
    schedulePackRetire(git.jobs, git.context.now());
  }
  const restored: DetachCursor =
    cursor.phase === "notify"
      ? { ...cursor, notifyFailures: undefined }
      : {
          ...cursor,
          blocked: undefined,
          rootsRound: undefined,
          outputs: [],
          freeze: undefined,
          freezeUntil: undefined,
          freezeLapses: undefined,
          outputsLease: undefined,
          outputsLeaseUntil: undefined,
          outputsLeased: undefined,
          restarts: undefined,
        };
  git.jobs.restart("detach", DETACH_JOB_ID, { cursor: encodeJson(restored) });
}

class DetachSlice {
  readonly counter: CallCounter = { calls: 0 };
  readonly policy: MaintenancePolicy;
  readonly deadline: number;

  constructor(
    readonly git: RepoGitStorage,
    readonly wiring: DetachWiring,
    readonly blocks: BlockCache | undefined,
  ) {
    this.policy = wiring.policy();
    this.deadline = git.context.now() + this.policy.sliceMs;
  }

  /** A detach's scratch is under the repository's network (the new one: no other detach begins meanwhile). */
  #run(runId: string): ScratchRun {
    return { runId, networkId: this.git.networkId() };
  }

  #context(runId: string) {
    return {
      git: this.git,
      policy: this.policy,
      run: this.#run(runId),
      counter: this.counter,
      ...(this.blocks ? { blocks: this.blocks } : {}),
      deadline: this.deadline,
    };
  }

  async run(job: Job, start: DetachCursor): Promise<SliceResult> {
    if (this.#reclaiming()) return this.#wait(start, RECLAIM_WAIT_MS);
    if (start.phase === "notify") return this.#notify(start);
    const frozen = this.#holdFreeze(job, start);
    if (!("v" in frozen)) return frozen;
    const held = this.#holdOutputs(frozen);
    if ("gone" in held) {
      this.wiring.log.warn("detach outputs were reclaimed; their round is begun again", {
        round: held.gone.round,
        kept: held.gone.outputs.length,
      });
      return this.#restartRound(held.gone);
    }
    const cursor = held.cursor;
    const restarts = cursor.restarts ?? 0;
    // Not progress: the failures go on counting, so a round that keeps failing still blocks.
    if (job.attempts >= RESTART_AFTER_FAILURES * (restarts + 1) && restarts < MAX_FAILED_RESTARTS) {
      this.wiring.log.warn("detach round begun again after repeated failures", {
        phase: cursor.phase,
        attempts: job.attempts,
      });
      return this.#restartRound({ ...cursor, restarts: restarts + 1 });
    }
    // A round begun without the runs' commits or the reflog as roots could drop one: begun again.
    if (cursor.version >= 0 && cursor.rootsRound !== cursor.round)
      return this.#restartRound(cursor);
    switch (cursor.phase) {
      case "mark":
        return cursor.version < 0 ? this.#newRound(cursor) : this.#mark(cursor);
      case "write":
        return this.#write(cursor);
      case "verify":
        return this.#verify(cursor);
      case "prune":
        return this.#prune(cursor);
      case "swap":
        return this.#swap(job, cursor);
      case "notify":
        return this.#notify(cursor);
    }
  }

  async failed(job: Job, start: DetachCursor, error: unknown): Promise<SliceResult> {
    if (error instanceof FinalJobError) throw error;
    const saved = readCursor(this.git.jobs.get(DETACH_JOB_ID)?.cursor) ?? start;
    if (saved.phase === "notify") return this.#notifyFailed(saved, error);
    if (error instanceof RootsUnheldError)
      return this.#block(job, error.cursor, "missing_object", error.missing);
    if (error instanceof MissingObjectError) {
      if (!this.#readable(saved)) return this.#restartRound(saved);
      return this.#block(job, saved, "missing_object", error);
    }
    if (error instanceof DetachTooLargeError) return this.#block(job, saved, "too_large", error);
    if (error instanceof RewriteRefusedError)
      return this.#block(job, { ...saved, rewrite: undefined }, "too_large", error);
    if (job.lastAttempt) return this.#block(job, saved, "retries_exhausted", error);
    throw error;
  }

  #block(job: Job, cursor: DetachCursor, reason: DetachBlockReason, error?: unknown): SliceResult {
    const message = error === undefined ? undefined : errorText(error);
    try {
      blockCursor(this.git, this.wiring, job, cursor, reason, message);
    } catch (failure) {
      if (!job.lastAttempt || !this.git.jobs.isClaimed(job)) throw failure;
      return retryBlockLater(this.git, this.wiring, failure);
    }
    throw new FinalJobError(blockedError(reason, message));
  }

  async #notify(cursor: DetachCursor): Promise<SliceResult> {
    // Every step is idempotent: a slice replayed after a reset repeats it.
    try {
      this.git.leases.releaseHolder(DETACH_JOB_ID);
      await deleteRun(this.git, cursor.runId);
      schedulePackRetire(this.git.jobs, this.git.context.now());
      await this.wiring.notify(cursor.oldNetworkId, cursor.newNetworkId);
    } catch (error) {
      return this.#notifyFailed(cursor, error);
    }
    resolveDetach(this.git, cursor.newNetworkId);
    this.wiring.log.info("repository detached", {
      oldNetworkId: cursor.oldNetworkId,
      newNetworkId: cursor.newNetworkId,
      rounds: cursor.round,
    });
    return { done: true };
  }

  #notifyFailed(cursor: DetachCursor, error: unknown): SliceResult {
    const failures = (cursor.notifyFailures ?? 0) + 1;
    this.git.context.metrics.count("git.maintenance", { job: "detach", what: "notify_failed" }, 1);
    this.wiring.log.warn("telling the networks of a detach failed; trying again", {
      failures,
      error: errorText(error),
    });
    return {
      done: false,
      cursor: encodeJson({ ...cursor, notifyFailures: failures }),
      runAfterMs: Math.min(NOTIFY_RETRY_MAX_MS, NOTIFY_RETRY_MS * 2 ** Math.min(failures - 1, 20)),
    };
  }

  #holdFreeze(job: Job, cursor: DetachCursor): DetachCursor | SliceResult {
    if (!cursor.freeze && cursor.freezeUntil === undefined) return cursor;
    const { git } = this;
    const now = git.context.now();
    // A freeze an older version began, without a deadline, gets one from now.
    if (cursor.freezeUntil === undefined) {
      const until = now + DETACH_FREEZE_MS;
      // Saved with the renewal, so a slice that fails after it cannot set a later deadline.
      return git.context.storage.transactionSync(() => {
        const freeze = cursor.freeze ? git.locks.renew(cursor.freeze, until - now) : undefined;
        const held: DetachCursor = { ...cursor, freeze, freezeUntil: until };
        if (!git.jobs.checkpoint(job, encodeJson(held)))
          throw new Error("the detach job was taken over while its freeze got a deadline");
        return held;
      });
    }
    const until = cursor.freezeUntil;
    if (now < until) {
      const freeze = cursor.freeze ? git.locks.renew(cursor.freeze, until - now) : undefined;
      return { ...cursor, freeze, freezeUntil: until };
    }
    if (cursor.freeze) git.locks.release(cursor.freeze);
    const lapses = (cursor.freezeLapses ?? 0) + 1;
    const lapsed: DetachCursor = {
      ...cursor,
      freeze: undefined,
      freezeUntil: undefined,
      freezeLapses: lapses,
    };
    git.context.metrics.count("git.maintenance", { job: "detach", what: "freeze_lapsed" }, 1);
    this.wiring.log.warn("detach write freeze reached its deadline; released", {
      lapses,
      round: cursor.round,
    });
    if (lapses >= DETACH_FREEZE_LAPSES) return this.#block(job, lapsed, "too_busy");
    return this.#wait(lapsed, DETACH_FREEZE_BACKOFF_MS);
  }

  #reclaiming(): boolean {
    const state = this.git.jobs.get(NETWORK_RECLAIM_JOB)?.state;
    return state === "queued" || state === "running";
  }

  #holdOutputs(cursor: DetachCursor): { cursor: DetachCursor } | { gone: DetachCursor } {
    const { git, policy } = this;
    const kept = cursor.outputs.filter((id) => git.registry.get(id)?.state === "indexing");
    const writing = cursor.rewrite && git.registry.get(cursor.rewrite.packId)?.state;
    if (
      kept.length < cursor.outputs.length ||
      (writing !== undefined && writing !== "pending" && writing !== "indexing")
    )
      return {
        gone: {
          ...cursor,
          outputs: kept,
          outputsLease: undefined,
          outputsLeaseUntil: undefined,
          outputsLeased: undefined,
        },
      };
    if (kept.length === 0) return { cursor };
    const now = git.context.now();
    const same = cursor.outputsLease !== undefined && cursor.outputsLeased === kept.length;
    if (same && (cursor.outputsLeaseUntil ?? 0) - now > policy.outputLeaseMs / 2) return { cursor };
    let lease = cursor.outputsLease;
    let until = same && lease ? git.leases.renew(lease, policy.outputLeaseMs) : undefined;
    if (until === undefined) {
      if (lease) git.leases.release(lease);
      const grant = git.leases.grant("maintenance", kept, DETACH_JOB_ID, policy.outputLeaseMs);
      if (!grant.ok)
        return {
          gone: {
            ...cursor,
            outputs: kept.filter((id) => id !== grant.packId),
            outputsLease: undefined,
            outputsLeaseUntil: undefined,
            outputsLeased: undefined,
          },
        };
      lease = grant.leaseId;
      until = grant.expiresAt;
    }
    return {
      cursor: {
        ...cursor,
        outputsLease: lease,
        outputsLeaseUntil: until,
        outputsLeased: kept.length,
      },
    };
  }

  #wait(cursor: DetachCursor, ms: number): SliceResult {
    return { done: false, cursor: encodeJson(cursor), runAfterMs: ms };
  }

  /**
   * A round's snapshot: the refs' version and every live pack, then the mark
   * from the refs and the reflog, read with them. A later reflog entry comes
   * with a newer version of the refs, so the swap starts another round.
   */
  #newRound(cursor: DetachCursor): Promise<SliceResult> {
    const { git } = this;
    const sources = git.context.storage.sql
      .exec<{ pack_id: string; network_id: string; object_count: number | null }>(
        `SELECT pack_id, network_id, object_count FROM packs
         WHERE state = 'live' AND bytes IS NOT NULL ORDER BY created_at DESC, pack_id DESC`,
      )
      .toArray()
      .map((r) => ({
        id: r.pack_id as PackId,
        count: r.object_count ?? -1,
        old: r.network_id !== cursor.newNetworkId,
      }));
    const refs = git.refStore.readRefsSync();
    const next: DetachCursor = {
      ...cursor,
      round: cursor.round + 1,
      version: refs.version,
      sources,
      seq: 0,
      rewrite: undefined,
      check: undefined,
      after: undefined,
      drops: undefined,
      held: undefined,
      rootsRound: cursor.round + 1,
    };
    return this.#mark(next, [...refs.refs.values(), ...this.wiring.roots()], this.#heldRoots());
  }

  /** Roots kept only if a source holds them: the runs' commits and the reflog's ids. */
  #heldRoots(): Oid[] {
    return [
      ...(this.wiring.heldRoots?.() ?? []),
      ...reflogRoots(this.git, this.policy.reflogRetentionMs),
    ];
  }

  async #heldInSources(cursor: DetachCursor): Promise<Oid[]> {
    const held = this.#heldRoots();
    if (held.length === 0) return [];
    const loaded = await LoadedPacks.load(
      this.git,
      cursor.sources.map((s) => s.id),
      this.counter,
    );
    try {
      return held.filter((oid) => loaded.packs.some((pack) => pack.idx.find(oid) >= 0));
    } finally {
      loaded.release();
    }
  }

  #readable(cursor: DetachCursor): boolean {
    return cursor.sources.every((s) => this.git.registry.get(s.id)?.state === "live");
  }

  async #mark(
    cursor: DetachCursor,
    roots?: readonly Oid[],
    held: readonly Oid[] = [],
  ): Promise<SliceResult> {
    const { git } = this;
    if (!this.#readable(cursor)) return this.#restartRound(cursor);
    if (cursor.sources.length === 0) {
      if (roots && roots.length > 0)
        throw new RootsUnheldError(cursor, new MissingObjectError(roots));
      return this.#next({ ...cursor, phase: "verify" });
    }
    const session = await MarkSession.open(
      this.#context(cursor.runId),
      cursor.sources.map((s) => s.id),
      { outside: "error", ...(cursor.seq > 0 ? { from: markName(MARK, cursor.seq) } : {}) },
    );
    try {
      if (roots) session.mark.push([...roots, ...heldIn(session, held)]);
      const next: DetachCursor = { ...cursor, seq: cursor.seq + 1 };
      if (!(await session.run())) {
        await session.save(markName(MARK, next.seq));
        return this.#next(next);
      }
      const counts = session.sources.map((p) => p.idx.count);
      const sources = cursor.sources.map((s, i) => ({ ...s, count: counts[i] as number }));
      const keep = await this.#keep(sources, cursor.outputs, session.bits);
      const kept = keep.reduce((n, b) => n + b.count(), 0);
      // The rewrite plan scans every entry of the old sources' indexes (as garbage collection
      // counts a pack it rewrites).
      const rewritten = kept > 0 ? sources.reduce((n, s) => n + (s.old ? s.count : 0), 0) : 0;
      if (rewritten > this.policy.maxRewriteObjects)
        throw new DetachTooLargeError(
          `detach would rewrite packs of ${rewritten} objects, over the limit of ${this.policy.maxRewriteObjects}`,
        );
      await putScratch(
        git,
        this.#run(cursor.runId),
        BITS,
        encodeBitSets(session.bits),
        this.counter,
      );
      await putScratch(git, this.#run(cursor.runId), KEEP, encodeBitSets(keep), this.counter);
      return this.#next({ ...next, sources, phase: kept > 0 ? "write" : "verify" });
    } finally {
      session.release();
    }
  }

  /**
   * Per source, what to write: for a pack of the old network, the marked
   * objects no pack of the new network (nor an earlier output) holds; for
   * a pack of the new network, nothing.
   */
  async #keep(
    sources: readonly Source[],
    outputs: readonly PackId[],
    bits: readonly BitSet[],
  ): Promise<BitSet[]> {
    const inNew = [...sources.filter((s) => !s.old).map((s) => s.id), ...outputs];
    const loaded = await LoadedPacks.load(this.git, inNew, this.counter);
    const all = await LoadedPacks.load(
      this.git,
      sources.map((s) => s.id),
      this.counter,
    );
    try {
      return sources.map((source, i) => {
        const keep = new BitSet(source.count);
        if (!source.old) return keep;
        const idx = (all.packs[i] as (typeof all.packs)[number]).idx;
        for (const p of (bits[i] as BitSet).indices()) {
          const oid = idx.oidAt(p);
          if (!loaded.packs.some((pack) => pack.idx.find(oid) >= 0)) keep.set(p);
        }
        return keep;
      });
    } finally {
      loaded.release();
      all.release();
    }
  }

  async #write(cursor: DetachCursor): Promise<SliceResult> {
    const { git } = this;
    if (!this.#readable(cursor)) return this.#restartRound(cursor);
    const old = cursor.sources.map((s, i) => ({ s, i })).filter(({ s }) => s.old);
    const keep = decodeBitSets(
      await getScratch(git, this.#run(cursor.runId), KEEP, this.counter),
      cursor.sources.map((s) => s.count),
    );
    const outcome = await rewriteSlice(
      { ...this.#context(cursor.runId), holder: DETACH_JOB_ID },
      {
        kind: "compact",
        sources: old.map(({ s }) => s.id),
        keep: old.map(({ i }) => keep[i] as BitSet),
      },
      cursor.rewrite,
    );
    if (!outcome.done) return this.#next({ ...cursor, rewrite: outcome.state });
    const kept = old.reduce((n, { i }) => n + (keep[i] as BitSet).count(), 0);
    if (outcome.objectCount > kept)
      throw new Error(`detach output ${outcome.packId} holds more objects than the closure`);
    return this.#next({
      ...cursor,
      phase: "verify",
      rewrite: undefined,
      outputs: [...cursor.outputs, outcome.packId],
    });
  }

  #newPacks(cursor: DetachCursor): PackId[] {
    return [...cursor.sources.filter((s) => !s.old).map((s) => s.id), ...cursor.outputs];
  }

  /** Whether the refs moved or a pack of the mark was replaced: the swap starts another round. */
  #moved(cursor: DetachCursor): boolean {
    return this.git.refStore.state().version !== cursor.version || !this.#readable(cursor);
  }

  /**
   * One slice of the check that the new network's packs alone hold
   * everything the refs, the reflog and the runs reach (a mark through them
   * that finds nothing missing), saved to scratch when the slice's budget
   * runs out.
   */
  async #verify(cursor: DetachCursor): Promise<SliceResult> {
    const { git } = this;
    if (this.#moved(cursor)) return this.#next({ ...cursor, phase: "swap" }, false);
    const check = cursor.check ?? 0;
    let held = cursor.held ?? 0;
    let roots: Oid[] = [];
    if (check === 0) {
      const own = [...git.refStore.readRefsSync().refs.values(), ...this.wiring.roots()];
      // The runs' commits and the reflog's ids the round's sources hold, as read now: a run's
      // recorded after the round's mark and not copied is missing here, and the round is done again.
      const inSources = await this.#heldInSources(cursor);
      roots = [...own, ...inSources];
      held = inSources.length;
      if (held > 0)
        await putScratch(git, this.#run(cursor.runId), HELD, concatOids(inSources), this.counter);
    }
    const prune: DetachCursor = { ...cursor, phase: "prune", after: undefined, drops: 0, held };
    if (check === 0 && roots.length === 0) return this.#next(prune);
    const packs = this.#newPacks(cursor);
    if (packs.length === 0) return this.#closureMissing(cursor);
    let session: MarkSession | undefined;
    try {
      session = await MarkSession.open(this.#context(cursor.runId), packs, {
        outside: "error",
        ...(check > 0 ? { from: markName(VERIFY, check) } : {}),
      });
      if (check === 0) session.mark.push(roots);
      if (!(await session.run())) {
        await session.save(markName(VERIFY, check + 1));
        return this.#next({ ...cursor, check: check + 1, held });
      }
    } catch (error) {
      if (error instanceof MissingObjectError) return this.#closureMissing(cursor);
      throw error;
    } finally {
      session?.release();
    }
    return this.#next(prune);
  }

  async #closureMissing(cursor: DetachCursor): Promise<SliceResult> {
    this.wiring.log.warn("detach outputs miss part of the closure; marking again");
    if (cursor.freeze) this.git.locks.release(cursor.freeze);
    await deleteRun(this.git, cursor.runId);
    return this.#next(this.#round(cursor, undefined, undefined), false);
  }

  /**
   * One slice of listing the commit-graph rows of commits none of the new
   * network's packs holds (they leave with the old network): at most the
   * slice's object budget of rows, saved as one scratch object per slice.
   */
  async #prune(cursor: DetachCursor): Promise<SliceResult> {
    const { git, policy } = this;
    if (this.#moved(cursor)) return this.#next({ ...cursor, phase: "swap" }, false);
    const loaded = await LoadedPacks.load(git, this.#newPacks(cursor), this.counter);
    const drop: Uint8Array[] = [];
    let after = cursor.after ? hexBytes(cursor.after) : new Uint8Array(0);
    let scanned = 0;
    let done = false;
    try {
      while (scanned < policy.sliceObjects && git.context.now() < this.deadline) {
        const page = git.context.storage.sql
          .exec<{ oid: ArrayBuffer }>(
            "SELECT oid FROM commits WHERE oid > ? ORDER BY oid LIMIT ?",
            after.slice().buffer,
            Math.min(PRUNE_PAGE, policy.sliceObjects - scanned),
          )
          .toArray();
        if (page.length === 0) {
          done = true;
          break;
        }
        for (const row of page) {
          const oid = oidFromBytes(new Uint8Array(row.oid));
          if (!loaded.packs.some((p) => p.idx.find(oid) >= 0)) drop.push(new Uint8Array(row.oid));
        }
        scanned += page.length;
        after = new Uint8Array((page[page.length - 1] as { oid: ArrayBuffer }).oid);
      }
    } finally {
      loaded.release();
    }
    let drops = cursor.drops ?? 0;
    if (drop.length > 0) {
      drops++;
      await putScratch(
        git,
        this.#run(cursor.runId),
        markName(DROP, drops),
        concatOids(drop),
        this.counter,
      );
    }
    return this.#next(
      done
        ? { ...cursor, phase: "swap", after: undefined, drops }
        : { ...cursor, after: bytesHex(after), drops },
    );
  }

  async #swap(job: Job, cursor: DetachCursor): Promise<SliceResult> {
    const { git } = this;
    const frozen = cursor.freeze && git.locks.isHeld(cursor.freeze) ? cursor.freeze : undefined;
    const lockedAt = git.context.now();
    // Never past the deadline of a freeze under way, whatever lock the swap takes.
    const window = cursor.freezeUntil === undefined ? SWAP_LOCK_MS : cursor.freezeUntil - lockedAt;
    if (!frozen && window <= 0) return this.#wait(cursor, 0);
    const lock =
      frozen ??
      git.locks.tryAcquire(LOCK_REF_COMMIT, DETACH_FREEZE_HOLDER, Math.min(SWAP_LOCK_MS, window));
    if (!lock) return this.#wait(cursor, BUSY_RETRY_MS);
    let keepLock = false;
    try {
      if (this.#moved(cursor)) {
        await deleteRun(git, cursor.runId);
        let freeze: LockHandle | undefined;
        let freezeUntil: number | undefined;
        if (cursor.round >= FREEZE_AFTER_ROUNDS) {
          const now = git.context.now();
          freezeUntil = cursor.freezeUntil ?? lockedAt + DETACH_FREEZE_MS;
          freeze = now < freezeUntil ? git.locks.renew(lock, freezeUntil - now) : undefined;
        }
        keepLock = freeze !== undefined;
        return this.#next(this.#round(cursor, freeze, freezeUntil), false);
      }
      if (this.#uploadInOldNetwork(cursor)) return this.#wait(cursor, BUSY_RETRY_MS);
      const dropCommits: ArrayBuffer[] = [];
      for (let n = 1; n <= (cursor.drops ?? 0); n++) {
        const bytes = await getScratch(
          git,
          this.#run(cursor.runId),
          markName(DROP, n),
          this.counter,
        );
        for (let at = 0; at + OID_BYTES <= bytes.length; at += OID_BYTES)
          dropCommits.push(bytes.slice(at, at + OID_BYTES).buffer);
      }
      const notify: DetachCursor = {
        ...cursor,
        phase: "notify",
        freeze: undefined,
        check: undefined,
        after: undefined,
        drops: undefined,
        held: undefined,
      };
      const runRoots = await this.#unverifiedRunRoots(cursor);
      let committed: Committed;
      try {
        committed = this.#commit(job, cursor, notify, lock, dropCommits, runRoots.any);
      } finally {
        runRoots.release();
      }
      // Counted as a failed attempt, so swaps whose reads keep outlasting the lock end up blocked.
      if (committed === "lapsed") {
        // At its deadline the freeze lapses in the next slice.
        if (cursor.freezeUntil !== undefined && git.context.now() >= cursor.freezeUntil)
          return this.#wait(cursor, 0);
        throw new Error("the commit lock lapsed before the swap");
      }
      if (committed === "outputs_gone") return this.#wait(cursor, 0);
      if (committed === "run_root_unverified") {
        // A run recorded since the verify: verified again with its commit, marking again only if
        // the new packs lack part of what it reaches. The freeze, if any, keeps its deadline.
        const freeze = frozen;
        keepLock = freeze !== undefined;
        return this.#next({
          ...cursor,
          phase: "verify",
          freeze,
          check: undefined,
          after: undefined,
          drops: undefined,
          held: undefined,
        });
      }
      git.context.metrics.count("git.maintenance", { job: "detach", what: "swapped" }, 1);
      await this.wiring.hooks?.().afterSwap?.();
      return this.#next(notify);
    } finally {
      // A freeze inherited from the cursor is released only by the slice still holding the job.
      if (!keepLock && (lock !== frozen || git.jobs.isClaimed(job))) git.locks.release(lock);
    }
  }

  #round(
    cursor: DetachCursor,
    freeze: LockHandle | undefined,
    freezeUntil: number | undefined,
  ): DetachCursor {
    return {
      ...cursor,
      phase: "mark",
      version: -1,
      rewrite: undefined,
      freeze,
      freezeUntil,
      check: undefined,
      after: undefined,
      drops: undefined,
      held: undefined,
    };
  }

  /** An upload not yet committed whose packs are stored under the old network: wait for it to end. */
  #uploadInOldNetwork(cursor: DetachCursor): boolean {
    return (
      this.git.context.storage.sql
        .exec(
          `SELECT 1 AS one FROM uploads u JOIN packs p ON p.upload_id = u.upload_id
           WHERE u.state IN ('open', 'indexing', 'indexed') AND p.network_id = ? LIMIT 1`,
          cursor.oldNetworkId,
        )
        .toArray().length > 0
    );
  }

  /**
   * The swap transaction, with the job's next cursor (`notify`) and the
   * intent's swap time: `lapsed`,
   * changing nothing, when the lock lapsed or the refs moved since the
   * mark (an await in between); `run_root_unverified` when a CI run names a
   * commit the round's packs hold and its verify did not cover (a run
   * recorded since), read in this transaction. Throws, rolling back, when
   * this run lost the job to another.
   */
  #commit(
    job: Job,
    cursor: DetachCursor,
    notify: DetachCursor,
    lock: LockHandle,
    dropCommits: readonly ArrayBuffer[],
    runRootUnverified: () => boolean,
  ): Committed {
    const { git } = this;
    const { storage } = git.context;
    return storage.transactionSync((): Committed => {
      if (!git.locks.isHeld(lock) || git.refStore.state().version !== cursor.version)
        return "lapsed";
      if (runRootUnverified()) return "run_root_unverified";
      if (cursor.outputs.some((output) => git.registry.get(output)?.state !== "indexing"))
        return "outputs_gone";
      for (const output of cursor.outputs) git.registry.transition(output, ["indexing"], "live");
      const now = git.context.now();
      storage.sql
        .exec(
          `UPDATE packs SET state = 'superseded', superseded_at = ?, last_touched_at = ?
           WHERE network_id = ? AND state IN ('live', 'garbage')`,
          now,
          now,
          cursor.oldNetworkId,
        )
        .toArray();
      // The view compaction's merges were of the old network's packs: none is read any more.
      storage.sql.exec("DELETE FROM view_merged");
      for (const oid of dropCommits)
        storage.sql.exec("DELETE FROM commits WHERE oid = ?", oid).toArray();
      storage.sql.exec(
        "UPDATE detach_intent SET swapped_at = ? WHERE new_network_id = ? AND resolved_at IS NULL",
        now,
        cursor.newNetworkId,
      );
      if (!git.jobs.checkpoint(job, encodeJson(notify)))
        throw new Error("the detach job was taken over during its swap");
      return "ok";
    });
  }

  /**
   * The round's packs' indexes and the held roots its verify covered,
   * loaded before the swap, and the check the swap transaction makes with
   * them: whether a CI run recorded then names a commit those packs hold
   * that the verify did not cover. A commit a pack of the new network holds
   * counts too, as its tree or parents may be in the old ones only. The
   * refs' own commits were covered: the swap checks that the refs have not
   * moved. Release them after the transaction.
   */
  async #unverifiedRunRoots(
    cursor: DetachCursor,
  ): Promise<{ any: () => boolean; release: () => void }> {
    const { git } = this;
    const roots = this.wiring.heldRoots;
    if (!roots) return { any: () => false, release: () => {} };
    const verified = new Set<string>();
    if (cursor.held) {
      const bytes = await getScratch(git, this.#run(cursor.runId), HELD, this.counter);
      for (let at = 0; at + OID_BYTES <= bytes.length; at += OID_BYTES)
        verified.add(bytesHex(bytes.subarray(at, at + OID_BYTES)));
    }
    const loaded = await LoadedPacks.load(
      git,
      cursor.sources.map((s) => s.id),
      this.counter,
    );
    return {
      any: () => {
        const added = roots().filter(
          (oid) =>
            !verified.has(oidToHex(oid)) && loaded.packs.some((pack) => pack.idx.find(oid) >= 0),
        );
        if (added.length === 0) return false;
        const tips = new Set(
          Array.from(git.refStore.readRefsSync().refs.values(), (oid) => oidToHex(oid)),
        );
        return added.some((oid) => !tips.has(oidToHex(oid)));
      },
      release: () => loaded.release(),
    };
  }

  async #restartRound(cursor: DetachCursor): Promise<SliceResult> {
    if (cursor.rewrite) await discardOutput(this.git, cursor.rewrite.packId);
    await deleteRun(this.git, cursor.runId);
    return this.#next(this.#round(cursor, cursor.freeze, cursor.freezeUntil), false);
  }

  #next(cursor: DetachCursor, progress = true): SliceResult {
    return {
      done: false,
      cursor: encodeJson(cursor),
      runAfterMs: 0,
      ...(progress ? { progress: true } : {}),
    };
  }
}

type Committed = "ok" | "lapsed" | "run_root_unverified" | "outputs_gone";

const hexBytes = (hex: string) =>
  Uint8Array.from(hex.match(/../g) ?? [], (h) => Number.parseInt(h, 16));
const bytesHex = (bytes: Uint8Array) =>
  Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");

function concatOids(oids: readonly Uint8Array[]): Uint8Array {
  const bytes = new Uint8Array(oids.length * OID_BYTES);
  oids.forEach((oid, i) => {
    bytes.set(oid, i * OID_BYTES);
  });
  return bytes;
}

function heldIn(session: MarkSession, held: readonly Oid[]): Oid[] {
  return held.filter((oid) => session.sources.some((pack) => pack.idx.find(oid) >= 0));
}
