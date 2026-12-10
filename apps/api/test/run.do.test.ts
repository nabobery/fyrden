// A CI run's object: created once per run id through the seam triggers
// call, its jobs decided as their needs end (a failure skipping dependents,
// `if: always()` still running), handed to runners once per key, fenced by
// task, cancelled gracefully or by force, timed out, re-run as a new
// attempt, and its checks published to the repository in batches.
import { env } from "cloudflare:workers";
import { describe, expect, it, vi } from "vitest";
import { startRun } from "../src/ci/runs.js";
import type { AssignAnswer } from "../src/do/RunDO.js";
import { RUN_JOB } from "../src/do/run/engine.js";
import { inRepo } from "./helpers/repo-git.js";
import {
  advance,
  assignNamed,
  at,
  checksByName,
  drain,
  expr,
  type Fixture,
  finish,
  inRun,
  job,
  jobNamed,
  jobsOf,
  repoWithCommit,
  runStub,
  specFor,
  started,
  T0,
  workflow,
} from "./helpers/runs.js";

const MIN = 60_000;
const chain = workflow(
  [job("a"), job("b", ["needs: a"]), job("c", ["needs: b", "if: always()"])].join("\n"),
);

describe("creating a run", () => {
  it("rejects another repository before recording its association with an existing run", async () => {
    const first = await repoWithCommit();
    const second = await repoWithCommit();
    const spec = specFor(first, chain);
    expect(await startRun(env, spec)).toMatchObject({ ok: true });
    expect(await startRun(env, specFor(second, chain, { runId: spec.runId }))).toEqual({
      ok: false,
      code: "run_exists",
    });
    const rows = await inRepo(env.REPO.getByName(second.repo.id), (repo) =>
      repo.git.context.storage.sql.exec("SELECT run_id FROM ci_runs").toArray(),
    );
    expect(rows).toEqual([]);
  });

  it("records only the winning repository when two reserve the same run concurrently", async () => {
    const fixtures = await Promise.all([repoWithCommit(), repoWithCommit()]);
    const spec = specFor(fixtures[0] as Fixture, chain);
    const answers = await Promise.all(
      fixtures.map((f) => startRun(env, specFor(f, chain, { runId: spec.runId }))),
    );
    expect(answers.filter((answer) => answer.ok)).toHaveLength(1);
    for (const [i, f] of fixtures.entries()) {
      const rows = await inRepo(env.REPO.getByName(f.repo.id), (repo) =>
        repo.git.context.storage.sql.exec("SELECT run_id FROM ci_runs").toArray(),
      );
      expect(rows).toEqual(answers[i]?.ok ? [{ run_id: spec.runId }] : []);
    }
  });

  it("is idempotent per run id and refuses another spec under the same id", async () => {
    const f = await repoWithCommit();
    const spec = specFor(f, chain);
    const first = await startRun(env, spec);
    expect(first).toMatchObject({
      ok: true,
      created: true,
      run: { attempt: 1, status: "queued" },
    });
    const again = await startRun(env, spec);
    expect(again).toMatchObject({ ok: true, created: false });
    const other = await runStub(spec.runId).create({ ...spec, ref: "refs/heads/other" });
    expect(other).toEqual({ ok: false, code: "run_exists" });
  });

  it("fails a workflow that does not plan, with its errors and no jobs", async () => {
    const f = await repoWithCommit();
    const spec = specFor(f, workflow(job("a", ["needs: missing"])));
    const answer = await startRun(env, spec);
    expect(answer).toMatchObject({ ok: true, run: { status: "completed", conclusion: "failure" } });
    const errors = (await runStub(spec.runId).get())?.errors ?? [];
    expect(errors.find((e) => /missing/.test(e.message))).toMatchObject({
      code: expect.any(String),
      line: expect.any(Number),
    });
    expect(await jobsOf(spec.runId)).toEqual([]);
  });

  it("is refused for a repository that does not exist", async () => {
    const f = await repoWithCommit();
    const spec = specFor({ ...f, repo: { id: "rep_missing0000", name: "x" } } as Fixture, chain);
    expect(await startRun(env, spec)).toEqual({ ok: false, code: "repo_not_found" });
  });

  it("refuses a malformed spec", async () => {
    const f = await repoWithCommit();
    const spec = { ...specFor(f, chain), actor: "nobody" };
    await expect(inRun(spec.runId, (r) => r.create(spec))).rejects.toThrow(
      /actor must be a principal id/,
    );
  });
});

describe("needs", () => {
  it("queues a job once its needs succeeded and publishes each job's check", async () => {
    const f = await repoWithCommit();
    const runId = await started(f, chain);
    expect((await jobsOf(runId)).map((j) => [j.name, j.status])).toEqual([["a", "queued"]]);
    await finish(runId, "a");
    await finish(runId, "b");
    await finish(runId, "c");
    expect(await runStub(runId).get()).toMatchObject({
      status: "completed",
      conclusion: "success",
    });
    await advance(runId, 2_000);
    const checks = await checksByName(f);
    expect([...checks.values()].map((c) => [c.name, c.status, c.conclusion])).toEqual([
      ["a", "completed", "success"],
      ["b", "completed", "success"],
      ["c", "completed", "success"],
    ]);
  });

  it("skips the dependents of a failed job, and still runs if: always()", async () => {
    const f = await repoWithCommit();
    const runId = await started(f, chain);
    await finish(runId, "a", "failure");
    expect((await jobsOf(runId)).map((j) => [j.name, j.status, j.conclusion])).toEqual([
      ["a", "completed", "failure"],
      ["b", "completed", "skipped"],
      ["c", "queued", null],
    ]);
    await finish(runId, "c");
    expect(await runStub(runId).get()).toMatchObject({ conclusion: "failure" });
    await advance(runId, 2_000);
    expect((await checksByName(f)).get("b")?.conclusion).toBe("skipped");
  });

  it("passes outputs to dependents, merged over a matrix, and expands a matrix from them", async () => {
    const f = await repoWithCommit();
    const source = workflow(
      [
        job("define", ["outputs:", `  list: ${expr("steps.s.outputs.list")}`]),
        job("build", [
          "needs: define",
          `name: build ${expr("matrix.os")}`,
          "strategy:",
          "  matrix:",
          `    os: ${expr("fromJSON(needs.define.outputs.list)")}`,
        ]),
      ].join("\n"),
    );
    const runId = await started(f, source);
    await finish(runId, "define", "success", { list: '["linux","windows"]' });
    expect((await jobsOf(runId)).map((j) => j.name)).toEqual([
      "define",
      "build linux",
      "build windows",
    ]);
    const assigned = (await runStub(runId).assign(
      (
        await jobNamed(runId, "build linux")
      ).jobId,
      "k",
    )) as AssignAnswer;
    expect(assigned).toMatchObject({
      ok: true,
      needs: { define: { result: "success", outputs: { list: '["linux","windows"]' } } },
    });
  });
});

const matrix = (size: number) =>
  workflow(
    job("m", [
      `name: m ${expr("matrix.n")}`,
      "strategy:",
      "  matrix:",
      `    n: [${Array.from({ length: size }, (_, k) => k + 1).join(", ")}]`,
    ]),
  );

async function queriesOf(
  runId: string,
  work: () => Promise<unknown>,
): Promise<{ query: string; rowsRead: number }[]> {
  const ran: { query: string; cursor: { rowsRead: number } }[] = [];
  let restore: () => void = () => undefined;
  await inRun(runId, (run) => {
    const { sql } = run.context.storage;
    const exec = sql.exec;
    sql.exec = ((query: string, ...bindings: unknown[]) => {
      const cursor = exec.call(sql, query, ...(bindings as []));
      ran.push({ query, cursor });
      return cursor;
    }) as typeof sql.exec;
    restore = () => {
      sql.exec = exec;
    };
  });
  try {
    await work();
  } finally {
    await inRun(runId, () => restore());
  }
  return ran.map(({ query, cursor }) => ({ query, rowsRead: cursor.rowsRead }));
}

const rowsRead = (ran: { rowsRead: number }[]) => ran.reduce((sum, q) => sum + q.rowsRead, 0);

async function completion(size: number, result: "success" | "failure") {
  const runId = await started(await repoWithCommit(), matrix(size));
  const task = await assignNamed(runId, "m 1");
  return queriesOf(runId, async () => {
    expect((await runStub(runId).completeTask(task, { result, logComplete: true })).ok).toBe(true);
  });
}

async function writtenHeartbeat(size: number) {
  const runId = await started(await repoWithCommit(), matrix(size));
  const task = await assignNamed(runId, "m 1");
  await at(runId, T0 + MIN);
  return queriesOf(runId, async () => {
    expect(await runStub(runId).updateTask(task)).toEqual({ ok: true, cancel: false });
  });
}

describe("rescheduling deadlines after a transition", () => {
  it("reads as many rows for a success in a 128-instance matrix as in a 4-instance one", async () => {
    expect(rowsRead(await completion(128, "success"))).toBe(
      rowsRead(await completion(4, "success")),
    );
  });

  it("reads as many rows for a written heartbeat in a 128-instance matrix as in a 4-instance one", async () => {
    expect(rowsRead(await writtenHeartbeat(128))).toBe(rowsRead(await writtenHeartbeat(4)));
  });
});

describe("fail-fast", () => {
  const SIBLINGS = /FROM run_instances WHERE attempt = \? AND job_key = \?/;

  it("reads no sibling of a matrix job that succeeded, however many there are", async () => {
    const ran = await completion(128, "success");
    expect(ran.filter((q) => SIBLINGS.test(q.query))).toEqual([]);
  });

  it("reads the siblings of a matrix job that failed, to cancel them", async () => {
    const ran = await completion(4, "failure");
    expect(ran.filter((q) => SIBLINGS.test(q.query)).map((q) => q.rowsRead)).toEqual([4]);
  });

  it("cancels the unfinished siblings of a matrix job that failed", async () => {
    const runId = await started(await repoWithCommit(), matrix(4));
    await finish(runId, "m 1", "success");
    await finish(runId, "m 2", "failure");
    const jobs = await jobsOf(runId);
    expect(jobs.map((j) => [j.name, j.conclusion])).toEqual([
      ["m 1", "success"],
      ["m 2", "failure"],
      ["m 3", "cancelled"],
      ["m 4", "cancelled"],
    ]);
  });
});

describe("a step's work", () => {
  it("ends the step once its expression work is spent, and the next step goes on", async () => {
    const f = await repoWithCommit();
    const spec = specFor(f, workflow([job("a"), job("b"), job("c")].join("\n")));
    await at(spec.runId, T0);
    await inRun(spec.runId, (r) => {
      r.policy = { ...r.policy, stepWork: 1 };
    });
    await startRun(env, spec);
    const first = await inRun(spec.runId, (r) =>
      r.context.storage.transactionSync(() => r.engine.step()),
    );
    expect(first).toEqual({ more: true });
    expect(await jobsOf(spec.runId)).toHaveLength(1);
    await drain(spec.runId);
    expect(await jobsOf(spec.runId)).toHaveLength(3);
  });
});

describe("outputs named like object properties", () => {
  it("passes on an output named __proto__ like any other", async () => {
    const f = await repoWithCommit();
    const runId = await started(f, workflow([job("a"), job("b", ["needs: a"])].join("\n")));
    await finish(runId, "a", "success", JSON.parse('{"__proto__":"x","plain":"y"}'));
    const assigned = (await runStub(runId).assign(
      (
        await jobNamed(runId, "b")
      ).jobId,
      "k",
    )) as AssignAnswer;
    expect(assigned.ok && Object.entries(assigned.needs.a?.outputs ?? {})).toEqual([
      ["__proto__", "x"],
      ["plain", "y"],
    ]);
  });
});

describe("instance budget", () => {
  it("gives a skipped matrix's reservation back for a later job to expand into", async () => {
    const f = await repoWithCommit();
    const values = Array.from({ length: 250 }, (_, i) => i).join(", ");
    const source = workflow(
      [
        job("define", ["outputs:", `  list: ${expr("steps.s.outputs.list")}`]),
        job("big", ["if: false", "strategy:", "  matrix:", `    n: [${values}]`]),
        job("dyn", [
          "needs: [define, big]",
          "if: always()",
          "strategy:",
          "  matrix:",
          `    n: ${expr("fromJSON(needs.define.outputs.list)")}`,
        ]),
      ].join("\n"),
    );
    const runId = await started(f, source);
    const hundred = JSON.stringify(Array.from({ length: 100 }, (_, i) => i));
    await finish(runId, "define", "success", { list: hundred });
    const jobs = (await runStub(runId).listJobs(undefined, 0, 256))?.jobs ?? [];
    // define, big (skipped, one row), and dyn's 100 instances: 102 in all, within the run's 256.
    expect(jobs.filter((j) => j.jobKey === "dyn")).toHaveLength(100);
    expect(jobs.find((j) => j.jobKey === "big")?.conclusion).toBe("skipped");
  });
});

describe("tasks", () => {
  it("assigns once per key: a repeat writes nothing, and after completion is task_finished", async () => {
    const f = await repoWithCommit();
    const runId = await started(f, chain);
    const a = await jobNamed(runId, "a");
    const first = (await runStub(runId).assign(a.jobId, "key-1")) as AssignAnswer;
    await advance(runId, 5_000);
    const repeat = await runStub(runId).assign(a.jobId, "key-1");
    expect(repeat).toMatchObject({ ok: true, task: first.ok ? first.task : undefined });
    expect((await jobNamed(runId, "a")).startedAt).toBe(T0);
    expect(await runStub(runId).assign(a.jobId, "key-2")).toEqual({
      ok: false,
      code: "not_queued",
    });
    if (!first.ok) throw new Error("not assigned");
    await runStub(runId).completeTask(first.task, { result: "success", logComplete: true });
    expect(await runStub(runId).assign(a.jobId, "key-1")).toEqual({
      ok: false,
      code: "task_finished",
    });
  });

  it("answers the original actor as the token's principal, and returns the payload", async () => {
    const f = await repoWithCommit();
    const runId = await started(f, chain);
    const answer = (await runStub(runId).assign(
      (
        await jobNamed(runId, "a")
      ).jobId,
      "k",
    )) as AssignAnswer;
    expect(answer).toMatchObject({
      ok: true,
      repoId: f.repo.id,
      actorId: f.owner.principalId,
      triggeringActorId: f.owner.principalId,
      attempt: 1,
      timeoutMinutes: 360,
    });
    if (!answer.ok) return;
    expect(new TextDecoder().decode(answer.payload)).toContain('"a"');
  });

  it("fences a task once its instance completed", async () => {
    const f = await repoWithCommit();
    const runId = await started(f, chain);
    const task = await finish(runId, "a");
    expect(await runStub(runId).updateTask(task)).toEqual({ ok: false, code: "task_finished" });
    expect(
      await runStub(runId).completeTask(task, { result: "failure", logComplete: true }),
    ).toEqual({ ok: false, code: "task_finished" });
    expect(await runStub(runId).updateTask({ jobId: task.jobId, task: task.task + 99 })).toEqual({
      ok: false,
      code: "unknown_task",
    });
    expect(await runStub(runId).taskLive(task)).toBe(false);
  });

  it("keeps a complete log complete whoever writes after", async () => {
    const f = await repoWithCommit();
    const runId = await started(f, chain);
    const task = await assignNamed(runId, "a");
    expect(await runStub(runId).taskLive(task)).toBe(true);
    await runStub(runId).markLogComplete(task);
    await runStub(runId).completeTask(task, { result: "success", logComplete: false });
    await runStub(runId).markLogIncomplete(task);
    expect((await jobNamed(runId, "a")).logComplete).toBe(true);
  });
});

describe("cancellation", () => {
  it("cancels gracefully: queued jobs end, a running one is told to stop, always() still runs", async () => {
    const f = await repoWithCommit();
    const source = workflow(
      [job("a"), job("q"), job("cleanup", ["needs: a", "if: always()"])].join("\n"),
    );
    const runId = await started(f, source);
    const task = await assignNamed(runId, "a");
    expect(await runStub(runId).cancel(f.owner.principalId, "graceful")).toEqual({ ok: true });
    expect((await jobNamed(runId, "q")).conclusion).toBe("cancelled");
    expect(await runStub(runId).updateTask(task)).toEqual({ ok: true, cancel: true });
    await runStub(runId).completeTask(task, { result: "cancelled", logComplete: true });
    await drain(runId);
    expect((await jobNamed(runId, "cleanup")).status).toBe("queued");
    await finish(runId, "cleanup");
    expect(await runStub(runId).get()).toMatchObject({
      status: "completed",
      conclusion: "cancelled",
    });
    expect(await runStub(runId).cancel(f.owner.principalId, "graceful")).toEqual({
      ok: false,
      code: "run_not_cancellable",
    });
  });

  it("force-cancels everything, fencing running tasks and marking their logs incomplete", async () => {
    const f = await repoWithCommit();
    const source = workflow([job("a"), job("cleanup", ["needs: a", "if: always()"])].join("\n"));
    const runId = await started(f, source);
    const task = await assignNamed(runId, "a");
    expect(await runStub(runId).cancel(f.owner.principalId, "force")).toEqual({ ok: true });
    await drain(runId);
    expect((await jobsOf(runId)).map((j) => [j.name, j.conclusion, j.logComplete])).toEqual([
      ["a", "cancelled", false],
      ["cleanup", "cancelled", null],
    ]);
    expect(await runStub(runId).updateTask(task)).toEqual({ ok: false, code: "task_finished" });
    expect(await runStub(runId).get()).toMatchObject({ conclusion: "cancelled" });
  });

  it("completes a cancelling job whose runner never answers after the grace", async () => {
    const f = await repoWithCommit();
    const runId = await started(f, chain);
    const task = await assignNamed(runId, "a");
    await runStub(runId).cancel(f.owner.principalId, "graceful");
    await advance(runId, 2 * MIN - 1);
    expect(await runStub(runId).taskLive(task)).toBe(true);
    await advance(runId, 1);
    expect(await jobNamed(runId, "a")).toMatchObject({
      conclusion: "cancelled",
      logComplete: false,
    });
    expect(
      await runStub(runId).completeTask(task, { result: "success", logComplete: true }),
    ).toEqual({
      ok: false,
      code: "task_finished",
    });
  });
});

describe("deadlines", () => {
  it("times a job out: cancel requested at its timeout, timed_out after the grace", async () => {
    const f = await repoWithCommit();
    const runId = await started(f, workflow(job("a", ["timeout-minutes: 5"])));
    const task = await assignNamed(runId, "a");
    await advance(runId, 5 * MIN);
    expect(await runStub(runId).updateTask(task)).toEqual({ ok: true, cancel: true });
    await advance(runId, 2 * MIN);
    expect((await jobNamed(runId, "a")).conclusion).toBe("timed_out");
    expect(await runStub(runId).get()).toMatchObject({ conclusion: "failure" });
  });

  it("cancels a job no runner took in 24 hours", async () => {
    const f = await repoWithCommit();
    const runId = await started(f, chain);
    await advance(runId, 24 * 60 * MIN);
    expect((await jobNamed(runId, "a")).conclusion).toBe("cancelled");
  });

  it("fails a job whose runner stopped reporting for 10 minutes", async () => {
    const f = await repoWithCommit();
    const runId = await started(f, chain);
    const task = await assignNamed(runId, "a");
    await advance(runId, 9 * MIN);
    await runStub(runId).updateTask(task);
    await advance(runId, 9 * MIN);
    expect((await jobNamed(runId, "a")).status).toBe("in_progress");
    await advance(runId, MIN);
    expect(await jobNamed(runId, "a")).toMatchObject({ conclusion: "failure", logComplete: false });
  });

  it("cancels a job queued again at the 24 hours it was first queued", async () => {
    const DAY = 24 * 60 * MIN;
    const f = await repoWithCommit();
    const runId = await started(f, chain);
    await advance(runId, DAY - 15 * MIN);
    const task = await assignNamed(runId, "a");
    await advance(runId, 9 * MIN);
    await runStub(runId).updateTask(task);
    await advance(runId, 4 * MIN);
    expect(await inRun(runId, (r) => r.requeueTask(task))).toBe(true);
    await advance(runId, 2 * MIN - 1);
    expect((await jobNamed(runId, "a")).status).toBe("queued");
    await advance(runId, 1);
    expect((await jobNamed(runId, "a")).conclusion).toBe("cancelled");
  });

  it("times out a job on time while another changes state and heartbeats", async () => {
    const f = await repoWithCommit();
    const runId = await started(
      f,
      workflow([job("a", ["timeout-minutes: 5"]), job("b")].join("\n")),
    );
    const a = await assignNamed(runId, "a");
    await advance(runId, MIN);
    const b = await assignNamed(runId, "b");
    await advance(runId, MIN);
    await runStub(runId).updateTask(b);
    await advance(runId, 3 * MIN - 1);
    expect(await runStub(runId).updateTask(a)).toEqual({ ok: true, cancel: false });
    await advance(runId, 1);
    expect(await runStub(runId).updateTask(a)).toEqual({ ok: true, cancel: true });
    expect(await runStub(runId).updateTask(b)).toEqual({ ok: true, cancel: false });
  });

  it("queues a deadlines job that exhausted its attempts at the earliest deadline when another job ends", async () => {
    const f = await repoWithCommit();
    const runId = await started(
      f,
      workflow([job("a", ["timeout-minutes: 5"]), job("b")].join("\n")),
    );
    const a = await assignNamed(runId, "a");
    const b = await assignNamed(runId, "b");
    await inRun(runId, (r) =>
      r.context.storage.sql.exec(
        "UPDATE jobs SET state = 'failed' WHERE job_id = ?",
        RUN_JOB.deadlines,
      ),
    );
    await advance(runId, MIN);
    await runStub(runId).completeTask(b, { result: "success", logComplete: true });
    await advance(runId, 4 * MIN);
    expect(await runStub(runId).updateTask(a)).toEqual({ ok: true, cancel: true });
  });

  it("applies an overdue deadline when another job ends while the deadlines job waits to retry", async () => {
    const f = await repoWithCommit();
    const runId = await started(
      f,
      workflow([job("a", ["timeout-minutes: 5"]), job("b")].join("\n")),
    );
    await assignNamed(runId, "a");
    const b = await assignNamed(runId, "b");
    await inRun(runId, (r) => {
      vi.spyOn(r.engine, "applyDeadlines").mockImplementationOnce(() => {
        throw new Error("deadlines slice failed");
      });
    });
    await advance(runId, 5 * MIN);
    expect((await jobNamed(runId, "a")).status).toBe("in_progress");
    await runStub(runId).completeTask(b, { result: "success", logComplete: true });
    await drain(runId);
    expect((await jobNamed(runId, "a")).status).toBe("cancelling");
  });
});

async function deadlinesAt(
  runId: string,
  t: number,
): Promise<{ applied: [jobId: number, event: string][]; next: number | undefined }> {
  await at(runId, t);
  return inRun(runId, (r) => {
    const spy = vi.spyOn(r.engine, "applyInstance");
    try {
      const { next } = r.context.storage.transactionSync(() => r.engine.applyDeadlines());
      const applied = spy.mock.calls.flatMap(([row, event], i): [number, string][] =>
        spy.mock.results[i]?.value === true
          ? [[row.job_id, event.kind === "cancel" ? `cancel ${event.reason}` : event.kind]]
          : [],
      );
      return { applied, next };
    } finally {
      spy.mockRestore();
    }
  });
}

const cancelReasonOf = (runId: string, jobId: number) =>
  inRun(runId, (r) => r.engine.instance(jobId)?.cancel_reason);

describe("deadlines due together with a fail-fast cancellation", () => {
  const timedMatrix = (failFast: boolean) =>
    workflow(
      job("m", [
        `name: m ${expr("matrix.n")}`,
        "timeout-minutes: 5",
        "strategy:",
        `  fail-fast: ${failFast}`,
        "  matrix:",
        "    n: [1, 2]",
      ]),
    );

  /** `m 1` started at T0 and `m 2` at T0+2min: at T0+7min `m 1`'s grace and `m 2`'s timeout fall due together. */
  async function bothDue(failFast: boolean) {
    const f = await repoWithCommit();
    const runId = await started(f, timedMatrix(failFast));
    const [first, second] = [await jobNamed(runId, "m 1"), await jobNamed(runId, "m 2")];
    expect(first.jobId).toBeLessThan(second.jobId);
    await assignNamed(runId, "m 1");
    await advance(runId, 2 * MIN);
    await assignNamed(runId, "m 2");
    await advance(runId, 3 * MIN);
    expect((await jobNamed(runId, "m 1")).status).toBe("cancelling");
    const { applied, next } = await deadlinesAt(runId, T0 + 7 * MIN);
    // `m 2` is cancelling either way: its grace is the next deadline.
    expect(next).toBe(T0 + 9 * MIN);
    return { f, runId, first: first.jobId, second: second.jobId, applied };
  }

  it("leaves a sibling that fail-fast cancelled cancelled, though its own timeout fell due in the same pass", async () => {
    const { f, runId, first, second, applied } = await bothDue(true);
    expect(applied).toEqual([
      [first, "grace_expired"],
      [second, "cancel fail_fast"],
    ]);
    expect(await cancelReasonOf(runId, second)).toBe("fail_fast");
    await advance(runId, 2 * MIN);
    expect((await jobsOf(runId)).map((j) => [j.name, j.conclusion])).toEqual([
      ["m 1", "timed_out"],
      ["m 2", "cancelled"],
    ]);
    await advance(runId, 2_000);
    expect((await checksByName(f)).get("m 2")?.conclusion).toBe("cancelled");
  });

  it("times out both instances when the matrix does not fail fast", async () => {
    const { runId, first, second, applied } = await bothDue(false);
    expect(applied).toEqual([
      [first, "grace_expired"],
      [second, "cancel timeout"],
    ]);
    await advance(runId, 2 * MIN);
    expect((await jobsOf(runId)).map((j) => [j.name, j.conclusion])).toEqual([
      ["m 1", "timed_out"],
      ["m 2", "timed_out"],
    ]);
  });

  it("completes a queued sibling that fail-fast cancelled once, though its queue expiry fell due in the same pass", async () => {
    const DAY = 24 * 60 * MIN;
    const runId = await started(await repoWithCommit(), matrix(2));
    const [first, second] = [await jobNamed(runId, "m 1"), await jobNamed(runId, "m 2")];
    expect(first.jobId).toBeLessThan(second.jobId);
    // `m 1`'s runner goes silent exactly when `m 2` has waited 24 hours for one.
    await advance(runId, DAY - 10 * MIN);
    await assignNamed(runId, "m 1");
    const { applied, next } = await deadlinesAt(runId, T0 + DAY);
    expect(next).toBeUndefined();
    expect(applied).toEqual([
      [first.jobId, "heartbeat_lost"],
      [second.jobId, "cancel fail_fast"],
    ]);
    expect(await cancelReasonOf(runId, second.jobId)).toBe("fail_fast");
    expect((await jobsOf(runId)).map((j) => [j.name, j.conclusion])).toEqual([
      ["m 1", "failure"],
      ["m 2", "cancelled"],
    ]);
  });
});

describe("re-runs", () => {
  it("starts a new attempt whose checks supersede; the old attempt's late result is refused twice", async () => {
    const f = await repoWithCommit();
    const runId = await started(f, workflow(job("a")));
    expect(await runStub(runId).rerun(f.owner.principalId)).toEqual({
      ok: false,
      code: "run_not_completed",
    });
    const old = await finish(runId, "a", "failure");
    await advance(runId, 2_000);
    const other = await repoWithCommit();
    expect(await runStub(runId).rerun(other.owner.principalId)).toEqual({ ok: true, attempt: 2 });
    await drain(runId);
    expect(await runStub(runId).get()).toMatchObject({
      attempt: 2,
      actor: f.owner.principalId,
      triggeringActor: other.owner.principalId,
    });
    expect(
      await runStub(runId).completeTask(old, { result: "success", logComplete: true }),
    ).toEqual({
      ok: false,
      code: "task_finished",
    });
    await advance(runId, 2_000);
    const late = await env.REPO.getByName(f.repo.id).recordCheckUpdates([
      { sha: f.sha, name: "a", attempt: 1, status: "completed", conclusion: "success" },
    ]);
    expect(late).toEqual(["stale_attempt"]);
    const assigned = (await runStub(runId).assign(
      (
        await jobNamed(runId, "a")
      ).jobId,
      "again",
    )) as AssignAnswer;
    expect(assigned).toMatchObject({ ok: true, actorId: f.owner.principalId, attempt: 2 });
  });
});

describe("erasure", () => {
  it("protects a reservation before creation and fences a delayed create after erasure", async () => {
    const f = await repoWithCommit();
    const other = await repoWithCommit();
    const spec = specFor(f, chain);
    expect(await runStub(spec.runId).reserve(spec)).toEqual({ ok: true });
    expect(await runStub(spec.runId).get()).toBeUndefined();
    expect(await runStub(spec.runId).erase(other.repo.id)).toBe(false);
    expect(await runStub(spec.runId).erase(f.repo.id)).toBe(true);
    expect(await startRun(env, spec)).toEqual({ ok: false, code: "run_erased" });
    expect(
      await inRepo(env.REPO.getByName(f.repo.id), (repo) =>
        repo.git.context.storage.sql.exec("SELECT run_id FROM ci_runs").toArray(),
      ),
    ).toEqual([]);
  });

  it("does not erase a run owned by another repository", async () => {
    const f = await repoWithCommit();
    const other = await repoWithCommit();
    const runId = await started(f, chain);
    await runStub(runId).erase(other.repo.id);
    expect(await runStub(runId).get()).toMatchObject({ repoId: f.repo.id });
  });

  it("leaves a tombstone: reads see nothing, a later create is refused, a repeat succeeds", async () => {
    const f = await repoWithCommit();
    const runId = await started(f, chain);
    await runStub(runId).erase(f.repo.id);
    await runStub(runId).erase(f.repo.id);
    expect(await runStub(runId).get()).toBeUndefined();
    expect(await runStub(runId).create(specFor(f, chain, { runId }))).toEqual({
      ok: false,
      code: "run_erased",
    });
    // Nothing is left to run but the purge of its log chunks and the prune of its directory rows.
    expect(
      await inRun(runId, (r) =>
        r.engine.rows<{ job_id: string }>(
          "SELECT job_id FROM jobs WHERE state = 'queued' ORDER BY job_id",
        ),
      ),
    ).toEqual([{ job_id: RUN_JOB.directoryPrune }, { job_id: RUN_JOB.logPurge }]);
  });

  it("refuses create on an erased object that never held a run", async () => {
    const f = await repoWithCommit();
    const spec = specFor(f, chain);
    await runStub(spec.runId).erase(f.repo.id);
    expect(await runStub(spec.runId).create(spec)).toEqual({ ok: false, code: "run_erased" });
  });
});
