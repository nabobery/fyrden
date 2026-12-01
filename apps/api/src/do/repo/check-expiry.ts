import type { RepoGitStorage } from "@fyrden/adapters-cloudflare/git";
import { keptRetentionDays } from "@fyrden/domain";

/*
 * When a commit's checks and statuses expire. Facts are grouped by commit:
 * every status write, check start, check update and run report moves the
 * commit's anchor (the later one wins, with the days its write was kept), and
 * the commit is due once `anchor + min(days, the deployment's value now)`
 * has passed, unless a pull request has had it as its head continuously since
 * before then, or a run with an incomplete latest attempt holds it. A due
 * commit is expired in one transaction (its generation moves on, so reads
 * stop seeing its facts at once) and its rows are then deleted a page at a
 * time; a write meanwhile starts the new generation, which the purge leaves
 * alone. `pull_checks` is not touched.
 */

const DAY_MS = 24 * 60 * 60 * 1000;

/** What one prune slice may do. Proposed. */
export const CHECKS_PRUNE_POLICY = {
  /** Candidate commits one slice examines at most. */
  candidates: 200,
  /** Rows one slice deletes at most, across the commits it purges. */
  rows: 2_000,
  /** Commits one backfill slice anchors at most. */
  backfill: 200,
  /** Expired commits whose rows are all gone one slice finishes at most. */
  markers: 50,
  /** Held commits one slice checks against their runs at most. */
  holds: 20,
  /** How long a hold stands before its runs are asked again. */
  holdCheckMs: 24 * 60 * 60 * 1000,
} as const;

/** The run states in which a run's latest attempt has not completed. */
const ACTIVE = "('waiting', 'queued', 'pending', 'in_progress')";

type ExpiryRow = {
  sha: string;
  anchor_at: number | null;
  retention_days: number;
  open_prs: number;
  open_since: number | null;
  returned: number;
  held: number;
  gen: number;
  purge_gen: number | null;
  held_check_at: number | null;
};

/** What one slice examined and did, for its caller's next run and for tests. */
export interface PruneSlice {
  readonly examined: number;
  readonly expired: number;
  readonly deleted: number;
  /** Rows its queries read, as SQLite counts them. */
  readonly read: number;
  /** When the next slice is due; null when nothing is left to expire or delete. */
  readonly nextAt: number | null;
}

export class CheckExpiry {
  constructor(
    private readonly deps: {
      readonly git: RepoGitStorage;
      /** The deployment's run retention in days now. */
      readonly deploymentDays: () => number;
      /** Asks for the prune job to run at `at` (sooner than any it is due at). */
      readonly schedule: (at: number) => void;
      /** When the schema upgrade that began expiring checks ran (its backfill's time). */
      readonly upgradeAt: () => number;
    },
  ) {}

  get #sql() {
    return this.deps.git.context.storage.sql;
  }

  #read = 0;

  #exec<T extends Record<string, SqlStorageValue>>(query: string, ...bindings: unknown[]) {
    const cursor = this.#sql.exec<T>(query, ...bindings);
    const rows = cursor.toArray();
    this.#read += cursor.rowsRead;
    return { rows, written: cursor.rowsWritten };
  }

  #count(op: string, rows: number): void {
    if (rows > 0)
      this.deps.git.context.metrics.count(
        "do.rows_written",
        { class: this.deps.git.context.doClass, op },
        rows,
      );
  }

  #row(sha: string): ExpiryRow | undefined {
    return this.#sql.exec<ExpiryRow>("SELECT * FROM check_expiry WHERE sha = ?", sha).toArray()[0];
  }

  /**
   * The generation of `sha`'s facts that reads see: every other is expired.
   * A commit past its deadline is expired here, before it is read or written,
   * whether or not the prune job has run yet. A commit with facts the
   * upgrade's backfill has not reached is anchored by its rule first, so it
   * is due as it would have been; the hold its runs keep applies after that,
   * so facts already due expire before it.
   */
  generation(sha: string): number {
    const row = this.#row(sha);
    if (row) return this.#current(row);
    return this.deps.git.context.storage.transactionSync(() =>
      this.#backfillSha(sha, () => this.deps.upgradeAt()),
    );
  }

  #current(row: ExpiryRow): number {
    const now = this.deps.git.context.now();
    if (!this.#due(row, now)) return row.gen;
    this.deps.git.context.storage.transactionSync(() => this.#expireRow(row.sha));
    this.#scheduleBy(now);
    return row.gen + 1;
  }

  #due(row: ExpiryRow, now: number): boolean {
    if (row.anchor_at === null || row.held === 1) return false;
    const deadline = this.#deadline(row);
    return deadline <= now && !this.#openThrough(row, deadline);
  }

  /** In a transaction: moves `sha` to its next generation, the current one to be deleted. */
  #expireRow(sha: string): void {
    // A purge still under way covers the older generations too: it deletes up to `purge_gen`.
    this.#sql.exec(
      `UPDATE check_expiry SET anchor_at = NULL, returned = 0, purge_gen = gen, gen = gen + 1
       WHERE sha = ?`,
      sha,
    );
    this.#count("checks.expiry", 1);
  }

  /**
   * In the write's transaction, before a fact of `(sha, name_key, source)`
   * is written: drops that check's expired rows (one summary and at most
   * `MAX_CHECK_ATTEMPTS` attempts) so the new generation's keys are free.
   * Returns the generation to write.
   */
  claimKey(sha: string, key: string, source: string): number {
    const gen = this.generation(sha);
    if (gen === 0) return 0;
    let rows = 0;
    rows += this.#sql.exec(
      "DELETE FROM check_summaries WHERE sha = ? AND name_key = ? AND source = ? AND gen < ?",
      sha,
      key,
      source,
      gen,
    ).rowsWritten;
    rows += this.#sql.exec(
      "DELETE FROM check_attempts WHERE sha = ? AND name_key = ? AND source = ? AND gen < ?",
      sha,
      key,
      source,
      gen,
    ).rowsWritten;
    this.#count("checks.expiry", rows);
    return gen;
  }

  /**
   * In a write's transaction: activity on `sha` at `at`, kept `days`. The
   * later anchor wins, with its days; a commit that had no live facts starts
   * one now. A new row counts the open pull requests with it as their head,
   * open since `openSince` (now: when a head became open is not known, and a
   * report's own time may be long past).
   * A held commit's anchor moves too; its deadline is scheduled at release.
   */
  touch(
    sha: string,
    at: number,
    days: number,
    openSince: number = this.deps.git.context.now(),
    held = false,
  ): void {
    const { rowsWritten } = this.#sql.exec(
      `INSERT INTO check_expiry (sha, anchor_at, retention_days, open_prs, open_since, held,
         held_check_at)
       SELECT ?1, ?2, ?3, n, CASE WHEN n > 0 THEN ?4 END, ?5, CASE WHEN ?5 = 1 THEN ?6 END
       FROM (SELECT count(*) AS n FROM pull_requests WHERE state = 'open' AND head_sha = ?1)
       WHERE true
       ON CONFLICT (sha) DO UPDATE SET
         retention_days = CASE WHEN anchor_at IS NULL OR excluded.anchor_at >= anchor_at
           THEN excluded.retention_days ELSE retention_days END,
         anchor_at = max(coalesce(anchor_at, excluded.anchor_at), excluded.anchor_at)
       WHERE anchor_at IS NULL OR excluded.anchor_at > anchor_at
         OR (excluded.anchor_at = anchor_at AND excluded.retention_days <> retention_days)`,
      sha,
      at,
      days,
      openSince,
      held ? 1 : 0,
      this.deps.git.context.now() + CHECKS_PRUNE_POLICY.holdCheckMs,
    );
    if (rowsWritten === 0) return;
    this.#count("checks.expiry", rowsWritten);
    // An open head kept for becoming open before its deadline, which this write moved earlier
    // than that: evaluated again by the next slice.
    const { rowsWritten: reflagged } = this.#sql.exec(
      `UPDATE check_expiry SET returned = 1
       WHERE sha = ? AND open_prs > 0 AND returned = 0 AND anchor_at IS NOT NULL
         AND open_since > anchor_at + min(retention_days, ?) * 86400000`,
      sha,
      this.deps.deploymentDays(),
    );
    this.#count("checks.expiry", reflagged);
    const row = this.#row(sha);
    if (row?.held === 1 && row.held_check_at !== null) this.#scheduleBy(row.held_check_at);
    else this.#scheduleUnheld(sha);
  }

  #scheduleUnheld(sha: string): void {
    const row = this.#row(sha);
    if (row && row.held === 0 && row.anchor_at !== null) this.#scheduleBy(this.#deadline(row));
  }

  /**
   * In a run report's transaction: a completed run moves the anchor to when
   * it completed, kept its own days (the later anchor wins, whatever order
   * reports come in); run(s) on `sha` hold it while any has an incomplete
   * latest attempt.
   */
  runReported(
    sha: string,
    report: { readonly completedAt: number | null; readonly days: number; readonly at: number },
  ): void {
    // Facts already past their deadline expire before the report moves or holds them; facts the
    // backfill has not reached are anchored by its rule first, so a run's older completion cannot
    // make them due.
    this.generation(sha);
    const active = this.#active(sha);
    if (report.completedAt !== null || !this.#row(sha))
      this.touch(sha, report.completedAt ?? report.at, report.days, undefined, active);
    this.#settleHold(sha, active);
  }

  /** In the transaction forgetting a run of `sha`: its hold ends with its last incomplete run. */
  runForgotten(sha: string): void {
    this.#settleHold(sha, this.#active(sha));
  }

  #active(sha: string): boolean {
    return (
      this.#sql
        .exec<{ n: number }>(
          `SELECT count(*) AS n FROM ci_runs WHERE sha = ? AND status IN ${ACTIVE}`,
          sha,
        )
        .one().n > 0
    );
  }

  #settleHold(sha: string, active: boolean): void {
    const { rowsWritten } = this.#sql.exec(
      "UPDATE check_expiry SET held = ?, held_check_at = ? WHERE sha = ? AND held <> ?",
      active ? 1 : 0,
      active ? this.deps.git.context.now() + CHECKS_PRUNE_POLICY.holdCheckMs : null,
      sha,
      active ? 1 : 0,
    );
    this.#count("checks.expiry", rowsWritten);
    if (rowsWritten === 0) return;
    if (active) this.#scheduleBy(this.deps.git.context.now() + CHECKS_PRUNE_POLICY.holdCheckMs);
    else {
      this.#dropBare(sha);
      this.#scheduleUnheld(sha);
    }
  }

  /**
   * A released commit with no anchor and no purge left is the marker its hold kept past the
   * purge: nothing else selects it, so it goes. Not while a summary stands (every fact has one),
   * since its generation must not start again under live facts.
   */
  #dropBare(sha: string): void {
    const { rowsWritten } = this.#sql.exec(
      `DELETE FROM check_expiry
       WHERE sha = ?1 AND held = 0 AND anchor_at IS NULL AND purge_gen IS NULL
         AND NOT EXISTS (SELECT 1 FROM check_summaries WHERE sha = ?1)`,
      sha,
    );
    this.#count("checks.expiry", rowsWritten);
  }

  #deadline(row: Pick<ExpiryRow, "anchor_at" | "retention_days">): number {
    return (
      (row.anchor_at as number) +
      keptRetentionDays(row.retention_days, this.deps.deploymentDays()) * DAY_MS
    );
  }

  #openThrough(row: ExpiryRow, deadline: number): boolean {
    return row.open_prs > 0 && row.open_since !== null && row.open_since <= deadline;
  }

  #scheduleBy(at: number): void {
    this.deps.schedule(at);
  }

  /**
   * One slice of the prune job at `now`: deletes expired rows (at most
   * `rows`), then expires due commits (at most `candidates` examined), each
   * expiry its own transaction. Bounded however many commits are exempt.
   */
  slice(
    now: number,
    policy: { candidates: number; rows: number } = CHECKS_PRUNE_POLICY,
  ): PruneSlice {
    this.#read = 0;
    this.#markersLeft = CHECKS_PRUNE_POLICY.markers;
    let deleted = this.#purge(policy.rows);
    const deployment = this.deps.deploymentDays();
    // Heads kept as open before their deadline, which a lower deployment value moved earlier
    // than when they became open: evaluated again with the candidates.
    const { written: reflagged } = this.#exec(
      `UPDATE check_expiry SET returned = 1 WHERE sha IN (
         SELECT sha FROM check_expiry
         WHERE open_prs > 0 AND returned = 0 AND held = 0 AND anchor_at IS NOT NULL
           AND open_since - anchor_at > ? LIMIT ?)`,
      deployment * DAY_MS,
      policy.candidates,
    );
    this.#count("checks.expiry", reflagged);
    let examined = 0;
    let expired = 0;
    const seen = new Set<string>();
    const due = (query: string, bound: number) =>
      this.#exec<{ sha: string }>(query, bound, policy.candidates).rows;
    const candidates = [
      ...due(
        `SELECT sha FROM check_expiry
         WHERE anchor_at IS NOT NULL AND (open_prs = 0 OR returned = 1) AND held = 0
           AND anchor_at + retention_days * 86400000 <= ?
         ORDER BY anchor_at + retention_days * 86400000 LIMIT ?`,
        now,
      ),
      ...due(
        `SELECT sha FROM check_expiry
         WHERE anchor_at IS NOT NULL AND (open_prs = 0 OR returned = 1) AND held = 0
           AND anchor_at <= ?
         ORDER BY anchor_at LIMIT ?`,
        now - deployment * DAY_MS,
      ),
    ];
    for (const { sha } of candidates) {
      if (seen.has(sha) || examined >= policy.candidates) continue;
      seen.add(sha);
      examined++;
      if (this.#expire(sha, now)) expired++;
    }
    if (expired > 0) deleted += this.#purge(Math.max(0, policy.rows - deleted));
    const nextAt = this.#nextAt(now, deployment);
    return { examined, expired, deleted, read: this.#read, nextAt };
  }

  #expire(sha: string, now: number): boolean {
    return this.deps.git.context.storage.transactionSync(() => {
      const [row] = this.#exec<ExpiryRow>("SELECT * FROM check_expiry WHERE sha = ?", sha).rows;
      if (!row || row.anchor_at === null || row.held === 1) return false;
      const deadline = this.#deadline(row);
      if (this.#openThrough(row, deadline)) {
        // Back on an open head before its facts expired: kept while that head stays open.
        if (row.returned === 1) {
          this.#sql.exec("UPDATE check_expiry SET returned = 0 WHERE sha = ?", sha);
          this.#count("checks.expiry", 1);
        }
        return false;
      }
      if (deadline > now) return false;
      this.#expireRow(sha);
      return true;
    });
  }

  #markersLeft: number = CHECKS_PRUNE_POLICY.markers;

  #purge(budget: number): number {
    let deleted = 0;
    while (deleted < budget && this.#markersLeft > 0) {
      const [row] = this.#exec<{ sha: string; purge_gen: number; anchor_at: number | null }>(
        "SELECT sha, purge_gen, anchor_at FROM check_expiry WHERE purge_gen IS NOT NULL LIMIT 1",
      ).rows;
      if (!row) break;
      const done = this.deps.git.context.storage.transactionSync(() => {
        let left = budget - deleted;
        // Each by its whole key, so the delete looks rows up rather than reading the commit's.
        for (const [table, key] of [
          ["check_attempts", "sha, name_key, source, attempt"],
          ["commit_statuses", "id"],
          ["check_summaries", "sha, name_key, source"],
        ] as const) {
          if (left <= 0) return false;
          const { written: rowsWritten } = this.#exec(
            `DELETE FROM ${table} WHERE (${key}) IN (
               SELECT ${key} FROM ${table} WHERE sha = ?1 AND gen <= ?2 LIMIT ?3)`,
            row.sha,
            row.purge_gen,
            left,
          );
          this.#count("checks.expiry", rowsWritten);
          deleted += rowsWritten;
          left -= rowsWritten;
          if (left <= 0) return false;
        }
        const gone = this.#sql.exec(
          "DELETE FROM check_expiry WHERE sha = ? AND anchor_at IS NULL AND held = 0",
          row.sha,
        ).rowsWritten;
        if (gone === 0)
          this.#sql.exec("UPDATE check_expiry SET purge_gen = NULL WHERE sha = ?", row.sha);
        this.#count("checks.expiry", 1);
        this.#markersLeft--;
        return true;
      });
      if (!done) break;
    }
    return deleted;
  }

  /**
   * Schedules the prune job by the earliest deadline under the deployment's
   * value now: a new instance (a deploy, which may lower it) calls it, so a
   * lowered value shortens facts already stored. Writes only when that is
   * sooner than the job's own time.
   */
  rearm(now: number): void {
    const at = this.#nextAt(now, this.deps.deploymentDays());
    if (at !== null) this.#scheduleBy(at);
  }

  #nextAt(now: number, deployment: number): number | null {
    const purging = this.#exec("SELECT 1 FROM check_expiry WHERE purge_gen IS NOT NULL LIMIT 1")
      .rows.length;
    if (purging > 0) return now;
    // An open head that became open after a deadline a lower deployment value moved earlier.
    const reopened = this.#exec(
      `SELECT 1 FROM check_expiry
       WHERE open_prs > 0 AND returned = 0 AND held = 0 AND anchor_at IS NOT NULL
         AND open_since - anchor_at > ? LIMIT 1`,
      deployment * DAY_MS,
    ).rows.length;
    if (reopened > 0) return now;
    const [byDays] = this.#exec<{ at: number }>(
      `SELECT anchor_at + retention_days * 86400000 AS at FROM check_expiry
         WHERE anchor_at IS NOT NULL AND (open_prs = 0 OR returned = 1) AND held = 0
         ORDER BY anchor_at + retention_days * 86400000 LIMIT 1`,
    ).rows;
    const [byAnchor] = this.#exec<{ at: number }>(
      `SELECT anchor_at AS at FROM check_expiry
         WHERE anchor_at IS NOT NULL AND (open_prs = 0 OR returned = 1) AND held = 0
         ORDER BY anchor_at LIMIT 1`,
    ).rows;
    const [byHold] = this.#exec<{ at: number }>(
      `SELECT held_check_at AS at FROM check_expiry WHERE held = 1 AND held_check_at IS NOT NULL
         ORDER BY held_check_at LIMIT 1`,
    ).rows;
    const times = [
      ...(byDays ? [byDays.at] : []),
      ...(byAnchor ? [byAnchor.at + deployment * DAY_MS] : []),
      ...(byHold ? [byHold.at] : []),
    ];
    return times.length === 0 ? null : Math.max(now, Math.min(...times));
  }

  /**
   * Held commits whose hold has stood `holdCheckMs` since it was last
   * confirmed, at most `limit`, with their runs to ask: a run that can no
   * longer report (erased, or a hold a restore brought back) would hold its
   * commit for ever.
   */
  holdsToCheck(
    now: number,
    limit: number = CHECKS_PRUNE_POLICY.holds,
  ): { readonly sha: string; readonly runIds: string[] }[] {
    return this.#sql
      .exec<{ sha: string }>(
        `SELECT sha FROM check_expiry WHERE held = 1 AND held_check_at <= ?
         ORDER BY held_check_at LIMIT ?`,
        now,
        limit,
      )
      .toArray()
      .map(({ sha }) => ({
        sha,
        runIds: this.#sql
          .exec<{ run_id: string }>(
            `SELECT run_id FROM ci_runs WHERE sha = ? AND status IN ${ACTIVE}
             ORDER BY run_id LIMIT 20`,
            sha,
          )
          .toArray()
          .map((r) => r.run_id),
      }));
  }

  /** After its runs were asked: a hold still standing is asked again `holdCheckMs` later. */
  holdChecked(sha: string, now: number): void {
    this.#settleHold(sha, this.#active(sha));
    const { rowsWritten } = this.#sql.exec(
      "UPDATE check_expiry SET held_check_at = ? WHERE sha = ? AND held = 1",
      now + CHECKS_PRUNE_POLICY.holdCheckMs,
      sha,
    );
    this.#count("checks.expiry", rowsWritten);
  }

  /**
   * In a transaction: anchors `sha` at its newest current fact's own time,
   * kept the deployment's days, unless a write since the upgrade anchored
   * it at that time or later (a write's anchor and its summary share one
   * time, so its own days stand). An open head counts as open since
   * `upgradeAt`, or its pull request's last change if later, and is
   * evaluated by the next slice. Facts that anchor makes due expire before
   * the commit's runs hold it. Returns the generation reads see.
   */
  #backfillSha(sha: string, upgradeAt: () => number): number {
    this.#anchorBackfilled(sha, upgradeAt);
    const row = this.#row(sha);
    if (!row) return 0;
    const gen = this.#current(row);
    this.#settleHold(sha, this.#active(sha));
    return gen;
  }

  #anchorBackfilled(sha: string, upgradeAt: () => number): void {
    const [facts] = this.#sql
      .exec<{ newest: number | null }>(
        `SELECT max(s.updated_at) AS newest FROM check_summaries s
         WHERE s.sha = ?1 AND s.gen = coalesce((SELECT gen FROM check_expiry WHERE sha = ?1), 0)`,
        sha,
      )
      .toArray();
    const newest = facts?.newest ?? null;
    if (newest === null) return;
    const row = this.#row(sha);
    if (row?.anchor_at != null && row.anchor_at >= newest) return;
    const pulled =
      this.#sql
        .exec<{ at: number | null }>(
          "SELECT max(updated_at) AS at FROM pull_requests WHERE state = 'open' AND head_sha = ?",
          sha,
        )
        .one().at ?? upgradeAt();
    this.touch(sha, newest, this.deps.deploymentDays(), Math.max(upgradeAt(), pulled));
    this.#sql.exec("UPDATE check_expiry SET returned = 1 WHERE sha = ? AND open_prs > 0", sha);
  }

  /**
   * One slice of the upgrade's backfill: anchors each commit with facts,
   * after `cursor` by sha, at its newest summary's own time, kept the
   * deployment's days; a write since the upgrade (a status, a check, a run's
   * report) keeps its anchor when later. When a head became open was not recorded before, so an open
   * head counts as open since `upgradeAt`, or its pull request's last change
   * if later. The next cursor, or null once every commit is anchored.
   */
  backfill(
    cursor: string,
    upgradeAt: number,
    limit: number = CHECKS_PRUNE_POLICY.backfill,
  ): string | null {
    return this.deps.git.context.storage.transactionSync(() => {
      const shas = this.#sql
        .exec<{ sha: string }>(
          "SELECT DISTINCT sha FROM check_summaries WHERE sha > ? ORDER BY sha LIMIT ?",
          cursor,
          limit,
        )
        .toArray();
      for (const { sha } of shas) this.#backfillSha(sha, () => upgradeAt);
      return shas.length < limit ? null : (shas.at(-1)?.sha ?? null);
    });
  }
}
