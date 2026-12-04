import type { Logger, Metrics } from "@fyrden/adapters-cloudflare/obs";
import type { WakeOutcome } from "../do/run/reservations.js";
import { mayTake, serves, tookItsTask } from "./access.js";

/** An account's waiting runs a wake for any repository reads at most, oldest first. Proposed. */
export const WAKE_SCAN = 64;
/** Runs one wake asks to check their waiting jobs again at most. Proposed. */
export const WAKE_RUNS = 8;

export interface WakeTarget {
  readonly accountId: string;
  readonly runnerId: number;
  readonly now: number;
  /** Only runs of these repositories, just added to the runner's list: each one's oldest. */
  readonly repoIds?: readonly string[];
}

/**
 * The runs a wake may ask (`?1` the runner, `?2` its account, `?3` now; for
 * given repositories, `?4` their ids as a JSON array): the account's oldest
 * `WAKE_SCAN` waiting runs, or each repository's oldest `WAKE_RUNS` of fork
 * and of other jobs apart, the runner and the repository's owner checked on
 * those alone. At most `WAKE_SCAN`, or 2 × `WAKE_RUNS` per repository, rows
 * are read whatever the account's backlog.
 */
export function wakeQuery(forRepos: boolean): string {
  const candidates = forRepos
    ? // The repositories drive the join, and each window is read through the index.
      `SELECT c.* FROM json_each(?4) v CROSS JOIN (SELECT 0 AS fork UNION ALL SELECT 1) k
         CROSS JOIN ci_waiting_runs c
       WHERE c.run_id IN (SELECT run_id FROM ci_waiting_runs INDEXED BY ci_waiting_runs_repo
         WHERE account_id = ?2 AND repo_id = v.value AND fork = k.fork
         ORDER BY listed_at, run_id LIMIT ${WAKE_RUNS})`
    : `SELECT * FROM ci_waiting_runs INDEXED BY ci_waiting_runs_account
       WHERE account_id = ?2 ORDER BY listed_at, run_id LIMIT ${WAKE_SCAN}`;
  return `SELECT w.run_id, w.listed_at FROM (${candidates}) w
    JOIN ci_runners r ON r.id = ?1 AND r.account_id = ?2
    WHERE (r.allows_public = 1 OR r.allows_forks = 1)
      AND ${serves("r", "?3")} AND NOT ${tookItsTask("r")}
      AND EXISTS (SELECT 1 FROM repos o WHERE o.id = w.repo_id AND o.owner_id = r.account_id)
      AND ${mayTake("r", "w.repo_id", "w.fork")}
    ORDER BY w.listed_at, w.run_id LIMIT ${WAKE_RUNS}`;
}

/** A gone run's row, as the wake read it: a run listed again since keeps its row. */
export const DROP_GONE_SQL = "DELETE FROM ci_waiting_runs WHERE run_id = ?1 AND listed_at = ?2";

export type WakeCounts = Readonly<Record<WakeOutcome | "failed", number>>;

/**
 * Has the runs of the account waiting on a runner like `runnerId` check
 * their jobs again now, rather than at their next dispatch resync: up to
 * `WAKE_RUNS` that the runner, serving and opted in to public or fork jobs,
 * may take, of the account's oldest `WAKE_SCAN` waiting runs, or of each
 * repository's oldest `WAKE_RUNS` in `repoIds`. A run that is gone is taken
 * off the list. Never throws: a run not woken is checked at its resync.
 */
export async function wakeWaitingRuns(
  env: Env,
  target: WakeTarget,
  metrics: Metrics,
  log: Logger,
): Promise<WakeCounts> {
  const counts = { woken: 0, idle: 0, gone: 0, failed: 0 };
  try {
    const db = env.DIRECTORY.withSession("first-primary");
    metrics.count("d1.query", { db: "directory", op: "ci_wake_read" });
    const { results } = await db
      .prepare(wakeQuery(target.repoIds !== undefined))
      .bind(
        target.runnerId,
        target.accountId,
        target.now,
        ...(target.repoIds === undefined ? [] : [JSON.stringify(target.repoIds)]),
      )
      .all<{ run_id: string; listed_at: number }>();
    const answers = await Promise.allSettled(
      results.map((w) => env.RUN.getByName(w.run_id).wakeWaiting() as Promise<WakeOutcome>),
    );
    const gone: [string, number][] = [];
    answers.forEach((answer, i) => {
      const row = results[i] as { run_id: string; listed_at: number };
      if (answer.status === "rejected") {
        counts.failed++;
        return;
      }
      counts[answer.value]++;
      if (answer.value === "gone") gone.push([row.run_id, row.listed_at]);
    });
    if (counts.failed > 0)
      log.warn("some waiting runs were not woken", { accountId: target.accountId, ...counts });
    if (gone.length > 0) {
      metrics.count("d1.query", { db: "directory", op: "ci_wake_drop" }, gone.length);
      await db.batch(gone.map(([runId, at]) => db.prepare(DROP_GONE_SQL).bind(runId, at)));
    }
  } catch (error) {
    counts.failed++;
    log.warn("waking waiting runs failed", {
      accountId: target.accountId,
      runnerId: target.runnerId,
      error: error instanceof Error ? error.message : String(error),
    });
  }
  for (const [outcome, n] of Object.entries(counts))
    if (n > 0) metrics.count("ci.runs_woken", { outcome }, n);
  return counts;
}
