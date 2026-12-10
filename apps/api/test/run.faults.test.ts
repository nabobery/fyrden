// A run's background work never ends in a silent give-up: a repository
// outage backs off and loses nothing, work that exhausts its attempts marks
// the run and the sweep keeps retrying it until it succeeds, a reset after
// a repository call repeats the call harmlessly, a duplicate alarm makes
// one transition, a repository gone for good erases the run, the run
// writes its record into the repository again weekly (so a restore of the
// repository cannot hide it from the repository's erasure), and the runner
// protocol's hooks catch up with changes made while they ran.
import { evictDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import type { RepoDO } from "../src/do/RepoDO.js";
import { RUN_JOB } from "../src/do/run/engine.js";
import { inRepo } from "./helpers/repo-git.js";
import {
  advance,
  assignNamed,
  at,
  checksByName,
  drain,
  finish,
  inRun,
  job,
  now,
  repoWithCommit,
  runStub,
  started,
  workflow,
} from "./helpers/runs.js";

const MIN = 60_000;
const WEEK = 7 * 24 * 60 * MIN;
const one = workflow(job("a"));

/** Makes every repository call of the run throw `message` while `failing()` holds. */
async function failRepo(runId: string, failing: () => boolean, message = "outage") {
  await inRun(runId, (r) => {
    r.hooks = {
      beforeRepoCall: () => {
        if (failing()) throw new Error(message);
      },
    };
  });
}

describe("faults", () => {
  it("backs off through a repository outage and loses nothing", async () => {
    const f = await repoWithCommit();
    const runId = await started(f, one);
    let down = true;
    await failRepo(runId, () => down);
    await advance(runId, 2_000);
    await advance(runId, 2_000);
    expect((await checksByName(f)).size).toBe(0);
    down = false;
    await advance(runId, 10_000);
    expect((await checksByName(f)).get("a")?.status).toBe("queued");
    expect((await runStub(runId).get())?.faults).toEqual([]);
  });

  it("marks the run when work exhausts its attempts, and the sweep retries until it succeeds", async () => {
    const f = await repoWithCommit();
    const runId = await started(f, one);
    let down = true;
    await failRepo(runId, () => down);
    for (let i = 0; i < 12; i++) await advance(runId, 5 * MIN);
    const view = await runStub(runId).get();
    expect(view?.faults).toEqual([
      expect.objectContaining({ kind: "run_checks", error: "outage", count: 1 }),
    ]);
    expect(await inRun(runId, (r) => r.jobs.get("checks")?.state)).toBe("failed");
    down = false;
    await advance(runId, 30 * MIN);
    expect((await runStub(runId).get())?.faults).toEqual([]);
    expect((await checksByName(f)).get("a")?.status).toBe("queued");
  });

  it("writes nothing after an erase that landed while the exhausting attempt was in flight", async () => {
    const f = await repoWithCommit();
    const runId = await started(f, one);
    let calls = 0;
    await inRun(runId, (r) => {
      r.hooks = {
        beforeRepoCall: async () => {
          calls++;
          if (calls === 10) await r.erase(f.repo.id);
          throw new Error("outage");
        },
      };
    });
    for (let i = 0; i < 12; i++) await advance(runId, 5 * MIN);
    expect(calls).toBe(10);
    const left = await inRun(runId, (r) => ({
      faults: r.engine.rows("SELECT * FROM run_faults").length,
      jobs: r.engine.rows("SELECT * FROM jobs").length,
      erased: r.engine.rows("SELECT * FROM run_erasure").length,
    }));
    expect(left).toEqual({ faults: 0, jobs: 0, erased: 1 });
  });

  it("force-cancels and self-erases when the stored workflow no longer loads", async () => {
    const f = await repoWithCommit();
    const runId = await started(f, workflow([job("a"), job("b", ["needs: a"])].join("\n")));
    const task = await assignNamed(runId, "a");
    await inRun(runId, (r) => {
      r.engine.exec("UPDATE runs SET workflow_source = 'jobs: [' WHERE id = 1");
    });
    expect(await runStub(runId).cancel(f.owner.principalId, "force")).toEqual({ ok: true });
    expect(await runStub(runId).updateTask(task)).toEqual({ ok: false, code: "task_finished" });
    expect((await runStub(runId).listJobs())?.jobs.map((j) => [j.name, j.conclusion])).toEqual([
      ["a", "cancelled"],
      ["b", "cancelled"],
    ]);
    await drain(runId);
    expect(await runStub(runId).get()).toMatchObject({
      status: "completed",
      conclusion: "cancelled",
    });
    await failRepo(runId, () => true, "repo_not_found: the repository was deleted");
    await advance(runId, 2_000);
    expect(await inRun(runId, (r) => r.engine.rows("SELECT * FROM run_erasure").length)).toBe(1);
  });

  it("repeats a repository call harmlessly after a reset that lost its answer", async () => {
    const f = await repoWithCommit();
    const runId = await started(f, one);
    let lost = true;
    await inRun(runId, (r) => {
      r.hooks = {
        afterRepoCall: (op) => {
          if (op === "startCheckAttempts" && lost) {
            lost = false;
            throw new Error("reset before the answer was recorded");
          }
        },
      };
    });
    await advance(runId, 2_000);
    await advance(runId, 5_000);
    const rows = await inRepo(env.REPO.getByName(f.repo.id), (r: RepoDO) =>
      r.git.context.storage.sql.exec("SELECT attempt FROM check_attempts").toArray(),
    );
    expect(rows).toEqual([{ attempt: 1 }]);
    expect((await checksByName(f)).get("a")).toMatchObject({ attempt: 1, status: "queued" });
  });

  it("survives an eviction between a transition and its alarm", async () => {
    const f = await repoWithCommit();
    const runId = await started(f, workflow([job("a"), job("b", ["needs: a"])].join("\n")));
    const task = await assignNamed(runId, "a");
    await runStub(runId).completeTask(task, { result: "success", logComplete: true });
    await evictDurableObject(runStub(runId));
    await at(runId, now(runId));
    await drain(runId);
    expect((await runStub(runId).listJobs())?.jobs.map((j) => [j.name, j.status])).toEqual([
      ["a", "completed"],
      ["b", "queued"],
    ]);
  });

  it("makes one transition from a duplicate alarm", async () => {
    const f = await repoWithCommit();
    const runId = await started(f, workflow(job("a", ["timeout-minutes: 1"])));
    await assignNamed(runId, "a");
    await at(runId, now(runId) + MIN);
    await inRun(runId, (r) => Promise.all([r.alarm(), r.alarm()]));
    await drain(runId);
    const rows = await inRun(runId, (r) =>
      r.engine.rows<{ status: string; cancel_reason: string }>(
        "SELECT status, cancel_reason FROM run_instances",
      ),
    );
    expect(rows).toEqual([{ status: "cancelling", cancel_reason: "timeout" }]);
  });

  it.each(["repo_not_found: the repository is being deleted", "the repository is being deleted"])(
    "cancels and erases the run when its repository is gone for good (%s)",
    async (message) => {
      const f = await repoWithCommit();
      const runId = await started(f, one);
      await failRepo(runId, () => true, message);
      await advance(runId, 2_000);
      expect(await runStub(runId).get()).toBeUndefined();
      expect(await inRun(runId, (r) => r.engine.rows("SELECT * FROM run_erasure").length)).toBe(1);
    },
  );
});

/** Whether the repository holds its record of run `runId` (what erasing the repository finds). */
const recorded = (f: { repo: { id: string } }, runId: string) =>
  inRepo(env.REPO.getByName(f.repo.id), (r: RepoDO) =>
    r.git.context.storage.sql.exec("SELECT 1 FROM ci_runs WHERE run_id = ?", runId).toArray(),
  ).then((rows) => rows.length === 1);

/** Drops the repository's record of run `runId`, as a restore of the repository from before it would. */
const restoredWithout = (f: { repo: { id: string } }, runId: string) =>
  inRepo(env.REPO.getByName(f.repo.id), (r: RepoDO) => {
    r.git.context.storage.sql.exec("DELETE FROM ci_runs WHERE run_id = ?", runId);
  });

/** Sets one column of the repository's identity row, standing for its deletion or a transfer. */
const repoMeta = (
  f: { repo: { id: string } },
  column: "deleting_at" | "transfer_id",
  value: unknown,
) =>
  inRepo(env.REPO.getByName(f.repo.id), (r: RepoDO) => {
    r.git.context.storage.sql.exec(`UPDATE repo_meta SET ${column} = ?`, value);
  });

/** Marks the repository as still being generated from a template, as a restore can bring back. */
const generating = (f: { repo: { id: string } }, on: boolean) =>
  inRepo(env.REPO.getByName(f.repo.id), (r: RepoDO) => {
    const sql = r.git.context.storage.sql;
    if (on)
      sql.exec(
        "INSERT INTO generation (id, template_id, started_at) VALUES (1, 'template', ?)",
        Date.now(),
      );
    else sql.exec("DELETE FROM generation");
  });

async function finishedRun(f: Awaited<ReturnType<typeof repoWithCommit>>) {
  const runId = await started(f, one);
  await finish(runId, "a");
  await advance(runId, 2_000);
  expect(await runStub(runId).get()).toMatchObject({ status: "completed", conclusion: "success" });
  return runId;
}

const erased = (runId: string) =>
  inRun(runId, (r) => r.engine.rows("SELECT * FROM run_erasure").length === 1);

describe("work whose slices are lost again and again", () => {
  /** Leaves job `jobId` as a run that died past its last allowed attempt, its lease over. */
  const loseSlices = (runId: string, jobId: string) =>
    inRun(runId, (r) => {
      r.engine.exec(
        "UPDATE jobs SET state = 'running', attempts = 1000, lease_expires_at = 0 WHERE job_id = ?",
        jobId,
      );
    });

  it("marks the run with a fault, as a thrown last attempt does", async () => {
    const f = await repoWithCommit();
    const runId = await started(f, one);
    await loseSlices(runId, RUN_JOB.checks);
    await advance(runId, 2_000);
    expect((await runStub(runId).get())?.faults).toEqual([
      expect.objectContaining({
        kind: "run_checks",
        error: expect.stringContaining("cut short"),
        count: 1,
      }),
    ]);
    expect(await inRun(runId, (r) => r.jobs.get(RUN_JOB.checks)?.state)).toBe("failed");
  });

  it("keeps the sweep going when its own slices are the ones lost", async () => {
    const f = await repoWithCommit();
    const runId = await started(f, one);
    await inRun(runId, (r) => r.jobs.ensure("run_sweep", RUN_JOB.sweep));
    await loseSlices(runId, RUN_JOB.sweep);
    await advance(runId, 2_000);
    expect(await inRun(runId, (r) => r.jobs.get(RUN_JOB.sweep)?.state)).toBe("queued");
    expect((await runStub(runId).get())?.faults).toEqual([
      expect.objectContaining({ kind: "run_sweep" }),
    ]);
    // The sweep runs again, succeeds, and clears its own fault.
    await advance(runId, 31 * MIN);
    expect((await runStub(runId).get())?.faults).toEqual([]);
  });

  it("asks for a deadline pass at once when the deadlines job's slices are the ones lost", async () => {
    const f = await repoWithCommit();
    const runId = await started(f, one);
    await inRun(runId, (r) =>
      r.jobs.ensure("run_deadlines", RUN_JOB.deadlines, { runAt: Number.MAX_SAFE_INTEGER }),
    );
    await loseSlices(runId, RUN_JOB.deadlines);
    await advance(runId, 2_000);
    const after = await inRun(runId, (r) => ({
      state: r.jobs.get(RUN_JOB.deadlines)?.state,
      faults: r.engine.rows<{ kind: string }>("SELECT kind FROM run_faults").map((f) => f.kind),
    }));
    expect(after.state).not.toBe("failed");
    expect(after.faults).toEqual(["run_deadlines"]);
  });
});

describe("the deadlines job's schedule", () => {
  it("is recomputed after a thrown slice, not after a slice lost with its lease", async () => {
    const f = await repoWithCommit();
    const runId = await started(f, one);
    const result = await inRun(runId, (r) => {
      const row = r.engine.liveInstances()[0];
      if (!row) throw new Error("no instance");
      const later = { ...row, queued_at: (row.queued_at ?? 0) + WEEK };
      r.jobs.ensure("run_deadlines", RUN_JOB.deadlines, { runAt: Number.MAX_SAFE_INTEGER });
      const scheduled = (lastError: string | null) => {
        r.engine.exec(
          "UPDATE jobs SET state = 'queued', attempts = 1, last_error = ?, next_run_at = ? WHERE job_id = ?",
          lastError,
          Number.MAX_SAFE_INTEGER,
          RUN_JOB.deadlines,
        );
        r.engine.ensureDeadline(later);
        return r.engine.rows<{ next_run_at: number }>(
          "SELECT next_run_at FROM jobs WHERE job_id = ?",
          RUN_JOB.deadlines,
        )[0]?.next_run_at;
      };
      return {
        own: r.engine.deadlineOf(later)?.at,
        earliest: r.engine.deadlineOf(row)?.at,
        afterTakeover: scheduled(null),
        afterThrow: scheduled("outage"),
      };
    });
    expect(result.own).toBeGreaterThan(result.earliest as number);
    expect(result.afterTakeover).toBe(result.own);
    expect(result.afterThrow).toBe(result.earliest);
  });
});

describe("the repository's record of a run", () => {
  it("is written again weekly, so a restore of the repository that dropped it cannot hide the run", async () => {
    const f = await repoWithCommit();
    const runId = await finishedRun(f);
    expect(await inRun(runId, (r) => r.jobs.get("reconcile")?.state)).toBe("queued");
    await restoredWithout(f, runId);
    await advance(runId, WEEK - MIN);
    expect(await recorded(f, runId)).toBe(false);
    await advance(runId, MIN);
    expect(await recorded(f, runId)).toBe(true);
    await restoredWithout(f, runId);
    await advance(runId, WEEK);
    expect(await recorded(f, runId)).toBe(true);
    expect(await runStub(runId).get()).toMatchObject({ status: "completed", faults: [] });
  });

  it("is kept from a run whose workflow failed to plan", async () => {
    const f = await repoWithCommit();
    const runId = await started(f, "jobs: [");
    expect(await runStub(runId).get()).toMatchObject({
      status: "completed",
      conclusion: "failure",
    });
    await restoredWithout(f, runId);
    await advance(runId, WEEK);
    expect(await recorded(f, runId)).toBe(true);
  });

  it("erases a finished run once its repository answers that it is deleted", async () => {
    const f = await repoWithCommit();
    const runId = await finishedRun(f);
    await restoredWithout(f, runId);
    await repoMeta(f, "deleting_at", Date.now());
    await advance(runId, WEEK);
    expect(await runStub(runId).get()).toBeUndefined();
    expect(await erased(runId)).toBe(true);
  });

  it("erases the run when the repository is mid-erase and refuses every call", async () => {
    const f = await repoWithCommit();
    const runId = await finishedRun(f);
    await failRepo(runId, () => true, "the repository is being deleted");
    await advance(runId, WEEK);
    expect(await erased(runId)).toBe(true);
  });

  it("keeps the run through a transfer and an outage, never giving up, and writes it once they end", async () => {
    const f = await repoWithCommit();
    const runId = await finishedRun(f);
    await restoredWithout(f, runId);
    await repoMeta(f, "transfer_id", "t-1");
    await advance(runId, WEEK);
    await repoMeta(f, "transfer_id", null);
    let down = true;
    await failRepo(runId, () => down);
    // Far past ten attempts of the queue's backoff.
    for (let i = 0; i < 30; i++) await advance(runId, 30 * MIN);
    expect(await recorded(f, runId)).toBe(false);
    expect(await inRun(runId, (r) => r.jobs.get("reconcile"))).toMatchObject({
      state: "queued",
      attempts: 0,
    });
    down = false;
    await advance(runId, 30 * MIN);
    expect(await recorded(f, runId)).toBe(true);
    expect(await runStub(runId).get()).toMatchObject({ status: "completed", faults: [] });
  });

  it("keeps the run of a repository restored to while it was being generated from a template", async () => {
    const f = await repoWithCommit();
    const runId = await finishedRun(f);
    await restoredWithout(f, runId);
    await generating(f, true);
    await advance(runId, WEEK);
    expect(await runStub(runId).get()).toMatchObject({ status: "completed" });
    expect(await recorded(f, runId)).toBe(false);
    await generating(f, false);
    await advance(runId, 30 * MIN);
    expect(await recorded(f, runId)).toBe(true);
  });

  it("erases an active run whose check meets its deleted repository", async () => {
    const f = await repoWithCommit();
    const runId = await started(f, one);
    await repoMeta(f, "deleting_at", Date.now());
    const task = await assignNamed(runId, "a");
    await runStub(runId).completeTask(task, { result: "success", logComplete: true });
    await advance(runId, 2_000);
    expect(await runStub(runId).get()).toBeUndefined();
    expect(await erased(runId)).toBe(true);
  });

  it("keeps an active run whose check meets a repository being generated, and sends it later", async () => {
    const f = await repoWithCommit();
    const runId = await started(f, one);
    await generating(f, true);
    const task = await assignNamed(runId, "a");
    await runStub(runId).completeTask(task, { result: "success", logComplete: true });
    await advance(runId, 2_000);
    await advance(runId, 5_000);
    expect(await runStub(runId).get()).toMatchObject({ status: "completed" });
    expect((await checksByName(f)).get("a")?.status).not.toBe("completed");
    await generating(f, false);
    await advance(runId, 30 * MIN);
    expect((await checksByName(f)).get("a")).toMatchObject({
      status: "completed",
      conclusion: "success",
    });
  });

  it("writes nothing to a run erased while its check was in flight", async () => {
    const f = await repoWithCommit();
    const runId = await finishedRun(f);
    await inRun(runId, (r) => {
      r.hooks = { afterRepoCall: () => r.erase(f.repo.id).then(() => {}) };
    });
    await advance(runId, WEEK);
    const left = await inRun(runId, (r) => ({
      jobs: r.engine
        .rows<{ job_id: string }>("SELECT job_id FROM jobs ORDER BY job_id")
        .map((row) => row.job_id),
      erased: r.engine.rows("SELECT * FROM run_erasure").length,
    }));
    // Nothing but the purge of its log chunks and the prune of its directory rows, which erasure leaves.
    expect(left).toEqual({ jobs: [RUN_JOB.directoryPrune, RUN_JOB.logPurge], erased: 1 });
  });
});

describe("the runner protocol's hooks", () => {
  it("bump the queue revision and task ends, and their watermarks catch up", async () => {
    const f = await repoWithCommit();
    const runId = await started(f, workflow([job("a"), job("b", ["needs: a"])].join("\n")));
    const before = await inRun(runId, (r) => r.engine.run());
    expect(before?.queue_rev).toBeGreaterThan(0);
    expect(before?.queue_synced_rev).toBe(before?.queue_rev);
    await finish(runId, "a");
    const after = await inRun(runId, (r) => r.engine.run());
    expect(after?.task_end_seq).toBe(1);
    expect(after?.task_end_acked).toBe(1);
    expect(after?.queue_synced_rev).toBe(after?.queue_rev);
    const ended = await inRun(runId, (r) =>
      r.engine.rows<{ task_end_seq: number; completed_at: number }>(
        "SELECT task_end_seq, completed_at FROM run_instances WHERE task_end_seq IS NOT NULL",
      ),
    );
    expect(ended).toEqual([{ task_end_seq: 1, completed_at: now(runId) }]);
  });

  it("catch up after their watermark fell behind", async () => {
    const f = await repoWithCommit();
    const runId = await started(f, workflow([job("a"), job("b")].join("\n")));
    // While the dispatch slice runs, another instance leaves the queue.
    await inRun(runId, (r) => {
      r.engine.exec("UPDATE runs SET queue_synced_rev = 0 WHERE id = 1");
    });
    const task = await assignNamed(runId, "a");
    void task;
    await drain(runId);
    const run = await inRun(runId, (r) => r.engine.run());
    expect(run?.queue_synced_rev).toBe(run?.queue_rev);
  });
});
