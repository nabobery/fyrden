// A job that waited because no runner could take it (a fork job, a public
// repository's job) is checked again as soon as a runner that may take it
// registers or is given access to it, not at its run's next resync. The run's
// clock is held throughout, so the resync, 5 minutes away, never runs: `drain`
// runs only what is due now.
import { env } from "cloudflare:workers";
import { METRIC_VALUES } from "@fyrden/adapters-cloudflare/obs";
import { createFakeDataset } from "@fyrden/adapters-cloudflare/obs/testing";
import { uniqueId } from "@fyrden/testing";
import { describe, expect, it } from "vitest";
import { startRun } from "../src/ci/runs.js";
import { LOG_LATE_MS } from "../src/do/run/logs.js";
import type { RunSpec } from "../src/do/run/spec.js";
import { WAKE_RUNS, WAKE_SCAN, wakeQuery } from "../src/runner/wake.js";
import { api } from "./helpers/api.js";
import {
  allow,
  fetchTask,
  type OrgFixture,
  orgRepo,
  pendingOf,
  registerRunner,
  siblingRepo,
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

const setVisibility = (f: OrgFixture, visibility: "public" | "private") =>
  env.DIRECTORY.prepare("UPDATE repos SET visibility = ? WHERE id = ?")
    .bind(visibility, f.repo.id)
    .run();

const forkYaml = `name: ci\non: pull_request\njobs:\n${job("a")}`;
const forkSpec = (f: OrgFixture): RunSpec =>
  specFor(f, forkYaml, {
    event: "pull_request",
    ref: "refs/pull/1/head",
    github: { event_name: "pull_request", workflow: "ci" },
    trust: "untrusted",
    fork: true,
  });

/** Starts a run of one job from a fork's pull request that needs no approval. */
const forkRun = (f: OrgFixture): Promise<string> => started(f, forkYaml, forkSpec(f));

/** The run's row among its account's waiting runs. */
const listing = (runId: string) =>
  env.DIRECTORY.prepare("SELECT account_id, repo_id, fork FROM ci_waiting_runs WHERE run_id = ?")
    .bind(runId)
    .first<{ account_id: string; repo_id: string; fork: number }>();

/** A waiting row of a run that does not exist, listed long ago. */
const ghost = (accountId: string, repoId: string, fork = 0) => {
  const runId = uniqueId("ghost");
  return env.DIRECTORY.prepare(
    "INSERT INTO ci_waiting_runs (run_id, account_id, repo_id, fork, listed_at) VALUES (?, ?, ?, ?, 1)",
  )
    .bind(runId, accountId, repoId, fork)
    .run()
    .then(() => runId);
};

const ineligibleAt = (runId: string) =>
  inRun(runId, (r) =>
    r.engine
      .rows<{ ineligible_at: number | null }>("SELECT ineligible_at FROM ci_reservations")
      .map((row) => row.ineligible_at),
  );

/** The job waits unpublished, found ineligible. */
async function waiting(runId: string): Promise<void> {
  expect(await pendingOf(runId)).toEqual([]);
  expect(await ineligibleAt(runId)).toEqual([expect.any(Number)]);
}

const access = (f: OrgFixture, runner: { id: number }, change: unknown) =>
  api("PATCH", `/orgs/${f.org.login}/actions/runners/${runner.id}/access`, f.owner.token, change);

describe("a runner that may take a waiting job", () => {
  it("registered for fork jobs, has the fork job published at once", async () => {
    const f = await orgRepo();
    const runId = await forkRun(f);
    await waiting(runId);
    const runner = await registerRunner(f.org.login, f.owner, {
      ephemeral: true,
      access: { allows_forks: true },
    });
    expect(await ineligibleAt(runId)).toEqual([null]);
    await drain(runId);
    expect(await pendingOf(runId)).toHaveLength(1);
    expect((await fetchTask(runner, 0)).task).toBeDefined();
  });

  it("allowed public jobs, has a public repository's job published at once", async () => {
    const f = await orgRepo();
    await setVisibility(f, "public");
    const runner = await registerRunner(f.org.login, f.owner);
    const runId = await started(f, one);
    await waiting(runId);
    expect((await access(f, runner, { allows_public: true })).status).toBe(200);
    expect(await ineligibleAt(runId)).toEqual([null]);
    await drain(runId);
    expect(await pendingOf(runId)).toHaveLength(1);
    expect((await fetchTask(runner, 0)).task).toBeDefined();
  });

  it("given the repository in its list, has the repository's public job published at once", async () => {
    const f = await orgRepo();
    await setVisibility(f, "public");
    const runner = await registerRunner(f.org.login, f.owner, {
      access: { repository_access: "selected", selected_repository_ids: [], allows_public: true },
    });
    const runId = await started(f, one);
    await waiting(runId);
    const added = await api(
      "PUT",
      `/orgs/${f.org.login}/actions/runners/${runner.id}/repositories/${f.repo.id}`,
      f.owner.token,
    );
    expect(added.status).toBe(204);
    expect(await ineligibleAt(runId)).toEqual([null]);
    await drain(runId);
    expect(await pendingOf(runId)).toHaveLength(1);
  });
});

describe("a registration's request", () => {
  it("counts the calls of the wake it starts", async () => {
    const f = await orgRepo();
    await forkRun(f);
    const internalCalls = async (access?: Record<string, unknown>) => {
      const metrics = createFakeDataset();
      await registerRunner(f.org.login, f.owner, {
        ephemeral: true,
        ...(access && { access }),
        overrides: { METRICS: metrics.dataset } as Partial<Env>,
      });
      const internal = METRIC_VALUES.invocation.indexOf("internal");
      return metrics.points
        .filter((p) => p.name === "invocation")
        .reduce((n, p) => n + (p.doubles[internal] ?? 0), 0);
    };
    const gone = await ghost(f.org.id, f.repo.id, 1);
    const plain = await internalCalls();
    // The wake's read of the waiting runs, then its delete of the row whose run is gone.
    expect(await internalCalls({ allows_forks: true })).toBe(plain + 2);
    expect(await listing(gone)).toBeNull();
  });
});

describe("a wake that lands while the run reads the directory", () => {
  it("makes the run read it again rather than mark the job ineligible", async () => {
    const f = await orgRepo();
    const runner = await registerRunner(f.org.login, f.owner, { ephemeral: true });
    const spec = forkSpec(f);
    await at(spec.runId, T0);
    let woke = false;
    await inRun(spec.runId, (run) => {
      run.hooks = {
        ...run.hooks,
        // The runner is given fork jobs, and its wake arrives, after the read answered.
        afterDirectoryRead: async () => {
          if (woke) return;
          woke = true;
          await allow(runner, { forks: true });
          expect(run.wakeWaiting()).toBe("woken");
        },
      };
    });
    expect((await startRun(env, spec, { owner: await ownerOf(f.repo.id) })).ok).toBe(true);
    await at(spec.runId, T0);
    await drain(spec.runId);
    expect(woke).toBe(true);
    expect(await pendingOf(spec.runId)).toHaveLength(1);
    expect(await listing(spec.runId)).toBeNull();
  });
});

describe("the account's waiting runs", () => {
  it("list a run while it waits, and drop it once a runner may take it", async () => {
    const f = await orgRepo();
    const runId = await forkRun(f);
    expect(await listing(runId)).toEqual({ account_id: f.org.id, repo_id: f.repo.id, fork: 1 });
    await registerRunner(f.org.login, f.owner, { ephemeral: true, access: { allows_forks: true } });
    await drain(runId);
    expect(await listing(runId)).toBeNull();
    expect(await inRun(runId, (r) => r.engine.run()?.waiting_listed)).toBe(0);
  });

  it("stay marked listed when a slice that lost its claim finds a runner may take the run", async () => {
    const f = await orgRepo();
    const runId = await forkRun(f);
    expect(await inRun(runId, (r) => r.engine.run()?.waiting_listed)).toBe(1);
    let taken = false;
    await inRun(runId, (run) => {
      run.hooks = {
        ...run.hooks,
        // Another slice takes the reserve job over while this one's read is in flight.
        afterDirectoryRead: () => {
          if (taken) return;
          taken = true;
          run.engine.exec("UPDATE jobs SET claim = claim + 1 WHERE kind = 'ci_reserve'");
        },
      };
    });
    await registerRunner(f.org.login, f.owner, { ephemeral: true, access: { allows_forks: true } });
    await drain(runId);
    expect(taken).toBe(true);
    expect(await inRun(runId, (r) => r.engine.run()?.waiting_listed)).toBe(1);
  });

  it("drop a run whose waiting job was cancelled", async () => {
    const f = await orgRepo();
    const runId = await forkRun(f);
    expect(await listing(runId)).not.toBeNull();
    await runStub(runId).cancel(f.owner.principalId, "graceful");
    await drain(runId);
    expect(await listing(runId)).toBeNull();
    expect(await inRun(runId, (r) => r.engine.run()?.waiting_listed)).toBe(0);
  });

  it("drop a run whose listing's answer was lost before its waiting job was cancelled", async () => {
    const f = await orgRepo();
    const spec = forkSpec(f);
    await at(spec.runId, T0);
    let lost = false;
    await inRun(spec.runId, (run) => {
      run.hooks = {
        ...run.hooks,
        afterDirectoryRead: () => {
          if (lost) return;
          lost = true;
          throw new Error("the directory's answer was lost");
        },
      };
    });
    expect((await startRun(env, spec, { owner: await ownerOf(f.repo.id) })).ok).toBe(true);
    await at(spec.runId, T0);
    await drain(spec.runId);
    expect(lost).toBe(true);
    // Listed by the committed batch, and not yet marked: the slice waits for its retry.
    expect(await listing(spec.runId)).not.toBeNull();
    expect(await ineligibleAt(spec.runId)).toEqual([null]);
    await runStub(spec.runId).cancel(f.owner.principalId, "graceful");
    await drain(spec.runId);
    expect(await listing(spec.runId)).toBeNull();
    expect(await inRun(spec.runId, (r) => r.engine.run()?.waiting_listed)).toBe(0);
  });

  it("keep the row of a live run with nothing left waiting, for the run to drop", async () => {
    const f = await orgRepo();
    const runId = await forkRun(f);
    await runStub(runId).cancel(f.owner.principalId, "graceful");
    expect(
      await inRun(runId, (r) =>
        r.engine.rows("SELECT 1 FROM ci_reservations WHERE key IS NULL AND state = 'wanted'"),
      ),
    ).toEqual([]);
    await registerRunner(f.org.login, f.owner, { ephemeral: true, access: { allows_forks: true } });
    expect(await listing(runId)).not.toBeNull();
    await drain(runId);
    expect(await listing(runId)).toBeNull();
  });

  it("drop an erased run, and a listing that lands after its erasure", async () => {
    const f = await orgRepo();
    const runId = await forkRun(f);
    expect(await listing(runId)).not.toBeNull();
    expect(await runStub(runId).erase(f.repo.id)).toBe(true);
    await drain(runId);
    expect(await listing(runId)).toBeNull();
    await env.DIRECTORY.prepare(
      "INSERT INTO ci_waiting_runs (run_id, account_id, repo_id, fork, listed_at) VALUES (?, ?, ?, 1, ?)",
    )
      .bind(runId, f.org.id, f.repo.id, T0)
      .run();
    await at(runId, T0 + LOG_LATE_MS);
    await drain(runId);
    expect(await listing(runId)).toBeNull();
  });

  it("lose a run that is gone when a runner wakes it, and keep a live one's", async () => {
    const f = await orgRepo();
    await setVisibility(f, "public");
    const gone = await ghost(f.org.id, f.repo.id);
    const runId = await started(f, one);
    await registerRunner(f.org.login, f.owner, { access: { allows_public: true } });
    expect(await listing(gone)).toBeNull();
    expect(await listing(runId)).not.toBeNull();
    expect(await ineligibleAt(runId)).toEqual([null]);
  });

  it(`wake at most ${WAKE_RUNS} runs a registration, the oldest first`, async () => {
    const f = await orgRepo();
    await setVisibility(f, "public");
    const runs: string[] = [];
    for (let i = 0; i <= WAKE_RUNS; i++) runs.push(await started(f, one));
    runs.sort();
    await registerRunner(f.org.login, f.owner, { access: { allows_public: true } });
    const woken: string[] = [];
    for (const runId of runs) if ((await ineligibleAt(runId))[0] === null) woken.push(runId);
    expect(woken).toEqual(runs.slice(0, WAKE_RUNS));
  });

  it(`read at most the oldest ${WAKE_SCAN} of the account for a registration`, async () => {
    const f = await orgRepo();
    await setVisibility(f, "public");
    const other = await siblingRepo(f);
    for (let i = 0; i < WAKE_SCAN; i++) await ghost(f.org.id, other.repo.id);
    const runId = await started(f, one);
    // The runner may take only this repository: the older rows are another's, so none is woken.
    await registerRunner(f.org.login, f.owner, {
      access: {
        repository_access: "selected",
        selected_repository_ids: [f.repo.id],
        allows_public: true,
      },
    });
    expect(await ineligibleAt(runId)).toEqual([expect.any(Number)]);
  });
});

describe("a runner given more repositories", () => {
  it("wakes the added repository's runs behind any number of older ones", async () => {
    const f = await orgRepo();
    await setVisibility(f, "public");
    const other = await siblingRepo(f);
    const runner = await registerRunner(f.org.login, f.owner, {
      access: { repository_access: "selected", selected_repository_ids: [], allows_public: true },
    });
    for (let i = 0; i < WAKE_SCAN; i++) await ghost(f.org.id, other.repo.id);
    const runId = await started(f, one);
    const added = await api(
      "PUT",
      `/orgs/${f.org.login}/actions/runners/${runner.id}/repositories/${f.repo.id}`,
      f.owner.token,
    );
    expect(added.status).toBe(204);
    expect(await ineligibleAt(runId)).toEqual([null]);
  });

  it("wakes only the runs of the repositories a new list adds", async () => {
    const f = await orgRepo();
    await setVisibility(f, "public");
    const other = await siblingRepo(f);
    const runner = await registerRunner(f.org.login, f.owner, {
      access: {
        repository_access: "selected",
        selected_repository_ids: [other.repo.id],
        allows_public: true,
      },
    });
    // Older waits of the repository it already had, which it would take first.
    const older: string[] = [];
    for (let i = 0; i < WAKE_RUNS; i++) older.push(await ghost(f.org.id, other.repo.id));
    const runId = await started(f, one);
    const res = await access(f, runner, { selected_repository_ids: [other.repo.id, f.repo.id] });
    expect(res.status).toBe(200);
    expect(await ineligibleAt(runId)).toEqual([null]);
    for (const ghostId of older) expect(await listing(ghostId)).not.toBeNull();
  });

  it("wakes the added repository's run behind older fork runs a runner without forks cannot take", async () => {
    const f = await orgRepo();
    await setVisibility(f, "public");
    const runner = await registerRunner(f.org.login, f.owner, {
      access: { repository_access: "selected", selected_repository_ids: [], allows_public: true },
    });
    for (let i = 0; i < WAKE_RUNS; i++) await ghost(f.org.id, f.repo.id, 1);
    const runId = await started(f, one);
    const added = await api(
      "PUT",
      `/orgs/${f.org.login}/actions/runners/${runner.id}/repositories/${f.repo.id}`,
      f.owner.token,
    );
    expect(added.status).toBe(204);
    expect(await ineligibleAt(runId)).toEqual([null]);
  });

  it("reads a bounded number of rows however many runs wait", async () => {
    const f = await orgRepo();
    await setVisibility(f, "public");
    const other = await siblingRepo(f);
    const runner = await registerRunner(f.org.login, f.owner, { access: { allows_public: true } });
    const backlog = 4 * WAKE_SCAN;
    await env.DIRECTORY.batch(
      Array.from({ length: backlog }, (_, i) =>
        env.DIRECTORY.prepare(
          "INSERT INTO ci_waiting_runs (run_id, account_id, repo_id, fork, listed_at) VALUES (?, ?, ?, ?, 1)",
        ).bind(uniqueId("ghost"), f.org.id, other.repo.id, i % 2),
      ),
    );
    const read = async (repoIds?: string[]) =>
      (
        await env.DIRECTORY.prepare(wakeQuery(repoIds !== undefined))
          .bind(runner.id, f.org.id, T0, ...(repoIds ? [JSON.stringify(repoIds)] : []))
          .all()
      ).meta.rows_read;
    // Each candidate's lookups (its row, the runner, the repository) read a few rows.
    expect(await read()).toBeLessThan(10 * WAKE_SCAN);
    expect(await read([other.repo.id])).toBeLessThan(10 * 2 * WAKE_RUNS);
    expect(await read([f.repo.id])).toBeLessThan(10);
  });

  it("wakes nothing when the list already had it", async () => {
    const f = await orgRepo();
    await setVisibility(f, "public");
    const runner = await registerRunner(f.org.login, f.owner, {
      access: {
        repository_access: "selected",
        selected_repository_ids: [f.repo.id],
        allows_public: true,
      },
    });
    const gone = await ghost(f.org.id, f.repo.id);
    const added = await api(
      "PUT",
      `/orgs/${f.org.login}/actions/runners/${runner.id}/repositories/${f.repo.id}`,
      f.owner.token,
    );
    expect(added.status).toBe(204);
    // A wake would have found the row's run gone and dropped it.
    expect(await listing(gone)).not.toBeNull();
  });
});
