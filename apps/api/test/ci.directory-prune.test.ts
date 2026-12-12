// An erased run's CI rows in the directory: its pending jobs withdrawn at once,
// its offers and their job tokens kept through the late window (a runner
// reporting then is told its task is cancelled) and then deleted, the tokens
// revoked first, in bounded pages that a failure only delays; and the job
// tokens of its offers.
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { uniqueId } from "@fyrden/testing";
import { describe, expect, it } from "vitest";
import { startRun } from "../src/ci/runs.js";
import type { RepoDO } from "../src/do/RepoDO.js";
import { eraseRepository } from "../src/do/repo/erase.js";
import { DIRECTORY_PRUNE_PAGE, type DirectoryPrunePage } from "../src/do/run/directory-prune.js";
import { RUN_JOB } from "../src/do/run/engine.js";
import { LOG_LATE_MS } from "../src/do/run/logs.js";
import { jobTokenTask } from "../src/runner/job-tokens.js";
import { Result } from "../src/runner/proto/messages.js";
import { EPHEMERAL_REPORT_MS, refuseTask } from "../src/runner/registry.js";
import { inRepo } from "./helpers/repo-git.js";
import {
  connectError,
  fetchTask,
  gate,
  jobTokenOf,
  jobTokensOf,
  orgRepo,
  pendingOf,
  registerRunner,
  repoTokenCounts,
  tasksOfRun,
  updateTask,
  updateTaskRaw,
} from "./helpers/runners.js";
import {
  at,
  drain,
  inRun,
  job,
  ownerOf,
  runStub,
  specFor,
  started,
  T0,
  workflow,
} from "./helpers/runs.js";

const one = workflow(job("a"));

const tokenMappings = async (taskId: number) =>
  (
    await env.DIRECTORY.prepare("SELECT token_id FROM ci_job_tokens WHERE task_id = ?")
      .bind(taskId)
      .all<{ token_id: string }>()
  ).results;

const MIN = 60_000;
const DAY = 24 * 60 * MIN;
const two = workflow(`${job("a")}\n${job("b")}`);

type Run = Parameters<Parameters<typeof inRun>[1]>[0];

const left = async (runId: string) => ({
  jobs: await inRun(runId, (run) =>
    run.engine
      .rows<{ job_id: string; state: string }>("SELECT job_id, state FROM jobs ORDER BY job_id")
      .map((row) => `${row.job_id}:${row.state}`),
  ),
  alarm: await runInDurableObject(runStub(runId), (_, state) => state.storage.getAlarm()),
});

const runnerRow = (id: number) =>
  env.DIRECTORY.prepare("SELECT expires_at, revoked_at FROM ci_runners WHERE id = ?")
    .bind(id)
    .first<{ expires_at: number | null; revoked_at: number | null }>();

/** The directory's rows of run `runId`: pending jobs, offers, and the token mappings of `tasks`. */
async function rowsOf(runId: string, tasks: readonly number[] = []) {
  const mappings = await Promise.all(tasks.map((id) => tokenMappings(id)));
  return {
    pending: (await pendingOf(runId)).length,
    tasks: (await tasksOfRun(runId)).length,
    tokens: mappings.flat().length,
  };
}

/** A run of jobs a and b in a new organization; a runner holds a's task, confirmed, and b is pending. */
async function runningAndQueued(more: { ephemeral?: boolean } = {}) {
  const f = await orgRepo();
  const runId = await started(f, two);
  const runner = await registerRunner(f.org.login, f.owner, more);
  const task = (await fetchTask(runner, 0)).task;
  if (!task) throw new Error("no task");
  await updateTask(runner, task.id);
  await drain(runId);
  expect(await rowsOf(runId, [task.id])).toEqual({ pending: 1, tasks: 1, tokens: 1 });
  return { f, runId, runner, task, token: jobTokenOf(task) };
}

async function drainAt(runId: string, t: number, set: (run: Run) => void = () => {}) {
  await at(runId, t);
  await inRun(runId, set);
  await drain(runId);
}

const hex64 = () => crypto.randomUUID().replaceAll("-", "").repeat(2);

/**
 * Pending rows and offers of run `runId` written straight to the directory, as many jobs leave
 * them; each offer has two job tokens of `principalId`, one revoked and one live.
 */
async function seed(
  runId: string,
  accountId: string,
  runnerId: number,
  principalId: string,
  n: number,
) {
  const statements: D1PreparedStatement[] = [];
  for (let i = 0; i < n; i++) {
    statements.push(
      env.DIRECTORY.prepare(
        `INSERT INTO ci_pending_jobs (account_id, run_id, job_id, attempt, labels, queued_at)
         VALUES (?, ?, ?, 1, '["x"]', 0)`,
      ).bind(accountId, runId, 1000 + i),
      env.DIRECTORY.prepare(
        `INSERT INTO ci_tasks (run_id, job_id, task, runner_id, offered_version, created_at)
         VALUES (?, ?, ?, ?, 1, 0)`,
      ).bind(runId, 1000 + i, 1000 + i, runnerId),
    );
    for (const revoked of [1, null])
      statements.push(
        env.DIRECTORY.prepare(
          `INSERT INTO tokens (id, token_hash, type, principal_id, expires_at, created_at, revoked_at)
           VALUES (?, ?, 'job', ?, ?, 0, ?)`,
        ).bind(`tok_${runId}_${i}_${revoked ?? 0}`, hex64(), principalId, T0 + DAY, revoked),
        env.DIRECTORY.prepare(
          `INSERT INTO ci_job_tokens (token_id, task_id, created_at)
           SELECT ?, id, 0 FROM ci_tasks WHERE run_id = ? AND job_id = ?`,
        ).bind(`tok_${runId}_${i}_${revoked ?? 0}`, runId, 1000 + i),
      );
  }
  for (let i = 0; i < statements.length; i += 500)
    await env.DIRECTORY.batch(statements.slice(i, i + 500));
}

const liveTokens = async (runId: string) =>
  (
    await env.DIRECTORY.prepare(
      "SELECT count(*) AS n FROM tokens WHERE id LIKE ? AND revoked_at IS NULL",
    )
      .bind(`tok_${runId}_%`)
      .first<{ n: number }>()
  )?.n;

describe("an erased run's directory rows", () => {
  it("a retired run leaves no rows once the late window passes", async () => {
    const retention = 2 * 24 * 60 * MIN;
    const retire = (run: Run) => {
      run.policy = { ...run.policy, retentionMs: retention };
    };
    const f = await orgRepo();
    const runId = await started(f, workflow(job("a")));
    await inRun(runId, retire);
    const runner = await registerRunner(f.org.login, f.owner);
    const task = (await fetchTask(runner, 0)).task;
    if (!task) throw new Error("no task");
    await updateTask(runner, task.id, Result.SUCCESS);
    await drain(runId);
    await drainAt(runId, T0 + retention, retire);
    expect(await runStub(runId).get()).toBeUndefined();
    expect(await rowsOf(runId, [task.id])).toEqual({ pending: 0, tasks: 1, tokens: 1 });
    await drainAt(runId, T0 + retention + LOG_LATE_MS);
    expect(await rowsOf(runId, [task.id])).toEqual({ pending: 0, tasks: 0, tokens: 0 });
    expect(await left(runId)).toEqual({ jobs: [], alarm: null });
  });

  it("withdraws pending jobs at once and keeps offers through the late window, answering them cancelled", async () => {
    const { f, runId, runner, task, token } = await runningAndQueued();
    expect(await runStub(runId).erase(f.repo.id)).toBe(true);
    await drainAt(runId, T0);
    expect(await rowsOf(runId, [task.id])).toEqual({ pending: 0, tasks: 1, tokens: 1 });
    expect((await updateTask(runner, task.id)).state?.result).toBe(Result.CANCELLED);
    expect(await jobTokenTask(env, (await jobTokensOf(task.id))[0]?.id ?? "")).toBe("ended");
    await drainAt(runId, T0 + LOG_LATE_MS - 1);
    expect(await rowsOf(runId, [task.id])).toEqual({ pending: 0, tasks: 1, tokens: 1 });
    const [minted] = await jobTokensOf(task.id);
    await drainAt(runId, T0 + LOG_LATE_MS);
    expect(await rowsOf(runId, [task.id])).toEqual({ pending: 0, tasks: 0, tokens: 0 });
    const revoked = await env.DIRECTORY.prepare("SELECT revoked_at FROM tokens WHERE id = ?")
      .bind(minted?.id)
      .first<{ revoked_at: number | null }>();
    expect(revoked?.revoked_at).toBe(T0 + LOG_LATE_MS);
    const audit = await env.DIRECTORY.prepare(
      "SELECT count(*) AS n FROM audit_log WHERE action = 'token.revoke' AND target_id = ?",
    )
      .bind(minted?.id)
      .first<{ n: number }>();
    expect(audit?.n).toBe(1);
    expect(token).toMatch(/^fyrden_job_/);
    expect(await jobTokenTask(env, minted?.id ?? "")).toBe("ended");
    await connectError(await updateTaskRaw(runner, task.id), "not_found", 404);
    expect(await left(runId)).toEqual({ jobs: [], alarm: null });
  });

  it("gives an ephemeral runner assigned a pruned offer its end, never now", async () => {
    const { f, runId, runner, task } = await runningAndQueued({ ephemeral: true });
    expect((await runnerRow(runner.id))?.expires_at).toBeNull();
    expect(await runStub(runId).erase(f.repo.id)).toBe(true);
    await drainAt(runId, T0 + LOG_LATE_MS);
    expect(await rowsOf(runId, [task.id])).toEqual({ pending: 0, tasks: 0, tokens: 0 });
    expect((await runnerRow(runner.id))?.expires_at).toBe(T0 + LOG_LATE_MS + EPHEMERAL_REPORT_MS);
  });

  it("expires only assigned ephemeral runners on the page being pruned", async () => {
    const { f, runId, runner } = await runningAndQueued();
    await seed(runId, f.org.id, runner.id, f.owner.principalId, DIRECTORY_PRUNE_PAGE - 2);
    const unassigned = await registerRunner(f.org.login, f.owner, { ephemeral: true });
    const assigned = await registerRunner(f.org.login, f.owner, { ephemeral: true });
    await env.DIRECTORY.prepare(
      `INSERT INTO ci_tasks (run_id, job_id, task, runner_id, offered_version, created_at)
       VALUES (?1, 2000, NULL, ?2, 1, 0), (?1, 2001, 2001, ?3, 1, 0)`,
    )
      .bind(runId, unassigned.id, assigned.id)
      .run();
    expect(await runStub(runId).erase(f.repo.id)).toBe(true);
    const beforePages: (number | null | undefined)[] = [];
    await drainAt(runId, T0 + LOG_LATE_MS, (run) => {
      run.hooks.beforeDirectoryPrune = async (phase) => {
        if (phase === "tasks") beforePages.push((await runnerRow(assigned.id))?.expires_at);
      };
    });
    expect(beforePages).toEqual([null, null]);
    expect((await runnerRow(unassigned.id))?.expires_at).toBeNull();
    expect((await runnerRow(assigned.id))?.expires_at).toBe(T0 + LOG_LATE_MS + EPHEMERAL_REPORT_MS);
  });

  it("keeps an ephemeral runner's end already written", async () => {
    const { f, runId, runner } = await runningAndQueued({ ephemeral: true });
    await env.DIRECTORY.prepare("UPDATE ci_runners SET expires_at = ? WHERE id = ?")
      .bind(T0 + 5, runner.id)
      .run();
    expect(await runStub(runId).erase(f.repo.id)).toBe(true);
    await drainAt(runId, T0 + LOG_LATE_MS);
    expect((await runnerRow(runner.id))?.expires_at).toBe(T0 + 5);
  });

  it("prunes more rows than a page over several bounded slices", async () => {
    const { f, runId, runner } = await runningAndQueued();
    const unrelated = uniqueId("run");
    await seed(unrelated, f.org.id, runner.id, f.owner.principalId, 3 * DIRECTORY_PRUNE_PAGE);
    await seed(runId, f.org.id, runner.id, f.owner.principalId, 2 * DIRECTORY_PRUNE_PAGE + 50);
    expect(await liveTokens(runId)).toBe(2 * DIRECTORY_PRUNE_PAGE + 50);
    expect(await runStub(runId).erase(f.repo.id)).toBe(true);
    const pages: DirectoryPrunePage[] = [];
    const record = (run: Run) => {
      run.hooks.afterDirectoryPrune = (page) => void pages.push(page);
    };
    await drainAt(runId, T0, record);
    expect(pages.map((p) => [p.phase, p.deleted])).toEqual([
      ["pending", 100],
      ["pending", 100],
      ["pending", 51],
    ]);
    expect((await rowsOf(runId)).tasks).toBe(2 * DIRECTORY_PRUNE_PAGE + 51);
    pages.length = 0;
    await drainAt(runId, T0 + LOG_LATE_MS, record);
    expect(pages.map((p) => [p.phase, p.deleted])).toEqual([
      ["late_pending", 0],
      ["tasks", 100],
      ["tasks", 100],
      ["tasks", 51],
    ]);
    expect(await rowsOf(runId)).toEqual({ pending: 0, tasks: 0, tokens: 0 });
    // Measured in local D1 for this fixture (one live and one revoked token per seeded offer):
    // about 3,800 reads and 900 writes per full page.
    for (const page of pages) {
      expect(page.rowsWritten).toBeLessThanOrEqual(10 * DIRECTORY_PRUNE_PAGE);
      expect(page.rowsRead).toBeLessThanOrEqual(40 * DIRECTORY_PRUNE_PAGE);
    }
    expect(await left(runId)).toEqual({ jobs: [], alarm: null });
    expect(await rowsOf(unrelated)).toMatchObject({
      pending: 3 * DIRECTORY_PRUNE_PAGE,
      tasks: 3 * DIRECTORY_PRUNE_PAGE,
    });
    expect(await liveTokens(runId)).toBe(0);
    expect(await liveTokens(unrelated)).toBe(3 * DIRECTORY_PRUNE_PAGE);
    const audited = await env.DIRECTORY.prepare(
      "SELECT count(*) AS n FROM audit_log WHERE action = 'token.revoke' AND target_id LIKE ?",
    )
      .bind(`tok_${runId}_%`)
      .first<{ n: number }>();
    expect(audited?.n).toBe(2 * DIRECTORY_PRUNE_PAGE + 50);
  });

  it("withdraws, once the late window has passed, a pending row published after the first pass", async () => {
    const { f, runId } = await runningAndQueued();
    expect(await runStub(runId).erase(f.repo.id)).toBe(true);
    await drainAt(runId, T0);
    expect((await rowsOf(runId)).pending).toBe(0);
    // A dispatch write that was in flight at the erasure lands after the first pass.
    await env.DIRECTORY.prepare(
      `INSERT INTO ci_pending_jobs (account_id, run_id, job_id, attempt, labels, queued_at)
       VALUES (?, ?, 99, 1, '["x"]', 0)`,
    )
      .bind(f.org.id, runId)
      .run();
    const pages: DirectoryPrunePage[] = [];
    await drainAt(runId, T0 + LOG_LATE_MS, (run) => {
      run.hooks.afterDirectoryPrune = (page) => void pages.push(page);
    });
    expect(pages.map((p) => [p.phase, p.deleted])).toEqual([
      ["late_pending", 1],
      ["tasks", 1],
    ]);
    expect(await rowsOf(runId)).toEqual({ pending: 0, tasks: 0, tokens: 0 });
  });

  it("answers a runner cancelled within the late window after a re-offer of its task was refused", async () => {
    const { f, runId, runner, task } = await runningAndQueued();
    expect(await runStub(runId).erase(f.repo.id)).toBe(true);
    const [offer] = await tasksOfRun(runId);
    // What an overlapping FetchTask's re-offer of the assigned task records when the run refuses it.
    await refuseTask(env.DIRECTORY, {
      taskId: task.id,
      code: "run_not_found",
      runId,
      jobId: offer?.job_id ?? 0,
      now: T0,
    });
    expect((await tasksOfRun(runId))[0]?.superseded_at).toBeNull();
    expect((await updateTask(runner, task.id)).state?.result).toBe(Result.CANCELLED);
  });

  it("prunes at once through the retirement seam, even while waiting for the late window", async () => {
    const { f, runId, task } = await runningAndQueued();
    expect(await runStub(runId).erase(f.repo.id)).toBe(true);
    await drainAt(runId, T0);
    expect(await rowsOf(runId, [task.id])).toEqual({ pending: 0, tasks: 1, tokens: 1 });
    const after = await inRun(runId, (run) => run.ciReconcileAt(T0 + 1));
    expect(after).toEqual({ erased: true, jobs: [], alarm: null });
    expect(await rowsOf(runId, [task.id])).toEqual({ pending: 0, tasks: 0, tokens: 0 });
  });

  it("keeps the prune owed through failures, without end, and finishes on a retry", async () => {
    const { f, runId, runner, task } = await runningAndQueued();
    await seed(runId, f.org.id, runner.id, f.owner.principalId, DIRECTORY_PRUNE_PAGE + 1);
    expect(await runStub(runId).erase(f.repo.id)).toBe(true);
    await drainAt(runId, T0);
    const sweep = await inRun(runId, (run) => run.policy.sweepMs);
    let failures = 0;
    let taskPages = 0;
    const failTasks = (run: Run) => {
      run.hooks.beforeDirectoryPrune = (phase) => {
        if (phase === "tasks" && taskPages++ >= 1) {
          failures++;
          throw new Error("D1 is unavailable");
        }
      };
    };
    for (let i = 0; i < 12; i++) await drainAt(runId, T0 + LOG_LATE_MS + i * sweep, failTasks);
    expect(failures).toBe(12);
    expect((await rowsOf(runId)).tasks).toBeGreaterThan(0);
    expect(
      await inRun(runId, (run) =>
        run.engine.rows(
          "SELECT state, attempts FROM jobs WHERE job_id = ?",
          RUN_JOB.directoryPrune,
        ),
      ),
    ).toEqual([{ state: "queued", attempts: 0 }]);
    await drainAt(runId, T0 + LOG_LATE_MS + 12 * sweep, (run) => {
      delete run.hooks.beforeDirectoryPrune;
    });
    expect(await rowsOf(runId, [task.id])).toEqual({ pending: 0, tasks: 0, tokens: 0 });
    expect(await left(runId)).toEqual({ jobs: [], alarm: null });
  });

  it("withdraws the pending jobs of a run erased because its repository is gone", async () => {
    const { runId } = await runningAndQueued();
    await inRun(runId, (run) => {
      run.hooks = {
        beforeRepoCall: (op) => {
          if (op === "reportRun" || op === "registerRun" || op === "startCheckAttempts")
            throw new Error("repo_not_found");
        },
      };
      run.jobs.ensure("run_checks", RUN_JOB.checks);
    });
    await drainAt(runId, T0 + 2_000);
    expect(await runStub(runId).get()).toBeUndefined();
    expect((await rowsOf(runId)).pending).toBe(0);
  });

  it("withdraws the pending jobs of a run erased with its repository", async () => {
    const { f, runId } = await runningAndQueued();
    const outcome = await inRepo(env.REPO.getByName(f.repo.id), async (repo: RepoDO) => {
      let result = await eraseRepository(repo.git, env, f.repo.id, undefined);
      for (let i = 0; i < 5 && result === "partial"; i++)
        result = await eraseRepository(repo.git, env, f.repo.id, undefined);
      return result;
    });
    expect(outcome).toBe("erased");
    await drainAt(runId, T0);
    expect((await rowsOf(runId)).pending).toBe(0);
  });

  it("never publishes pending jobs from a dispatch slice the erasure overtook", async () => {
    const f = await orgRepo();
    const held = gate();
    const spec = specFor(f, two);
    await at(spec.runId, T0);
    await inRun(spec.runId, (run) => {
      run.hooks = { beforeDispatchCommit: () => held.hold() };
    });
    expect((await startRun(env, spec, { owner: await ownerOf(f.repo.id) })).ok).toBe(true);
    const draining = drain(spec.runId);
    await held.started;
    expect(await runStub(spec.runId).erase(f.repo.id)).toBe(true);
    const pages: DirectoryPrunePage[] = [];
    await inRun(spec.runId, (run) => {
      run.hooks.afterDirectoryPrune = (page) => void pages.push(page);
    });
    held.release();
    await draining;
    await drain(spec.runId);
    expect(pages.map((p) => [p.phase, p.deleted])).toEqual([["pending", 0]]);
    expect((await rowsOf(spec.runId)).pending).toBe(0);
  });

  it("leaves no orphan offer when a claim races the prune", async () => {
    const f = await orgRepo();
    const runId = await started(f, workflow(job("a")));
    const runner = await registerRunner(f.org.login, f.owner);
    const claimed = gate();
    await inRun(runId, (run) => {
      run.hooks = { beforeTaskInsert: () => claimed.hold() };
    });
    const fetching = fetchTask(runner, 0);
    await claimed.started;
    expect(await runStub(runId).erase(f.repo.id)).toBe(true);
    await drainAt(runId, T0);
    claimed.release();
    expect((await fetching).task).toBeUndefined();
    expect((await rowsOf(runId)).pending).toBe(0);
    await drainAt(runId, T0 + LOG_LATE_MS);
    expect(await rowsOf(runId)).toEqual({ pending: 0, tasks: 0, tokens: 0 });
  });
});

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
    await drainAt(runId, T0 + LOG_LATE_MS);
    expect(await tasksOfRun(runId)).toEqual([]);
    minted.release();
    expect((await fetching).task).toBeUndefined();
    expect(await tokenMappings(offer.id)).toEqual([]);
    expect(await repoTokenCounts(f.repo.id)).toEqual({ minted: 1, revoked: 1 });
  });
});
