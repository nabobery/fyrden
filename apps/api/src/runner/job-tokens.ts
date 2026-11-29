// Whether a CI job token may still be used: only while the task it was minted
// for is live, as the task's run says on every request, so the token stops
// in the same transaction that completes its task.

import type { Metrics } from "@fyrden/adapters-cloudflare/obs";
import type { ActionGrant } from "@fyrden/domain/ci";

/** A job token's live task: its run's repository and checkout commit, and its action grant. */
export interface LiveJobTask {
  readonly repoId: string;
  readonly sha: string;
  /** The forge action repositories the token may read over git, by the path they are fetched at. */
  readonly actionGrant: ActionGrant;
}

/**
 * The live task of job token `tokenId` (in progress or cancelling), as its
 * run reads it; `ended` when it is not live, or the token maps to no
 * assigned task (fail closed); `unavailable` when the run could not answer.
 */
export async function jobTokenTask(
  env: Env,
  tokenId: string,
  metrics?: Metrics,
): Promise<LiveJobTask | "ended" | "unavailable"> {
  metrics?.count("d1.query", { db: "directory", op: "ci_job_token_task" });
  try {
    const row = await env.DIRECTORY.withSession("first-primary")
      .prepare(
        `SELECT t.run_id, t.job_id, t.task, j.action_grant
         FROM ci_job_tokens j JOIN ci_tasks t ON t.id = j.task_id
         WHERE j.token_id = ?`,
      )
      .bind(tokenId)
      .first<{
        run_id: string;
        job_id: number;
        task: number | null;
        action_grant: string | null;
      }>();
    if (!row || row.task === null) return "ended";
    metrics?.count("do.request", { class: "RunDO", method: "liveTaskCheckout" });
    const live = await env.RUN.getByName(row.run_id).liveTaskCheckout({
      jobId: row.job_id,
      task: row.task,
    });
    if (!live) return "ended";
    return {
      repoId: live.repoId,
      sha: live.sha,
      actionGrant: row.action_grant === null ? {} : (JSON.parse(row.action_grant) as ActionGrant),
    };
  } catch {
    return "unavailable";
  }
}
