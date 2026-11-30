import { runDurableObjectAlarm } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import type { RepoDO } from "../src/do/RepoDO.js";
import { inRepo } from "./helpers/repo-git.js";
import {
  advance,
  at,
  drain,
  type Fixture,
  finish,
  inRun,
  job,
  repoWithCommit,
  runStub,
  started,
  T0,
  workflow,
} from "./helpers/runs.js";

const DAY = 24 * 60 * 60 * 1000;
const SOURCE = workflow(job("build"));

const repoStub = (f: Fixture) => env.REPO.getByName(f.repo.id);

const repoAt = (f: Fixture, t: number) =>
  inRepo(repoStub(f), (r: RepoDO) => {
    (r.git.context as { now: () => number }).now = () => t;
  });

const summaries = (f: Fixture) =>
  inRepo(repoStub(f), (r: RepoDO) => r.checks.summariesOn(f.sha).map((s) => s.name));

/** Runs the repository's due prune slices at `t`, through its alarm. */
async function prune(f: Fixture, t: number): Promise<void> {
  await repoAt(f, t);
  for (let i = 0; i < 20; i++) {
    const due = await inRepo(
      repoStub(f),
      (r: RepoDO) =>
        r.git.context.storage.sql
          .exec(
            "SELECT 1 FROM jobs WHERE kind = 'checks_prune' AND state = 'queued' AND next_run_at <= ?",
            t,
          )
          .toArray().length > 0,
    );
    if (!due) return;
    await runDurableObjectAlarm(repoStub(f));
  }
  throw new Error("the prune job was still due after 20 alarms");
}

/** A run of one job kept `days`, completed at `T0` and reported, with its check on the commit. */
async function completedRun(f: Fixture, days: number): Promise<string> {
  await repoAt(f, T0);
  const runId = await started(f, SOURCE, { retentionDays: days });
  await finish(runId, "build");
  await advance(runId, 2_000);
  expect(await summaries(f)).toEqual(["build"]);
  return runId;
}

describe("a commit's checks with a run's retention", () => {
  it("are held by a re-run near the deadline, and kept the run's days from its completion", async () => {
    const f = await repoWithCommit();
    const runId = await completedRun(f, 7);
    const rerunAt = T0 + 7 * DAY - 60_000;
    await at(runId, rerunAt);
    expect((await runStub(runId).rerun(f.owner.principalId)).ok).toBe(true);
    await drain(runId);
    await advance(runId, 2_000);
    const held = await inRepo(repoStub(f), (r: RepoDO) =>
      r.git.context.storage.sql
        .exec<{ held: number }>("SELECT held FROM check_expiry WHERE sha = ?", f.sha)
        .one(),
    );
    expect(held).toEqual({ held: 1 });
    // Past the first completion's deadline, while the re-run's attempt is open.
    await prune(f, T0 + 7 * DAY + 30 * 60_000);
    expect(await summaries(f)).toEqual(["build"]);
    // The repository's clock back with the run's, so the checks' own writes move nothing past it.
    await repoAt(f, rerunAt);
    await finish(runId, "build");
    await advance(runId, 2_000);
    const completed = await inRun(
      runId,
      (run) =>
        run.engine.rows<{ completed_at: number }>(
          "SELECT completed_at FROM run_attempts WHERE attempt = 2",
        )[0]?.completed_at as number,
    );
    await prune(f, completed + 7 * DAY - 1);
    expect(await summaries(f)).toEqual(["build"]);
    await prune(f, completed + 7 * DAY);
    expect(await summaries(f)).toEqual([]);
  });

  it("keep a hold its run's answer can't release while a transfer freezes the repository", async () => {
    const f = await repoWithCommit();
    const runId = await completedRun(f, 30);
    const state = () =>
      inRepo(repoStub(f), (r: RepoDO) => ({
        run: r.git.context.storage.sql
          .exec<{ status: string; state_seq: number }>(
            "SELECT status, state_seq FROM ci_runs WHERE run_id = ?",
            runId,
          )
          .one(),
        held: r.git.context.storage.sql
          .exec<{ held: number }>("SELECT held FROM check_expiry WHERE sha = ?", f.sha)
          .one().held,
      }));
    // Recorded as still running, its hold due to be checked; the repository frozen by a transfer.
    await inRepo(repoStub(f), (r: RepoDO) => {
      const sql = r.git.context.storage.sql;
      sql.exec("UPDATE ci_runs SET status = 'in_progress', state_seq = 1 WHERE run_id = ?", runId);
      sql.exec("UPDATE check_expiry SET held = 1, held_check_at = ? WHERE sha = ?", T0, f.sha);
      sql.exec("UPDATE repo_meta SET transfer_id = 'frozen-for-the-test' WHERE id = 1");
    });
    const before = await state();
    await inRepo(repoStub(f), (r: RepoDO) => {
      r.git.jobs.ensure("checks_prune", "checks_prune", { runAt: T0 });
    });
    await prune(f, T0 + DAY);
    expect(await state()).toEqual(before);
    await inRepo(repoStub(f), (r: RepoDO) => {
      r.git.context.storage.sql.exec("UPDATE repo_meta SET transfer_id = NULL WHERE id = 1");
    });
  });

  it("are shortened by a lower deployment value together with their run, statuses too", async () => {
    const f = await repoWithCommit();
    const runId = await completedRun(f, 30);
    expect(
      await repoStub(f).createStatus(
        f.sha,
        { state: "success", context: "external", description: null, targetUrl: null },
        { principal: f.owner.principalId, actChain: [], via: "api" },
      ),
    ).toMatchObject({ ok: true });
    await inRepo(repoStub(f), (r: RepoDO) => {
      (r as unknown as { env: Record<string, unknown> }).env.FYRDEN_CI_RUN_RETENTION_DAYS = "10";
      r.checkExpiry.rearm(T0);
    });
    await at(runId, T0 + 10 * DAY + 2_000);
    await inRun(runId, (run) => {
      run.policy = { ...run.policy, retentionMs: 10 * DAY };
    });
    expect(await runStub(runId).get()).toBeUndefined();
    await prune(f, T0 + 10 * DAY + 2_000);
    expect(await summaries(f)).toEqual([]);
    expect(await inRepo(repoStub(f), (r: RepoDO) => r.runs.kept(runId))).toBe(false);
  });
});
