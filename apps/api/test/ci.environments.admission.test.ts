// A job in a deployment environment, at its assignment: admitted by the
// environment's deployment branch policy before any runner sees it, whatever
// it reads; made when it does not exist (a trusted run only); given the
// environment's secrets over the repository's and the organization's, and
// its variables over the run's on the runner only. A denial fails the job
// and reads no secret. Every secret value made here is registered with the
// log capture, so a log line holding one fails its test.
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ciSecretKeys, sealSecretValue, unwrapDataKey } from "../src/ci/envelope.js";
import { startRun } from "../src/ci/runs.js";
import { accountHooks } from "../src/do/OrgDO.js";
import { DELIVERY_RECOVERY_MS } from "../src/do/run/dispatch.js";
import { SECRETS_RETRY_MS } from "../src/runner/dispatch.js";
import { api, json } from "./helpers/api.js";
import { putSecret, sealFor, secretValue } from "./helpers/ci-secrets.js";
import { fetchTask, orgRepo, registerRunner } from "./helpers/runners.js";
import {
  advance,
  drain,
  expr,
  type Fixture,
  inRun,
  job,
  jobsOf,
  repoWithCommit,
  specFor,
  started,
  workflow,
} from "./helpers/runs.js";

type OrgFixture = Fixture & { org: { id: string; login: string } };

let secretReads = 0;
afterEach(() => {
  secretReads = 0;
  delete accountHooks.ciSecretsRead;
});
const countReads = () => {
  secretReads = 0;
  accountHooks.ciSecretsRead = async () => {
    secretReads++;
  };
};

const envPath = (f: OrgFixture, name: string) =>
  `${f.path}/environments/${encodeURIComponent(name)}`;

const CUSTOM = {
  deployment_branch_policy: { protected_branches: false, custom_branch_policies: true },
};
const PROTECTED = {
  deployment_branch_policy: { protected_branches: true, custom_branch_policies: false },
};

async function putEnv(f: OrgFixture, name: string, body: Record<string, unknown> = {}) {
  expect((await api("PUT", envPath(f, name), f.owner.token, body)).status).toBe(200);
}

async function envSecret(f: OrgFixture, envName: string, name: string, value = secretValue()) {
  const key = await json<{ key_id: string; key: string }>(
    api("GET", `${envPath(f, envName)}/secrets/public-key`, f.owner.token),
  );
  const put = await api("PUT", `${envPath(f, envName)}/secrets/${name}`, f.owner.token, {
    encrypted_value: await sealFor(key.body.key, value),
    key_id: key.body.key_id,
  });
  expect(put.status).toBeLessThan(300);
  return value;
}

async function envVariable(f: OrgFixture, envName: string, name: string, value: string) {
  expect(
    (await api("POST", `${envPath(f, envName)}/variables`, f.owner.token, { name, value })).status,
  ).toBe(201);
}

async function repoSecret(f: OrgFixture, name: string, value = secretValue()) {
  expect((await putSecret(f.owner, f.path, name, value)).status).toBeLessThan(300);
  return value;
}

async function orgSecret(f: OrgFixture, name: string, value = secretValue()) {
  expect(
    (await putSecret(f.owner, `/orgs/${f.org.login}`, name, value, { visibility: "all" })).status,
  ).toBeLessThan(300);
  return value;
}

const inEnvironment = (environment: string, ...names: string[]) =>
  workflow(
    job("a", [
      `environment: ${environment}`,
      ...(names.length > 0
        ? ["env:", ...names.map((n, k) => `  V${k}: ${expr(`secrets.${n}`)}`)]
        : []),
    ]),
  );

const onRef = (ref: string) => ({ ref, github: { ref, event_name: "push", workflow: "ci" } });

async function offer(f: OrgFixture, source: string, extra = {}) {
  const runId = await started(f, source, extra);
  const runner = await registerRunner(f.org.login, f.owner);
  const task = (await fetchTask(runner, 0)).task;
  return { runId, runner, task };
}

const ownSecrets = (task: { secrets: Map<string, string> }) =>
  Object.fromEntries(
    [...task.secrets].filter(([k]) => k !== "GITHUB_TOKEN" && k !== "GITEA_TOKEN"),
  );

async function failedWith(runId: string): Promise<string | null | undefined> {
  await drain(runId);
  const [only] = await jobsOf(runId);
  expect(only).toMatchObject({ status: "completed", conclusion: "failure" });
  return only?.error;
}

async function plant(
  f: OrgFixture,
  scope: string,
  from: number,
  to: number,
  prefix: string,
  visibility?: "all",
) {
  await runInDurableObject(env.ORG.getByName(f.org.id), async (_, state) => {
    const sql = state.storage.sql;
    const row = sql
      .exec<{ generation: number; wrapped: string; nonce: string; master_key_id: string }>(
        "SELECT generation, wrapped, nonce, master_key_id FROM ci_data_keys ORDER BY generation DESC LIMIT 1",
      )
      .one();
    const dataKey = await unwrapDataKey(
      await ciSecretKeys(env),
      { accountId: f.org.id, generation: row.generation },
      { masterKeyId: row.master_key_id, nonce: row.nonce, wrapped: row.wrapped },
    );
    if (!dataKey) throw new Error("the account's data key does not open");
    for (let i = from; i < to; i++) {
      const name = `${prefix}${i}`;
      const sealed = await sealSecretValue(
        dataKey,
        { accountId: f.org.id, scope, name, generation: row.generation },
        secretValue(),
      );
      sql.exec(
        `INSERT INTO ci_secrets (scope, name, generation, nonce, ciphertext, visibility, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, 0, 0)`,
        scope,
        name,
        row.generation,
        sealed.nonce,
        sealed.ciphertext,
        visibility ?? null,
      );
    }
  });
}

const environments = (f: OrgFixture) =>
  json<{ total_count: number; environments: { name: string }[] }>(
    api("GET", `${f.path}/environments`, f.owner.token),
  );

describe("secrets and variables of an environment", () => {
  it("override the repository's and the organization's by name, ignoring case", async () => {
    const f = (await orgRepo()) as OrgFixture;
    await putEnv(f, "prod");
    await orgSecret(f, "A");
    await orgSecret(f, "B");
    const repoB = await repoSecret(f, "B");
    await repoSecret(f, "C");
    const envA = await envSecret(f, "prod", "a");
    const envC = await envSecret(f, "prod", "C");
    const orgD = await orgSecret(f, "D");
    const { task } = await offer(f, inEnvironment("Prod", "A", "B", "C", "D"));
    expect(task && ownSecrets(task)).toEqual({ A: envA, B: repoB, C: envC, D: orgD });
  });

  it("give the environment's variables over the run's on the runner only", async () => {
    const f = (await orgRepo()) as OrgFixture;
    await putEnv(f, "prod");
    await envVariable(f, "prod", "REGION", "eu");
    await envVariable(f, "prod", "ONLY_ENV", "x");
    const { runId, task } = await offer(f, inEnvironment("prod"), {
      vars: { REGION: "us", ONLY_RUN: "y" },
    });
    expect(task && Object.fromEntries(task.vars)).toEqual({
      REGION: "eu",
      ONLY_ENV: "x",
      ONLY_RUN: "y",
    });
    const contexts = await inRun(runId, (r) => r.engine.run()?.contexts ?? "{}");
    expect(JSON.parse(contexts).vars).toEqual({ REGION: "us", ONLY_RUN: "y" });
  });

  it("are not given to an untrusted run, and no environment is made for one", async () => {
    const f = (await orgRepo()) as OrgFixture;
    await putEnv(f, "prod");
    await envSecret(f, "prod", "S");
    await envVariable(f, "prod", "V", "v");
    const pull = (environment: string) =>
      offer(f, inEnvironment(environment, "S").replace("on: push", "on: pull_request"), {
        event: "pull_request",
        ref: "refs/pull/1/head",
        github: { ref: "refs/pull/1/head", event_name: "pull_request", workflow: "ci" },
        trust: "untrusted",
        fork: false,
      });
    const { task } = await pull("prod");
    expect(task && [...task.secrets.keys()].sort()).toEqual(["GITEA_TOKEN", "GITHUB_TOKEN"]);
    expect(task?.vars.size).toBe(0);
    const missing = await pull("staging");
    expect(missing.task).toBeDefined();
    expect((await environments(f)).body.environments.map((e) => e.name)).toEqual(["prod"]);
  });
});

describe("the deployment branch policy", () => {
  it("fails a job whose ref may not deploy before any runner sees it, reading no secret", async () => {
    const f = (await orgRepo()) as OrgFixture;
    await putEnv(f, "prod", CUSTOM);
    const pattern = await api(
      "POST",
      `${envPath(f, "prod")}/deployment-branch-policies`,
      f.owner.token,
      { name: "release/*" },
    );
    expect(pattern.status).toBe(200);
    await envSecret(f, "prod", "S");
    countReads();
    const { runId, task } = await offer(f, inEnvironment("prod", "S"), onRef("refs/heads/main"));
    expect(task).toBeUndefined();
    expect(secretReads).toBe(0);
    expect(await failedWith(runId)).toMatch(
      /^environment_ref_denied: branch main may not deploy to environment prod/,
    );
  });

  it("checks a job that reads nothing, and lets a matching branch or tag through", async () => {
    const f = (await orgRepo()) as OrgFixture;
    await putEnv(f, "prod", CUSTOM);
    for (const [name, type] of [
      ["release/*", "branch"],
      ["v*", "tag"],
    ])
      expect(
        (
          await api("POST", `${envPath(f, "prod")}/deployment-branch-policies`, f.owner.token, {
            name,
            type,
          })
        ).status,
      ).toBe(200);
    const denied = await offer(f, inEnvironment("prod"), onRef("refs/heads/main"));
    expect(denied.task).toBeUndefined();
    expect(await failedWith(denied.runId)).toMatch(/^environment_ref_denied: /);
    expect(
      (await offer(f, inEnvironment("prod"), onRef("refs/heads/release/1"))).task,
    ).toBeDefined();
    expect((await offer(f, inEnvironment("prod"), onRef("refs/tags/v2"))).task).toBeDefined();
    const tagAsBranch = await offer(f, inEnvironment("prod"), onRef("refs/heads/v2"));
    expect(tagAsBranch.task).toBeUndefined();
    // Terminal, not a retryable refusal: a tag pattern never matches a branch of the same name.
    expect(await failedWith(tagAsBranch.runId)).toMatch(
      /^environment_ref_denied: branch v2 may not deploy/,
    );
  });

  it("counts a branch a required-checks-only ruleset covers as protected, live", async () => {
    const f = (await orgRepo()) as OrgFixture;
    await putEnv(f, "prod", PROTECTED);
    expect((await offer(f, inEnvironment("prod"), onRef("refs/heads/feature"))).task).toBeDefined();
    const made = await api("POST", `${f.path}/rulesets`, f.owner.token, {
      name: "checks",
      target: "branch",
      enforcement: "active",
      conditions: { ref_name: { include: ["~DEFAULT_BRANCH"], exclude: [] } },
      rules: [
        {
          type: "required_status_checks",
          parameters: { required_status_checks: [{ context: "ci" }] },
        },
      ],
    });
    expect(made.status).toBe(201);
    expect((await offer(f, inEnvironment("prod"), onRef("refs/heads/main"))).task).toBeDefined();
    const feature = await offer(f, inEnvironment("prod"), onRef("refs/heads/feature"));
    expect(feature.task).toBeUndefined();
    expect(await failedWith(feature.runId)).toMatch(/only protected branches may deploy/);
  });

  it("applies a change made while the job waits in the queue", async () => {
    const f = (await orgRepo()) as OrgFixture;
    await putEnv(f, "prod");
    const runId = await started(f, inEnvironment("prod"), onRef("refs/heads/main"));
    await putEnv(f, "prod", CUSTOM);
    const runner = await registerRunner(f.org.login, f.owner);
    expect((await fetchTask(runner, 0)).task).toBeUndefined();
    expect(await failedWith(runId)).toMatch(/^environment_ref_denied: /);
  });

  it("lets a pull request's head ref through only a policy that lets every ref deploy", async () => {
    const f = (await orgRepo()) as OrgFixture;
    await putEnv(f, "prod", PROTECTED);
    const pull = {
      event: "pull_request",
      ref: "refs/pull/3/head",
      github: { ref: "refs/pull/3/head", event_name: "pull_request", workflow: "ci" },
      trust: "trusted",
      fork: false,
    };
    const source = inEnvironment("prod").replace("on: push", "on: pull_request");
    const denied = await offer(f, source, pull);
    expect(denied.task).toBeUndefined();
    expect(await failedWith(denied.runId)).toMatch(
      /refs\/pull\/3\/head, which is not a branch or tag/,
    );
    await putEnv(f, "prod", { deployment_branch_policy: null });
    expect((await offer(f, source, pull)).task).toBeDefined();
  });
});

describe("an environment a job names that does not exist", () => {
  it("is made by a trusted run, every ref allowed", async () => {
    const f = (await orgRepo()) as OrgFixture;
    expect((await offer(f, inEnvironment("Fresh"))).task).toBeDefined();
    const listed = await environments(f);
    expect(listed.body.environments).toMatchObject([
      { name: "Fresh", deployment_branch_policy: null },
    ]);
  });

  it("fails the job, made nowhere, when the repository has as many as it may", async () => {
    const f = (await orgRepo()) as OrgFixture;
    await putEnv(f, "first");
    await runInDurableObject(env.ORG.getByName(f.org.id), (_, state) => {
      for (let i = 1; i < 100; i++)
        state.storage.sql.exec(
          `INSERT INTO ci_environments (repo_id, name, name_key, generation, branch_policy, created_at, updated_at)
           VALUES (?, ?, ?, ?, 'all', 0, 0)`,
          f.repo.id,
          `filler-${i}`,
          `filler-${i}`,
          9_000_000 + i,
        );
    });
    const { runId, task } = await offer(f, inEnvironment("one-more"));
    expect(task).toBeUndefined();
    expect(await failedWith(runId)).toMatch(/^environment_quota_full: /);
    const listed = await json<{ total_count: number; environments: { name: string }[] }>(
      api("GET", `${f.path}/environments?per_page=100`, f.owner.token),
    );
    expect(listed.body.total_count).toBe(100);
    expect(listed.body.environments.map((e) => e.name)).not.toContain("one-more");
  });
});

describe("an environment deleted, or made again, after the job was admitted", () => {
  it("fails the job at the record, handing out nothing", async () => {
    const f = (await orgRepo()) as OrgFixture;
    await putEnv(f, "prod");
    await envSecret(f, "prod", "S");
    const runId = await started(f, inEnvironment("prod", "S"));
    const actor = { principalId: f.owner.principalId };
    await inRun(runId, (r) => {
      r.hooks = {
        beforeSecretMasks: async () => {
          // A stub of this object's own: one made outside it cannot be used here.
          const account = env.ORG.getByName(f.org.id);
          await account.ciDeleteEnvironment(actor, f.repo.id, "prod");
          await account.ciPutEnvironment(actor, f.repo.id, "prod", undefined);
        },
      };
    });
    try {
      const runner = await registerRunner(f.org.login, f.owner);
      expect((await fetchTask(runner, 0)).task).toBeUndefined();
    } finally {
      await inRun(runId, (r) => {
        r.hooks = {};
      });
    }
    expect(await failedWith(runId)).toMatch(/^environment_changed: /);
  });
});

describe("a job given more secrets than a job is given", () => {
  it("fails with secrets_unmaskable, naming the count, opening none", async () => {
    const f = (await orgRepo()) as OrgFixture;
    await putEnv(f, "prod");
    // One through the API makes the account's data key; the rest are written as a write seals them.
    await envSecret(f, "prod", "E0");
    await plant(f, `env:${f.repo.id}:prod`, 1, 100, "E");
    await plant(f, f.repo.id, 0, 100, "R");
    await plant(f, "org", 0, 1, "O", "all");
    const dynamic = workflow(
      job("a", ["environment: prod", "env:", `  ALL: ${expr("toJSON(secrets)")}`]),
    );
    const { runId, task } = await offer(f, dynamic);
    expect(task).toBeUndefined();
    expect(await failedWith(runId)).toMatch(/^secrets_unmaskable: the job would get 201 secrets/);
  });
});

describe("a run whose repository is another account's since it was created", () => {
  it("fails a job in an environment, though it reads nothing, and reads no environment", async () => {
    const f = (await orgRepo()) as OrgFixture;
    await putEnv(f, "prod");
    await envVariable(f, "prod", "V", "v");
    // Bound to no account, as a run whose owner changed is to the new one. It names an
    // environment that does not exist: an admission asked of the current account would make it.
    const spec = specFor(f, inEnvironment("unseen"));
    expect(await startRun(env, spec)).toMatchObject({ ok: true });
    await drain(spec.runId);
    const runner = await registerRunner(f.org.login, f.owner);
    expect((await fetchTask(runner, 0)).task).toBeUndefined();
    expect(await failedWith(spec.runId)).toMatch(/^owner_changed: /);
    expect((await environments(f)).body.environments.map((e) => e.name)).toEqual(["prod"]);
  });
});

describe("an environment that cannot be read again before the record", () => {
  it("hands out nothing, and its job is queued again for the next offer", async () => {
    const f = (await orgRepo()) as OrgFixture;
    await putEnv(f, "prod");
    const runId = await started(f, inEnvironment("prod"));
    let reads = 0;
    await inRun(runId, (r) => {
      r.hooks = {
        beforeEnvironmentRecheck: () => {
          if (++reads === 1) throw new Error("the account object did not answer");
        },
      };
    });
    try {
      const runner = await registerRunner(f.org.login, f.owner);
      expect((await fetchTask(runner, 0)).task).toBeUndefined();
      expect(await jobsOf(runId)).toMatchObject([{ status: "in_progress" }]);
      await advance(runId, DELIVERY_RECOVERY_MS);
      expect(await jobsOf(runId)).toMatchObject([{ status: "queued" }]);
      expect((await fetchTask(runner, 0)).task).toBeDefined();
    } finally {
      await inRun(runId, (r) => {
        r.hooks = {};
      });
    }
  });
});

describe("one admission", () => {
  it("reads the policy and the secrets of one state: a policy tightened during its lookup applies", async () => {
    const f = (await orgRepo()) as OrgFixture;
    await putEnv(f, "prod");
    await envSecret(f, "prod", "S");
    accountHooks.ciSecretsRead = async (account) => {
      delete accountHooks.ciSecretsRead;
      account.ciPutEnvironment({ principalId: f.owner.principalId }, f.repo.id, "prod", "custom");
    };
    const { runId, task } = await offer(f, inEnvironment("prod", "S"));
    expect(task).toBeUndefined();
    expect(await failedWith(runId)).toMatch(/^environment_ref_denied: /);
  });
});

describe("an instance bound to an environment already", () => {
  const bindTo = (runId: string, generation: number) =>
    inRun(runId, (r) =>
      r.engine.exec("UPDATE run_instances SET environment_generation = ?", generation),
    );

  it("makes no environment when the one it was bound to is gone, and fails", async () => {
    const f = (await orgRepo()) as OrgFixture;
    const runId = await started(f, inEnvironment("gone"));
    await bindTo(runId, 987_654);
    const runner = await registerRunner(f.org.login, f.owner);
    expect((await fetchTask(runner, 0)).task).toBeUndefined();
    expect(await failedWith(runId)).toMatch(/^environment_changed: /);
    expect((await environments(f)).body.total_count).toBe(0);
  });

  it("admitted while none existed, fails once one does", async () => {
    const f = (await orgRepo()) as OrgFixture;
    const runId = await started(f, inEnvironment("later"));
    await bindTo(runId, 0);
    await putEnv(f, "later");
    const runner = await registerRunner(f.org.login, f.owner);
    expect((await fetchTask(runner, 0)).task).toBeUndefined();
    expect(await failedWith(runId)).toMatch(/^environment_changed: /);
  });
});

describe("a personal account no write has recorded yet", () => {
  it("makes the environment a trusted job names, keeping its audit row", async () => {
    const f = await repoWithCommit();
    const account = env.ORG.getByName(f.owner.principalId);
    expect(await account.isRecorded()).toBe(false);
    const answer = await account.ciEnvironmentAdmission({
      repoId: f.repo.id,
      name: "first-env",
      subject: { kind: "branch", name: "main" },
      protection: { protectedBranch: false, anyProtected: false },
      create: true,
      vars: true,
    });
    expect(answer).toMatchObject({
      ok: true,
      value: { admission: { kind: "admitted", created: true } },
    });
    expect(await account.ciEnvironment(f.repo.id, "first-env")).toMatchObject({ ok: true });
    const audited = await runInDurableObject(account, (_, state) =>
      state.storage.sql
        .exec<{ target_id: string }>(
          "SELECT target_id FROM pending_audit WHERE action = 'ci.environment.create'",
        )
        .toArray(),
    );
    expect(audited).toEqual([{ target_id: f.owner.principalId }]);
  });
});

describe("an admission that passed only because no branch was protected", () => {
  it("hands out nothing when a ruleset protects branches by its end, and the next offer is checked anew", async () => {
    const f = (await orgRepo()) as OrgFixture;
    await putEnv(f, "prod", PROTECTED);
    await envSecret(f, "prod", "S");
    accountHooks.ciSecretsRead = async () => {
      delete accountHooks.ciSecretsRead;
      const made = await api("POST", `${f.path}/rulesets`, f.owner.token, {
        name: "checks",
        target: "branch",
        enforcement: "active",
        conditions: { ref_name: { include: ["~DEFAULT_BRANCH"], exclude: [] } },
        rules: [{ type: "deletion" }],
      });
      expect(made.status).toBe(201);
    };
    const { runId, runner, task } = await offer(
      f,
      inEnvironment("prod", "S"),
      onRef("refs/heads/feature"),
    );
    expect(task).toBeUndefined();
    expect(await jobsOf(runId)).toMatchObject([{ status: "queued" }]);
    // Released with a retry delay: once it has passed, the next poll checks the job anew.
    vi.setSystemTime(Date.now() + SECRETS_RETRY_MS + 1);
    expect((await fetchTask(runner, 0)).task).toBeUndefined();
    expect(await failedWith(runId)).toMatch(/^environment_ref_denied: /);
  });
});

describe("a job queued again by recovery", () => {
  it("stays bound to its first admission: replaced meanwhile, its next offer fails environment_changed", async () => {
    const f = (await orgRepo()) as OrgFixture;
    await putEnv(f, "prod");
    const runId = await started(f, inEnvironment("prod"));
    let reads = 0;
    await inRun(runId, (r) => {
      r.hooks = {
        beforeEnvironmentRecheck: () => {
          if (++reads === 1) throw new Error("the account object did not answer");
        },
      };
    });
    try {
      const runner = await registerRunner(f.org.login, f.owner);
      expect((await fetchTask(runner, 0)).task).toBeUndefined();
      await advance(runId, DELIVERY_RECOVERY_MS);
      expect(await jobsOf(runId)).toMatchObject([{ status: "queued" }]);
      const actor = { principalId: f.owner.principalId };
      const account = env.ORG.getByName(f.org.id);
      expect(await account.ciDeleteEnvironment(actor, f.repo.id, "prod")).toMatchObject({
        ok: true,
      });
      expect(await account.ciPutEnvironment(actor, f.repo.id, "prod", undefined)).toMatchObject({
        ok: true,
      });
      expect((await fetchTask(runner, 0)).task).toBeUndefined();
    } finally {
      await inRun(runId, (r) => {
        r.hooks = {};
      });
    }
    expect(await failedWith(runId)).toMatch(/^environment_changed: /);
  });
});
