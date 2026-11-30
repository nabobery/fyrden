import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import type { RepoDO } from "../src/do/RepoDO.js";
import { specDigest, validateRunSpec } from "../src/do/run/spec.js";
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
  specFor,
  started,
  T0,
  workflow,
} from "./helpers/runs.js";

const DAY = 24 * 60 * 60 * 1000;
const SOURCE = workflow(job("build"));

async function completedRun(f: Fixture, extra: Parameters<typeof started>[2] = {}) {
  const runId = await started(f, SOURCE, extra);
  await finish(runId, "build");
  await advance(runId, 2_000);
  expect((await runStub(runId).get())?.status).toBe("completed");
  return runId;
}

async function runAnswers(runId: string, t: number, deploymentDays = 90) {
  await at(runId, t);
  await inRun(runId, (run) => {
    run.policy = { ...run.policy, retentionMs: deploymentDays * DAY };
  });
  return (await runStub(runId).get()) !== undefined;
}

const repoKeeps = (f: Fixture, runId: string, t: number, deploymentDays = 90) =>
  inRepo(env.REPO.getByName(f.repo.id), (r: RepoDO) => {
    (r.git.context as { now: () => number }).now = () => t;
    (r as unknown as { env: { FYRDEN_CI_RUN_RETENTION_DAYS?: string } }).env = {
      ...(r as unknown as { env: object }).env,
      FYRDEN_CI_RUN_RETENTION_DAYS: String(deploymentDays),
    };
    return r.runs.kept(runId);
  });

const repoRetentionOf = (f: Fixture, runId: string) =>
  inRepo(env.REPO.getByName(f.repo.id), (r: RepoDO) =>
    r.git.context.storage.sql
      .exec<{ retention_days: number | null }>(
        "SELECT retention_days FROM ci_runs WHERE run_id = ?",
        runId,
      )
      .one(),
  );

describe("a run's retention", () => {
  it("is the days its spec gave, in the run object and its repository's record", async () => {
    const f = await repoWithCommit();
    const runId = await completedRun(f, { retentionDays: 7 });
    expect(await inRun(runId, (run) => run.engine.run()?.retention_days)).toBe(7);
    expect(await repoRetentionOf(f, runId)).toEqual({ retention_days: 7 });
    expect(await runAnswers(runId, T0 + 7 * DAY - 1)).toBe(true);
    expect(await repoKeeps(f, runId, T0 + 7 * DAY - 1)).toBe(true);
    expect(await runAnswers(runId, T0 + 7 * DAY)).toBe(false);
    expect(await repoKeeps(f, runId, T0 + 7 * DAY)).toBe(false);
  });

  it("is shortened by a deployment value lowered below it, in both objects", async () => {
    const f = await repoWithCommit();
    const runId = await completedRun(f, { retentionDays: 30 });
    expect(await runAnswers(runId, T0 + 10 * DAY, 30)).toBe(true);
    expect(await repoKeeps(f, runId, T0 + 10 * DAY, 30)).toBe(true);
    expect(await runAnswers(runId, T0 + 10 * DAY, 10)).toBe(false);
    expect(await repoKeeps(f, runId, T0 + 10 * DAY, 10)).toBe(false);
  });

  it("is not lengthened by a deployment value raised above it", async () => {
    const f = await repoWithCommit();
    const runId = await completedRun(f, { retentionDays: 30 });
    expect(await runAnswers(runId, T0 + 30 * DAY, 400)).toBe(false);
    expect(await repoKeeps(f, runId, T0 + 30 * DAY, 400)).toBe(false);
  });

  it("follows the deployment's value for a run from before runs kept one", async () => {
    const f = await repoWithCommit();
    const runId = await completedRun(f);
    expect(await repoRetentionOf(f, runId)).toEqual({ retention_days: null });
    expect(await runAnswers(runId, T0 + 20 * DAY, 21)).toBe(true);
    expect(await repoKeeps(f, runId, T0 + 20 * DAY, 21)).toBe(true);
    expect(await runAnswers(runId, T0 + 20 * DAY, 20)).toBe(false);
    expect(await repoKeeps(f, runId, T0 + 20 * DAY, 20)).toBe(false);
  });

  it("is taken by a repository that recorded the run's state without it, when the state is reported again", async () => {
    const f = await repoWithCommit();
    const runId = await completedRun(f, { retentionDays: 7 });
    const repo = env.REPO.getByName(f.repo.id);
    await inRepo(repo, (r: RepoDO) => {
      r.git.context.storage.sql.exec(
        "UPDATE ci_runs SET retention_days = NULL WHERE run_id = ?",
        runId,
      );
    });
    expect(await repoKeeps(f, runId, T0 + 7 * DAY)).toBe(true);
    const report = await inRun(runId, (run) => run.runReport());
    expect(await repo.reportRun(report as NonNullable<typeof report>, {})).toMatchObject({
      ok: true,
    });
    expect(await repoRetentionOf(f, runId)).toEqual({ retention_days: 7 });
    expect(await repoKeeps(f, runId, T0 + 7 * DAY)).toBe(false);
    const legacy = { ...(report as NonNullable<typeof report>), retentionDays: 30 };
    await repo.reportRun(legacy, {});
    expect(await repoRetentionOf(f, runId)).toEqual({ retention_days: 7 });
  });

  it("restarts with a re-run, and a re-run near the deadline holds the run", async () => {
    const f = await repoWithCommit();
    const runId = await completedRun(f, { retentionDays: 7 });
    await at(runId, T0 + 7 * DAY - 1);
    expect((await runStub(runId).rerun(f.owner.principalId)).ok).toBe(true);
    await drain(runId);
    expect(await runAnswers(runId, T0 + 7 * DAY + 60_000)).toBe(true);
    await finish(runId, "build");
    const end = T0 + 7 * DAY + 60_000 + 7 * DAY;
    expect(await runAnswers(runId, end - 1)).toBe(true);
    expect(await runAnswers(runId, end)).toBe(false);
  });
});

describe("a run spec's retention", () => {
  it("keeps the digest of a spec without one, and changes it with one", async () => {
    const f = await repoWithCommit();
    const legacy = specFor(f, SOURCE);
    const digest = await specDigest(legacy, validateRunSpec(legacy));
    const before = [
      legacy.runId,
      legacy.repoId,
      legacy.sha,
      legacy.ref,
      legacy.event,
      legacy.actor,
      legacy.workflow.path,
      legacy.workflow.source,
      validateRunSpec(legacy),
      legacy.trust,
      legacy.fork,
      null,
    ];
    const hash = await crypto.subtle.digest(
      "SHA-256",
      new TextEncoder().encode(JSON.stringify(before)),
    );
    expect(digest).toBe(
      [...new Uint8Array(hash)].map((b) => b.toString(16).padStart(2, "0")).join(""),
    );
    const kept = { ...legacy, retentionDays: 30 };
    expect(await specDigest(kept, validateRunSpec(kept))).not.toBe(digest);
    const withError = { ...legacy, varsError: "variables_too_large" as const };
    expect(await specDigest(kept, validateRunSpec(kept))).not.toBe(
      await specDigest(withError, validateRunSpec(withError)),
    );
  });

  it("lets a run reserved without one be created from the same spec, and refuses it another", async () => {
    const f = await repoWithCommit();
    const legacy = specFor(f, SOURCE);
    expect(await runStub(legacy.runId).reserve(legacy)).toEqual({ ok: true });
    expect(
      await runStub(legacy.runId).create({ ...legacy, retentionDays: 30 }, f.owner.principalId),
    ).toEqual({ ok: false, code: "run_exists" });
    const created = await runStub(legacy.runId).create(legacy, f.owner.principalId);
    expect(created).toMatchObject({ ok: true, created: true });
    expect(await inRun(legacy.runId, (run) => run.engine.run()?.retention_days)).toBeNull();
  });

  it.each([6, 401, 7.5, Number.NaN])("is refused as %d days", (days) => {
    expect(() => validateRunSpec({ ...specFor(fakeFixture, SOURCE), retentionDays: days })).toThrow(
      /retentionDays/,
    );
  });
});

const fakeFixture: Fixture = {
  owner: { principalId: "usr_x", token: "", handle: "x" },
  repo: { id: "rep_x", name: "x" },
  path: "/repos/x/x",
  sha: "a".repeat(40),
};
