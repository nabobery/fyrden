import { AsyncLocalStorage } from "node:async_hooks";
import type { MemoryReservation } from "@fyrden/git-core";
import { currentInvocation } from "../obs/invocation.js";
import { newUlid } from "./keys.js";
import type { DoMemoryBudget } from "./memory-budget.js";
import {
  countRowsWritten,
  first,
  type GitSqlStorage,
  type GitStorageContext,
  rows,
  run,
} from "./sql.js";

export const JOB_KINDS = [
  "index",
  "compact",
  "mergeability",
  "merge_saga",
  "search_index",
  "reflog_prune",
  "reachability",
  "detach",
  "fork_graph_copy",
  "archive",
  "audit_archive",
  "reap_orphans",
  "import",
  "repack",
  "gc",
  "retire_packs",
  "network_gc",
  "network_delete",
  "storage_confirm",
  "pull_notices",
  "revision_import",
  "pull_follow",
  "view_compact",
  "pull_refollow",
  "network_reclaim",
  "feed_pages_prune",
  "webhook_blobs_prune",
  "checks_prune",
  "checks_backfill",
  "review_teams",
  "code_owners",
  "code_owner_requests",
  "preference_recovery",
  "preference_cleanup",
  "digest_seal",
  "digest_credit",
  "release_assets",
  "blame_prune",
  "run_advance",
  "run_checks",
  "run_deadlines",
  "run_sweep",
  "ci_dispatch",
  "ci_task_end",
  "ci_delivery",
  "ci_reserve",
  "ci_log_close",
  "ci_log_viewers",
  "run_concurrency",
  "run_reconcile",
  "run_retire",
  "run_log_purge",
  "run_directory_prune",
  "concurrency",
  "ci_triggers",
  "ci_approvals",
  "run_approval",
  "ci_schedule",
  "org_export",
  "org_export_cleanup",
] as const;
export type JobKind = (typeof JOB_KINDS)[number];

export interface Job {
  readonly jobId: string;
  readonly kind: JobKind;
  readonly cursor: Uint8Array | null;
  /**
   * Failed attempts in a row: thrown slices and slices lost with their lease
   * (taken over), since the job last completed, reported progress, or was
   * queued afresh.
   */
  readonly attempts: number;
  /** Whether a throw from this slice fails the job (`attempts + 1` reaches `maxAttempts`). */
  readonly lastAttempt: boolean;
  /** The run's claim on the job (see `JobQueue`); `checkpoint` writes under it. */
  readonly claim: number;
}

/** Where a job stands after `runJob`: `busy` when another run holds it. */
export type RunJobState = "done" | "queued" | "failed" | "busy" | "missing";

export type SliceResult =
  | {
      readonly done: true;
      /** As below: no other slice runs in this invocation (the alarm goes on in a new one). */
      readonly endInvocation?: boolean;
    }
  | {
      readonly done: false;
      readonly cursor: Uint8Array | null;
      readonly runAfterMs?: number;
      /**
       * The slice moved the work forward and recorded it (a new cursor, a
       * state saved): the job's failed attempts go back to 0. Absent for a
       * wait, a busy return or a restart, which leave them as they are.
       * Ignored with `failure`.
       */
      readonly progress?: boolean;
      /**
       * The slice failed and chose the cursor to go on from itself (a run
       * started again from nothing, say): counted as a failed attempt, as a
       * throw is (`runAfterMs` gives way to the retry's backoff; the job
       * fails once its attempts are spent), with this as its error.
       */
      readonly failure?: unknown;
      /**
       * The slice used about what an invocation's CPU allows: no other slice
       * runs in this invocation (the alarm goes on in a new one). The clock
       * cannot tell: in Workers it does not move while code runs without I/O,
       * so a run's deadline alone does not bound its CPU.
       */
      readonly endInvocation?: boolean;
    };

export interface JobHandler {
  /** Bytes to reserve from the operation pool for one slice (0 or absent: none). */
  readonly memoryBytes?: number;
  /**
   * Runs one bounded slice. Throwing counts as a failed attempt; throwing a
   * `FinalJobError` marks the job failed at once.
   */
  runSlice(job: Job): Promise<SliceResult>;
  /**
   * The job's terminal cleanup when a slice lost with its lease brings its
   * failed attempts in a row to `maxAttempts`: called instead of the slice, under the
   * job's claim but outside the slice (an `ensure` it makes is recorded),
   * then the job is marked failed. If it throws, the job is queued again and
   * the next run calls it again, never the slice. Without it, such a job is
   * queued again after the longest back-off, from its stored cursor. A
   * thrown last attempt is the slice's own to handle (`Job.lastAttempt`).
   */
  exhausted?(job: Job): Promise<void>;
}

/** Why a job stopped: failed attempts in a row, the last a slice lost with its lease (the object reset, say). */
export class SliceLostError extends Error {
  override name = "SliceLostError";
  constructor(attempts: number) {
    super(`${attempts} failed attempts in a row, the last cut short (its lease expired)`);
  }
}

/**
 * What a final failure depends on that may change after its slice looked
 * (another request publishing data, say), checked again as it is recorded.
 */
export interface FinalRecheck {
  /** Whether the failure still holds. Synchronous: read in the transaction that records it. */
  readonly holds: () => boolean;
  /** Otherwise: the cursor the job is queued again from at once, the attempt not counted. */
  readonly otherwise: () => Uint8Array | null;
}

/**
 * A slice's failure that no retry can mend: the job is marked failed at
 * once, with this message, even when it was asked for again while the slice
 * ran (that request is dropped), unless its `recheck` no longer holds.
 */
export class FinalJobError extends Error {
  override readonly name = "FinalJobError";
  constructor(
    message: string,
    readonly recheck?: FinalRecheck,
  ) {
    super(message);
  }
}

export interface JobPolicy {
  /** How long a running slice owns its job before another run may take it over. */
  readonly leaseMs: number;
  /** Failed attempts in a row before a job is marked failed. */
  readonly maxAttempts: number;
  /**
   * Delay before retrying a failed slice; doubles per attempt in a row (up to
   * `maxAttempts`), plus up to half again at random.
   */
  readonly backoffMs: number;
  /** Delay before trying again when the operation pool is short. */
  readonly memoryRetryMs: number;
  /**
   * Calls to internal services (R2, D1, Durable Objects) the invocation may
   * have made for the queue to start another slice; past it, the rest waits
   * for the alarm, a new invocation with a fresh budget. Free allows 1,000
   * per invocation (measured on Workers Free, 2026-10-10). Default 800
   * (Proposed): one slice must stay within the rest.
   */
  readonly maxInternalCalls?: number;
}

/** Proposed defaults, tuned once alarm CPU budgets are measured. */
const DEFAULT_MAX_INTERNAL_CALLS = 800;

export const DEFAULT_JOB_POLICY: JobPolicy = {
  leaseMs: 60_000,
  maxAttempts: 10,
  backoffMs: 1_000,
  memoryRetryMs: 5_000,
  maxInternalCalls: DEFAULT_MAX_INTERNAL_CALLS,
};

/**
 * `next_run_at` of a running job that nothing has asked for since its claim:
 * while a job runs, `next_run_at` holds the earliest time an `ensure` asked
 * for, and the slice's end queues the job again for it.
 */
const NOT_REQUESTED = Number.MAX_SAFE_INTEGER;

const sliceScope = new AsyncLocalStorage<{ storage: GitSqlStorage; jobId: string }>();

/** Internal-service calls the current platform invocation has made (0 outside any measured invocation). */
const invocationInternalCalls = (): number => currentInvocation()?.tally.internal ?? 0;

type Ensured = { queued: boolean; written: number; rearm?: boolean };

type RawJob = {
  job_id: string;
  kind: string;
  state: string;
  cursor: ArrayBuffer | null;
  attempts: number;
  claim: number;
};

/** `last_error` left as it is: only a failed slice writes it (`RunEngine.ensureDeadline` reads it so). */
const KEEP_ERROR = Symbol("keep last_error");
type LastError = string | null | typeof KEEP_ERROR;

type Ran = "ran" | "ran-ending" | "taken-over" | "taken-over-ending" | "unsynced";

/**
 * Resumable background work. A Durable Object has one alarm, so this table
 * is the scheduler: `runDue` runs due jobs slice by slice, each slice saving
 * its cursor, and the alarm is set to the earliest `next_run_at`. A slice
 * that dies with the object (eviction, reset) leaves its cursor and lease
 * behind; the job is taken over when the lease expires.
 *
 * `attempts` counts failed attempts in a row: a thrown slice and a slice
 * lost with its lease (counted when it is taken over) each add one; a slice
 * that completes or reports progress clears it, and so does queuing the job
 * afresh (`ensure` of a finished job, `restart`). A busy or waiting slice
 * leaves it. Only a failed slice (thrown, or returning `failure`) writes
 * `last_error`.
 *
 * Every claim increments the job's `claim` number, and a slice's result is
 * recorded only while its claim is still the job's: a runner that outlives
 * its lease (a slow R2 call) and was taken over cannot overwrite the cursor,
 * attempts or final state its successor recorded.
 *
 * An `ensure` while a job runs is recorded in its `next_run_at` (see
 * `NOT_REQUESTED`): the slice may have looked at its work before the new
 * work arrived, so the job is queued again when the slice ends.
 */
export class JobQueue {
  constructor(
    private readonly context: GitStorageContext,
    /** Arms the object's alarm (`ctx.storage.setAlarm`). */
    private readonly setAlarm: (at: number) => void,
    private readonly policy: JobPolicy = DEFAULT_JOB_POLICY,
    private readonly internalCalls: () => number = invocationInternalCalls,
    /** A value in [0, 1) (`Math.random`); one outside it retries at the back-off itself. */
    private readonly random: () => number = Math.random,
    /**
     * Resolves once the storage's pending writes are durable
     * (`ctx.storage.sync()`): a claim, with its count of lost slices, is
     * made durable before its slice runs, so a reset during the slice
     * still finds it.
     */
    private readonly durable: () => Promise<void> = async () => {},
  ) {}

  /** Whether the invocation has nearly spent its internal-call budget: no slice starts. */
  #callsSpent(): boolean {
    return this.internalCalls() >= (this.policy.maxInternalCalls ?? DEFAULT_MAX_INTERNAL_CALLS);
  }

  /** Whether the time (`deadline`) or the internal-call budget leaves no room for another slice. */
  #outOfBudget(deadline: number): boolean {
    return this.context.now() >= deadline || this.#callsSpent();
  }

  enqueue(kind: JobKind, cursor: Uint8Array | null = null, runAt?: number): string {
    if (!JOB_KINDS.includes(kind)) throw new RangeError(`unknown job kind ${kind}`);
    const now = this.context.now();
    const jobId = newUlid(now);
    const at = runAt ?? now;
    const written = run(
      this.context.storage,
      `INSERT INTO jobs (job_id, kind, state, cursor, next_run_at, created_at, updated_at)
       VALUES (?, ?, 'queued', ?, ?, ?, ?)`,
      jobId,
      kind,
      cursor ? new Uint8Array(cursor).buffer : null,
      at,
      now,
      now,
    );
    countRowsWritten(this.context, "jobs.enqueue", written);
    this.rearm();
    return jobId;
  }

  /**
   * Schedules the job with this id unless it is already scheduled: a new
   * job is queued at `runAt`; a queued one runs at the earlier of its time
   * and `runAt`; a finished or failed one is queued again from `cursor`; a
   * running one is queued again when its slice ends, at the earlier of
   * `runAt` and the slice's own next time, and from no cursor if the slice
   * finished. A request from the job's own slice is left to that slice's
   * result. Returns true when this call queued the job. For singleton jobs
   * and jobs keyed by what they work on (`indexJobId`).
   */
  ensure(
    kind: JobKind,
    jobId: string,
    options: { runAt?: number; cursor?: Uint8Array | null } = {},
  ): boolean {
    if (!JOB_KINDS.includes(kind)) throw new RangeError(`unknown job kind ${kind}`);
    const { storage } = this.context;
    const now = this.context.now();
    const at = options.runAt ?? now;
    const cursor = options.cursor ? new Uint8Array(options.cursor).buffer : null;
    const outcome: Ensured = storage.transactionSync(() => {
      const row = first<{ kind: string; state: string }>(
        storage,
        "SELECT kind, state FROM jobs WHERE job_id = ?",
        jobId,
      );
      if (row && row.kind !== kind) throw new Error(`job ${jobId} is a ${row.kind} job`);
      if (!row)
        return {
          queued: true,
          written: run(
            storage,
            `INSERT INTO jobs (job_id, kind, state, cursor, next_run_at, created_at, updated_at)
             VALUES (?, ?, 'queued', ?, ?, ?, ?)`,
            jobId,
            kind,
            cursor,
            at,
            now,
            now,
          ),
        };
      if (row.state === "running" && this.#inOwnSlice(jobId)) return { queued: false, written: 0 };
      if (row.state === "queued" || row.state === "running")
        return {
          queued: false,
          rearm: row.state === "queued",
          written: run(
            storage,
            `UPDATE jobs SET next_run_at = ?, updated_at = ?
             WHERE job_id = ? AND next_run_at > ?`,
            at,
            now,
            jobId,
            at,
          ),
        };
      return {
        queued: true,
        written: run(
          storage,
          `UPDATE jobs SET state = 'queued', cursor = ?, attempts = 0, next_run_at = ?,
             lease_expires_at = NULL, last_error = NULL, updated_at = ? WHERE job_id = ?`,
          cursor,
          at,
          now,
          jobId,
        ),
      };
    });
    countRowsWritten(this.context, "jobs.ensure", outcome.written);
    if (outcome.written > 0 && outcome.rearm !== false) this.rearm();
    return outcome.queued;
  }

  #inOwnSlice(jobId: string): boolean {
    const slice = sliceScope.getStore();
    return slice?.storage === this.context.storage && slice.jobId === jobId;
  }

  /**
   * Queues the job with this id afresh, whatever its state, from `cursor`
   * (none by default): a slice running it loses its claim (nothing of it is
   * recorded). For a job keyed by what it works on when that work is
   * replaced. Call it in the transaction that replaces the work.
   */
  restart(kind: JobKind, jobId: string, options: { cursor?: Uint8Array | null } = {}): void {
    if (!JOB_KINDS.includes(kind)) throw new RangeError(`unknown job kind ${kind}`);
    const { storage } = this.context;
    const now = this.context.now();
    const cursor = options.cursor ? new Uint8Array(options.cursor).buffer : null;
    const written = storage.transactionSync(() => {
      const row = first<{ kind: string }>(storage, "SELECT kind FROM jobs WHERE job_id = ?", jobId);
      if (row && row.kind !== kind) throw new Error(`job ${jobId} is a ${row.kind} job`);
      return row
        ? run(
            storage,
            `UPDATE jobs SET state = 'queued', cursor = ?, attempts = 0, claim = claim + 1,
               next_run_at = ?, lease_expires_at = NULL, last_error = NULL, updated_at = ?
             WHERE job_id = ?`,
            cursor,
            now,
            now,
            jobId,
          )
        : run(
            storage,
            `INSERT INTO jobs (job_id, kind, state, cursor, next_run_at, created_at, updated_at)
             VALUES (?, ?, 'queued', ?, ?, ?, ?)`,
            jobId,
            kind,
            cursor,
            now,
            now,
            now,
          );
    });
    countRowsWritten(this.context, "jobs.restart", written);
    this.rearm();
  }

  /**
   * Saves a running slice's cursor before the slice ends, under its claim,
   * for a slice whose effect and checkpoint must commit together: called
   * inside the slice's own transaction, the cursor is saved with its
   * writes or not at all. A slice that then fails is retried from this
   * cursor, not the one it started with. False when the claim is no longer
   * the job's (the slice was taken over): the caller rolls back.
   */
  checkpoint(job: Job, cursor: Uint8Array): boolean {
    const written = run(
      this.context.storage,
      `UPDATE jobs SET cursor = ?, updated_at = ?
       WHERE job_id = ? AND state = 'running' AND claim = ?`,
      new Uint8Array(cursor).buffer,
      this.context.now(),
      job.jobId,
      job.claim,
    );
    countRowsWritten(this.context, "jobs.checkpoint", written);
    return written > 0;
  }

  /**
   * Queues afresh, as `restart` does, the failed job `jobId` only while it is
   * still the failure `failure` names: failed under its `claim` (every claim
   * takes a new one, so a later failure has another), its `last_error`
   * beginning with `errorPrefix`. `cursor` maps the failed job's cursor to
   * the one it starts from. False, with nothing changed, otherwise.
   */
  restartFailed(
    kind: JobKind,
    jobId: string,
    failure: {
      readonly claim: number;
      readonly errorPrefix: string;
      readonly cursor: (stored: Uint8Array | null) => Uint8Array | null;
    },
  ): boolean {
    if (!JOB_KINDS.includes(kind)) throw new RangeError(`unknown job kind ${kind}`);
    const { storage } = this.context;
    const now = this.context.now();
    const written = storage.transactionSync(() => {
      const row = first<{ cursor: ArrayBuffer | null }>(
        storage,
        `SELECT cursor FROM jobs WHERE job_id = ? AND kind = ? AND state = 'failed' AND claim = ?
           AND substr(last_error, 1, ?) = ?`,
        jobId,
        kind,
        failure.claim,
        failure.errorPrefix.length,
        failure.errorPrefix,
      );
      if (!row) return 0;
      const cursor = failure.cursor(row.cursor ? new Uint8Array(row.cursor) : null);
      return run(
        storage,
        `UPDATE jobs SET state = 'queued', cursor = ?, attempts = 0, claim = claim + 1,
           next_run_at = ?, lease_expires_at = NULL, last_error = NULL, updated_at = ?
         WHERE job_id = ?`,
        cursor ? new Uint8Array(cursor).buffer : null,
        now,
        now,
        jobId,
      );
    });
    countRowsWritten(this.context, "jobs.restart", written);
    if (written === 0) return false;
    this.rearm();
    return true;
  }

  isClaimed(job: Job): boolean {
    return this.#owns(job);
  }

  get(
    jobId: string,
  ):
    | { state: string; attempts: number; cursor: Uint8Array | null; lastError: string | null }
    | undefined {
    const row = first<{
      state: string;
      attempts: number;
      cursor: ArrayBuffer | null;
      last_error: string | null;
    }>(
      this.context.storage,
      "SELECT state, attempts, cursor, last_error FROM jobs WHERE job_id = ?",
      jobId,
    );
    return (
      row && {
        state: row.state,
        attempts: row.attempts,
        cursor: row.cursor ? new Uint8Array(row.cursor) : null,
        lastError: row.last_error,
      }
    );
  }

  /**
   * Runs every due job, one slice at a time, until none is due, `deadline`
   * (a time from `now`) passes or the invocation's internal-call budget is
   * nearly spent, then re-arms the alarm.
   */
  async runDue(
    handlers: Partial<Record<JobKind, JobHandler>>,
    memory: DoMemoryBudget,
    deadline: number,
  ): Promise<number> {
    let slices = 0;
    for (;;) {
      if (this.#outOfBudget(deadline)) break;
      const next = this.#nextDue(Object.keys(handlers) as JobKind[]);
      if (!next) break;
      const handler = handlers[next.kind] as JobHandler;
      // Memory first: a job is claimed only once its slice can run, so a
      // run whose lease expired keeps its claim while the pool is short.
      const reservation = this.#admit(handler, memory);
      if (reservation === "short") {
        this.#postpone(next);
        continue;
      }
      const job = this.#releasingOnThrow(reservation, () => this.#claimDue(next.job_id));
      if (!job) {
        reservation?.release();
        continue;
      }
      const ran = await this.#runClaimed(job, handler, reservation);
      if (ran === "ran" || ran === "ran-ending") slices++;
      if (ran === "ran-ending" || ran === "taken-over-ending" || ran === "unsynced") break;
    }
    this.rearm();
    return slices;
  }

  /**
   * Runs the job `jobId` now, whatever its scheduled time, slice by slice
   * until it finishes, `deadline` passes or the invocation's internal-call
   * budget is nearly spent (then the job stays `queued`; a slice is started
   * only within the call budget), then re-arms the alarm, which continues
   * it. For work a request starts and the alarm finishes (a push's index
   * job). A job another run holds (an unexpired lease) is left alone: `busy`.
   */
  async runJob(
    jobId: string,
    handler: JobHandler,
    memory: DoMemoryBudget,
    deadline: number,
  ): Promise<{ slices: number; state: RunJobState }> {
    let slices = 0;
    let state = "missing" as RunJobState;
    try {
      for (;;) {
        if (this.#callsSpent()) {
          if (slices === 0) state = this.#stateOf(jobId);
          break;
        }
        const reservation = this.#admit(handler, memory);
        if (reservation === "short") {
          // The pool is short: the job stays as it is, for a later run.
          state = this.#stateOf(jobId);
          break;
        }
        const job = this.#releasingOnThrow(reservation, () => this.#claim(jobId));
        if (!job) {
          reservation?.release();
          if (slices === 0) state = this.get(jobId) ? "busy" : "missing";
          break;
        }
        const ran = await this.#runClaimed(job, handler, reservation);
        if (ran === "taken-over" || ran === "taken-over-ending" || ran === "unsynced") {
          state = "busy";
          break;
        }
        slices++;
        state = this.#stateOf(jobId);
        // A slice that asked to go on later, or in another invocation, is not run again now.
        if (
          ran === "ran-ending" ||
          state !== "queued" ||
          this.#outOfBudget(deadline) ||
          this.#later(jobId)
        )
          break;
      }
    } finally {
      this.rearm();
    }
    return { slices, state };
  }

  /** Runs `claim`, giving `reservation` back if it throws. */
  #releasingOnThrow<T>(reservation: MemoryReservation | undefined, claim: () => T): T {
    try {
      return claim();
    } catch (error) {
      reservation?.release();
      throw error;
    }
  }

  /** The memory a slice of `handler` needs, reserved; "short" when the pool has no room. */
  #admit(handler: JobHandler, memory: DoMemoryBudget): MemoryReservation | undefined | "short" {
    if (!handler.memoryBytes) return undefined;
    return memory.tryReserve(handler.memoryBytes) ?? "short";
  }

  /**
   * Runs one slice of a claimed job, its memory already reserved, and
   * records the result: "taken-over" when another run claimed the job
   * meanwhile (nothing of this slice is recorded); "-ending" when the slice
   * asked to end the invocation (what it spent is the invocation's whoever
   * holds the job now); "unsynced" when the claim could not be made durable
   * (nothing runs; the job is queued again, or else its claim expires). A job
   * taken over at `maxAttempts` failed attempts in a row runs its handler's
   * `exhausted` instead of the slice.
   */
  async #runClaimed(
    job: Job,
    handler: JobHandler,
    reservation: MemoryReservation | undefined,
  ): Promise<Ran> {
    try {
      // A reset from here on leaves an alarm for the claim's lease.
      this.rearm();
      try {
        await this.durable();
      } catch {
        this.context.metrics.count("jobs.claim_unsynced", { class: this.context.doClass }, 1);
        // The slice never started: queued again as it was claimed, if the storage takes the write.
        try {
          this.#update(job, undefined, job.attempts, this.policy.memoryRetryMs, KEEP_ERROR);
        } catch {}
        return "unsynced";
      }
      if (!this.#owns(job)) return "taken-over";
      if (job.attempts >= this.policy.maxAttempts) return await this.#exhaust(job, handler);
      let outcome: { result: SliceResult } | { error: unknown };
      try {
        outcome = {
          result: await sliceScope.run({ storage: this.context.storage, jobId: job.jobId }, () =>
            handler.runSlice(job),
          ),
        };
      } catch (error) {
        outcome = { error };
      }
      let recorded: boolean;
      let ending = false;
      if ("result" in outcome) {
        const { result } = outcome;
        ending = result.endInvocation === true;
        if (result.done) recorded = this.#finish(job, "done", null, 0);
        else if (result.failure !== undefined)
          recorded = this.#failed(job, result.cursor, result.failure);
        else
          recorded = this.#update(
            job,
            result.cursor,
            result.progress ? 0 : job.attempts,
            result.runAfterMs ?? 0,
            null,
          );
      } else {
        const { error } = outcome;
        recorded =
          error instanceof FinalJobError
            ? this.#finishFailed(job, error.message, error.recheck)
            : // The cursor stays as it is: the one the slice started from, or its checkpoint.
              this.#failed(job, undefined, error);
      }
      if (!recorded) return ending ? "taken-over-ending" : "taken-over";
      return ending ? "ran-ending" : "ran";
    } finally {
      reservation?.release();
    }
  }

  /**
   * Ends a job taken over at `maxAttempts` failed attempts in a row: its
   * handler's `exhausted`, then failed (queued again for the next run to
   * call it again if it throws); without one, queued again after the longest
   * back-off from its stored cursor, its count of failures cleared.
   */
  async #exhaust(job: Job, handler: JobHandler): Promise<Ran> {
    const backoff = this.#retryDelay(this.policy.maxAttempts);
    let outcome: "cleaned" | "retry" | "hook_failed";
    let recorded: boolean;
    if (!handler.exhausted) {
      outcome = "retry";
      recorded = this.#update(job, undefined, 0, backoff, KEEP_ERROR);
    } else {
      let cleaned = true;
      try {
        await handler.exhausted(job);
      } catch {
        cleaned = false;
      }
      outcome = cleaned ? "cleaned" : "hook_failed";
      recorded = cleaned
        ? this.#finish(job, "failed", KEEP_ERROR, job.attempts)
        : this.#update(job, undefined, job.attempts, backoff, KEEP_ERROR);
    }
    if (!recorded) return "taken-over";
    this.context.metrics.count(
      "jobs.exhausted",
      { class: this.context.doClass, kind: job.kind, outcome },
      1,
    );
    return "ran";
  }

  #owns(job: Job): boolean {
    return (
      rows(
        this.context.storage,
        "SELECT 1 FROM jobs WHERE job_id = ? AND state = 'running' AND claim = ?",
        job.jobId,
        job.claim,
      ).length > 0
    );
  }

  #failed(job: Job, cursor: Uint8Array | null | undefined, error: unknown): boolean {
    const attempts = job.attempts + 1;
    const message = error instanceof Error ? error.message : String(error);
    return attempts >= this.policy.maxAttempts
      ? this.#finish(job, "failed", message, attempts)
      : this.#update(job, cursor, attempts, this.#retryDelay(attempts), message);
  }

  /**
   * Ends the job failed under its claim, whatever was asked for while it
   * ran; queues it again from `recheck.otherwise` instead when the recheck no
   * longer holds, in one transaction with that check.
   */
  #finishFailed(job: Job, error: string, recheck?: FinalRecheck): boolean {
    if (!recheck) return this.#writeFailed(job, error);
    return this.context.storage.transactionSync(() =>
      recheck.holds()
        ? this.#writeFailed(job, error)
        : this.#update(job, recheck.otherwise(), job.attempts, 0, null),
    );
  }

  #writeFailed(job: Job, error: string): boolean {
    const written = run(
      this.context.storage,
      `UPDATE jobs SET state = 'failed', next_run_at = ?, lease_expires_at = NULL, last_error = ?,
         updated_at = ?
       WHERE job_id = ? AND state = 'running' AND claim = ?`,
      NOT_REQUESTED,
      error,
      this.context.now(),
      job.jobId,
      job.claim,
    );
    countRowsWritten(this.context, "jobs.finish", written);
    return written > 0;
  }

  #retryDelay(attempts: number): number {
    const backoff = this.policy.backoffMs * 2 ** (Math.min(attempts, this.policy.maxAttempts) - 1);
    const draw = this.random();
    const spread = draw >= 0 && draw < 1 ? draw : 0;
    return backoff + Math.floor((spread * backoff) / 2);
  }

  /** The job's state as `runJob` reports it: `busy` while another run holds it. */
  #stateOf(jobId: string): RunJobState {
    const state = this.get(jobId)?.state;
    if (state === undefined) return "missing";
    return state === "running" ? "busy" : (state as RunJobState);
  }

  /** When the earliest pending job is due (or its runner's lease expires), or null when none is pending. */
  nextAt(): number | null {
    const next = first<{ at: number | null }>(
      this.context.storage,
      `SELECT min(CASE WHEN state = 'running' THEN lease_expires_at ELSE next_run_at END) AS at
       FROM jobs WHERE state IN ('queued', 'running')`,
    );
    return next?.at ?? null;
  }

  /** Sets the alarm to the earliest pending job, if any. */
  rearm(): void {
    const at = this.nextAt();
    if (at !== null) this.setAlarm(at);
  }

  /** Claims the job `jobId` if it is queued (at any time) or its runner's lease has expired. */
  #claim(jobId: string): Job | undefined {
    const { storage } = this.context;
    const now = this.context.now();
    return storage.transactionSync(() => {
      const raw = rows<RawJob>(
        storage,
        `SELECT job_id, kind, state, cursor, attempts, claim FROM jobs
         WHERE job_id = ? AND (state = 'queued' OR (state = 'running' AND lease_expires_at <= ?))`,
        jobId,
        now,
      )[0];
      return raw && this.#take(raw, now);
    });
  }

  /**
   * Claims a due job. Taking over a running one whose lease expired counts
   * its runner's slice as a failed attempt (lost), once: the count moves
   * with the claim, in the same transaction.
   */
  #take(raw: RawJob, now: number): Job {
    const claim = raw.claim + 1;
    const attempts = raw.state === "running" ? raw.attempts + 1 : raw.attempts;
    const written = run(
      this.context.storage,
      `UPDATE jobs SET state = 'running', claim = ?, attempts = ?, next_run_at = ?,
         lease_expires_at = ?, updated_at = ?
       WHERE job_id = ?`,
      claim,
      attempts,
      NOT_REQUESTED,
      now + this.policy.leaseMs,
      now,
      raw.job_id,
    );
    countRowsWritten(this.context, "jobs.claim", written);
    return {
      jobId: raw.job_id,
      kind: raw.kind as JobKind,
      cursor: raw.cursor ? new Uint8Array(raw.cursor) : null,
      attempts,
      lastAttempt: attempts + 1 >= this.policy.maxAttempts,
      claim,
    };
  }

  /** The next due job of `kinds` (queued and due, or running past its lease), not claimed. */
  #nextDue(
    kinds: readonly JobKind[],
  ): { job_id: string; kind: JobKind; state: string; claim: number } | undefined {
    if (kinds.length === 0) return undefined;
    const now = this.context.now();
    return rows<{ job_id: string; kind: JobKind; state: string; claim: number }>(
      this.context.storage,
      `SELECT job_id, kind, state, claim FROM jobs
       WHERE kind IN (${kinds.map(() => "?").join(", ")})
         AND ((state = 'queued' AND next_run_at <= ?)
           OR (state = 'running' AND lease_expires_at <= ?))
       ORDER BY CASE WHEN state = 'running' THEN lease_expires_at ELSE next_run_at END, job_id
       LIMIT 1`,
      ...kinds,
      now,
      now,
    )[0];
  }

  /** Claims the job `jobId` if it is still due (queued and due, or past its lease). */
  #claimDue(jobId: string): Job | undefined {
    const { storage } = this.context;
    const now = this.context.now();
    return storage.transactionSync(() => {
      const raw = rows<RawJob>(
        storage,
        `SELECT job_id, kind, state, cursor, attempts, claim FROM jobs
         WHERE job_id = ? AND ((state = 'queued' AND next_run_at <= ?)
           OR (state = 'running' AND lease_expires_at <= ?))`,
        jobId,
        now,
        now,
      )[0];
      return raw && this.#take(raw, now);
    });
  }

  /**
   * A due job whose slice found the pool short waits `memoryRetryMs`: a
   * queued one is due later; a running one whose lease expired keeps its
   * runner's claim, with the lease extended (that runner may still finish).
   */
  #postpone(job: { job_id: string; state: string; claim: number }): void {
    const at = this.context.now() + this.policy.memoryRetryMs;
    const written =
      job.state === "queued"
        ? run(
            this.context.storage,
            "UPDATE jobs SET next_run_at = ? WHERE job_id = ? AND state = 'queued' AND claim = ?",
            at,
            job.job_id,
            job.claim,
          )
        : run(
            this.context.storage,
            `UPDATE jobs SET lease_expires_at = ? WHERE job_id = ? AND state = 'running' AND claim = ?`,
            at,
            job.job_id,
            job.claim,
          );
    countRowsWritten(this.context, "jobs.postpone", written);
  }

  /** Whether the queued job `jobId` is due only later (its slice asked for a delay). */
  #later(jobId: string): boolean {
    const row = rows<{ next_run_at: number }>(
      this.context.storage,
      "SELECT next_run_at FROM jobs WHERE job_id = ? AND state = 'queued'",
      jobId,
    )[0];
    return row !== undefined && row.next_run_at > this.context.now();
  }

  /**
   * Queues the job again under its claim (with `cursor`, or the stored one
   * when undefined), at the earlier of its delay and a time asked for while
   * it ran; false when the claim is no longer the job's.
   */
  #update(
    job: Job,
    cursor: Uint8Array | null | undefined,
    attempts: number,
    delayMs: number,
    error: LastError,
  ): boolean {
    const now = this.context.now();
    const written = run(
      this.context.storage,
      `UPDATE jobs SET state = 'queued', cursor = CASE WHEN ? THEN cursor ELSE ? END,
         attempts = ?, next_run_at = min(?, next_run_at), lease_expires_at = NULL,
         last_error = CASE WHEN ? THEN last_error ELSE ? END, updated_at = ?
       WHERE job_id = ? AND state = 'running' AND claim = ?`,
      cursor === undefined ? 1 : 0,
      cursor ? new Uint8Array(cursor).buffer : null,
      attempts,
      now + delayMs,
      error === KEEP_ERROR ? 1 : 0,
      error === KEEP_ERROR ? null : error,
      now,
      job.jobId,
      job.claim,
    );
    countRowsWritten(this.context, "jobs.checkpoint", written);
    return written > 0;
  }

  /**
   * Ends the job under its claim, or queues it again from no cursor when it
   * was asked for while it ran; false when the claim is no longer the job's.
   */
  #finish(job: Job, state: "done" | "failed", error: LastError, attempts: number): boolean {
    const written = run(
      this.context.storage,
      `UPDATE jobs SET state = CASE WHEN next_run_at < ?1 THEN 'queued' ELSE ?2 END,
         cursor = CASE WHEN next_run_at < ?1 THEN NULL ELSE cursor END,
         attempts = CASE WHEN next_run_at < ?1 THEN 0 ELSE ?8 END,
         lease_expires_at = NULL, last_error = CASE WHEN ?7 THEN last_error ELSE ?3 END,
         updated_at = ?4
       WHERE job_id = ?5 AND state = 'running' AND claim = ?6`,
      NOT_REQUESTED,
      state,
      error === KEEP_ERROR ? null : error,
      this.context.now(),
      job.jobId,
      job.claim,
      error === KEEP_ERROR ? 1 : 0,
      attempts,
    );
    countRowsWritten(this.context, "jobs.finish", written);
    return written > 0;
  }
}
