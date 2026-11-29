// An erased run's CI rows in the directory, and the job tokens of its offers.
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import {
  fetchTask,
  gate,
  orgRepo,
  registerRunner,
  repoTokenCounts,
  tasksOfRun,
} from "./helpers/runners.js";
import { inRun, job, runStub, started, workflow } from "./helpers/runs.js";

const one = workflow(job("a"));

const tokenMappings = async (taskId: number) =>
  (
    await env.DIRECTORY.prepare("SELECT token_id FROM ci_job_tokens WHERE task_id = ?")
      .bind(taskId)
      .all<{ token_id: string }>()
  ).results;

describe("a job token minted while its task is pruned", () => {
  it("is never mapped to the missing task, and is revoked", async () => {
    const f = await orgRepo();
    const runId = await started(f, one);
    const runner = await registerRunner(f.org.login, f.owner);
    const minted = gate();
    await inRun(runId, (r) => {
      r.hooks = { beforeTokenMap: () => minted.hold() };
    });
    const fetching = fetchTask(runner, 0);
    await minted.started;
    const [offer] = await tasksOfRun(runId);
    if (!offer) throw new Error("no offer");
    expect(await runStub(runId).erase(f.repo.id)).toBe(true);
    // What the erased run's directory prune does to the offer once the late window has passed.
    await env.DIRECTORY.prepare("DELETE FROM ci_tasks WHERE id = ?").bind(offer.id).run();
    minted.release();
    expect((await fetching).task).toBeUndefined();
    expect(await tokenMappings(offer.id)).toEqual([]);
    expect(await repoTokenCounts(f.repo.id)).toEqual({ minted: 1, revoked: 1 });
  });
});
