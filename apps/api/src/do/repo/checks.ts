import type { RefActor, RepoGitStorage } from "@fyrden/adapters-cloudflare/git";
import {
  advanceCheck,
  atLeast,
  CHECK_CONCLUSIONS,
  CHECK_STATUSES,
  type CheckConclusion,
  type CheckOutput,
  type CheckSource,
  type CheckStatus,
  type CheckSummary,
  checkNameKey,
  checkText,
  countedByDefault,
  countedByRequired,
  digestOf,
  FYRDEN_CI_SOURCE,
  isCheckOutput,
  isFailing,
  isFullSha,
  MAX_CHECK_ATTEMPTS,
  MAX_CHECK_BATCH,
  MAX_CHECK_NAME_LENGTH,
  MAX_FAILING_SHOWN,
  MAX_RETENTION_DAYS,
  MAX_STATUS_DESCRIPTION_LENGTH,
  MAX_STATUSES_PER_CONTEXT,
  MAX_STATUSES_PER_SHA,
  MAX_SUMMARIES_PER_SHA,
  MAX_TRIGGER_HOLDERS,
  MIN_RETENTION_DAYS,
  type RequiredStatusCheck,
  STATUS_STATES,
  type StatusState,
  settleStatus,
  summaryOfStatus,
  targetUrl,
} from "@fyrden/domain";
import { type Oid, oidFromHex } from "@fyrden/git-core";
import { captureCheckRun, captureStatus } from "../../webhooks/ci-captures.js";
import { type CheckOrigin, parseCheckKey } from "../run/check-key.js";
import type { CheckExpiry } from "./check-expiry.js";
import type { RepoEvents } from "./events.js";
import type { PullCaller } from "./pulls.js";
import type { InBetweenBudget } from "./run-history.js";

/*
 * Commit statuses and check summaries. A status is kept as posted; each
 * publisher's latest one of a context is also its summary of that check.
 * Fyrden's runs (`ci`) start check attempts here, so this object decides
 * which attempt is current: a start is answered once per caller key, and an
 * update from any other attempt is refused. Calls hold no await, so each is
 * one transaction.
 */

export interface StatusInput {
  readonly state: StatusState;
  readonly context: string;
  readonly description: string | null;
  readonly targetUrl: string | null;
}

export interface StatusRecord {
  readonly id: number;
  readonly sha: string;
  readonly state: StatusState;
  readonly context: string;
  readonly description: string | null;
  readonly targetUrl: string | null;
  /** The principal that posted it (an agent, not the user it acted for). */
  readonly creator: string;
  readonly createdAt: number;
}

/** A page of a commit's statuses, newest first; `next` the id to continue before. */
export interface StatusPage {
  readonly statuses: StatusRecord[];
  readonly next: number | null;
}

/** A commit's combined status: the roll-up over every context, and a page of them in key order. */
export interface CombinedStatus {
  readonly state: "pending" | "success" | "failure";
  readonly totalCount: number;
  readonly statuses: StatusRecord[];
  /** The context key to continue after. */
  readonly next: string | null;
}

/** A check of Fyrden's runs, and the run it came from while that is kept. */
export interface CheckRunRecord {
  readonly name: string;
  readonly sha: string;
  readonly status: CheckStatus;
  readonly conclusion: CheckConclusion | null;
  readonly attempt: number;
  readonly detailsUrl: string | null;
  readonly updatedAt: number;
  readonly origin: CheckOrigin | null;
  readonly output: CheckOutput | null;
}

/** A page of a commit's checks in the order of their folded names; `next` the name to continue after. */
export interface CheckRunPage {
  readonly totalCount: number;
  readonly checks: CheckRunRecord[];
  readonly next: string | null;
}

export type StatusFailure =
  "forbidden" | "invalid_status" | "commit_not_found" | "status_limit" | "check_limit";

export type StatusAnswer =
  | { readonly ok: true; readonly status: StatusRecord }
  | { readonly ok: false; readonly code: StatusFailure };

/** A check attempt asked for: `startKey` is the caller's stable id for it (a run, job and run attempt). */
export interface CheckStart {
  readonly name: string;
  readonly startKey: string;
  /** Who triggered the run, told when the attempt fails. */
  readonly actor?: string | null;
  /**
   * Start only if the check's current attempt was started with this key
   * (a re-run settling a check its run no longer produces): another run's
   * newer start of the name is left alone, answered `stale_attempt`.
   */
  readonly supersedes?: string;
  /** The days its run is kept (its retention snapshot); absent from a run object of an earlier version. */
  readonly retentionDays?: number;
}

export type CheckStartAnswer =
  | { readonly ok: true; readonly attempt: number; readonly current: boolean }
  | {
      readonly ok: false;
      readonly code:
        | "commit_not_found"
        | "invalid_check"
        | "duplicate_check"
        | "check_limit"
        | "attempt_limit"
        | "stale_attempt";
    };

export interface CheckUpdate {
  readonly sha: string;
  readonly name: string;
  readonly attempt: number;
  readonly status: CheckStatus;
  /** Set exactly when completed; absent reads as null. */
  readonly conclusion?: CheckConclusion | null;
  /** Absent or null keeps the one the check has. */
  readonly detailsUrl?: string | null;
  /** Absent or null keeps the one the check has; a new attempt starts with none. */
  readonly output?: CheckOutput | null;
  /** The start key of the attempt: given, the update applies only while that key holds `attempt`. */
  readonly startKey?: string;
  /** The days its run is kept (its retention snapshot); absent from a run object of an earlier version. */
  readonly retentionDays?: number;
}

export type CheckUpdateResult =
  | "applied"
  | "unchanged"
  | "stale_attempt"
  | "unknown_attempt"
  | "invalid_transition"
  | "invalid_update";

type SummaryRow = {
  sha: string;
  name_key: string;
  source: string;
  name: string;
  kind: "status" | "check";
  attempt: number | null;
  status: CheckStatus;
  conclusion: CheckConclusion | null;
  settled: CheckConclusion | null;
  settled_attempt: number | null;
  settled_actor_id: string | null;
  status_id: number | null;
  actor_id: string | null;
  details_url: string | null;
  updated_at: number;
  output: string | null;
  gen: number;
};

/** What a pull request's checks are worked out from. */
export interface PullHead {
  readonly number: number;
  readonly state: string;
  readonly headSha: string;
  readonly baseRef: string;
  readonly authorId: string;
  readonly authorRoot: string;
}

/** A failing check as `pull_checks` and the feed event name it: the attempt that failed, for a check. */
interface Failing {
  readonly name: string;
  readonly source: CheckSource;
  readonly attempt: number | null;
}

/**
 * What `pull_checks.failing` holds: how many fail, a digest of all of them
 * (so a change past the shown ones is still a change), and the first few.
 */
interface FailingRecord {
  readonly count: number;
  readonly digest: string;
  readonly shown: readonly Failing[];
}

type PullChecksRow = { pr_number: number; head_sha: string; failing: string; holders: string };

type StatusRow = {
  id: number;
  sha: string;
  context: string;
  state: StatusState;
  description: string | null;
  target_url: string | null;
  creator_id: string;
  created_at: number;
};

export class RepoChecks {
  constructor(
    private readonly deps: {
      readonly git: RepoGitStorage;
      readonly events: Pick<RepoEvents, "emitActivity" | "emitToHooks">;
      /** The checks the active rulesets on a base branch require (none when no rule names any). */
      readonly required?: (baseRef: string) => readonly RequiredStatusCheck[];
      /** Whether CI run `runId` is kept, so that a check may name it. */
      readonly runKept?: (runId: string) => boolean;
      /** The cap on `created` events, for one call's starts. */
      readonly createdBudget?: () => InBetweenBudget;
      /** When the commits' facts expire; absent: they never do. */
      readonly expiry?: CheckExpiry;
      /** The days a status posted now is kept: the repository's retention, from its account. */
      readonly statusDays?: () => number;
      /** The days a check of run `runId` is kept when its run object did not say (null: no run). */
      readonly runDays?: (runId: string | null) => number;
      /** In the write's transaction: a status or check on `sha` settled. */
      readonly settled?: (sha: string) => void;
    },
  ) {}

  #gen(sha: string): number {
    return this.deps.expiry?.generation(sha) ?? 0;
  }

  #touch(sha: string, now: number, days: number | undefined): void {
    if (!this.deps.expiry) return;
    this.deps.expiry.touch(sha, now, days ?? this.deps.runDays?.(null) ?? 90);
  }

  #checkDays(item: {
    readonly retentionDays?: number;
    readonly startKey?: string;
  }): number | undefined {
    if (item.retentionDays !== undefined) return item.retentionDays;
    const run = item.startKey === undefined ? null : parseCheckKey(item.startKey);
    return this.deps.runDays?.(run?.runId ?? null);
  }

  /** Posts a status as `caller`, who must still write here; its summary of the context follows it. */
  createStatus(sha: string, input: StatusInput, caller: PullCaller): StatusAnswer {
    // The change admits any role still held; posting needs write.
    if (!atLeast(caller.role, "write")) return { ok: false, code: "forbidden" };
    if (!validStatus(input)) return { ok: false, code: "invalid_status" };
    if (!this.#hasCommit(sha)) return { ok: false, code: "commit_not_found" };
    const key = checkNameKey(input.context);
    // The publisher is who posted it: for a delegated token the agent acting (the first of its
    // act chain), not the user whose rights it uses; that user is kept as the root.
    const source = caller.actor.actChain?.[0] ?? caller.actor.principal;
    const count = (query: string, ...bindings: unknown[]) =>
      this.#exec<{ n: number }>("checks.read", query, ...bindings)[0]?.n ?? 0;
    const gen = this.#gen(sha);
    if (
      count(
        "SELECT count(*) AS n FROM commit_statuses WHERE sha = ? AND context_key = ? AND gen = ?",
        sha,
        key,
        gen,
      ) >= MAX_STATUSES_PER_CONTEXT ||
      count("SELECT count(*) AS n FROM commit_statuses WHERE sha = ? AND gen = ?", sha, gen) >=
        MAX_STATUSES_PER_SHA
    )
      return { ok: false, code: "status_limit" };
    const before = this.#summary(sha, key, source);
    if (
      !before &&
      count(
        "SELECT count(*) AS n FROM check_summaries WHERE sha = ? AND kind = 'status' AND gen = ?",
        sha,
        gen,
      ) >= MAX_SUMMARIES_PER_SHA
    )
      return { ok: false, code: "check_limit" };
    const status = this.#storage().transactionSync(() => {
      const now = this.#now();
      const gen = this.deps.expiry?.claimKey(sha, key, source) ?? 0;
      const [row] = this.#exec<StatusRow>(
        "checks.status",
        `INSERT INTO commit_statuses (sha, context, context_key, state, description, target_url,
           creator_id, creator_root, created_at, gen)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING *`,
        sha,
        input.context,
        key,
        input.state,
        input.description,
        input.targetUrl,
        source,
        caller.root,
        now,
        gen,
      );
      const made = row as StatusRow;
      const { status: state, conclusion } = summaryOfStatus(input.state);
      this.#exec(
        "checks.summary",
        `INSERT INTO check_summaries (sha, name_key, source, name, kind, status, conclusion, settled,
           status_id, details_url, updated_at, gen)
         VALUES (?, ?, ?, ?, 'status', ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (sha, name_key, source) DO UPDATE SET name = excluded.name,
           status = excluded.status, conclusion = excluded.conclusion, settled = excluded.settled,
           status_id = excluded.status_id, details_url = excluded.details_url,
           updated_at = excluded.updated_at`,
        sha,
        key,
        source,
        input.context,
        state,
        conclusion,
        settleStatus(before?.settled ?? null, input.state),
        made.id,
        input.targetUrl,
        now,
        gen,
      );
      this.#touch(sha, now, this.deps.statusDays?.());
      this.reconcileHeads(sha, caller.actor);
      this.deps.settled?.(sha);
      const record = statusRecord(made);
      this.deps.events.emitToHooks("status.created", caller.actor, () => captureStatus(record));
      return record;
    });
    return { ok: true, status };
  }

  /**
   * Starts check attempts of Fyrden's runs on `sha`, one answer per item. A
   * key already started is answered with its attempt, current or not, and
   * changes nothing; a new key makes the next attempt current, keeping the
   * last outcome settled until it completes. A name repeated in the call
   * under another key is refused, so every key answered is recorded.
   */
  startCheckAttempts(sha: string, items: readonly CheckStart[]): CheckStartAnswer[] {
    if (items.length > MAX_CHECK_BATCH)
      throw new RangeError(`check starts come at most ${MAX_CHECK_BATCH} a call`);
    if (!this.#hasCommit(sha)) return items.map(() => ({ ok: false, code: "commit_not_found" }));
    return this.#storage().transactionSync(() => {
      const now = this.#now();
      const named = new Map<string, { startKey: string; answer: CheckStartAnswer }>();
      // The first item that started a new attempt: an answered retry moves nothing.
      let begun: CheckStart | undefined;
      let summaries: number | undefined;
      const budget = this.deps.createdBudget?.();
      const answers = items.map((item): CheckStartAnswer => {
        if (!validStart(item)) return { ok: false, code: "invalid_check" };
        const key = checkNameKey(item.name);
        const earlier = named.get(key);
        if (earlier)
          return earlier.startKey === item.startKey
            ? earlier.answer
            : { ok: false, code: "duplicate_check" };
        const { answer, started } = this.#start(sha, key, item, now, budget, () => {
          summaries ??=
            this.#exec<{ n: number }>(
              "checks.read",
              "SELECT count(*) AS n FROM check_summaries WHERE sha = ? AND kind = 'check' AND gen = ?",
              sha,
              this.#gen(sha),
            )[0]?.n ?? 0;
          if (summaries >= MAX_SUMMARIES_PER_SHA) return false;
          summaries++;
          return true;
        });
        named.set(key, { startKey: item.startKey, answer });
        if (started && !begun) begun = item;
        return answer;
      });
      budget?.save();
      if (begun) this.#touch(sha, now, this.#checkDays(begun));
      return answers;
    });
  }

  /**
   * Applies updates of Fyrden's runs' checks, one result per item. Each is
   * checked against the state the ones before it left; a check's row is
   * written once, with the last state. Only the current attempt moves, and
   * only forward.
   */
  recordCheckUpdates(updates: readonly CheckUpdate[]): CheckUpdateResult[] {
    if (updates.length > MAX_CHECK_BATCH)
      throw new RangeError(`check updates come at most ${MAX_CHECK_BATCH} a call`);
    return this.#storage().transactionSync(() => {
      // `settled` is indexed: a write that leaves it alone does not set it, so the index entry
      // is not rewritten (an intermediate state then costs one row).
      const states = new Map<
        string,
        { row: SummaryRow; dirty: boolean; settledMoved: boolean } | null
      >();
      const results = updates.map((update): CheckUpdateResult => {
        if (!validUpdate(update)) return "invalid_update";
        const conclusion = update.conclusion ?? null;
        const key = checkNameKey(update.name);
        const id = `${update.sha} ${key}`;
        if (!states.has(id)) {
          const row = this.#summary(update.sha, key, FYRDEN_CI_SOURCE);
          states.set(id, row ? { row, dirty: false, settledMoved: false } : null);
        }
        const state = states.get(id);
        if (!state || update.attempt > (state.row.attempt ?? 0)) return "unknown_attempt";
        if (
          update.startKey !== undefined &&
          this.#attemptOf(update.sha, key, update.startKey) !== update.attempt
        )
          return "unknown_attempt";
        if (update.attempt < (state.row.attempt ?? 0)) return "stale_attempt";
        const step = advanceCheck(state.row, { status: update.status, conclusion });
        if (step !== "applied") return step;
        const completed = update.status === "completed";
        state.row = {
          ...state.row,
          status: update.status,
          conclusion,
          details_url: update.detailsUrl ?? state.row.details_url,
          output: update.output ? JSON.stringify(update.output) : state.row.output,
          ...(completed && {
            settled: conclusion,
            settled_attempt: update.attempt,
            settled_actor_id: state.row.actor_id,
          }),
        };
        state.dirty = true;
        state.settledMoved ||= completed;
        return "applied";
      });
      const now = this.#now();
      // Only a completion moves what a pull request's failing checks are.
      const settledOn = new Set<string>();
      for (const state of states.values())
        if (state?.dirty) {
          if (state.settledMoved) settledOn.add(state.row.sha);
          const r = state.row;
          const where = [r.sha, r.name_key, r.source, r.attempt] as const;
          if (state.settledMoved)
            this.#exec(
              "checks.summary",
              `UPDATE check_summaries SET status = ?, conclusion = ?, settled = ?, settled_attempt = ?,
                 settled_actor_id = ?, details_url = ?, output = ?, updated_at = ?
               WHERE sha = ? AND name_key = ? AND source = ? AND attempt = ?`,
              r.status,
              r.conclusion,
              r.settled,
              r.settled_attempt,
              r.settled_actor_id,
              r.details_url,
              r.output,
              now,
              ...where,
            );
          else
            this.#exec(
              "checks.summary",
              `UPDATE check_summaries SET status = ?, conclusion = ?, details_url = ?, output = ?,
                 updated_at = ?
               WHERE sha = ? AND name_key = ? AND source = ? AND attempt = ?`,
              r.status,
              r.conclusion,
              r.details_url,
              r.output,
              now,
              ...where,
            );
        }
      const touched = new Map<string, number | undefined>();
      updates.forEach((update, i) => {
        if (results[i] === "applied") touched.set(update.sha, this.#checkDays(update));
      });
      for (const [sha, days] of touched) this.#touch(sha, now, days);
      for (const state of states.values())
        if (state?.settledMoved) this.#tellCheck("completed", { ...state.row, updated_at: now });
      for (const sha of settledOn) {
        this.reconcileHeads(sha, null);
        this.deps.settled?.(sha);
      }
      return results;
    });
  }

  /**
   * Which of the summaries on a pull request's head count toward its
   * failing checks: with no rule naming required checks, the latest status
   * of each name and every check of Fyrden's runs (the rows the combined
   * status reads). A required-checks rule narrows it to the rows it decides
   * by.
   */
  counts(pull: Pick<PullHead, "number" | "baseRef">) {
    const required = this.deps.required?.(pull.baseRef) ?? [];
    return (rows: readonly CheckSummary[]): readonly CheckSummary[] =>
      required.length === 0 ? countedByDefault(rows) : countedByRequired(required, rows);
  }

  /** In the caller's transaction: reconciles each open pull request whose head is `sha`. */
  reconcileHeads(sha: string, actor: RefActor | null): void {
    const pulls = this.#exec<{
      number: number;
      state: string;
      head_sha: string;
      base_ref: string;
      author_id: string;
      author_root: string;
    }>(
      "checks.read",
      `SELECT number, state, head_sha, base_ref, author_id, author_root FROM pull_requests
       WHERE state = 'open' AND head_sha = ?`,
      sha,
    );
    for (const p of pulls)
      this.reconcile(
        {
          number: p.number,
          state: p.state,
          headSha: p.head_sha,
          baseRef: p.base_ref,
          authorId: p.author_id,
          authorRoot: p.author_root,
        },
        actor,
      );
  }

  /**
   * In the caller's transaction: works out what fails on the pull request's
   * current head (nothing once it is closed) and who holds it (its author,
   * the user its agent acted for, whoever triggered each failing attempt);
   * when that or the head changed, records it and tells the feed, which
   * opens the item for the holders and resolves it for those who left.
   */
  reconcile(pull: PullHead, actor: RefActor | null): void {
    const [before] = this.#exec<PullChecksRow>(
      "checks.read",
      "SELECT * FROM pull_checks WHERE pr_number = ?",
      pull.number,
    );
    let failing: Failing[] = [];
    let holders: string[] = [];
    if (pull.state === "open") {
      const rows = this.#exec<SummaryRow>(
        "checks.read",
        "SELECT * FROM check_summaries WHERE sha = ? AND gen = ?",
        pull.headSha,
        this.#gen(pull.headSha),
      );
      const byKey = new Map(rows.map((row) => [`${row.name_key} ${row.source}`, row]));
      const failed = this.counts(pull)(rows.map(summaryOf))
        .map((summary) => byKey.get(`${checkNameKey(summary.name)} ${summary.source}`))
        .filter((row): row is SummaryRow => row !== undefined && isFailing(row.settled))
        .sort((a, b) =>
          a.name_key === b.name_key
            ? a.source < b.source
              ? -1
              : 1
            : a.name_key < b.name_key
              ? -1
              : 1,
        );
      failing = failed.map((row) => ({
        name: row.name,
        source: row.source,
        attempt: row.settled_attempt,
      }));
      if (failing.length > 0) {
        // The author always; the runs' trigger actors up to a bound, the first by id.
        const actors = [
          ...new Set(failed.flatMap((row) => (row.settled_actor_id ? [row.settled_actor_id] : []))),
        ]
          .sort()
          .slice(0, MAX_TRIGGER_HOLDERS);
        holders = [...new Set([pull.authorId, pull.authorRoot, ...actors])].sort();
      }
    }
    // Bounded, so the record fits a row and the event a queue message whatever names fail.
    const record: FailingRecord = {
      count: failing.length,
      digest: failing.length > 0 ? digestOf(JSON.stringify(failing)) : "",
      shown: failing.slice(0, MAX_FAILING_SHOWN),
    };
    const failingJson = JSON.stringify(record);
    const holdersJson = JSON.stringify(holders);
    // A new head always replaces the row: a status has no attempt, so the same failing entries
    // can stand on two heads.
    const unchanged = before
      ? before.head_sha === pull.headSha &&
        before.failing === failingJson &&
        before.holders === holdersJson
      : record.count === 0;
    if (unchanged) return;
    const previous: string[] = before ? (JSON.parse(before.holders) as string[]) : [];
    const released = previous.filter((id) => !holders.includes(id));
    if (record.count > 0)
      this.#exec(
        "checks.pull",
        `INSERT INTO pull_checks (pr_number, head_sha, failing, holders) VALUES (?, ?, ?, ?)
         ON CONFLICT (pr_number) DO UPDATE SET head_sha = excluded.head_sha,
           failing = excluded.failing, holders = excluded.holders`,
        pull.number,
        pull.headSha,
        failingJson,
        holdersJson,
      );
    else this.#exec("checks.pull", "DELETE FROM pull_checks WHERE pr_number = ?", pull.number);
    this.deps.events.emitActivity("pull_request.checks", actor, {
      number: pull.number,
      sha: pull.headSha,
      failing: record.shown,
      failingCount: record.count,
      holders,
      released,
    });
  }

  /** A pull request's failing checks as a feed item shows them, read live; null when none fail. */
  failingText(number: number): string | null {
    const [row] = this.#exec<PullChecksRow>(
      "checks.read",
      "SELECT * FROM pull_checks WHERE pr_number = ?",
      number,
    );
    if (!row) return null;
    const record = JSON.parse(row.failing) as FailingRecord;
    return `${record.count} failing on ${row.head_sha.slice(0, 7)}: ${record.shown.map((f) => f.name).join(", ")}`;
  }

  /** `sha`'s statuses, newest first, before id `before`. */
  listStatuses(sha: string, before: number | null, limit: number): StatusPage {
    const rows = this.#exec<StatusRow>(
      "checks.read",
      "SELECT * FROM commit_statuses WHERE sha = ? AND gen = ? AND id < ? ORDER BY id DESC LIMIT ?",
      sha,
      this.#gen(sha),
      before ?? Number.MAX_SAFE_INTEGER,
      limit + 1,
    );
    const shown = rows.slice(0, limit);
    return {
      statuses: shown.map(statusRecord),
      next: rows.length > limit ? (shown.at(-1)?.id ?? null) : null,
    };
  }

  /**
   * `sha`'s combined status: each context's latest status, whoever posted it,
   * rolled up as GitHub does (failure if any is failure or error, else
   * pending if there is none or any is pending, else success); the page
   * after context key `after`.
   */
  combinedStatus(sha: string, after: string | null, limit: number): CombinedStatus {
    // Each publisher's summary points at its latest status of a context; the context's latest is
    // the greatest of them. At most the commit's 1,000 status summaries.
    const latest = this.#exec<StatusRow & { context_key: string }>(
      "checks.read",
      `SELECT s.* FROM commit_statuses s
       WHERE s.id IN (
         SELECT max(status_id) FROM check_summaries
         WHERE sha = ? AND kind = 'status' AND gen = ? GROUP BY name_key)`,
      sha,
      this.#gen(sha),
    );
    // Ordered and continued with one comparison (SQLite's would order UTF-8 bytes, which UTF-16
    // comparison does not follow past the Basic Multilingual Plane).
    latest.sort((a, b) =>
      a.context_key < b.context_key ? -1 : a.context_key > b.context_key ? 1 : 0,
    );
    const states = new Set(latest.map((row) => row.state));
    const state =
      states.has("failure") || states.has("error")
        ? "failure"
        : latest.length === 0 || states.has("pending")
          ? "pending"
          : "success";
    const rest = after === null ? latest : latest.filter((row) => row.context_key > after);
    const shown = rest.slice(0, limit);
    return {
      state,
      totalCount: latest.length,
      statuses: shown.map(statusRecord),
      next: rest.length > limit ? (shown.at(-1)?.context_key ?? null) : null,
    };
  }

  /**
   * The checks of Fyrden's runs on `sha`, by folded name, after the check
   * named `after`: reads the commit's summaries (at most 1,000 checks and
   * 1,000 statuses), and two rows more for each check shown (its attempt's
   * key, and the run the key names).
   */
  checkRunsOn(
    sha: string,
    filter: { readonly name?: string; readonly status?: CheckStatus },
    after: string | null,
    limit: number,
  ): CheckRunPage {
    const key = filter.name === undefined ? undefined : checkNameKey(filter.name);
    const matching = this.#exec<SummaryRow>(
      "checks.read",
      "SELECT * FROM check_summaries WHERE sha = ? AND kind = 'check' AND gen = ?",
      sha,
      this.#gen(sha),
    )
      .filter((row) => key === undefined || row.name_key === key)
      .filter((row) => filter.status === undefined || row.status === filter.status)
      // As the combined status orders its contexts: one comparison for the order and the cursor.
      .sort((a, b) => (a.name_key < b.name_key ? -1 : a.name_key > b.name_key ? 1 : 0));
    const from = after === null ? null : checkNameKey(after);
    const rest = from === null ? matching : matching.filter((row) => row.name_key > from);
    const shown = rest.slice(0, limit);
    return {
      totalCount: matching.length,
      checks: shown.map((row) => this.#checkRun(row)),
      // The name, whose length is bounded, not its key, which can be several times as long.
      next: rest.length > limit ? (shown.at(-1)?.name ?? null) : null,
    };
  }

  /**
   * The checks of Fyrden's runs failing on `sha` (`isFailing`) that came
   * from a run still kept, by folded name, at most `limit`: scans the
   * commit's summaries (bounded by `MAX_SUMMARIES_PER_SHA` a kind), reads
   * its failing checks without their output one at a time until `limit`
   * more are found, and at most two rows more for each.
   */
  failingRunChecksOn(
    sha: string,
    limit: number,
  ): { checks: (Omit<CheckRunRecord, "output"> & { origin: CheckOrigin })[]; more: boolean } {
    const cursor = this.#storage().sql.exec<Omit<SummaryRow, "output">>(
      `SELECT sha, name_key, source, name, kind, attempt, status, conclusion, settled,
         settled_attempt, settled_actor_id, status_id, actor_id, details_url, updated_at, gen
       FROM check_summaries WHERE sha = ? AND kind = 'check' AND gen = ?
         AND status = 'completed' AND conclusion IN ('failure', 'error', 'timed_out')
       ORDER BY name_key`,
      sha,
      this.#gen(sha),
    );
    const checks: (Omit<CheckRunRecord, "output"> & { origin: CheckOrigin })[] = [];
    for (const row of cursor) {
      if (!isFailing(row.conclusion)) continue;
      const origin = this.#originOf(row);
      if (!origin) continue;
      if (checks.length === limit) return { checks, more: true };
      checks.push({
        name: row.name,
        sha: row.sha,
        status: row.status,
        conclusion: row.conclusion,
        attempt: row.attempt as number,
        detailsUrl: row.details_url,
        updatedAt: row.updated_at,
        origin,
      });
    }
    return { checks, more: false };
  }

  #checkRun(row: SummaryRow): CheckRunRecord {
    return {
      name: row.name,
      sha: row.sha,
      status: row.status,
      conclusion: row.conclusion,
      attempt: row.attempt as number,
      detailsUrl: row.details_url,
      updatedAt: row.updated_at,
      origin: this.#originOf(row),
      output: row.output === null ? null : (JSON.parse(row.output) as CheckOutput),
    };
  }

  #tellCheck(
    action: "created" | "completed",
    row: SummaryRow,
    admit: () => boolean = () => true,
  ): void {
    this.deps.events.emitToHooks(
      `check_run.${action}`,
      row.actor_id === null ? null : { principal: row.actor_id, via: "api" },
      () => captureCheckRun(this.#checkRun(row)),
      admit,
    );
  }

  #originOf(
    row: Pick<SummaryRow, "sha" | "name_key" | "source" | "attempt" | "gen">,
  ): CheckOrigin | null {
    const [attempt] = this.#exec<{ start_key: string }>(
      "checks.read",
      `SELECT start_key FROM check_attempts
       WHERE sha = ? AND name_key = ? AND source = ? AND attempt = ? AND gen = ?`,
      row.sha,
      row.name_key,
      row.source,
      row.attempt,
      row.gen,
    );
    const origin = attempt && parseCheckKey(attempt.start_key);
    return origin && this.deps.runKept?.(origin.runId) ? origin : null;
  }

  /** Every publisher's summary of every check on `sha`. */
  summariesOn(sha: string): CheckSummary[] {
    return this.#exec<SummaryRow>(
      "checks.read",
      "SELECT * FROM check_summaries WHERE sha = ? AND gen = ? ORDER BY name_key, source",
      sha,
      this.#gen(sha),
    ).map(summaryOf);
  }

  /** Every publisher's summary of each named check on `sha`, names compared folded. */
  summariesFor(sha: string, names: readonly string[]): CheckSummary[] {
    const keys = new Set(names.map(checkNameKey));
    return this.summariesOn(sha).filter((row) => keys.has(checkNameKey(row.name)));
  }

  /** In the start's transaction: one item's answer; `room` says whether a new summary fits. */
  #start(
    sha: string,
    key: string,
    item: CheckStart,
    now: number,
    budget: InBetweenBudget | undefined,
    room: () => boolean,
  ): { readonly answer: CheckStartAnswer; readonly started: boolean } {
    const answered = (answer: CheckStartAnswer) => ({ answer, started: false });
    const source = FYRDEN_CI_SOURCE;
    const row = this.#summary(sha, key, source);
    const known = this.#attemptOf(sha, key, item.startKey);
    if (known !== undefined)
      return answered({ ok: true, attempt: known, current: row?.attempt === known });
    if (item.supersedes !== undefined) {
      const replaced = this.#attemptOf(sha, key, item.supersedes);
      if (replaced === undefined || replaced !== row?.attempt)
        return answered({ ok: false, code: "stale_attempt" });
    }
    const attempt = (row?.attempt ?? 0) + 1;
    if (attempt > MAX_CHECK_ATTEMPTS) return answered({ ok: false, code: "attempt_limit" });
    if (!row && !room()) return answered({ ok: false, code: "check_limit" });
    const gen = this.deps.expiry?.claimKey(sha, key, source) ?? 0;
    this.#exec(
      "checks.attempt",
      `INSERT INTO check_attempts (sha, name_key, source, attempt, start_key, gen)
       VALUES (?, ?, ?, ?, ?, ?)`,
      sha,
      key,
      source,
      attempt,
      item.startKey,
      gen,
    );
    const [started] = this.#exec<SummaryRow>(
      "checks.summary",
      `INSERT INTO check_summaries (sha, name_key, source, name, kind, attempt, status, actor_id,
         updated_at, gen)
       VALUES (?, ?, ?, ?, 'check', ?, 'queued', ?, ?, ?)
       ON CONFLICT (sha, name_key, source) DO UPDATE SET name = excluded.name,
         attempt = excluded.attempt, status = 'queued', conclusion = NULL,
         actor_id = excluded.actor_id, details_url = NULL, output = NULL,
         updated_at = excluded.updated_at
       RETURNING *`,
      sha,
      key,
      source,
      item.name,
      attempt,
      item.actor ?? null,
      now,
      gen,
    );
    const run = parseCheckKey(item.startKey);
    this.#tellCheck("created", started as SummaryRow, () => !run || !budget || budget.admit(run));
    return { answer: { ok: true, attempt, current: true }, started: true };
  }

  #attemptOf(sha: string, key: string, startKey: string): number | undefined {
    return this.#exec<{ attempt: number }>(
      "checks.read",
      `SELECT attempt FROM check_attempts
       WHERE sha = ? AND name_key = ? AND source = ? AND start_key = ? AND gen = ?`,
      sha,
      key,
      FYRDEN_CI_SOURCE,
      startKey,
      this.#gen(sha),
    )[0]?.attempt;
  }

  #summary(sha: string, key: string, source: CheckSource): SummaryRow | undefined {
    return this.#exec<SummaryRow>(
      "checks.read",
      "SELECT * FROM check_summaries WHERE sha = ? AND name_key = ? AND source = ? AND gen = ?",
      sha,
      key,
      source,
      this.#gen(sha),
    )[0];
  }

  /** Whether `sha` names a commit this repository has (a fork pull request's head included). */
  #hasCommit(sha: string): boolean {
    if (!isFullSha(sha)) return false;
    const [row] = this.deps.git.commitGraph.readSync([oidFromHex(sha) as Oid], "verified");
    return row?.state === "verified";
  }

  #storage() {
    return this.deps.git.context.storage;
  }

  #now() {
    return this.deps.git.context.now();
  }

  #exec<T extends Record<string, SqlStorageValue>>(
    op: string,
    query: string,
    ...bindings: unknown[]
  ): T[] {
    const cursor = this.#storage().sql.exec<T>(query, ...bindings);
    const rows = cursor.toArray();
    if (cursor.rowsWritten > 0)
      this.deps.git.context.metrics.count(
        "do.rows_written",
        { class: this.deps.git.context.doClass, op },
        cursor.rowsWritten,
      );
    return rows;
  }
}

function validStatus(input: StatusInput): boolean {
  return (
    STATUS_STATES.includes(input.state) &&
    typeof input.context === "string" &&
    checkText(input.context, MAX_CHECK_NAME_LENGTH).ok &&
    // A description may be empty: clients send "" for none.
    (input.description === null ||
      input.description === "" ||
      (typeof input.description === "string" &&
        checkText(input.description, MAX_STATUS_DESCRIPTION_LENGTH).ok)) &&
    (input.targetUrl === null ||
      (typeof input.targetUrl === "string" && targetUrl(input.targetUrl).ok))
  );
}

function validStart(item: CheckStart): boolean {
  return (
    typeof item === "object" &&
    item !== null &&
    typeof item.name === "string" &&
    checkText(item.name, MAX_CHECK_NAME_LENGTH).ok &&
    typeof item.startKey === "string" &&
    checkText(item.startKey, MAX_CHECK_NAME_LENGTH).ok &&
    (item.supersedes === undefined ||
      (typeof item.supersedes === "string" &&
        checkText(item.supersedes, MAX_CHECK_NAME_LENGTH).ok)) &&
    (item.actor === undefined || item.actor === null || typeof item.actor === "string") &&
    validDays(item.retentionDays)
  );
}

const validDays = (days: unknown) =>
  days === undefined ||
  (Number.isSafeInteger(days) &&
    (days as number) >= MIN_RETENTION_DAYS &&
    (days as number) <= MAX_RETENTION_DAYS);

/** Whether an item has the shape of an update; any other is refused alone, never thrown on. */
function validUpdate(update: CheckUpdate): boolean {
  if (typeof update !== "object" || update === null) return false;
  const { conclusion = null, detailsUrl = null, output = null } = update;
  return (
    typeof update.sha === "string" &&
    isFullSha(update.sha) &&
    typeof update.name === "string" &&
    checkText(update.name, MAX_CHECK_NAME_LENGTH).ok &&
    Number.isSafeInteger(update.attempt) &&
    update.attempt >= 1 &&
    (update.startKey === undefined ||
      (typeof update.startKey === "string" &&
        checkText(update.startKey, MAX_CHECK_NAME_LENGTH).ok)) &&
    validDays(update.retentionDays) &&
    CHECK_STATUSES.includes(update.status) &&
    (conclusion === null || CHECK_CONCLUSIONS.includes(conclusion)) &&
    (detailsUrl === null || (typeof detailsUrl === "string" && targetUrl(detailsUrl).ok)) &&
    (output === null || isCheckOutput(output))
  );
}

function summaryOf(row: SummaryRow): CheckSummary {
  return {
    name: row.name,
    source: row.source,
    kind: row.kind,
    attempt: row.attempt,
    statusId: row.status_id,
    status: row.status,
    conclusion: row.conclusion,
    detailsUrl: row.details_url,
    updatedAt: row.updated_at,
  };
}

function statusRecord(row: StatusRow): StatusRecord {
  return {
    id: row.id,
    sha: row.sha,
    state: row.state,
    context: row.context,
    description: row.description,
    targetUrl: row.target_url,
    creator: row.creator_id,
    createdAt: row.created_at,
  };
}
