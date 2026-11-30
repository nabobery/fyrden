// Deployment environments over REST: made and changed with GitHub's shapes,
// keyed by name without case, with their deployment branch policies, and
// secrets and variables of their own under their scope; deleted at once with
// everything they hold, and taken with a repository that leaves the account.
import { env } from "cloudflare:workers";
import {
  MAX_ENVIRONMENT_BRANCH_POLICIES,
  MAX_ENVIRONMENT_VARIABLES_BYTES,
  MAX_REPO_ENVIRONMENTS,
} from "@fyrden/domain";
import { uniqueId } from "@fyrden/testing";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { accountHooks, type OrgDO } from "../src/do/OrgDO.js";
import { api, json, user, type Who } from "./helpers/api.js";
import {
  everyRow,
  inAccount,
  newOrg,
  orgRepoOf,
  putSecret,
  repoOf,
  sealFor,
  secretValue,
} from "./helpers/ci-secrets.js";
import { logs } from "./setup/log-capture.js";

afterEach(() => {
  delete accountHooks.ciPrepared;
});

let admin: Who;
beforeAll(async () => {
  admin = await user(true);
});

type Environment = {
  id: number;
  name: string;
  url: string;
  html_url: string;
  protection_rules: { id: number; type: string }[];
  deployment_branch_policy: { protected_branches: boolean; custom_branch_policies: boolean } | null;
};

async function userRepo() {
  const owner = await user();
  const repo = await repoOf(owner.principalId);
  return {
    owner,
    repo,
    path: `/repos/${owner.handle}/${repo.name}`,
    stub: env.ORG.getByName(owner.principalId),
  };
}

const envPath = (path: string, name: string) => `${path}/environments/${encodeURIComponent(name)}`;

const putEnv = (who: Who, path: string, name: string, body: Record<string, unknown> = {}) =>
  json<Environment & { code?: string }>(api("PUT", envPath(path, name), who.token, body));

async function putEnvSecret(who: Who, path: string, envName: string, name: string, value: string) {
  const key = await json<{ key_id: string; key: string }>(
    api("GET", `${envPath(path, envName)}/secrets/public-key`, who.token),
  );
  expect(key.status).toBe(200);
  return api("PUT", `${envPath(path, envName)}/secrets/${name}`, who.token, {
    encrypted_value: await sealFor(key.body.key, value),
    key_id: key.body.key_id,
  });
}

const CUSTOM = {
  deployment_branch_policy: { protected_branches: false, custom_branch_policies: true },
};
const PROTECTED = {
  deployment_branch_policy: { protected_branches: true, custom_branch_policies: false },
};

const count = (stub: DurableObjectStub<OrgDO>, sql: string, ...bindings: unknown[]) =>
  inAccount(stub, (db) => db.exec<{ n: number }>(sql, ...bindings).one().n);

/** `step` once, at the next secret or variable write's pause between preparation and commit. */
function atCommit(step: (account: OrgDO) => Promise<unknown> | unknown) {
  accountHooks.ciPrepared = async (account) => {
    delete accountHooks.ciPrepared;
    await step(account);
  };
}

describe("environments", () => {
  it("are made by PUT with every ref allowed, answered with GitHub's shape, then listed and got", async () => {
    const { owner, path } = await userRepo();
    const made = await putEnv(owner, path, "Production");
    expect(made.status).toBe(200);
    expect(made.body).toMatchObject({
      name: "Production",
      protection_rules: [],
      deployment_branch_policy: null,
    });
    expect(made.body.url).toMatch(/\/api\/repos\/.+\/environments\/Production$/);
    expect(made.body.html_url).toMatch(/\/settings\/environments\/Production$/);
    const got = await json<Environment>(api("GET", envPath(path, "Production"), owner.token));
    expect(got.body).toEqual(made.body);
    const listed = await json<{ total_count: number; environments: Environment[] }>(
      api("GET", `${path}/environments`, owner.token),
    );
    expect(listed.body.total_count).toBe(1);
    expect(listed.body.environments).toEqual([made.body]);
  });

  it("are one environment whatever the case of the name, keeping the first spelling", async () => {
    const { owner, path } = await userRepo();
    const first = await putEnv(owner, path, "Staging");
    const again = await putEnv(owner, path, "STAGING", PROTECTED);
    expect(again.status).toBe(200);
    expect(again.body.id).toBe(first.body.id);
    expect(again.body.name).toBe("Staging");
    expect(
      (await json<Environment>(api("GET", envPath(path, "staging"), owner.token))).body,
    ).toMatchObject({
      id: first.body.id,
      deployment_branch_policy: PROTECTED.deployment_branch_policy,
    });
  });

  it("take a name with a slash, sent as %2F", async () => {
    const { owner, path } = await userRepo();
    expect((await putEnv(owner, path, "eu/prod")).body.name).toBe("eu/prod");
    expect(
      (await json<Environment>(api("GET", envPath(path, "eu/prod"), owner.token))).status,
    ).toBe(200);
  });

  it("keep their policy when a PUT names none, and change it when one does", async () => {
    const { owner, path } = await userRepo();
    await putEnv(owner, path, "prod", PROTECTED);
    expect((await putEnv(owner, path, "prod")).body.deployment_branch_policy).toEqual(
      PROTECTED.deployment_branch_policy,
    );
    const custom = await putEnv(owner, path, "prod", CUSTOM);
    expect(custom.body.deployment_branch_policy).toEqual(CUSTOM.deployment_branch_policy);
    expect(custom.body.protection_rules).toEqual([{ id: custom.body.id, type: "branch_policy" }]);
    const open = await putEnv(owner, path, "prod", { deployment_branch_policy: null });
    expect(open.body).toMatchObject({ deployment_branch_policy: null, protection_rules: [] });
  });

  it("refuse a policy with both flags alike", async () => {
    const { owner, path } = await userRepo();
    for (const flag of [true, false])
      expect(
        await putEnv(owner, path, "prod", {
          deployment_branch_policy: { protected_branches: flag, custom_branch_policies: flag },
        }),
      ).toMatchObject({ status: 422, body: { code: "invalid_branch_policy" } });
    expect((await json(api("GET", envPath(path, "prod"), owner.token))).status).toBe(404);
  });

  it("refuse protection rules Fyrden does not enforce, and take their neutral values unstored", async () => {
    const { owner, path, stub } = await userRepo();
    for (const body of [
      { wait_timer: 5 },
      { prevent_self_review: true },
      { reviewers: [{ type: "User", id: 1 }] },
      { can_admins_bypass: false },
    ])
      expect(await putEnv(owner, path, "prod", body), JSON.stringify(body)).toMatchObject({
        status: 422,
        body: { code: "unsupported_protection_rule" },
      });
    expect(await count(stub, "SELECT count(*) AS n FROM ci_environments WHERE name = 'prod'")).toBe(
      0,
    );
    const neutral = await putEnv(owner, path, "prod", {
      wait_timer: 0,
      prevent_self_review: false,
      reviewers: [],
      can_admins_bypass: true,
    });
    expect(neutral.status).toBe(200);
    expect(neutral.body.protection_rules).toEqual([]);
  });

  it("refuse padded, control-character and over-long names", async () => {
    const { owner, path } = await userRepo();
    for (const name of [" prod", "prod ", "a\tb", "x".repeat(256)])
      expect(await putEnv(owner, path, name), JSON.stringify(name)).toMatchObject({
        status: 422,
        body: { code: "invalid_environment_name" },
      });
  });

  it(`stop at ${MAX_REPO_ENVIRONMENTS} a repository, and are still updated there`, async () => {
    const { owner, repo, path, stub } = await userRepo();
    await putEnv(owner, path, "first");
    await inAccount(stub, (sql) => {
      for (let i = 1; i < MAX_REPO_ENVIRONMENTS; i++)
        sql.exec(
          `INSERT INTO ci_environments (repo_id, name, name_key, generation, branch_policy, created_at, updated_at)
           VALUES (?, ?, ?, ?, 'all', 0, 0)`,
          repo.id,
          `filler-${i}`,
          `filler-${i}`,
          1_000_000 + i,
        );
    });
    expect(await putEnv(owner, path, "one-more")).toMatchObject({
      status: 422,
      body: { code: "too_many_environments" },
    });
    expect((await putEnv(owner, path, "first", PROTECTED)).status).toBe(200);
  });

  it("get a new id when deleted and made again", async () => {
    const { owner, path } = await userRepo();
    const first = await putEnv(owner, path, "prod");
    expect((await api("DELETE", envPath(path, "prod"), owner.token)).status).toBe(204);
    expect(await json(api("DELETE", envPath(path, "prod"), owner.token))).toMatchObject({
      status: 404,
      body: { code: "environment_not_found" },
    });
    const again = await putEnv(owner, path, "prod");
    expect(again.body.id).toBeGreaterThan(first.body.id);
  });
});

describe("an account no write has recorded yet", () => {
  it("answers every call under a missing environment with environment_not_found", async () => {
    const { owner, path } = await userRepo();
    const under = envPath(path, "prod");
    for (const [method, sub, body] of [
      ["GET", "", undefined],
      ["GET", "/deployment-branch-policies", undefined],
      ["GET", "/deployment-branch-policies/1", undefined],
      ["DELETE", "/deployment-branch-policies/1", undefined],
      ["PUT", "/deployment-branch-policies/1", { name: "main" }],
      ["GET", "/secrets", undefined],
      ["GET", "/secrets/S", undefined],
      ["DELETE", "/secrets/S", undefined],
      ["GET", "/variables", undefined],
      ["GET", "/variables/V", undefined],
      ["PATCH", "/variables/V", { value: "v" }],
      ["DELETE", "/variables/V", undefined],
    ] as const)
      expect(
        await json(api(method, `${under}${sub}`, owner.token, body)),
        `${method} ${sub}`,
      ).toMatchObject({ status: 404, body: { code: "environment_not_found" } });
  });
});

describe("deployment branch policies", () => {
  const policies = (path: string, name: string) =>
    `${envPath(path, name)}/deployment-branch-policies`;

  it("answer 404 unless the environment's policy is custom, as GitHub does", async () => {
    const { owner, path } = await userRepo();
    await putEnv(owner, path, "prod", PROTECTED);
    expect(await json(api("GET", policies(path, "prod"), owner.token))).toMatchObject({
      status: 404,
      body: { code: "branch_policies_not_custom" },
    });
    expect(
      await json(api("POST", policies(path, "prod"), owner.token, { name: "main" })),
    ).toMatchObject({ status: 404, body: { code: "branch_policies_not_custom" } });
  });

  it("are made, listed, got, changed and deleted, branch by default", async () => {
    const { owner, path } = await userRepo();
    await putEnv(owner, path, "prod", CUSTOM);
    const branch = await json<{ id: number; name: string; type: string }>(
      api("POST", policies(path, "prod"), owner.token, { name: "release/*" }),
    );
    expect(branch).toMatchObject({ status: 200, body: { name: "release/*", type: "branch" } });
    const tag = await json<{ id: number }>(
      api("POST", policies(path, "prod"), owner.token, { name: "v*", type: "tag" }),
    );
    expect(tag.status).toBe(200);
    const listed = await json<{ total_count: number; branch_policies: unknown[] }>(
      api("GET", policies(path, "prod"), owner.token),
    );
    expect(listed.body).toEqual({
      total_count: 2,
      branch_policies: [
        { id: branch.body.id, name: "release/*", type: "branch" },
        { id: tag.body.id, name: "v*", type: "tag" },
      ],
    });
    const changed = await json(
      api("PUT", `${policies(path, "prod")}/${branch.body.id}`, owner.token, { name: "main" }),
    );
    expect(changed.body).toEqual({ id: branch.body.id, name: "main", type: "branch" });
    expect(
      (await json(api("GET", `${policies(path, "prod")}/${branch.body.id}`, owner.token))).body,
    ).toEqual(changed.body);
    expect(
      (await api("DELETE", `${policies(path, "prod")}/${branch.body.id}`, owner.token)).status,
    ).toBe(204);
    expect(
      await json(api("GET", `${policies(path, "prod")}/${branch.body.id}`, owner.token)),
    ).toMatchObject({ status: 404, body: { code: "branch_policy_not_found" } });
  });

  it("refuse a pattern the environment has for that type, and take it for the other", async () => {
    const { owner, path } = await userRepo();
    await putEnv(owner, path, "prod", CUSTOM);
    expect((await api("POST", policies(path, "prod"), owner.token, { name: "v1" })).status).toBe(
      200,
    );
    expect(
      await json(api("POST", policies(path, "prod"), owner.token, { name: "v1" })),
    ).toMatchObject({ status: 409, body: { code: "branch_policy_exists" } });
    expect(
      (await api("POST", policies(path, "prod"), owner.token, { name: "v1", type: "tag" })).status,
    ).toBe(200);
  });

  it("are not reached through another environment", async () => {
    const { owner, path } = await userRepo();
    await putEnv(owner, path, "prod", CUSTOM);
    await putEnv(owner, path, "dev", CUSTOM);
    const made = await json<{ id: number }>(
      api("POST", policies(path, "prod"), owner.token, { name: "main" }),
    );
    expect(
      await json(api("GET", `${policies(path, "dev")}/${made.body.id}`, owner.token)),
    ).toMatchObject({ status: 404, body: { code: "branch_policy_not_found" } });
    expect(
      (await api("DELETE", `${policies(path, "dev")}/${made.body.id}`, owner.token)).status,
    ).toBe(404);
  });

  it(`stop at ${MAX_ENVIRONMENT_BRANCH_POLICIES} an environment`, async () => {
    const { owner, path } = await userRepo();
    await putEnv(owner, path, "prod", CUSTOM);
    for (let i = 0; i < MAX_ENVIRONMENT_BRANCH_POLICIES; i++)
      expect(
        (await api("POST", policies(path, "prod"), owner.token, { name: `b${i}` })).status,
      ).toBe(200);
    expect(
      await json(api("POST", policies(path, "prod"), owner.token, { name: "extra" })),
    ).toMatchObject({ status: 422, body: { code: "too_many_branch_policies" } });
  });

  it("are deleted when the policy stops being custom", async () => {
    const { owner, path, stub } = await userRepo();
    await putEnv(owner, path, "prod", CUSTOM);
    await api("POST", policies(path, "prod"), owner.token, { name: "main" });
    await putEnv(owner, path, "prod", PROTECTED);
    expect(await count(stub, "SELECT count(*) AS n FROM ci_environment_refs")).toBe(0);
    await putEnv(owner, path, "prod", CUSTOM);
    expect(
      (await json<{ total_count: number }>(api("GET", policies(path, "prod"), owner.token))).body
        .total_count,
    ).toBe(0);
  });

  it("refuse an empty or control-character pattern", async () => {
    const { owner, path } = await userRepo();
    await putEnv(owner, path, "prod", CUSTOM);
    expect(
      await json(api("POST", policies(path, "prod"), owner.token, { name: "a\nb" })),
    ).toMatchObject({ status: 422, body: { code: "invalid_branch_policy_name" } });
  });
});

describe("environment secrets", () => {
  it("are sealed for the environment's own key and stored only as ciphertext under its scope", async () => {
    const { owner, repo, path, stub } = await userRepo();
    await putEnv(owner, path, "Prod");
    const repoKey = await json<{ key_id: string; key: string }>(
      api("GET", `${path}/actions/secrets/public-key`, owner.token),
    );
    const envKey = await json<{ key_id: string; key: string }>(
      api("GET", `${envPath(path, "prod")}/secrets/public-key`, owner.token),
    );
    expect(envKey.status).toBe(200);
    expect(envKey.body.key).not.toBe(repoKey.body.key);
    // A value sealed for the repository's key does not open as the environment's.
    expect(
      await json(
        api("PUT", `${envPath(path, "prod")}/secrets/WRONG_KEY`, owner.token, {
          encrypted_value: await sealFor(repoKey.body.key, "x"),
          key_id: repoKey.body.key_id,
        }),
      ),
    ).toMatchObject({ status: 422, body: { code: "bad_key_id" } });
    // Each value is looked for right after its own write, while it is the stored one.
    const first = secretValue();
    expect((await putEnvSecret(owner, path, "PROD", "deploy", first)).status).toBe(201);
    expect(await everyRow(stub)).not.toContain(first);
    const value = secretValue();
    expect((await putEnvSecret(owner, path, "prod", "DEPLOY", value)).status).toBe(204);
    expect(
      await count(
        stub,
        "SELECT count(*) AS n FROM ci_secrets WHERE scope = ?",
        `env:${repo.id}:prod`,
      ),
    ).toBe(1);
    const rows = await everyRow(stub);
    expect(rows).not.toContain(value);
    expect(logs.lines.join("\n")).not.toContain(value);
    expect(logs.lines.join("\n")).not.toContain(first);
    const listed = await json<{ total_count: number; secrets: { name: string }[] }>(
      api("GET", `${envPath(path, "prod")}/secrets`, owner.token),
    );
    expect(listed.body.total_count).toBe(1);
    expect(listed.body.secrets[0]?.name).toBe("DEPLOY");
    expect(
      (await json(api("GET", `${envPath(path, "prod")}/secrets/deploy`, owner.token))).status,
    ).toBe(200);
    // The repository's own list is not the environment's.
    expect(
      (await json<{ total_count: number }>(api("GET", `${path}/actions/secrets`, owner.token))).body
        .total_count,
    ).toBe(0);
    expect(
      (await api("DELETE", `${envPath(path, "prod")}/secrets/DEPLOY`, owner.token)).status,
    ).toBe(204);
  });

  it("answer 404 for an environment that does not exist, keeping nothing", async () => {
    const { owner, path, stub } = await userRepo();
    expect(
      await json(api("GET", `${envPath(path, "nope")}/secrets/public-key`, owner.token)),
    ).toMatchObject({ status: 404, body: { code: "environment_not_found" } });
    expect(await count(stub, "SELECT count(*) AS n FROM ci_environments")).toBe(0);
  });
});

describe("environment variables", () => {
  it("are created, got, listed, changed and deleted under the environment", async () => {
    const { owner, path } = await userRepo();
    await putEnv(owner, path, "prod");
    const vars = `${envPath(path, "prod")}/variables`;
    expect((await api("POST", vars, owner.token, { name: "region", value: "eu" })).status).toBe(
      201,
    );
    expect(
      await json(api("POST", vars, owner.token, { name: "REGION", value: "us" })),
    ).toMatchObject({ status: 409, body: { code: "variable_exists" } });
    expect((await json(api("GET", `${vars}/region`, owner.token))).body).toMatchObject({
      name: "REGION",
      value: "eu",
    });
    expect((await api("PATCH", `${vars}/REGION`, owner.token, { value: "us" })).status).toBe(204);
    const listed = await json<{
      total_count: number;
      variables: { name: string; value: string }[];
    }>(api("GET", vars, owner.token));
    expect(listed.body.total_count).toBe(1);
    expect(listed.body.variables[0]).toMatchObject({ name: "REGION", value: "us" });
    expect(
      (await json<{ total_count: number }>(api("GET", `${path}/actions/variables`, owner.token)))
        .body.total_count,
    ).toBe(0);
    expect((await api("DELETE", `${vars}/REGION`, owner.token)).status).toBe(204);
  });

  it(`hold ${MAX_ENVIRONMENT_VARIABLES_BYTES / 1024} KiB of names and values together, on create and on update`, async () => {
    const { owner, path } = await userRepo();
    await putEnv(owner, path, "prod");
    const vars = `${envPath(path, "prod")}/variables`;
    const big = "x".repeat(48 * 1024);
    for (let i = 0; i < 5; i++)
      expect((await api("POST", vars, owner.token, { name: `V${i}`, value: big })).status).toBe(
        201,
      );
    // 5 × 48 KiB plus names: 16 KiB left, less the names.
    expect(
      await json(api("POST", vars, owner.token, { name: "V5", value: "y".repeat(16 * 1024) })),
    ).toMatchObject({ status: 422, body: { code: "environment_variables_too_large" } });
    expect((await api("POST", vars, owner.token, { name: "V5", value: "small" })).status).toBe(201);
    expect(
      await json(api("PATCH", `${vars}/V5`, owner.token, { value: "y".repeat(16 * 1024) })),
    ).toMatchObject({ status: 422, body: { code: "environment_variables_too_large" } });
    // Replacing a value counts the new one, not both.
    expect((await api("PATCH", `${vars}/V0`, owner.token, { value: big })).status).toBe(204);
  });
});

describe("deleting an environment", () => {
  it("takes its patterns, secrets and variables in one transaction, and no other environment's", async () => {
    const { owner, repo, path, stub } = await userRepo();
    for (const name of ["prod", "dev"]) {
      await putEnv(owner, path, name, CUSTOM);
      await api("POST", `${envPath(path, name)}/deployment-branch-policies`, owner.token, {
        name: "main",
      });
      expect((await putEnvSecret(owner, path, name, "S", secretValue())).status).toBe(201);
      await api("POST", `${envPath(path, name)}/variables`, owner.token, { name: "V", value: "v" });
    }
    expect((await api("DELETE", envPath(path, "PROD"), owner.token)).status).toBe(204);
    const scoped = (table: string, scope: string) =>
      count(stub, `SELECT count(*) AS n FROM ${table} WHERE scope = ?`, scope);
    expect(await scoped("ci_secrets", `env:${repo.id}:prod`)).toBe(0);
    expect(await scoped("ci_variables", `env:${repo.id}:prod`)).toBe(0);
    expect(await scoped("ci_secrets", `env:${repo.id}:dev`)).toBe(1);
    expect(await scoped("ci_variables", `env:${repo.id}:dev`)).toBe(1);
    expect(
      await count(stub, "SELECT count(*) AS n FROM ci_environment_refs WHERE name_key = 'prod'"),
    ).toBe(0);
    expect(
      await count(stub, "SELECT count(*) AS n FROM ci_environment_refs WHERE name_key = 'dev'"),
    ).toBe(1);
  });
});

describe("a write to an environment paused between preparation and commit", () => {
  it("lands nothing once the environment was deleted: 404", async () => {
    const { owner, repo, path, stub } = await userRepo();
    await putEnv(owner, path, "prod");
    atCommit((account) =>
      account.ciDeleteEnvironment({ principalId: owner.principalId }, repo.id, "prod"),
    );
    expect(await json(putEnvSecret(owner, path, "prod", "LATE", secretValue()))).toMatchObject({
      status: 404,
      body: { code: "environment_not_found" },
    });
    expect(await count(stub, "SELECT count(*) AS n FROM ci_secrets")).toBe(0);
  });

  it("lands nothing once the environment was deleted and made again: 409", async () => {
    const { owner, repo, path, stub } = await userRepo();
    await putEnv(owner, path, "prod");
    const actor = { principalId: owner.principalId };
    const replace = (account: OrgDO) => {
      account.ciDeleteEnvironment(actor, repo.id, "prod");
      account.ciPutEnvironment(actor, repo.id, "prod", undefined);
    };
    atCommit(replace);
    expect(await json(putEnvSecret(owner, path, "prod", "LATE", secretValue()))).toMatchObject({
      status: 409,
      body: { code: "environment_changed" },
    });
    atCommit(replace);
    expect(
      await json(
        api("POST", `${envPath(path, "prod")}/variables`, owner.token, {
          name: "LATE",
          value: "v",
        }),
      ),
    ).toMatchObject({ status: 409, body: { code: "environment_changed" } });
    expect(await count(stub, "SELECT count(*) AS n FROM ci_secrets")).toBe(0);
    expect(await count(stub, "SELECT count(*) AS n FROM ci_variables")).toBe(0);
  });

  it("changes no variable of the environment made again: a PATCH answers 409", async () => {
    const { owner, repo, path, stub } = await userRepo();
    await putEnv(owner, path, "prod");
    const vars = `${envPath(path, "prod")}/variables`;
    expect((await api("POST", vars, owner.token, { name: "V", value: "old" })).status).toBe(201);
    const actor = { principalId: owner.principalId };
    atCommit(async (account) => {
      account.ciDeleteEnvironment(actor, repo.id, "prod");
      account.ciPutEnvironment(actor, repo.id, "prod", undefined);
      const seeded = await account.ciCreateVariable({
        actor,
        scope: `env:${repo.id}:prod`,
        name: "V",
        value: "replacement",
      });
      expect(seeded.ok).toBe(true);
    });
    expect(await json(api("PATCH", `${vars}/V`, owner.token, { value: "late" }))).toMatchObject({
      status: 409,
      body: { code: "environment_changed" },
    });
    expect(
      await inAccount(stub, (sql) =>
        sql.exec<{ value: string }>("SELECT value FROM ci_variables").toArray(),
      ),
    ).toEqual([{ value: "replacement" }]);
  });
});

describe("a repository leaving the account", () => {
  async function orgWithEnvironments() {
    const owner = await user();
    const org = await newOrg(admin, owner);
    const leaving = await orgRepoOf(owner, org.login);
    const staying = await orgRepoOf(owner, org.login);
    for (const repo of [leaving, staying]) {
      const path = `/repos/${org.login}/${repo.name}`;
      await putEnv(owner, path, "prod", CUSTOM);
      await api("POST", `${envPath(path, "prod")}/deployment-branch-policies`, owner.token, {
        name: "main",
      });
      expect((await putEnvSecret(owner, path, "prod", "S", secretValue())).status).toBe(201);
      await api("POST", `${envPath(path, "prod")}/variables`, owner.token, {
        name: "V",
        value: "v",
      });
      expect((await putSecret(owner, path, "OWN", secretValue())).status).toBe(201);
    }
    return { leaving, staying, stub: env.ORG.getByName(org.id) };
  }

  const held = (stub: DurableObjectStub<OrgDO>, repoId: string) =>
    inAccount(stub, (sql) => {
      const n = (q: string, ...b: unknown[]) => sql.exec<{ n: number }>(q, ...b).one().n;
      const scope = `env:${repoId}:prod`;
      return {
        environments: n("SELECT count(*) AS n FROM ci_environments WHERE repo_id = ?", repoId),
        refs: n("SELECT count(*) AS n FROM ci_environment_refs WHERE repo_id = ?", repoId),
        secrets: n("SELECT count(*) AS n FROM ci_secrets WHERE scope IN (?, ?)", scope, repoId),
        variables: n("SELECT count(*) AS n FROM ci_variables WHERE scope = ?", scope),
      };
    });
  const everything = { environments: 1, refs: 1, secrets: 2, variables: 1 };
  const nothing = { environments: 0, refs: 0, secrets: 0, variables: 0 };

  it("by transfer takes its environments and everything under them, and no other repository's", async () => {
    const { leaving, staying, stub } = await orgWithEnvironments();
    expect(await held(stub, leaving.id)).toEqual(everything);
    await stub.releaseRepo(uniqueId("trf"), leaving.id);
    expect(await held(stub, leaving.id)).toEqual(nothing);
    expect(await held(stub, staying.id)).toEqual(everything);
    expect(await stub.ciEnvironments(leaving.id, 1, 30)).toMatchObject({ ok: false, status: 404 });
  });

  it("by deletion takes the same", async () => {
    const { leaving, staying, stub } = await orgWithEnvironments();
    await stub.forgetRepo(leaving.id);
    expect(await held(stub, leaving.id)).toEqual(nothing);
    expect(await held(stub, staying.id)).toEqual(everything);
  });

  it("visits only its own scopes' rows: a repository id that extends another's is not in its range", async () => {
    const owner = await user();
    const stub = env.ORG.getByName(owner.principalId);
    const repo = await repoOf(owner.principalId);
    await putEnv(owner, `/repos/${owner.handle}/${repo.name}`, "prod");
    const longer = `${repo.id}x`;
    await inAccount(stub, (sql) => {
      for (const scope of [`env:${longer}:prod`, `env:${repo.id}:prod`])
        sql.exec(
          `INSERT INTO ci_variables (scope, name, value, created_at, updated_at) VALUES (?, 'V', 'v', 0, 0)`,
          scope,
        );
    });
    await stub.forgetRepo(repo.id);
    expect(
      await count(
        stub,
        "SELECT count(*) AS n FROM ci_variables WHERE scope = ?",
        `env:${longer}:prod`,
      ),
    ).toBe(1);
    expect(
      await count(
        stub,
        "SELECT count(*) AS n FROM ci_variables WHERE scope = ?",
        `env:${repo.id}:prod`,
      ),
    ).toBe(0);
  });
});

describe("environment access", () => {
  it("is for repository administrators: a writer gets nothing", async () => {
    const { owner, path } = await userRepo();
    await putEnv(owner, path, "prod");
    const writer = await user();
    const added = await api("PUT", `${path}/collaborators/${writer.handle}`, owner.token, {
      permission: "push",
    });
    expect(added.status).toBeLessThan(300);
    for (const [method, sub] of [
      ["GET", ""],
      ["PUT", ""],
      ["GET", "/secrets"],
      ["GET", "/variables"],
      ["GET", "/deployment-branch-policies"],
    ] as const)
      expect(
        await json(
          api(
            method,
            `${envPath(path, "prod")}${sub}`,
            writer.token,
            method === "PUT" ? {} : undefined,
          ),
        ),
        `${method} ${sub}`,
      ).toMatchObject({ status: 404, body: { code: "repo_not_found" } });
  });
});
