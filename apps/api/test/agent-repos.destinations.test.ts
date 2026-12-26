import {
  createExecutionContext,
  runInDurableObject,
  waitOnExecutionContext,
} from "cloudflare:test";
import { env } from "cloudflare:workers";
import { uniqueId } from "@fyrden/testing";
import { beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import type { OrgDO } from "../src/do/OrgDO.js";
import { AGENT_REPO_DEFAULTS } from "../src/repos/agent-limits.js";
import { agentFor, delegate } from "./helpers/agents.js";
import { api, json, user, type Who } from "./helpers/api.js";
import { ORIGIN } from "./helpers/git-http.js";

type Repo = { id: string; name: string; owner: string; expires_at: number | null };
type Answer = Repo & { code?: string; detail?: string };

const DAY_MS = 24 * 60 * 60 * 1000;
const SCOPES = ["repos:create", "contents:write"];

let admin: Who;
let owner: Who;
let org: string;
let orgTemplate: string;
let ownTemplate: string;

async function newOrg(of: Who): Promise<string> {
  const login = uniqueId("org").slice(0, 39);
  const made = await api("POST", "/admin/organizations", admin.token, { login, admin: of.handle });
  expect(made.status).toBe(201);
  return login;
}

async function templateIn(account: string, create: string): Promise<string> {
  const name = uniqueId("tpl");
  expect((await api("POST", create, owner.token, { name })).status).toBe(201);
  const path = `/repos/${account}/${name}`;
  const file = { message: "a", content: btoa("a") };
  expect((await api("PUT", `${path}/contents/a.txt`, owner.token, file)).status).toBe(200);
  expect((await api("PATCH", path, owner.token, { is_template: true })).status).toBe(200);
  return path;
}

async function orgAgent(login: string, scopes: string[]) {
  const agent = await json<{ id: string; handle: string }>(
    api("POST", "/agents", owner.token, { handle: uniqueId("bot").slice(0, 39), org: login }),
  );
  expect(agent.status).toBe(201);
  const own = await json<{ token: string }>(
    api("POST", `/agents/${agent.body.handle}/tokens`, owner.token, {}),
  );
  const under = await delegate(owner, agent.body.handle, own.body.token, { scopes });
  return { ...agent.body, own: own.body.token, ...under };
}

async function outsidersAgentForOwner(scopes: string[]) {
  const outsider = await user();
  const theirs = await agentFor(outsider, ["metadata:read"]);
  return { ...theirs, ...(await delegate(owner, theirs.handle, theirs.own, { scopes })) };
}

/**
 * A member's and a template reader's place in the organization for an
 * agent itself, put in directly (the API gives an agent neither): only the
 * rule on its own token can refuse it then.
 */
async function grantReadDirectly(agent: { id: string; handle: string }) {
  const account = await idOf("SELECT id FROM principals WHERE handle = ?", org);
  const repo = await idOf("SELECT id FROM repos WHERE name = ?", orgTemplate.split("/").at(-1));
  const { epoch, version } = await runInDurableObject(
    env.ORG.getByName(account),
    (_: OrgDO, state) => {
      const { sql } = state.storage;
      sql.exec(
        "INSERT INTO members (principal_id, handle, role, added_at) VALUES (?, ?, 'member', 0)",
        agent.id,
        agent.handle,
      );
      sql.exec(
        "INSERT INTO collaborators (repo_id, principal_id, handle, role, added_at) VALUES (?, ?, ?, 'read', 0)",
        repo,
        agent.id,
        agent.handle,
      );
      return sql
        .exec<{ epoch: number; version: number }>(
          "UPDATE org_meta SET acl_version = acl_version + 1 RETURNING epoch_gen AS epoch, acl_version AS version",
        )
        .one();
    },
  );
  await env.REPO.getByName(repo).invalidateAcl(account, epoch, version);
}

async function idOf(sql: string, value: string | undefined): Promise<string> {
  const row = await env.DIRECTORY.prepare(sql).bind(value).first<{ id: string }>();
  if (!row) throw new Error(`nothing for ${value}`);
  return row.id;
}

const createIn = (token: string, login: string, body: Record<string, unknown> = {}) =>
  json<Answer>(api("POST", `/orgs/${login}/repos`, token, { name: uniqueId("r"), ...body }));

const generateFrom = (template: string, token: string, body: Record<string, unknown> = {}) =>
  json<Answer>(api("POST", `${template}/generate`, token, { name: uniqueId("g"), ...body }));

const WAYS = [
  ["orgs.repos.create", createIn],
  [
    "repos.generate",
    (token: string, login: string, body: Record<string, unknown> = {}) =>
      generateFrom(orgTemplate, token, { owner: login, ...body }),
  ],
] as const;

const creationAudit = (id: string) =>
  env.DIRECTORY.prepare(
    "SELECT actor_id, act_chain FROM audit_log WHERE action = 'repo.create' AND target_id = ?",
  )
    .bind(id)
    .all();

async function setUp() {
  admin = await user(true);
  owner = await user();
  org = await newOrg(owner);
  orgTemplate = await templateIn(org, `/orgs/${org}/repos`);
  ownTemplate = await templateIn(owner.handle, "/user/repos");
}

describe.each(WAYS)("%s by an agent", (_, make) => {
  beforeAll(setUp);

  it.each([
    ["the user's", () => agentFor(owner, SCOPES)],
    ["the organization's", () => orgAgent(org, SCOPES)],
  ])("creates in the organization, expiring and audited: %s agent", async (_, agentOf) => {
    const agent = await agentOf();
    const before = Date.now();
    const made = await make(agent.delegated, org);
    expect(made).toMatchObject({ status: 201, body: { owner: org } });
    expect(made.body.expires_at).toBeGreaterThanOrEqual(before + AGENT_REPO_DEFAULTS.ttlMs);
    expect(made.body.expires_at).toBeLessThanOrEqual(Date.now() + AGENT_REPO_DEFAULTS.ttlMs);
    expect((await creationAudit(made.body.id)).results).toEqual([
      { actor_id: agent.id, act_chain: JSON.stringify([agent.id]) },
    ]);
  });

  it("keeps an expiry it gives; it may move it, only a person clears it", async () => {
    const agent = await agentFor(owner, [...SCOPES, "administration:write"]);
    const at = Date.now() + 3 * DAY_MS;
    const made = await make(agent.delegated, org, { expires_at: at });
    expect(made).toMatchObject({ status: 201, body: { expires_at: at } });
    const path = `/repos/${org}/${made.body.name}`;
    expect(
      await json(api("PATCH", path, agent.delegated, { expires_at: at + DAY_MS })),
    ).toMatchObject({ status: 200, body: { expires_at: at + DAY_MS } });
    expect(await json(api("PATCH", path, agent.delegated, { expires_at: null }))).toMatchObject({
      status: 403,
      body: {
        code: "forbidden",
        detail: expect.stringContaining("a person who administers it may"),
      },
    });
    expect(await json(api("PATCH", path, owner.token, { expires_at: null }))).toMatchObject({
      status: 200,
      body: { expires_at: null },
    });
  });

  it("leaves a person's repository without an expiry, and audited as theirs", async () => {
    const made = await make(owner.token, org);
    expect(made).toMatchObject({ status: 201, body: { expires_at: null } });
    expect((await creationAudit(made.body.id)).results).toEqual([
      { actor_id: owner.principalId, act_chain: null },
    ]);
  });

  it("answers an organization its owner is not in as a missing one", async () => {
    const other = await newOrg(owner);
    const missing = uniqueId("none").slice(0, 39);
    const refusal = (login: string) => ({
      status: 404,
      body: { code: "org_not_found", detail: `No organization ${login} was found.` },
    });
    const ours = await orgAgent(org, SCOPES);
    expect(await make(ours.delegated, other)).toMatchObject(refusal(other));
    expect(await make(ours.delegated, missing)).toMatchObject(refusal(missing));
  });

  it("is refused an agent's own token, whoever owns the agent", async () => {
    const refused = { status: 403, body: { code: "forbidden" } };
    for (const agent of [await agentFor(owner, SCOPES), await orgAgent(org, SCOPES)]) {
      await grantReadDirectly(agent);
      const own = await make(agent.own, org);
      expect(own).toMatchObject(refused);
      expect(own.body.detail).toContain("under a delegation grant");
    }
  });

  it("needs repos:create in the grant, and a grant without a repository list", async () => {
    const without = await agentFor(owner, ["contents:write"]);
    expect(await make(without.delegated, org)).toMatchObject({
      status: 403,
      body: { code: "missing_permission" },
    });
    const limited = await agentFor(owner, SCOPES, [orgTemplate.replace("/repos/", "")]);
    const refused = await make(limited.delegated, org);
    expect(refused).toMatchObject({ status: 403, body: { code: "forbidden" } });
    expect(refused.body.detail).toContain("limited to repositories");
  });

  it("stops at the organization's limit", async () => {
    const full = await newOrg(owner);
    const agent = await agentFor(owner, SCOPES);
    expect(
      (await api("PUT", `/admin/accounts/${full}/quota`, admin.token, { max_repos: 1 })).status,
    ).toBe(200);
    expect((await make(agent.delegated, full)).status).toBe(201);
    const second = await make(agent.delegated, full);
    expect(second).toMatchObject({ status: 403, body: { code: "quota_exceeded" } });
    expect(second.body.detail).toContain(full);
  });
});

describe("repositories agents create across accounts", () => {
  beforeAll(setUp);

  it("are generated into the user's account by the user's agent", async () => {
    const agent = await agentFor(owner, SCOPES);
    const made = await generateFrom(ownTemplate, agent.delegated);
    expect(made).toMatchObject({ status: 201, body: { owner: owner.handle } });
    expect(made.body.expires_at).toBeGreaterThan(Date.now());
    expect(
      await generateFrom(ownTemplate, agent.delegated, { owner: owner.handle.toUpperCase() }),
    ).toMatchObject({ status: 201, body: { owner: owner.handle } });
    expect(
      await generateFrom(ownTemplate, agent.delegated, { description: " From the template " }),
    ).toMatchObject({ status: 201, body: { description: "From the template" } });
  });

  it("stay within the agent's owner's rights in the user's own account too", async () => {
    const ours = await orgAgent(org, SCOPES);
    expect(await generateFrom(orgTemplate, ours.delegated)).toMatchObject({
      status: 403,
      body: {
        code: "forbidden",
        detail: `You may not create repositories for ${owner.handle}.`,
      },
    });
  });

  it("stay within the rights of an agent's owner who only belongs to the organization", async () => {
    const foreign = await outsidersAgentForOwner(SCOPES);
    expect(await createIn(foreign.delegated, org)).toMatchObject({
      status: 404,
      body: { code: "org_not_found" },
    });
    const outsider = await user();
    expect(
      (await api("PUT", `/orgs/${org}/memberships/${outsider.handle}`, owner.token, {})).status,
    ).toBe(200);
    const theirs = await agentFor(outsider, ["metadata:read"]);
    const acting = await delegate(owner, theirs.handle, theirs.own, { scopes: SCOPES });
    expect((await createIn(acting.delegated, org)).status).toBe(201);
    expect(await generateFrom(orgTemplate, acting.delegated, { owner: org })).toMatchObject({
      status: 403,
      body: { code: "missing_permission" },
    });
  });

  it("are generated only with contents:write in the grant", async () => {
    const reading = await agentFor(owner, ["repos:create", "contents:read"]);
    for (const body of [{}, { owner: org }])
      expect(await generateFrom(orgTemplate, reading.delegated, body)).toMatchObject({
        status: 403,
        body: { code: "missing_permission" },
      });
    expect((await createIn(reading.delegated, org)).status).toBe(201);
  });

  it("count together against the agent's limit, whichever account holds them", async () => {
    const agent = await agentFor(owner, SCOPES);
    const post = async (path: string, body: Record<string, unknown> = {}) => {
      const ctx = createExecutionContext();
      const res = await createApp().fetch(
        new Request(`${ORIGIN}/api${path}`, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${agent.delegated}`,
            "Content-Type": "application/json",
            "Idempotency-Key": crypto.randomUUID(),
          },
          body: JSON.stringify({ name: uniqueId("n"), ...body }),
        }),
        { ...env, QUOTA_AGENT_MAX_REPOS: "3" },
        ctx,
      );
      await waitOnExecutionContext(ctx);
      return { status: res.status, body: await res.json<Answer>() };
    };
    expect((await post("/user/repos")).status).toBe(201);
    expect((await post(`/orgs/${org}/repos`)).status).toBe(201);
    expect((await post(`${orgTemplate}/generate`, { owner: org })).status).toBe(201);
    for (const refused of [
      await post("/user/repos"),
      await post(`/orgs/${org}/repos`),
      await post(`${orgTemplate}/generate`, { owner: org }),
      await post(`${ownTemplate}/generate`),
    ]) {
      expect(refused).toMatchObject({ status: 403, body: { code: "quota_exceeded" } });
      expect(refused.body.detail).toContain("agent");
    }
  });

  it("start with a commit by the agent, for the user, under the grant", async () => {
    const agent = await orgAgent(org, SCOPES);
    const made = await generateFrom(orgTemplate, agent.delegated, { owner: org });
    expect(made.status).toBe(201);
    const { body } = await json<{
      commits: { commit: { message: string; author: { name: string } } }[];
    }>(api("GET", `/repos/${org}/${made.body.name}/commits`, owner.token));
    expect(body.commits).toHaveLength(1);
    expect(body.commits[0]?.commit.author.name).toBe(agent.handle);
    expect(body.commits[0]?.commit.message).toContain(`Co-authored-by: ${owner.handle} <`);
    const audit = await runInDurableObject(env.REPO.getByName(made.body.id), (_, state) =>
      state.storage.sql
        .exec("SELECT actor_id, act_chain, grant_id FROM audit_log WHERE action = 'refs.update'")
        .toArray(),
    );
    expect(audit).toEqual([
      {
        actor_id: owner.principalId,
        act_chain: JSON.stringify([agent.id]),
        grant_id: agent.grantId,
      },
    ]);
  });
});
