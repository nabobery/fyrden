// Forge actions at dispatch: a job's short-form actions resolve when its task
// is first assigned, the resolution is stored with the task and every later
// offer of it reads that, a forge action is written as a URL on the runner's
// own origin and read with the job token's action grant, an action that cannot
// be delivered fails the job rather than going to github.com, and a job whose
// action only its own repository may read waits for a runner limited to it.
import { env, exports } from "cloudflare:workers";
import { type TaskActions, unavailableActionError } from "@fyrden/domain/ci";
import { uniqueId } from "@fyrden/testing";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MAX_ACTION_BINDINGS_PER_REPO } from "../src/ci/action-bindings.js";
import { CI_FORGE_FETCH, CI_JOB_FIXED, ciJobPrice, ciVariableOverrides } from "../src/ci/budget.js";
import { RUN_JOB } from "../src/do/run/engine.js";
import { dispatchHooks } from "../src/runner/dispatch.js";
import {
  CLAIM_LEASE_MS,
  claimPending,
  refuseForRunnerScope,
  releaseClaim,
} from "../src/runner/registry.js";
import { api } from "./helpers/api.js";
import { rowCountingD1 } from "./helpers/d1.js";
import { basic, ORIGIN } from "./helpers/git-http.js";
import { encodeFetchTaskRequest } from "./helpers/runner-proto.js";
import {
  allow,
  fetchTask,
  jobTokenOf,
  newOrg,
  type OrgFixture,
  orgRepo,
  type RegisteredRunner,
  registerRunner,
  runnerCall,
  selectRepos,
  siblingRepo,
  tasksOfRun,
  tasksVersionOf,
} from "./helpers/runners.js";
import { at, drain, inRun, jobNamed, now, started } from "./helpers/runs.js";

const MIN = 60_000;

afterEach(() => {
  delete dispatchHooks.afterClaim;
  delete dispatchHooks.beforeDedicatedMark;
  delete ciVariableOverrides.FYRDEN_CI_FORGE_ACTIONS;
  delete ciVariableOverrides.FYRDEN_CI_FORGE_ACTIONS_DELIVERY;
});

function usesWorkflow(uses: readonly string[], extra: readonly string[] = []): string {
  return [
    "name: ci",
    "on: push",
    "jobs:",
    "  a:",
    "    runs-on: ubuntu-latest",
    ...extra.map((l) => `    ${l}`),
    "    steps:",
    ...uses.map((u) => `      - uses: ${u}`),
  ].join("\n");
}

const share = async (f: OrgFixture, name: string, level: "none" | "organization") =>
  expect(
    (
      await api("PUT", `/repos/${f.org.login}/${name}/actions/permissions/access`, f.owner.token, {
        access_level: level,
      })
    ).status,
  ).toBe(204);

const payloadText = (task: { workflowPayload?: Uint8Array }) =>
  new TextDecoder().decode(task.workflowPayload);

const gitRead = async (path: string, token: string) =>
  (
    await exports.default.fetch(`${ORIGIN}/${path}/info/refs?service=git-upload-pack`, {
      headers: { Authorization: basic(token), "Git-Protocol": "version=2" },
    })
  ).status;

const bindingsOf = async (consumer: string) =>
  (
    await env.DIRECTORY.prepare(
      "SELECT owner, name, repo_id FROM ci_action_bindings WHERE consumer_repo_id = ? ORDER BY owner, name",
    )
      .bind(consumer)
      .all<{ owner: string; name: string; repo_id: string | null }>()
  ).results;

/** Moves the clock, and the run's, past the job's hold as its run set it. */
async function pastHold(runId: string): Promise<void> {
  const row = await env.DIRECTORY.prepare(
    "SELECT max(dedicated_until) AS until FROM ci_pending_jobs WHERE run_id = ?",
  )
    .bind(runId)
    .first<{ until: number | null }>();
  if (row?.until == null) throw new Error("the job is not held");
  vi.setSystemTime(Math.max(Date.now(), row.until) + 1);
  await at(runId, Math.max(now(runId), Date.now()));
}

const dedicatedOf = async (runId: string) =>
  (
    await env.DIRECTORY.prepare(
      "SELECT dedicated_until IS NOT NULL AS dedicated_runner FROM ci_pending_jobs WHERE run_id = ?",
    )
      .bind(runId)
      .all<{ dedicated_runner: number }>()
  ).results.map((r) => r.dedicated_runner);

async function d1Rows(fn: () => Promise<unknown>) {
  const bindings = env as unknown as { DIRECTORY: D1Database };
  const original = bindings.DIRECTORY;
  const rows = { read: 0, written: 0, statements: [] as string[] };
  bindings.DIRECTORY = rowCountingD1(original, rows);
  try {
    await fn();
  } finally {
    bindings.DIRECTORY = original;
  }
  return rows;
}

async function primed(f: OrgFixture): Promise<number> {
  await started(f, usesWorkflow(["actions/checkout@v4"]));
  const version = await tasksVersionOf(f.org.id);
  expect(version).toBeGreaterThan(0);
  return version;
}

describe("a job with a forge action", () => {
  it("is written as a URL on the runner's origin, read with the grant, and fixed for every offer", async () => {
    const f = await orgRepo();
    const tools = await siblingRepo(f);
    await share(f, tools.repo.name, "organization");
    const runner = await registerRunner(f.org.login, f.owner);
    const version = await primed(f);
    expect((await fetchTask(runner, 0)).task).toBeDefined();
    const runId = await started(
      f,
      usesWorkflow([`${f.org.login}/${tools.repo.name}/sub@v1`, "actions/checkout@v4"]),
    );
    const first = (await fetchTask(runner, version)).task;
    if (!first) throw new Error("no task");
    const text = payloadText(first);
    expect(text).toContain(`"${ORIGIN}/${f.org.login}/${tools.repo.name}/sub@v1"`);
    expect(text).toContain('"actions/checkout@v4"');
    expect(await bindingsOf(f.repo.id)).toEqual([
      {
        owner: f.org.login.toLowerCase(),
        name: tools.repo.name.toLowerCase(),
        repo_id: tools.repo.id,
      },
    ]);
    const token = jobTokenOf(first);
    expect(await gitRead(`${f.org.login}/${tools.repo.name}`, token)).toBe(200);

    // Unshared now: resolving again would fail the job. The answer is lost and offered again:
    // what the first offer stored is what the runner gets, payload and grant both.
    await share(f, tools.repo.name, "none");
    await at(runId, now(runId) + 31 * MIN);
    const again = (await fetchTask(runner, version)).task;
    expect(again?.id).toBe(first.id);
    expect(again?.workflowPayload).toEqual(first.workflowPayload);
    expect(
      await gitRead(`${f.org.login}/${tools.repo.name}`, jobTokenOf(again as typeof first)),
    ).toBe(200);
  });

  it("with `permissions: {}` gets a token that reads the action and nothing else", async () => {
    const f = await orgRepo();
    const tools = await siblingRepo(f);
    await share(f, tools.repo.name, "organization");
    const runner = await registerRunner(f.org.login, f.owner);
    await started(f, usesWorkflow([`${f.org.login}/${tools.repo.name}@v1`], ["permissions: {}"]));
    const task = (await fetchTask(runner, 0)).task;
    if (!task) throw new Error("no task");
    const token = jobTokenOf(task);
    expect(await gitRead(`${f.org.login}/${tools.repo.name}`, token)).toBe(200);
    expect(await gitRead(`${f.org.login}/${f.repo.name}`, token)).toBe(404);
    expect((await api("GET", `/repos/${f.org.login}/${f.repo.name}`, token)).status).toBe(401);
  });

  it("bound to a repository that is gone fails on its first offer, with forge actions off too", async () => {
    ciVariableOverrides.FYRDEN_CI_FORGE_ACTIONS = "off";
    const f = await orgRepo();
    await env.DIRECTORY.prepare(
      "INSERT INTO ci_action_bindings (consumer_repo_id, owner, name, repo_id, bound_at) VALUES (?, ?, 'gone', 'repo_gone', 0)",
    )
      .bind(f.repo.id, f.org.login)
      .run();
    const runner = await registerRunner(f.org.login, f.owner);
    const runId = await started(f, usesWorkflow([`${f.org.login}/gone@v1`]));
    expect((await fetchTask(runner, 0)).task).toBeUndefined();
    const job = await jobNamed(runId, "a");
    expect(job).toMatchObject({ status: "completed", conclusion: "failure" });
    expect(job.error).toBe(unavailableActionError(`${f.org.login}/gone`, "binding_changed"));
  });

  it("unbound because its repository is being moved fails with a reason to run it later", async () => {
    const f = await orgRepo();
    const tools = await siblingRepo(f);
    await share(f, tools.repo.name, "organization");
    await env.DIRECTORY.prepare(
      `INSERT INTO repo_transfers (repo_id, transfer_id, from_owner, from_name, to_owner,
         to_name, step, created_at, updated_at)
       SELECT id, ?2, owner_id, name, ?3, name, 'freeze', 0, 0 FROM repos WHERE id = ?1`,
    )
      .bind(tools.repo.id, uniqueId("xfer"), uniqueId("org"))
      .run();
    const runner = await registerRunner(f.org.login, f.owner);
    const runId = await started(f, usesWorkflow([`${f.org.login}/${tools.repo.name}@v1`]));
    expect((await fetchTask(runner, 0)).task).toBeUndefined();
    expect((await jobNamed(runId, "a")).error).toBe(
      unavailableActionError(
        `${f.org.login}/${tools.repo.name}`.toLowerCase(),
        "repository_changing",
      ),
    );
    expect(await bindingsOf(f.repo.id)).toEqual([]);
  });

  it("unbound because the binding limit is reached fails with a reason to clear bindings", async () => {
    const f = await orgRepo();
    const tools = await siblingRepo(f);
    await share(f, tools.repo.name, "organization");
    await env.DIRECTORY.prepare(
      `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?2)
       INSERT INTO ci_action_bindings (consumer_repo_id, owner, name, repo_id, bound_at)
       SELECT ?1, 'someone', 'filler-' || i, NULL, 0 FROM n`,
    )
      .bind(f.repo.id, MAX_ACTION_BINDINGS_PER_REPO)
      .run();
    const runner = await registerRunner(f.org.login, f.owner);
    const runId = await started(f, usesWorkflow([`${f.org.login}/${tools.repo.name}@v1`]));
    expect((await fetchTask(runner, 0)).task).toBeUndefined();
    expect((await jobNamed(runId, "a")).error).toBe(
      unavailableActionError(`${f.org.login}/${tools.repo.name}`.toLowerCase(), "not_bound"),
    );
  });

  it("fails while delivery is stopped, its binding kept", async () => {
    const f = await orgRepo();
    const tools = await siblingRepo(f);
    await share(f, tools.repo.name, "organization");
    const runner = await registerRunner(f.org.login, f.owner);
    ciVariableOverrides.FYRDEN_CI_FORGE_ACTIONS_DELIVERY = "off";
    const runId = await started(f, usesWorkflow([`${f.org.login}/${tools.repo.name}@v1`]));
    expect((await fetchTask(runner, 0)).task).toBeUndefined();
    expect((await jobNamed(runId, "a")).error).toBe(
      unavailableActionError(`${f.org.login}/${tools.repo.name.toLowerCase()}`, "paused"),
    );
    expect(await bindingsOf(f.repo.id)).toHaveLength(1);
  });

  for (const own of [false, true])
    it(`stopped after its answer was lost is not offered again${own ? " (its own repository)" : ""}`, async () => {
      const f = await orgRepo();
      const tools = own ? f : await siblingRepo(f);
      if (!own) await share(f, tools.repo.name, "organization");
      const runner = await registerRunner(f.org.login, f.owner);
      if (own) await selectRepos(runner, [f.repo.id]);
      const version = await primed(f);
      expect((await fetchTask(runner, 0)).task).toBeDefined();
      const runId = await started(f, usesWorkflow([`${f.org.login}/${tools.repo.name}@v1`]));
      const lost = (await fetchTask(runner, version)).task;
      expect(payloadText(lost ?? {})).toContain(`"${ORIGIN}/${f.org.login}/${tools.repo.name}@v1"`);
      ciVariableOverrides.FYRDEN_CI_FORGE_ACTIONS_DELIVERY = "off";
      await at(runId, now(runId) + 31 * MIN);
      const again = await fetchTask(runner, version);
      expect(again.task).toBeUndefined();
      const { jobId, status } = await jobNamed(runId, "a");
      expect(status).toBe("in_progress");
      expect(await inRun(runId, (r) => r.engine.instance(jobId)?.actions)).toContain(tools.repo.id);
    });

  it("of a run made before its repository moved to another account resolves nothing locally", async () => {
    const f = await orgRepo();
    const tools = await siblingRepo(f);
    await share(f, tools.repo.name, "organization");
    await env.DIRECTORY.prepare(
      "INSERT INTO ci_action_bindings (consumer_repo_id, owner, name, repo_id, bound_at) VALUES (?, ?, ?, ?, 0)",
    )
      .bind(f.repo.id, f.org.login, tools.repo.name, tools.repo.id)
      .run();
    const to = await newOrg(f.owner);
    const before = await registerRunner(f.org.login, f.owner);
    const runId = await started(
      f,
      usesWorkflow([`${f.org.login}/${tools.repo.name}@v1`, `${to.login}/extra@v1`]),
    );
    expect(
      (
        await api("POST", `/repos/${f.org.login}/${f.repo.name}/transfer`, f.owner.token, {
          new_owner: to.login,
        })
      ).status,
    ).toBe(200);
    expect((await fetchTask(before, 0)).task).toBeUndefined();
    await drain(runId);
    const runner = await registerRunner(to.login, f.owner);
    const answer = await fetchTask(runner, 0);
    expect(answer.task).toBeUndefined();
    expect((await jobNamed(runId, "a")).error).toBe(
      unavailableActionError(`${f.org.login}/${tools.repo.name}`.toLowerCase(), "owner_changed"),
    );
    expect(await bindingsOf(f.repo.id)).toHaveLength(1);
  });

  it("of a fork's run is not bound and gets no grant", async () => {
    const f = await orgRepo();
    const tools = await siblingRepo(f);
    await share(f, tools.repo.name, "organization");
    const runner = await registerRunner(f.org.login, f.owner, { ephemeral: true });
    await allow(runner, { forks: true });
    const uses = `${f.org.login}/${tools.repo.name}@v1`;
    await started(f, usesWorkflow([uses]), { fork: true, trust: "untrusted" });
    const task = (await fetchTask(runner, 0)).task;
    if (!task) throw new Error("no task");
    expect(payloadText(task)).toContain(`"${uses}"`);
    expect(await bindingsOf(f.repo.id)).toEqual([]);
    expect(await gitRead(`${f.org.login}/${tools.repo.name}`, jobTokenOf(task))).toBe(404);
  });
});

describe("a job whose forge action only its own repository may read", () => {
  async function ownAction() {
    const f = await orgRepo();
    const other = await siblingRepo(f);
    const wide = await registerRunner(f.org.login, f.owner);
    await selectRepos(wide, [f.repo.id, other.repo.id]);
    const runId = await started(f, usesWorkflow([`${f.org.login}/${f.repo.name}/act@v1`]));
    const behind = await started(other, usesWorkflow(["actions/checkout@v4"]));
    return { f, other, wide, runId, behind };
  }

  it("refused late on a re-offer after its job moved to another account holds it under neither", async () => {
    const f = await orgRepo();
    const runner = await registerRunner(f.org.login, f.owner);
    await selectRepos(runner, [f.repo.id, (await siblingRepo(f)).repo.id]);
    const runId = await started(f, usesWorkflow([`${f.org.login}/${f.repo.name}/act@v1`]));
    const version = (await tasksVersionOf(f.org.id)) + 1;
    dispatchHooks.afterClaim = () => {
      throw new Error("the Worker died");
    };
    await runnerCall("FetchTask", encodeFetchTaskRequest({ tasksVersion: version }), {
      credentials: runner,
    });
    delete dispatchHooks.afterClaim;
    const to = await newOrg(f.owner);
    dispatchHooks.beforeDedicatedMark = async () => {
      await env.DIRECTORY.batch([
        env.DIRECTORY.prepare("UPDATE ci_pending_jobs SET account_id = ? WHERE run_id = ?").bind(
          to.id,
          runId,
        ),
        env.DIRECTORY.prepare(
          "INSERT INTO ci_dispatch (account_id, tasks_version) VALUES (?, 1)",
        ).bind(to.id),
        env.DIRECTORY.prepare("UPDATE repos SET owner_id = ? WHERE id = ?").bind(to.id, f.repo.id),
      ]);
    };
    expect((await fetchTask(runner, version)).task).toBeUndefined();
    expect(await dedicatedOf(runId)).toEqual([0]);
    const holds = await env.DIRECTORY.prepare(
      "SELECT hold_until FROM ci_dispatch WHERE account_id IN (?, ?)",
    )
      .bind(f.org.id, to.id)
      .all<{ hold_until: number | null }>();
    expect(holds.results.map((r) => r.hold_until)).toEqual([null, null]);
  });

  it("refused twice for the same offer is held once: the second refusal restores nothing", async () => {
    const f = await orgRepo();
    const runner = await registerRunner(f.org.login, f.owner);
    await selectRepos(runner, [f.repo.id, (await siblingRepo(f)).repo.id]);
    const runId = await started(f, usesWorkflow([`${f.org.login}/${f.repo.name}/act@v1`]));
    const version = (await tasksVersionOf(f.org.id)) + 1;
    dispatchHooks.afterClaim = () => {
      throw new Error("the Worker died");
    };
    await runnerCall("FetchTask", encodeFetchTaskRequest({ tasksVersion: version }), {
      credentials: runner,
    });
    delete dispatchHooks.afterClaim;
    const [offer] = await tasksOfRun(runId);
    if (!offer) throw new Error("no offer");
    const refusal = {
      taskId: offer.id,
      runId,
      jobId: offer.job_id,
      accountId: f.org.id,
      now: Date.now(),
      heldUntil: Date.now() + 60_000,
    };
    await refuseForRunnerScope(env.DIRECTORY, refusal);
    expect(await dedicatedOf(runId)).toEqual([1]);
    await env.DIRECTORY.batch([
      env.DIRECTORY.prepare(
        "UPDATE ci_pending_jobs SET dedicated_until = NULL WHERE run_id = ?",
      ).bind(runId),
      env.DIRECTORY.prepare("UPDATE ci_dispatch SET hold_until = NULL WHERE account_id = ?").bind(
        f.org.id,
      ),
    ]);
    await refuseForRunnerScope(env.DIRECTORY, { ...refusal, heldUntil: refusal.heldUntil + 1 });
    expect(await dedicatedOf(runId)).toEqual([0]);
    const dispatch = await env.DIRECTORY.prepare(
      "SELECT hold_until FROM ci_dispatch WHERE account_id = ?",
    )
      .bind(f.org.id)
      .first<{ hold_until: number | null }>();
    expect(dispatch?.hold_until).toBeNull();
  });

  it("refused late on a re-offer leaves alone a claim another runner made since", async () => {
    const f = await orgRepo();
    const runner = await registerRunner(f.org.login, f.owner);
    await selectRepos(runner, [f.repo.id, (await siblingRepo(f)).repo.id]);
    const other = await registerRunner(f.org.login, f.owner);
    const runId = await started(f, usesWorkflow([`${f.org.login}/${f.repo.name}/act@v1`]));
    const version = (await tasksVersionOf(f.org.id)) + 1;
    dispatchHooks.afterClaim = () => {
      throw new Error("the Worker died");
    };
    await runnerCall("FetchTask", encodeFetchTaskRequest({ tasksVersion: version }), {
      credentials: runner,
    });
    delete dispatchHooks.afterClaim;
    const newer = { nonce: uniqueId("nonce"), until: Date.now() + 10 * CLAIM_LEASE_MS };
    dispatchHooks.beforeDedicatedMark = async () => {
      await env.DIRECTORY.prepare(
        "UPDATE ci_pending_jobs SET claimed_by = ?, claim_nonce = ?, claim_until = ? WHERE run_id = ?",
      )
        .bind(other.id, newer.nonce, newer.until, runId)
        .run();
    };
    expect((await fetchTask(runner, version)).task).toBeUndefined();
    const row = await env.DIRECTORY.prepare(
      "SELECT claimed_by, claim_nonce, claim_until FROM ci_pending_jobs WHERE run_id = ?",
    )
      .bind(runId)
      .first();
    expect(row).toEqual({
      claimed_by: other.id,
      claim_nonce: newer.nonce,
      claim_until: newer.until,
    });
  });

  it("refused on a re-offer leaves the offer alone once another poll recorded it", async () => {
    const f = await orgRepo();
    const runner = await registerRunner(f.org.login, f.owner);
    await selectRepos(runner, [f.repo.id, (await siblingRepo(f)).repo.id]);
    const runId = await started(f, usesWorkflow([`${f.org.login}/${f.repo.name}/act@v1`]));
    const version = (await tasksVersionOf(f.org.id)) + 1;
    dispatchHooks.afterClaim = () => {
      throw new Error("the Worker died");
    };
    expect(
      (
        await runnerCall("FetchTask", encodeFetchTaskRequest({ tasksVersion: version }), {
          credentials: runner,
        })
      ).status,
    ).toBe(500);
    delete dispatchHooks.afterClaim;
    const [offer] = await tasksOfRun(runId);
    dispatchHooks.beforeDedicatedMark = async () => {
      await env.DIRECTORY.prepare("UPDATE ci_tasks SET task = 1 WHERE id = ?")
        .bind(offer?.id)
        .run();
    };
    expect((await fetchTask(runner, version)).task).toBeUndefined();
    expect(await tasksOfRun(runId)).toMatchObject([
      { id: offer?.id, task: 1, superseded_at: null },
    ]);
    expect(await dedicatedOf(runId)).toEqual([0]);
  });

  it("is held until the same deadline in its run and in the directory", async () => {
    const { wide, runId } = await ownAction();
    await fetchTask(wide, 0);
    const { jobId } = await jobNamed(runId, "a");
    const inRunDeadline = await inRun(runId, (r) => r.engine.instance(jobId)?.dedicated_until);
    const row = await env.DIRECTORY.prepare(
      "SELECT dedicated_until FROM ci_pending_jobs WHERE run_id = ?",
    )
      .bind(runId)
      .first<{ dedicated_until: number }>();
    expect(inRunDeadline).toBeTypeOf("number");
    expect(row?.dedicated_until).toBe(inRunDeadline);
  });

  it("is left to a runner limited to that repository, and others take the jobs behind it", async () => {
    const { f, wide, runId, behind } = await ownAction();
    const taken = (await fetchTask(wide, 0)).task;
    expect(taken?.id).toBe((await tasksOfRun(behind))[0]?.id);
    expect(await dedicatedOf(runId)).toEqual([1]);
    expect((await jobNamed(runId, "a")).waitingFor).toBe("dedicated_runner");

    const broad = await registerRunner(f.org.login, f.owner);
    expect((await fetchTask(broad, 0)).task).toBeUndefined();
    expect((await fetchTask(wide, 0)).task).toBeUndefined();
    expect(await dedicatedOf(runId)).toEqual([1]);
    expect(await tasksOfRun(runId)).toHaveLength(1);

    const dedicated = await registerRunner(f.org.login, f.owner);
    await selectRepos(dedicated, [f.repo.id]);
    const task = (await fetchTask(dedicated, 0)).task;
    if (!task) throw new Error("no task");
    expect(payloadText(task)).toContain(`"${ORIGIN}/${f.org.login}/${f.repo.name}/act@v1"`);
    expect(await gitRead(`${f.org.login}/${f.repo.name}`, jobTokenOf(task))).toBe(200);
    expect((await jobNamed(runId, "a")).waitingFor).toBeNull();
  });

  it("stays marked when a claim of it is released to be retried later", async () => {
    const { f, wide, runId } = await ownAction();
    await fetchTask(wide, 0);
    const dedicated = await registerRunner(f.org.login, f.owner);
    await selectRepos(dedicated, [f.repo.id]);
    const claimed = await claimPending(env.DIRECTORY, {
      accountId: f.org.id,
      runnerId: dedicated.id,
      labels: ["ubuntu-latest"],
      ephemeral: false,
      version: 0,
      now: Date.now(),
    });
    expect(claimed?.runId).toBe(runId);
    await releaseClaim(env.DIRECTORY, {
      ...(claimed as NonNullable<typeof claimed>),
      now: Date.now(),
      accountId: f.org.id,
      notBefore: Date.now() + 1,
    });
    expect(await dedicatedOf(runId)).toEqual([1]);
  });

  it("is marked again when the run publishes it again, while the repository is unshared", async () => {
    const { wide, runId } = await ownAction();
    await fetchTask(wide, 0);
    const republish = async () => {
      await env.DIRECTORY.prepare("DELETE FROM ci_pending_jobs WHERE run_id = ?").bind(runId).run();
      await inRun(runId, (r) => r.jobs.ensure("ci_dispatch", RUN_JOB.dispatch));
      await drain(runId);
      return dedicatedOf(runId);
    };
    expect(await republish()).toEqual([1]);
  });

  it("is not marked when the repository is shared between its refusal and its mark", async () => {
    const { f, wide, runId } = await ownAction();
    dispatchHooks.beforeDedicatedMark = async () => {
      delete dispatchHooks.beforeDedicatedMark;
      await share(f, f.repo.name, "organization");
    };
    const task = (await fetchTask(wide, 0)).task;
    expect(await dedicatedOf(runId)).toEqual([0]);
    expect(task?.id).toBe((await tasksOfRun(runId)).at(-1)?.id);
    expect(payloadText(task ?? {})).toContain(`"${ORIGIN}/${f.org.login}/${f.repo.name}/act@v1"`);
  });

  it("is free for any runner once the repository is renamed, and fails there", async () => {
    const { f, wide, runId } = await ownAction();
    await fetchTask(wide, 0);
    const before = await tasksVersionOf(f.org.id);
    expect(
      (
        await api("PATCH", `/repos/${f.org.login}/${f.repo.name}`, f.owner.token, {
          name: uniqueId("moved"),
        })
      ).status,
    ).toBe(200);
    expect(await dedicatedOf(runId)).toEqual([0]);
    expect(await tasksVersionOf(f.org.id)).toBeGreaterThan(before);
    const broad = await registerRunner(f.org.login, f.owner);
    expect((await fetchTask(broad, 0)).task).toBeUndefined();
    expect((await jobNamed(runId, "a")).error).toBe(
      unavailableActionError(`${f.org.login}/${f.repo.name}`.toLowerCase(), "binding_changed"),
    );
  });

  it("once its hold lapses, is unmarked by any runner's poll, which all search again", async () => {
    const f = await orgRepo();
    const wide = await registerRunner(f.org.login, f.owner);
    await selectRepos(wide, [f.repo.id, (await siblingRepo(f)).repo.id]);
    const runId = await started(f, usesWorkflow([`${f.org.login}/${f.repo.name}/act@v1`]));
    const idle = await registerRunner(f.org.login, f.owner, { labels: ["other"] });
    await fetchTask(wide, 0);
    const before = await tasksVersionOf(f.org.id);
    expect(await fetchTask(idle, before)).toEqual({ tasksVersion: before });
    expect(await dedicatedOf(runId)).toEqual([1]);
    await pastHold(runId);
    expect((await fetchTask(idle, before)).task).toBeUndefined();
    expect(await dedicatedOf(runId)).toEqual([0]);
    expect(await tasksVersionOf(f.org.id)).toBeGreaterThan(before);
  });

  it("while held with no runner that may take it, writes what idle polling writes, defers its renewal, and re-reserves and claims once after", async () => {
    const f = await orgRepo();
    const wide = await registerRunner(f.org.login, f.owner);
    await selectRepos(wide, [f.repo.id, (await siblingRepo(f)).repo.id]);
    const runId = await started(f, usesWorkflow([`${f.org.login}/${f.repo.name}/act@v1`]));
    await fetchTask(wide, 0);
    expect(await dedicatedOf(runId)).toEqual([1]);
    const { jobId } = await jobNamed(runId, "a");
    const quiet = await orgRepo();
    const idle = await registerRunner(quiet.org.login, quiet.owner);
    await fetchTask(idle, 0);
    const stalePolls = (runner: RegisteredRunner) =>
      d1Rows(async () => {
        for (let i = 0; i < 5; i++) expect((await fetchTask(runner, 0)).task).toBeUndefined();
      });
    const held = await stalePolls(wide);
    const unheld = await stalePolls(idle);
    expect(held.statements.filter((q) => q.includes("SET claimed_by = ?1"))).toHaveLength(5);
    expect(held.written).toBe(unheld.written);

    const reservation = () =>
      inRun(runId, (r) =>
        r.engine.rows<{ state: string; retry_at: number | null }>(
          "SELECT state, retry_at FROM ci_reservations WHERE job_id = ?",
          jobId,
        ),
      );
    await at(runId, now(runId) + 31 * MIN);
    await inRun(runId, (r) => r.waitForDedicatedRunner(jobId));
    const heldUntil = await inRun(runId, (r) => r.engine.instance(jobId)?.dedicated_until);
    const renewal = await d1Rows(() => drain(runId));
    expect(await reservation()).toEqual([{ state: "wanted", retry_at: heldUntil }]);
    expect(renewal.written).toBeLessThanOrEqual(2);
    expect((await d1Rows(() => drain(runId))).written).toBe(0);

    vi.setSystemTime((heldUntil as number) + 1);
    await at(runId, (heldUntil as number) + 1);
    const reserved = await d1Rows(() => drain(runId));
    expect(await reservation()).toEqual([{ state: "reserved", retry_at: null }]);
    const claimed = await d1Rows(() => fetchTask(wide, 0));
    expect(await dedicatedOf(runId)).toEqual([1]);
    expect(reserved.written).toBeGreaterThan(0);
    expect(claimed.written).toBeGreaterThan(0);
    expect(reserved.written + claimed.written).toBeLessThanOrEqual(24);
  });

  it("once its hold lapses, is claimed again and marked again while it still needs one", async () => {
    const { f, wide, runId } = await ownAction();
    await fetchTask(wide, 0);
    const offers = (await tasksOfRun(runId)).length;
    const broad = await registerRunner(f.org.login, f.owner);
    await pastHold(runId);
    expect((await fetchTask(broad, 0)).task).toBeUndefined();
    expect(await tasksOfRun(runId)).toHaveLength(offers + 1);
    expect(await dedicatedOf(runId)).toEqual([1]);
  });

  it("once its hold lapses, fails on any runner when another of its actions became unavailable", async () => {
    const f = await orgRepo();
    const tools = await siblingRepo(f);
    await share(f, tools.repo.name, "organization");
    const wide = await registerRunner(f.org.login, f.owner);
    await selectRepos(wide, [f.repo.id, tools.repo.id]);
    const runId = await started(
      f,
      usesWorkflow([
        `${f.org.login}/${f.repo.name}/act@v1`,
        `${f.org.login}/${tools.repo.name}@v1`,
      ]),
    );
    expect((await fetchTask(wide, 0)).task).toBeUndefined();
    expect(await dedicatedOf(runId)).toEqual([1]);
    await share(f, tools.repo.name, "none");
    const broad = await registerRunner(f.org.login, f.owner);
    await pastHold(runId);
    expect((await fetchTask(broad, 0)).task).toBeUndefined();
    expect((await jobNamed(runId, "a")).error).toBe(
      unavailableActionError(`${f.org.login}/${tools.repo.name}`.toLowerCase(), "binding_changed"),
    );
  });

  it("is free for any runner within one hold of delivery stopping, and fails there", async () => {
    const { f, wide, runId } = await ownAction();
    await fetchTask(wide, 0);
    expect(await dedicatedOf(runId)).toEqual([1]);
    ciVariableOverrides.FYRDEN_CI_FORGE_ACTIONS_DELIVERY = "off";
    const broad = await registerRunner(f.org.login, f.owner);
    await pastHold(runId);
    expect((await fetchTask(broad, 0)).task).toBeUndefined();
    expect((await jobNamed(runId, "a")).error).toBe(
      unavailableActionError(`${f.org.login}/${f.repo.name}`.toLowerCase(), "paused"),
    );
  });

  it("with another action that cannot be delivered fails on any runner instead of waiting", async () => {
    const f = await orgRepo();
    const wide = await registerRunner(f.org.login, f.owner);
    await selectRepos(wide, [f.repo.id, (await siblingRepo(f)).repo.id]);
    await env.DIRECTORY.prepare(
      "INSERT INTO ci_action_bindings (consumer_repo_id, owner, name, repo_id, bound_at) VALUES (?, ?, 'gone', 'repo_gone', 0)",
    )
      .bind(f.repo.id, f.org.login)
      .run();
    const runId = await started(
      f,
      usesWorkflow([`${f.org.login}/${f.repo.name}/act@v1`, `${f.org.login}/gone@v1`]),
    );
    expect((await fetchTask(wide, 0)).task).toBeUndefined();
    expect((await jobNamed(runId, "a")).error).toBe(
      unavailableActionError(`${f.org.login}/gone`.toLowerCase(), "binding_changed"),
    );
  });

  it("is not reserved again after its window lapses while no dedicated runner has its labels", async () => {
    const { f, wide, runId } = await ownAction();
    await fetchTask(wide, 0);
    const unfit = await registerRunner(f.org.login, f.owner, { labels: ["other"] });
    await selectRepos(unfit, [f.repo.id]);
    const { jobId } = await jobNamed(runId, "a");
    const reservation = () =>
      inRun(runId, (r) =>
        r.engine.rows<{ state: string; seq: number; retry_at: number | null }>(
          "SELECT state, seq, retry_at FROM ci_reservations WHERE job_id = ?",
          jobId,
        ),
      );
    await at(runId, now(runId) + 31 * MIN);
    await inRun(runId, (r) => r.waitForDedicatedRunner(jobId));
    const heldUntil = await inRun(runId, (r) => r.engine.instance(jobId)?.dedicated_until);
    await drain(runId);
    const [lapsed] = await reservation();
    expect(lapsed).toMatchObject({ state: "wanted", retry_at: heldUntil });
    await drain(runId);
    expect(await reservation()).toEqual([lapsed]);
    expect(await dedicatedOf(runId)).toEqual([]);
  });

  it("is reserved again, unheld, when the repository was shared during its hold", async () => {
    const { f, wide, runId } = await ownAction();
    await fetchTask(wide, 0);
    const { jobId } = await jobNamed(runId, "a");
    await at(runId, now(runId) + 31 * MIN);
    await inRun(runId, (r) => r.waitForDedicatedRunner(jobId));
    await share(f, f.repo.name, "organization");
    await drain(runId);
    expect(
      await inRun(
        runId,
        (r) =>
          r.engine.rows<{ state: string }>(
            "SELECT state FROM ci_reservations WHERE job_id = ?",
            jobId,
          )[0]?.state,
      ),
    ).toBe("reserved");
    expect(await dedicatedOf(runId)).toEqual([0]);
    const broad = await registerRunner(f.org.login, f.owner);
    expect((await fetchTask(broad, 0)).task).toBeDefined();
  });

  it("is not claimed by a broad runner when a dedicated runner's lease lapses during its hold", async () => {
    const { f, wide, runId } = await ownAction();
    await fetchTask(wide, 0);
    const dedicated = await registerRunner(f.org.login, f.owner);
    await selectRepos(dedicated, [f.repo.id]);
    const claimed = await claimPending(env.DIRECTORY, {
      accountId: f.org.id,
      runnerId: dedicated.id,
      labels: ["ubuntu-latest"],
      ephemeral: false,
      version: 0,
      now: Date.now(),
    });
    expect(claimed?.runId).toBe(runId);
    vi.setSystemTime(Date.now() + CLAIM_LEASE_MS + 1);
    const offers = (await tasksOfRun(runId)).length;
    const broad = await registerRunner(f.org.login, f.owner);
    expect((await fetchTask(broad, 0)).task).toBeUndefined();
    expect(await tasksOfRun(runId)).toHaveLength(offers);
    expect(await dedicatedOf(runId)).toEqual([1]);
  });

  it("honours a secrets retry delay for a dedicated runner too", async () => {
    const { f, wide, runId } = await ownAction();
    await fetchTask(wide, 0);
    const dedicated = await registerRunner(f.org.login, f.owner);
    await selectRepos(dedicated, [f.repo.id]);
    const claim = {
      accountId: f.org.id,
      runnerId: dedicated.id,
      labels: ["ubuntu-latest"],
      ephemeral: false,
      version: 0,
    };
    const first = await claimPending(env.DIRECTORY, { ...claim, now: Date.now() });
    if (!first) throw new Error("not claimed");
    await releaseClaim(env.DIRECTORY, {
      ...first,
      now: Date.now(),
      accountId: f.org.id,
      notBefore: Date.now() + 10_000,
    });
    expect(await claimPending(env.DIRECTORY, { ...claim, now: Date.now() })).toBeUndefined();
    expect((await claimPending(env.DIRECTORY, { ...claim, now: Date.now() + 10_001 }))?.runId).toBe(
      runId,
    );
  });

  it("is reserved again after its window lapses once its hold has lapsed too", async () => {
    const { wide, runId } = await ownAction();
    await fetchTask(wide, 0);
    const { jobId } = await jobNamed(runId, "a");
    await at(runId, now(runId) + 31 * MIN);
    await drain(runId);
    const state = await inRun(
      runId,
      (r) =>
        r.engine.rows<{ state: string }>(
          "SELECT state FROM ci_reservations WHERE job_id = ?",
          jobId,
        )[0]?.state,
    );
    expect(state).toBe("reserved");
  });

  it("is free for any runner once the repository shares its actions", async () => {
    const { f, wide, runId } = await ownAction();
    await fetchTask(wide, 0);
    expect(await dedicatedOf(runId)).toEqual([1]);
    const before = await tasksVersionOf(f.org.id);
    await share(f, f.repo.name, "organization");
    expect(await dedicatedOf(runId)).toEqual([0]);
    expect(await tasksVersionOf(f.org.id)).toBeGreaterThan(before);
    const task = (await fetchTask(wide, 0)).task;
    if (!task) throw new Error("no task");
    expect(payloadText(task)).toContain(`"${ORIGIN}/${f.org.login}/${f.repo.name}/act@v1"`);
  });
});

describe("the stored resolution", () => {
  const local = (f: OrgFixture) => ({
    repoId: f.repo.id,
    ownerId: f.org.id,
    lastTransfer: null,
    owner: f.org.login,
    name: f.repo.name,
  });

  async function queued() {
    const f = await orgRepo();
    const runId = await started(f, usesWorkflow([`${f.org.login}/${f.repo.name}@v1`]));
    const { jobId } = await jobNamed(runId, "a");
    const pair = `${f.org.login}/${f.repo.name}`.toLowerCase();
    return { f, runId, jobId, pair };
  }

  const pricedAs = (runId: string, jobId: number, refs: readonly string[]) =>
    inRun(runId, (r) =>
      r.engine.exec(
        "UPDATE ci_reservations SET priced_action_refs = ? WHERE job_id = ?",
        JSON.stringify(refs),
        jobId,
      ),
    );

  it("is cleared when an unrecorded assignment is queued again", async () => {
    const { f, runId, jobId, pair } = await queued();
    await pricedAs(runId, jobId, [`${pair}@v1`]);
    const actions: TaskActions = { origin: ORIGIN, steps: { [pair]: local(f) } };
    await inRun(runId, (r) => {
      const answer = r.assign(jobId, "k1", f.org.id, actions);
      if (!answer.ok) throw new Error(answer.code);
      expect(answer.actions).toEqual(actions);
      expect(r.storedActions(jobId, "k1")).toEqual({ found: true, actions });
      expect(r.storedActions(jobId, "k2")).toEqual({ found: false });
      expect(r.requeueTask(answer.task)).toBe(true);
      expect(r.engine.instance(jobId)?.actions).toBeNull();
    });
  });

  it("keeps the first offer's resolution against a later one under the same key", async () => {
    const { f, runId, jobId, pair } = await queued();
    await pricedAs(runId, jobId, [`${pair}@v1`]);
    const actions: TaskActions = { origin: ORIGIN, steps: { [pair]: local(f) } };
    await inRun(runId, (r) => {
      const first = r.assign(jobId, "k1", f.org.id, actions);
      const second = r.assign(jobId, "k1", f.org.id, {
        origin: ORIGIN,
        steps: { [pair]: "github" },
      });
      if (!first.ok || !second.ok) throw new Error("not assigned");
      expect(second.actions).toEqual(actions);
      expect(second.payload).toEqual(first.payload);
    });
  });

  it("makes an unpriced forge pair unavailable", async () => {
    const { f, runId, jobId, pair } = await queued();
    await pricedAs(runId, jobId, []);
    await inRun(runId, (r) => {
      const answer = r.assign(jobId, "k1", f.org.id, {
        origin: ORIGIN,
        steps: { [pair]: local(f) },
      });
      if (!answer.ok) throw new Error(answer.code);
      expect(answer.actions.steps[pair]).toEqual({ unavailable: "not_priced" });
    });
  });

  it("leaves the payload as written when the rewrite would put it over the runner's cap", async () => {
    const { f, runId, jobId, pair } = await queued();
    await pricedAs(runId, jobId, [`${pair}@v1`]);
    const origin = `https://${"a".repeat(2_000_000)}.test`;
    await inRun(runId, (r) => {
      const answer = r.assign(jobId, "k1", f.org.id, { origin, steps: { [pair]: local(f) } });
      if (!answer.ok) throw new Error(answer.code);
      expect(answer.actions.steps[pair]).toEqual({ unavailable: "payload" });
      expect(new TextDecoder().decode(answer.payload)).toContain(
        `"${f.org.login}/${f.repo.name}@v1"`,
      );
      const again = r.assign(jobId, "k1", f.org.id);
      if (!again.ok) throw new Error(again.code);
      expect(again.payload).toEqual(answer.payload);
    });
  });

  it("of a task assigned before resolution is every pair on github.com", async () => {
    const { f, runId, jobId } = await queued();
    await inRun(runId, (r) => {
      const answer = r.assign(jobId, "k1", f.org.id);
      if (!answer.ok) throw new Error(answer.code);
      expect(r.storedActions(jobId, "k1")).toEqual({
        found: true,
        actions: { origin: "", steps: {} },
      });
      expect(new TextDecoder().decode(answer.payload)).toContain(
        `"${f.org.login}/${f.repo.name}@v1"`,
      );
    });
  });
});

describe("pricing forge fetches at reservation", () => {
  const pricedRefs = (runId: string, jobId: number) =>
    inRun(runId, (r) =>
      JSON.parse(
        r.engine.rows<{ priced_action_refs: string }>(
          "SELECT priced_action_refs FROM ci_reservations WHERE job_id = ?",
          jobId,
        )[0]?.priced_action_refs ?? "null",
      ),
    );

  it("binds only what the job's reservation priced: one reserved with forge actions off runs on github.com, binding nothing", async () => {
    ciVariableOverrides.FYRDEN_CI_FORGE_ACTIONS = "off";
    const f = await orgRepo();
    const tools = await siblingRepo(f);
    await share(f, tools.repo.name, "organization");
    const runner = await registerRunner(f.org.login, f.owner);
    const uses = `${f.org.login}/${tools.repo.name}@v1`;
    const reservedOff = await started(f, usesWorkflow([uses]));
    expect(await pricedRefs(reservedOff, (await jobNamed(reservedOff, "a")).jobId)).toEqual([]);
    delete ciVariableOverrides.FYRDEN_CI_FORGE_ACTIONS;

    const first = (await fetchTask(runner, 0)).task;
    if (!first) throw new Error(`no task: ${(await jobNamed(reservedOff, "a")).error}`);
    expect(payloadText(first)).toContain(`"${uses}"`);
    expect(await bindingsOf(f.repo.id)).toEqual([]);
    expect((await jobNamed(reservedOff, "a")).error).toBeNull();

    const priced = await started(f, usesWorkflow([uses]));
    const next = (await fetchTask(runner, 0)).task;
    expect(next?.id).not.toBe(first.id);
    expect(payloadText(next as typeof first)).toContain(`"${ORIGIN}/${uses}"`);
    expect(await bindingsOf(f.repo.id)).toEqual([
      {
        owner: f.org.login.toLowerCase(),
        name: tools.repo.name.toLowerCase(),
        repo_id: tools.repo.id,
      },
    ]);
    expect((await jobNamed(priced, "a")).status).not.toBe("completed");
  });

  it("fails an unpriced pair already bound to the forge on its first offer, before any hold", async () => {
    ciVariableOverrides.FYRDEN_CI_FORGE_ACTIONS = "off";
    const f = await orgRepo();
    const wide = await registerRunner(f.org.login, f.owner);
    await selectRepos(wide, [f.repo.id, (await siblingRepo(f)).repo.id]);
    const runId = await started(f, usesWorkflow([`${f.org.login}/${f.repo.name}/act@v1`]));
    delete ciVariableOverrides.FYRDEN_CI_FORGE_ACTIONS;
    await env.DIRECTORY.prepare(
      "INSERT INTO ci_action_bindings (consumer_repo_id, owner, name, repo_id, bound_at) VALUES (?, ?, ?, ?, 0)",
    )
      .bind(f.repo.id, f.org.login.toLowerCase(), f.repo.name.toLowerCase(), f.repo.id)
      .run();
    expect((await fetchTask(wide, 0)).task).toBeUndefined();
    const job = await jobNamed(runId, "a");
    expect(job.error).toBe(
      unavailableActionError(`${f.org.login}/${f.repo.name}`.toLowerCase(), "not_priced"),
    );
    expect(job.waitingFor).not.toBe("dedicated_runner");
    expect(await dedicatedOf(runId)).not.toContain(1);
  });

  it("counts each ref of a pair that may fetch from this forge", async () => {
    const f = await orgRepo();
    const tools = await siblingRepo(f);
    const runId = await started(
      f,
      usesWorkflow([
        `${f.org.login}/${tools.repo.name}@v1`,
        `${f.org.login}/${tools.repo.name}/x@v2`,
        "actions/checkout@v4",
      ]),
    );
    const { jobId } = await jobNamed(runId, "a");
    const name = tools.repo.name.toLowerCase();
    expect(await pricedRefs(runId, jobId)).toEqual([
      `${f.org.login}/${name}@v1`,
      `${f.org.login}/${name}@v2`,
    ]);
  });

  it("counts nothing while forge actions are off", async () => {
    ciVariableOverrides.FYRDEN_CI_FORGE_ACTIONS = "off";
    const f = await orgRepo();
    const runId = await started(f, usesWorkflow([`${f.org.login}/${f.repo.name}@v1`]));
    const { jobId } = await jobNamed(runId, "a");
    expect(await pricedRefs(runId, jobId)).toEqual([]);
  });

  it("fails a job with more forge refs than a job may fetch", async () => {
    const f = await orgRepo();
    const uses = Array.from({ length: 21 }, (_, i) => `${f.org.login}/${f.repo.name}@v${i}`);
    const runId = await started(f, usesWorkflow(uses));
    const job = await jobNamed(runId, "a");
    expect(job).toMatchObject({ status: "completed", conclusion: "failure" });
    expect(job.error).toMatch(/^ci_too_many_forge_actions: the job fetches 21 /);
  });

  it("counts nothing for a fork's run, whatever is bound", async () => {
    const f = await orgRepo();
    await env.DIRECTORY.prepare(
      "INSERT INTO ci_action_bindings (consumer_repo_id, owner, name, repo_id, bound_at) VALUES (?, ?, ?, ?, 0)",
    )
      .bind(f.repo.id, f.org.login, f.repo.name, f.repo.id)
      .run();
    const runner = await registerRunner(f.org.login, f.owner, { ephemeral: true });
    await allow(runner, { forks: true });
    const uses = Array.from({ length: 21 }, (_, i) => `${f.org.login}/${f.repo.name}@v${i}`);
    const runId = await started(f, usesWorkflow(uses), { fork: true, trust: "untrusted" });
    const { jobId, status } = await jobNamed(runId, "a");
    expect(status).toBe("queued");
    expect(await pricedRefs(runId, jobId)).toEqual([]);
    expect((await fetchTask(runner, 0)).task).toBeUndefined();
    expect((await jobNamed(runId, "a")).error).toBe(
      unavailableActionError(`${f.org.login}/${f.repo.name}`.toLowerCase(), "fork_run"),
    );
  });

  it("adds each fetch to the fixed part, and nothing without one", () => {
    expect(ciJobPrice(30, 0)).toEqual(ciJobPrice(30));
    expect(ciJobPrice(30).fixed).toBe(CI_JOB_FIXED);
    expect(ciJobPrice(30, 2).fixed.worker_requests).toBe(
      CI_JOB_FIXED.worker_requests + 2 * CI_FORGE_FETCH.worker_requests,
    );
    expect(ciJobPrice(30, 2).perMinute).toEqual(ciJobPrice(30).perMinute);
  });
});
