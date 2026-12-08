// Whose CI minutes a run's jobs reserve: always the repository owner's
// account, and also an agent's monthly share when an agent started the
// attempt, its own token or a token delegated to it under a grant alike.
// Each test sets the run, the account's object and D1's ledger clock to the
// same instant, and runs the alarms it needs itself.

import { env } from "cloudflare:workers";
import { uniqueId } from "@fyrden/testing";
import { afterAll, beforeAll, beforeEach, describe, expect, inject, it, vi } from "vitest";
import { CI_NOW, ciVariableOverrides } from "../src/ci/budget.js";
import { startRun } from "../src/ci/runs.js";
import { CI_FREE_AGENT_MINUTES } from "../src/do/org/ci-minutes.js";
import type { RepoDO } from "../src/do/RepoDO.js";
import { validateRunSpec } from "../src/do/run/spec.js";
import { agentFor } from "./helpers/agents.js";
import { api, json, user, type Who } from "./helpers/api.js";
import {
  type CiRepo,
  ciRepo,
  commit,
  eventRunsOf,
  eventsOf,
  pushRefs,
  runTriggers,
  switchCi,
  viewOf,
  workflowFile,
} from "./helpers/ci-triggers.js";
import { pinD1Clock } from "./helpers/d1.js";
import { postPush } from "./helpers/push.js";
import { pushBody, ZERO } from "./helpers/push-fixtures.js";
import { inRepo } from "./helpers/repo-git.js";
import { at, drain, inRun, jobNamed, runStub, specFor } from "./helpers/runs.js";

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const CI = ".github/workflows/ci.yml";

const ledgerClock = { now: 0 };
let unpin: () => void;
beforeAll(() => {
  switchCi(true);
  unpin = pinD1Clock(CI_NOW, ledgerClock);
});
afterAll(() => {
  unpin();
  switchCi(false);
});

beforeEach(() => {
  ciVariableOverrides.FYRDEN_PLAN = "free";
});

let days = 0;
/** Sets every clock to noon of a UTC day no other test of this file charges. */
function today(): number {
  days += 3;
  const t = Date.UTC(2031, 8, 1) + days * DAY + 12 * HOUR;
  vi.setSystemTime(t);
  ledgerClock.now = t;
  return t;
}

/** A repository whose every push starts one run of job `build`, and its main's tip. */
async function pushRepo(owner?: Who): Promise<CiRepo & { main: string }> {
  const f = await ciRepo(undefined, owner);
  return { ...f, main: await commit(f, "main", { [CI]: workflowFile("push") }) };
}

/** A git token minted with `token`: the identity of the token it was minted with. */
async function gitTokenOf(token: string): Promise<string> {
  const minted = await json<{ token: string }>(api("POST", "/user/git-tokens", token, {}));
  expect(minted.status).toBe(201);
  return minted.body.token;
}

/** Creates `branch` at main's tip with one git push made with `gitToken`; the run it started. */
async function pushBranch(
  f: CiRepo & { main: string },
  branch: string,
  gitToken: string,
  t: number,
) {
  const ref = `refs/heads/${branch}`;
  const pushed = await postPush(
    {
      repo: { id: f.repo.id, name: f.repo.name, stub: f.stub },
      owner: { principalId: f.owner.principalId, token: gitToken },
      path: `/${f.owner.handle}/${f.repo.name}.git`,
    },
    pushBody([{ old: ZERO, new: f.main, ref }], {
      pack: inject("pushFixtures").packEmpty,
    }),
  );
  expect(pushed.report).toContain(`ok ${ref}\n`);
  await runTriggers(f.stub);
  const event = (await eventsOf(f.stub)).find((e) => e.key.endsWith(`:${ref}`));
  const run = (await eventRunsOf(f.stub)).find((r) => r.event_id === event?.id);
  if (!run) throw new Error(`no run for the push of ${ref}`);
  // Created on the system clock, a moment after `t`.
  await at(run.run_id, t + MIN);
  await drain(run.run_id);
  return run.run_id;
}

type Reservation = {
  seq: number;
  state: string;
  account_id: string | null;
  agent_id: string | null;
  waiting_for: string | null;
};

const reservationOf = async (runId: string, attempt?: number): Promise<Reservation> => {
  const { jobId } = await jobNamed(runId, "build", attempt);
  const [row] = await inRun(runId, (r) =>
    r.engine.rows<Reservation>(
      "SELECT seq, state, account_id, agent_id, waiting_for FROM ci_reservations WHERE job_id = ?",
      jobId,
    ),
  );
  if (!row) throw new Error(`no reservation for job ${jobId}`);
  return row;
};

describe("a delegated push's run", () => {
  it("reserves its minutes from the repository owner's account and the agent's share", async () => {
    const t = today();
    const f = await pushRepo();
    const agent = await agentFor(f.owner, ["contents:write"]);
    const runId = await pushBranch(f, "agent", await gitTokenOf(agent.delegated), t);
    expect(await viewOf(runId)).toMatchObject({
      event: "push",
      actor: f.owner.principalId,
      triggeringActor: agent.id,
    });
    expect(await reservationOf(runId)).toMatchObject({
      state: "reserved",
      account_id: f.owner.principalId,
      agent_id: agent.id,
    });
  });

  it("is refused once the agent's month is spent, while the account still has minutes", async () => {
    const t = today();
    const f = await pushRepo();
    const agent = await agentFor(f.owner, ["contents:write"]);
    // The agent has 100 of its minutes left this month; the account has far more.
    const held = await env.ORG.getByName(f.owner.principalId).reserveCiMinutes({
      key: `elsewhere/${t}`,
      agentId: agent.id,
      minutes: CI_FREE_AGENT_MINUTES - 100,
      validUntil: t + 10 * MIN,
      settleBy: t + 5 * HOUR,
    });
    expect(held).toMatchObject({ status: "granted" });
    const runId = await pushBranch(f, "agent", await gitTokenOf(agent.delegated), t);
    expect(await reservationOf(runId)).toMatchObject({
      state: "refused",
      waiting_for: "ci_minutes",
    });
    // The user's own push is not counted against the agent.
    const own = await pushBranch(f, "own", await gitTokenOf(f.owner.token), t);
    expect(await reservationOf(own)).toMatchObject({
      state: "reserved",
      account_id: f.owner.principalId,
      agent_id: null,
    });
  });
});

describe("other events an agent causes under its grant", () => {
  it("a workflow dispatch reserves the agent's share", async () => {
    const t = today();
    const f = await ciRepo({ [CI]: workflowFile("workflow_dispatch") });
    const agent = await agentFor(f.owner, ["actions:write"]);
    const answer = await json<{ workflow_run_id: string }>(
      api("POST", `${f.path}/actions/workflows/ci.yml/dispatches`, agent.delegated, {
        ref: "main",
      }),
    );
    expect(answer.status).toBe(200);
    const runId = answer.body.workflow_run_id;
    expect(await viewOf(runId)).toMatchObject({ actor: f.owner.principalId });
    await at(runId, t + MIN);
    await drain(runId);
    expect(await reservationOf(runId)).toMatchObject({
      account_id: f.owner.principalId,
      agent_id: agent.id,
    });
  });

  it("a pull request opened by the agent reserves the agent's share", async () => {
    const t = today();
    const f = await ciRepo({ [CI]: workflowFile("pull_request") });
    const main = await commit(f, "main", { "b.txt": "b\n" });
    await pushRefs(f, [{ old: ZERO, new: main, ref: "refs/heads/topic" }]);
    await commit(f, "topic", { "c.txt": "c\n" });
    const agent = await agentFor(f.owner, ["pull_requests:write", "contents:read"]);
    const opened = await api("POST", `${f.path}/pulls`, agent.delegated, {
      title: "A change",
      head: "topic",
      base: "main",
    });
    expect(opened.status).toBe(201);
    await runTriggers(f.stub);
    const event = (await eventsOf(f.stub)).find((e) => e.kind === "pull_request");
    const run = (await eventRunsOf(f.stub)).find((r) => r.event_id === event?.id);
    if (!run) throw new Error("no run for the pull request");
    expect(await viewOf(run.run_id)).toMatchObject({ actor: f.owner.principalId });
    await at(run.run_id, t + MIN);
    await drain(run.run_id);
    expect(await reservationOf(run.run_id)).toMatchObject({
      account_id: f.owner.principalId,
      agent_id: agent.id,
    });
  });
});

describe("a fork's pull request", () => {
  // A fork's job is reserved only while some runner takes fork jobs, so this stops at the
  // attempt's actor, which the reservation reads (as the tests above show).
  it("synchronized by an agent's push to the fork starts its attempt as the agent", async () => {
    const base = await ciRepo({ [CI]: workflowFile("pull_request") });
    const contributor = await user();
    expect(
      (
        await api("PUT", `${base.path}/collaborators/${contributor.handle}`, base.owner.token, {
          permission: "push",
        })
      ).status,
    ).toBe(200);
    const forked = await json<{ id: string; name: string }>(
      api("POST", `${base.path}/forks`, contributor.token, { name: uniqueId("fork") }),
    );
    expect(forked.status).toBe(201);
    const fork = {
      id: forked.body.id,
      path: `/repos/${contributor.handle}/${forked.body.name}`,
      owner: contributor,
    };
    await commit(fork, "main", { "b.txt": "fork\n" });
    const opened = await api("POST", `${base.path}/pulls`, contributor.token, {
      title: "A change",
      head: `${contributor.handle}:main`,
      base: "main",
    });
    expect(opened.status).toBe(201);
    await runTriggers(base.stub);
    const agent = await agentFor(contributor, ["contents:write"]);
    await commit(fork, "main", { "c.txt": "agent\n" }, "by the agent", {
      ...contributor,
      token: agent.delegated,
    });
    // The base follows the fork's branch: it asks, the fork tells it of the push, it imports it.
    for (const id of [base.repo.id, fork.id, base.repo.id])
      for (let i = 0; i < 3; i++) await inRepo(env.REPO.getByName(id), (r: RepoDO) => r.alarm());
    await runTriggers(base.stub);
    const event = (await eventsOf(base.stub)).find(
      (e) => e.kind === "pull_request" && JSON.parse(e.facts).action === "synchronize",
    );
    const run = (await eventRunsOf(base.stub)).find((r) => r.event_id === event?.id);
    if (!run) throw new Error("no run for the synchronize");
    expect(await viewOf(run.run_id)).toMatchObject({
      actor: contributor.principalId,
      triggeringActor: agent.id,
    });
  });
});

describe("a run started without a grant", () => {
  it("of a user's own push reserves from the account alone", async () => {
    const t = today();
    const f = await pushRepo();
    const runId = await pushBranch(f, "own", await gitTokenOf(f.owner.token), t);
    expect(await reservationOf(runId)).toMatchObject({
      state: "reserved",
      account_id: f.owner.principalId,
      agent_id: null,
    });
  });

  // An agent's own token has no role in a user's repository (it can be no collaborator), so
  // its run is started directly: one whose actor is the agent itself.
  it("of an agent acting as itself reserves the agent's share too", async () => {
    const t = today();
    const f = await pushRepo();
    const agent = await agentFor(f.owner, ["contents:write"]);
    const spec = specFor({ ...f, sha: f.main }, workflowFile("push"), { actor: agent.id });
    await at(spec.runId, t);
    expect((await startRun(env, spec, { owner: f.owner.principalId })).ok).toBe(true);
    await at(spec.runId, t + MIN);
    await drain(spec.runId);
    expect(await reservationOf(spec.runId)).toMatchObject({
      state: "reserved",
      account_id: f.owner.principalId,
      agent_id: agent.id,
    });
  });
});

describe("a re-run", () => {
  it("is counted against whoever re-ran it: the agent under its grant, or the user alone", async () => {
    const t = today();
    const f = await pushRepo();
    const agent = await agentFor(f.owner, ["contents:write", "actions:write"]);
    const runId = await pushBranch(f, "agent", await gitTokenOf(agent.delegated), t);
    const rerun = async (token: string, attempt: number) => {
      expect(
        (await api("POST", `${f.path}/actions/runs/${runId}/cancel`, f.owner.token)).status,
      ).toBe(202);
      await drain(runId);
      const answer = await json<{ run_attempt: number }>(
        api("POST", `${f.path}/actions/runs/${runId}/rerun`, token, {}),
      );
      expect(answer.body).toMatchObject({ run_attempt: attempt });
      await drain(runId);
      return reservationOf(runId, attempt);
    };
    expect(await rerun(f.owner.token, 2)).toMatchObject({
      account_id: f.owner.principalId,
      agent_id: null,
    });
    expect(await rerun(agent.delegated, 3)).toMatchObject({
      account_id: f.owner.principalId,
      agent_id: agent.id,
    });
  });
});

describe("the spec's triggering actor", () => {
  it("is no part of the run's identity: a create retried with or without it answers the same run", async () => {
    const f = await pushRepo();
    const agent = await agentFor(f.owner, ["contents:write"]);
    const spec = specFor({ ...f, sha: f.main }, workflowFile("push"));
    const withAgent = { ...spec, triggeringActor: agent.id };
    // Reserved by a trigger that did not send it (code from before), created by one that does.
    expect(await runStub(spec.runId).reserve(spec)).toEqual({ ok: true });
    expect(await runStub(spec.runId).create(withAgent, f.owner.principalId)).toMatchObject({
      ok: true,
      created: true,
    });
    expect(await runStub(spec.runId).create(spec, f.owner.principalId)).toMatchObject({
      ok: true,
      created: false,
    });
    expect(await viewOf(spec.runId)).toMatchObject({
      actor: f.owner.principalId,
      triggeringActor: agent.id,
    });
  });

  it("must be a principal id", () => {
    const spec = specFor(
      { owner: { principalId: "usr_1" }, repo: { id: "rep_1" }, sha: "a".repeat(40) } as never,
      workflowFile("push"),
    );
    expect(() => validateRunSpec({ ...spec, triggeringActor: "someone" })).toThrow(
      /triggeringActor/,
    );
  });
});
