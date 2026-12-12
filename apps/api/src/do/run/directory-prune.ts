import type { SliceResult } from "@fyrden/adapters-cloudflare/git";
import type { Metrics } from "@fyrden/adapters-cloudflare/obs";
import { EPHEMERAL_REPORT_MS } from "../../runner/registry.js";

/** Rows of one table one slice of the prune touches at most. */
export const DIRECTORY_PRUNE_PAGE = 100;

/**
 * `pending`: the run's pending jobs and its place among the waiting runs, at
 * once. `late_pending`: once the late window has passed, any a dispatch write
 * or a reservation's read in flight at the erasure wrote after the first pass. `tasks`: then its offers and their job tokens.
 */
export type DirectoryPrunePhase = "pending" | "late_pending" | "tasks";

export interface DirectoryPrunePage {
  readonly phase: DirectoryPrunePhase;
  /** Rows deleted from the phase's table. */
  readonly deleted: number;
  /** As D1 reports them for the slice's statements. */
  readonly rowsRead: number;
  readonly rowsWritten: number;
}

export interface DirectoryPruneHooks {
  /** Before the slice's D1 call (a throw fails the slice). */
  beforeDirectoryPrune?: (phase: DirectoryPrunePhase) => Promise<void> | void;
  afterDirectoryPrune?: (page: DirectoryPrunePage) => void;
}

interface Cursor {
  readonly phase: DirectoryPrunePhase;
  /** The last key the phase deleted: a job id, or a task id. */
  readonly after: number;
}

const START: Cursor = { phase: "pending", after: 0 };

export function decodePruneCursor(bytes: Uint8Array | null): Cursor {
  if (!bytes || bytes.length === 0) return START;
  const parsed = JSON.parse(new TextDecoder().decode(bytes)) as Partial<Cursor>;
  const phase = parsed.phase;
  if (phase !== "pending" && phase !== "late_pending" && phase !== "tasks") return START;
  return { phase, after: typeof parsed.after === "number" ? parsed.after : 0 };
}

const encode = (cursor: Cursor) => new TextEncoder().encode(JSON.stringify(cursor));

const taskPage = `FROM ci_tasks WHERE run_id = ?1 AND id > ?2 ORDER BY id LIMIT ${DIRECTORY_PRUNE_PAGE}`;
const pageOfTasks = `SELECT id ${taskPage}`;

/**
 * One page of an erased run's directory prune. Pending jobs go first and at
 * once: a claim inserts an offer from a pending row. Offers and job tokens
 * stay until `lateAt`, so a runner reporting until then still reaches the run
 * and is told its task is cancelled; then, page by page in one transaction
 * each, a spent ephemeral runner assigned an offer is given its end (written
 * once, as the run's other writers do), the offers' job tokens are revoked
 * and unmapped, and the offers deleted.
 */
export async function directoryPruneSlice(input: {
  readonly db: D1Database;
  readonly runId: string;
  readonly now: number;
  readonly lateAt: number;
  readonly cursor: Uint8Array | null;
  readonly metrics: Metrics;
  readonly hooks: DirectoryPruneHooks;
}): Promise<SliceResult> {
  const { db, runId, now, hooks } = input;
  const cursor = decodePruneCursor(input.cursor);
  if (cursor.phase === "late_pending" && now < input.lateAt)
    return { done: false, cursor: encode(cursor), runAfterMs: input.lateAt - now };
  await hooks.beforeDirectoryPrune?.(cursor.phase);
  if (cursor.phase !== "tasks") {
    input.metrics.count("d1.query", { db: "directory", op: "ci_prune_pending" }, 2);
    const [result, waiting] = await db.batch<{ job_id: number }>([
      db
        .prepare(
          `DELETE FROM ci_pending_jobs WHERE run_id = ?1 AND job_id IN (
             SELECT job_id FROM ci_pending_jobs WHERE run_id = ?1 AND job_id > ?2
             ORDER BY job_id LIMIT ${DIRECTORY_PRUNE_PAGE})
           RETURNING job_id`,
        )
        .bind(runId, cursor.after),
      db.prepare("DELETE FROM ci_waiting_runs WHERE run_id = ?").bind(runId),
    ]);
    if (!result) throw new Error("the directory answered no prune result");
    const deleted = result.results.map((row) => row.job_id);
    hooks.afterDirectoryPrune?.({
      phase: cursor.phase,
      deleted: deleted.length,
      rowsRead: (result.meta.rows_read ?? 0) + (waiting?.meta.rows_read ?? 0),
      rowsWritten: (result.meta.rows_written ?? 0) + (waiting?.meta.rows_written ?? 0),
    });
    if (deleted.length === DIRECTORY_PRUNE_PAGE)
      return {
        done: false,
        cursor: encode({ phase: cursor.phase, after: Math.max(...deleted) }),
        runAfterMs: 0,
      };
    const next: Cursor =
      cursor.phase === "pending"
        ? { phase: "late_pending", after: 0 }
        : { phase: "tasks", after: 0 };
    return { done: false, cursor: encode(next), runAfterMs: Math.max(0, input.lateAt - now) };
  }
  const statements = [
    db.prepare(pageOfTasks).bind(runId, cursor.after),
    db
      .prepare(
        `UPDATE ci_runners SET expires_at = ?3 WHERE ephemeral = 1 AND expires_at IS NULL
           AND id IN (SELECT runner_id FROM (SELECT runner_id, task ${taskPage}) WHERE task IS NOT NULL)`,
      )
      .bind(runId, cursor.after, now + EPHEMERAL_REPORT_MS),
    db
      .prepare(
        `INSERT INTO audit_log (at, actor_id, act_chain, action, target_id, details, request_id)
         SELECT ?3, NULL, NULL, 'token.revoke', t.id, NULL, NULL
         FROM ci_job_tokens j JOIN tokens t ON t.id = j.token_id
         WHERE j.task_id IN (${pageOfTasks}) AND t.revoked_at IS NULL`,
      )
      .bind(runId, cursor.after, now),
    db
      .prepare(
        `UPDATE tokens SET revoked_at = ?3 WHERE revoked_at IS NULL
           AND id IN (SELECT token_id FROM ci_job_tokens WHERE task_id IN (${pageOfTasks}))`,
      )
      .bind(runId, cursor.after, now),
    db
      .prepare(`DELETE FROM ci_job_tokens WHERE task_id IN (${pageOfTasks})`)
      .bind(runId, cursor.after),
    // Only an offer no token maps to, whatever wrote one meanwhile: its token is never orphaned.
    db
      .prepare(
        `DELETE FROM ci_tasks WHERE id IN (${pageOfTasks})
           AND NOT EXISTS (SELECT 1 FROM ci_job_tokens WHERE task_id = ci_tasks.id)`,
      )
      .bind(runId, cursor.after),
  ];
  input.metrics.count("d1.query", { db: "directory", op: "ci_prune_tasks" }, statements.length);
  const results = await db.batch<{ id: number }>(statements);
  const page = (results[0]?.results ?? []).map((row) => row.id);
  hooks.afterDirectoryPrune?.({
    phase: "tasks",
    deleted: results[5]?.meta.changes ?? 0,
    rowsRead: results.reduce((sum, r) => sum + (r.meta.rows_read ?? 0), 0),
    rowsWritten: results.reduce((sum, r) => sum + (r.meta.rows_written ?? 0), 0),
  });
  if (page.length < DIRECTORY_PRUNE_PAGE) return { done: true };
  return {
    done: false,
    cursor: encode({ phase: "tasks", after: Math.max(...page) }),
    runAfterMs: 0,
  };
}
