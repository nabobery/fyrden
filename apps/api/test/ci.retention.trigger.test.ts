import { env, exports } from "cloudflare:workers";
import { uniqueId } from "@fyrden/testing";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { OrgDO } from "../src/do/OrgDO.js";
import type { RepoDO } from "../src/do/RepoDO.js";
import type { RunSpec } from "../src/do/run/spec.js";
import { api, json, user, type Who } from "./helpers/api.js";
import { newOrg, orgRepoOf } from "./helpers/ci-secrets.js";
import {
  type CiRepo,
  ciRepo,
  commit,
  eventRunsOf,
  githubOf,
  pushRefs,
  runTriggers,
  switchCi,
  viewOf,
} from "./helpers/ci-triggers.js";
import { ORIGIN } from "./helpers/git-http.js";
import { ZERO } from "./helpers/push-fixtures.js";
import { inRepo } from "./helpers/repo-git.js";
import { inRun } from "./helpers/runs.js";

const CI = ".github/workflows/ci.yml";
const RETENTION = "actions/permissions/artifact-and-log-retention";

beforeAll(() => switchCi(true));
afterAll(() => switchCi(false));

const workflowOn = (on: string) =>
  [
    "name: ci",
    `on: ${on}`,
    "jobs:",
    "  build:",
    "    runs-on: x",
    "    steps:",
    "      - run: echo hi",
    "",
  ].join("\n");

async function setRetention(who: Who, path: string, days: number) {
  expect((await api("PUT", `${path}/${RETENTION}`, who.token, { days })).status).toBe(204);
}

const retentionOf = (runId: string) => inRun(runId, (run) => run.engine.run()?.retention_days);

async function onlyRun(f: CiRepo, kind: string): Promise<string> {
  const runs = (await eventRunsOf(f.stub)).filter((r) => r.trigger_kind === kind);
  expect(runs).toHaveLength(1);
  return (runs[0] as { run_id: string }).run_id;
}

async function repoKept(on: string, days: number) {
  const f = await ciRepo({ [CI]: workflowOn(on), "a.txt": "one\n" });
  await setRetention(f.owner, f.path, days);
  return f;
}

function countingOrg(asked: { vars: string[]; retention: string[] }) {
  return {
    getByName: (name: string) => ({
      ciVariablesFor: (repoId: string) => {
        asked.vars.push(repoId);
        return env.ORG.getByName(name).ciVariablesFor(repoId);
      },
      ciRetentionFor: (repoId: string) => {
        asked.retention.push(repoId);
        return env.ORG.getByName(name).ciRetentionFor(repoId);
      },
    }),
  } as unknown as DurableObjectNamespace<OrgDO>;
}

async function frozen(f: CiRepo) {
  const clock = { now: Date.now() };
  await inRepo(f.stub, (r: RepoDO) => {
    (r.git.context as { now: () => number }).now = () => clock.now;
  });
  return () => {
    clock.now += 60 * 60_000;
  };
}

describe("a run's retention snapshot", () => {
  it("is the repository's, for a push", async () => {
    const f = await repoKept("push", 12);
    await runTriggers(f.stub);
    const runId = await onlyRun(f, "push");
    expect(await retentionOf(runId)).toBe(12);
    expect((await githubOf(runId)).retention_days).toBe("12");
  });

  it("is the repository's, for a pull request from a branch", async () => {
    const f = await repoKept("pull_request", 13);
    await runTriggers(f.stub);
    const main = await json<{ sha: string }>(api("GET", `${f.path}/commits/main`, f.owner.token));
    expect(
      await pushRefs(f, [{ old: ZERO, new: main.body.sha, ref: "refs/heads/feature" }]),
    ).toContain("ok refs/heads/feature");
    await commit(f, "feature", { "c.txt": "c\n" });
    expect(
      (
        await api("POST", `${f.path}/pulls`, f.owner.token, {
          title: "A change",
          head: "feature",
          base: "main",
        })
      ).status,
    ).toBe(201);
    await runTriggers(f.stub);
    const runId = await onlyRun(f, "pull_request");
    expect(await viewOf(runId)).toMatchObject({ trust: "trusted", fork: false });
    expect(await retentionOf(runId)).toBe(13);
  });

  it("is the repository's, for a schedule", async () => {
    const f = await repoKept("\n  schedule:\n    - cron: '0 * * * *'", 14);
    await runTriggers(f.stub);
    await inRepo(f.stub, (r: RepoDO) =>
      r.git.context.storage.transactionSync(() =>
        r.ciTriggers.recordSchedule(uniqueId("tick"), f.owner.principalId, {
          path: CI,
          cron: "0 * * * *",
          tick: r.git.context.now(),
        }),
      ),
    );
    await runTriggers(f.stub);
    expect(await retentionOf(await onlyRun(f, "schedule"))).toBe(14);
  });

  it("is the repository's, for a dispatch", async () => {
    const f = await repoKept("workflow_dispatch", 15);
    await runTriggers(f.stub);
    const res = await exports.default.fetch(
      `${ORIGIN}/api${f.path}/actions/workflows/ci.yml/dispatches`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${f.owner.token}`,
          "Content-Type": "application/json",
          "Idempotency-Key": crypto.randomUUID(),
        },
        body: JSON.stringify({ ref: "main", return_run_details: true }),
      },
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as { workflow_run_id: string };
    expect(await retentionOf(body.workflow_run_id)).toBe(15);
    expect((await githubOf(body.workflow_run_id)).retention_days).toBe("15");
  });

  it("is the organization's when the repository sets none, and clamped to it when it does", async () => {
    const owner = await user();
    const org = await newOrg(await user(true), owner);
    const repo = await orgRepoOf(owner, org.login);
    const path = `/repos/${org.login}/${repo.name}`;
    const f: CiRepo = { owner, repo, path, stub: env.REPO.getByName(repo.id) };
    await setRetention(owner, `/orgs/${org.login}`, 40);
    await commit(f, "main", { [CI]: workflowOn("push") });
    await runTriggers(f.stub);
    const first = (await eventRunsOf(f.stub))[0]?.run_id as string;
    expect(await retentionOf(first)).toBe(40);
    await setRetention(owner, path, 30);
    await setRetention(owner, `/orgs/${org.login}`, 20);
    await commit(f, "main", { "b.txt": "b\n" });
    await runTriggers(f.stub);
    const runs = (await eventRunsOf(f.stub)).map((r) => r.run_id).filter((id) => id !== first);
    expect(runs).toHaveLength(1);
    expect(await retentionOf(runs[0] as string)).toBe(20);
    expect(await retentionOf(first)).toBe(40);
  });

  it("is the deployment's when nothing sets one", async () => {
    const f = await ciRepo({ [CI]: workflowOn("push") });
    await runTriggers(f.stub);
    expect(await retentionOf(await onlyRun(f, "push"))).toBe(90);
  });
});

describe("fork pull requests", () => {
  async function forkPull() {
    const base = await repoKept("[pull_request, pull_request_target]", 16);
    await runTriggers(base.stub);
    const contributor = await user();
    expect(
      (
        await api("PUT", `${base.path}/collaborators/${contributor.handle}`, base.owner.token, {
          permission: "pull",
        })
      ).status,
    ).toBe(200);
    const forked = await json<{ id: string; name: string }>(
      api("POST", `${base.path}/forks`, contributor.token, { name: uniqueId("fork") }),
    );
    expect(forked.status).toBe(201);
    const forkPath = `/repos/${contributor.handle}/${forked.body.name}`;
    await commit({ path: forkPath, owner: contributor }, "main", { "b.txt": "fork\n" });
    expect(
      (
        await api("POST", `${base.path}/pulls`, contributor.token, {
          title: "From a fork",
          head: `${contributor.handle}:main`,
          base: "main",
        })
      ).status,
    ).toBe(201);
    return base;
  }

  it("give the untrusted pull_request run and the pull_request_target run the base's retention, variables to the trusted one only", async () => {
    const base = await forkPull();
    const asked = { vars: [] as string[], retention: [] as string[] };
    await inRepo(base.stub, (r: RepoDO) => {
      r.ciTriggers.bindings = {
        RUN: env.RUN,
        DIRECTORY: env.DIRECTORY,
        ORG: countingOrg(asked),
      };
    });
    await runTriggers(base.stub);
    const untrusted = await onlyRun(base, "pull_request");
    const target = await onlyRun(base, "pull_request_target");
    expect(await viewOf(untrusted)).toMatchObject({ trust: "untrusted", fork: true });
    expect(await viewOf(target)).toMatchObject({ trust: "trusted", fork: true });
    expect(await retentionOf(untrusted)).toBe(16);
    expect(await retentionOf(target)).toBe(16);
    expect(asked.vars).toEqual([base.repo.id]);
    expect(asked.retention).toEqual([base.repo.id]);
  });
});

describe("the stored spec", () => {
  it("keeps its retention for a retried start, whatever the setting became", async () => {
    const f = await repoKept("push", 21);
    const later = await frozen(f);
    let fail = true;
    await inRepo(f.stub, (r: RepoDO) => {
      r.ciTriggers.hooks = {
        beforeStart: () => {
          if (fail) {
            fail = false;
            throw new Error("the run object could not be reached");
          }
        },
      };
    });
    await runTriggers(f.stub);
    const [allocated] = await eventRunsOf(f.stub);
    expect(allocated?.started_at).toBeNull();
    const stored = await inRepo(f.stub, (r: RepoDO) =>
      r.git.context.storage.sql
        .exec<{ spec: string }>("SELECT spec FROM ci_run_specs WHERE run_id = ?", allocated?.run_id)
        .one(),
    );
    expect((JSON.parse(stored.spec) as RunSpec).retentionDays).toBe(21);
    await setRetention(f.owner, f.path, 8);
    later();
    await runTriggers(f.stub);
    const runId = await onlyRun(f, "push");
    expect(runId).toBe(allocated?.run_id);
    expect(await retentionOf(runId)).toBe(21);
  });
});
