import { env, exports } from "cloudflare:workers";
import { uniqueId } from "@fyrden/testing";
import { describe, expect, it } from "vitest";
import { advanceTransfer } from "../src/repos/transfer.js";
import { api, json, user, type Who } from "./helpers/api.js";
import { inAccount, newOrg, orgRepoOf } from "./helpers/ci-secrets.js";
import { ciRepo } from "./helpers/ci-triggers.js";

/** The deployment's value in this suite: `FYRDEN_CI_RUN_RETENTION_DAYS` is not set. */
const DEPLOYMENT = 90;

type Retention = { days: number; maximum_allowed_days: number; inherited: boolean };

const RETENTION = "actions/permissions/artifact-and-log-retention";

const get = (who: Who, path: string) =>
  json<Retention>(api("GET", `${path}/${RETENTION}`, who.token));
async function put(who: Who, path: string, days: number) {
  const res = await api("PUT", `${path}/${RETENTION}`, who.token, { days });
  const text = await res.text();
  return { status: res.status, body: text ? (JSON.parse(text) as unknown) : null };
}
const clear = (who: Who, path: string) => api("DELETE", `${path}/${RETENTION}`, who.token);

async function orgWithRepo() {
  const owner = await user();
  const org = await newOrg(await user(true), owner);
  const repo = await orgRepoOf(owner, org.login);
  return {
    owner,
    org,
    repo,
    orgPath: `/orgs/${org.login}`,
    repoPath: `/repos/${org.login}/${repo.name}`,
  };
}

describe("a repository's retention", () => {
  it("is the deployment's, inherited, until something sets one", async () => {
    const f = await ciRepo();
    const got = await get(f.owner, f.path);
    expect(got.status).toBe(200);
    expect(got.body).toEqual({
      days: DEPLOYMENT,
      maximum_allowed_days: DEPLOYMENT,
      inherited: true,
    });
  });

  it("is set from 7 days to the deployment's in a user's namespace, and refused past either", async () => {
    const f = await ciRepo();
    for (const days of [6, DEPLOYMENT + 1, 401, 0, -1, 2 ** 53, -(2 ** 53), 1e300]) {
      const refused = await put(f.owner, f.path, days);
      expect(refused.status, `${days}`).toBe(422);
      expect(refused.body).toMatchObject({ code: "invalid_retention" });
      expect(JSON.stringify(refused.body)).toContain(`from 7 to ${DEPLOYMENT}`);
      expect(JSON.stringify(refused.body)).not.toContain("organization");
    }
    expect((await put(f.owner, f.path, 7)).status).toBe(204);
    expect((await get(f.owner, f.path)).body).toEqual({
      days: 7,
      maximum_allowed_days: DEPLOYMENT,
      inherited: false,
    });
    expect((await put(f.owner, f.path, DEPLOYMENT)).status).toBe(204);
    expect((await get(f.owner, f.path)).body.days).toBe(DEPLOYMENT);
  });

  it("is refused a fraction of a day, as invalid input", async () => {
    const f = await ciRepo();
    expect((await put(f.owner, f.path, 7.5)).status).toBe(422);
  });

  it("is at most the organization's, the refusal naming it", async () => {
    const f = await orgWithRepo();
    expect((await put(f.owner, f.orgPath, 30)).status).toBe(204);
    expect((await get(f.owner, f.repoPath)).body).toEqual({
      days: 30,
      maximum_allowed_days: 30,
      inherited: true,
    });
    const refused = await put(f.owner, f.repoPath, 31);
    expect(refused.status).toBe(422);
    expect(refused.body).toMatchObject({ code: "invalid_retention" });
    expect(JSON.stringify(refused.body)).toContain("from 7 to 30");
    expect((await put(f.owner, f.repoPath, 30)).status).toBe(204);
    expect((await put(f.owner, f.repoPath, 14)).status).toBe(204);
    expect((await get(f.owner, f.repoPath)).body).toEqual({
      days: 14,
      maximum_allowed_days: 30,
      inherited: false,
    });
  });

  it("is clamped, never rewritten, when the organization lowers its own below it", async () => {
    const f = await orgWithRepo();
    expect((await put(f.owner, f.repoPath, 60)).status).toBe(204);
    expect((await put(f.owner, f.orgPath, 10)).status).toBe(204);
    expect((await get(f.owner, f.repoPath)).body).toEqual({
      days: 10,
      maximum_allowed_days: 10,
      inherited: false,
    });
    const stored = await inAccount(env.ORG.getByName(f.org.id), (sql) =>
      sql.exec("SELECT days FROM ci_retention WHERE scope = ?", f.repo.id).toArray(),
    );
    expect(stored).toEqual([{ days: 60 }]);
    expect((await put(f.owner, f.orgPath, 80)).status).toBe(204);
    expect((await get(f.owner, f.repoPath)).body.days).toBe(60);
  });

  it("goes back to inheriting when cleared, and clearing none answers the same", async () => {
    const f = await orgWithRepo();
    expect((await put(f.owner, f.orgPath, 20)).status).toBe(204);
    expect((await put(f.owner, f.repoPath, 8)).status).toBe(204);
    expect((await clear(f.owner, f.repoPath)).status).toBe(204);
    expect((await get(f.owner, f.repoPath)).body).toEqual({
      days: 20,
      maximum_allowed_days: 20,
      inherited: true,
    });
    expect((await clear(f.owner, f.repoPath)).status).toBe(204);
  });

  it("is an administrator's: a member who may write is refused", async () => {
    const f = await orgWithRepo();
    const member = await user();
    expect(
      (
        await api("PUT", `/orgs/${f.org.login}/memberships/${member.handle}`, f.owner.token, {
          role: "member",
        })
      ).status,
    ).toBeLessThan(300);
    expect(
      (
        await api("PUT", `${f.repoPath}/collaborators/${member.handle}`, f.owner.token, {
          permission: "push",
        })
      ).status,
    ).toBeLessThan(300);
    // A repository's administrator settings are hidden from those who may not change them.
    expect((await get(member, f.repoPath)).body).toMatchObject({ code: "repo_not_found" });
    expect((await put(member, f.repoPath, 30)).status).toBe(404);
    expect((await clear(member, f.repoPath)).status).toBe(404);
    expect((await get(member, f.orgPath)).status).toBe(403);
    expect((await put(member, f.orgPath, 30)).status).toBe(403);
  });

  it("stays behind when the repository moves to another account, and does not come back with it", async () => {
    const f = await ciRepo();
    const org = await newOrg(await user(true), f.owner);
    expect((await put(f.owner, f.path, 9)).status).toBe(204);
    const moved = async (from: string, to: string) => {
      const started = await json<{ state: string }>(
        api("POST", `${from}/transfer`, f.owner.token, { new_owner: to }),
      );
      expect(started.status).toBeLessThan(300);
      if (started.body.state !== "transferred")
        expect(await advanceTransfer(env, f.repo.id)).toMatchObject({ state: "transferred" });
    };
    await moved(f.path, org.login);
    const there = `/repos/${org.login}/${f.repo.name}`;
    expect((await get(f.owner, there)).body).toMatchObject({ days: DEPLOYMENT, inherited: true });
    expect((await put(f.owner, there, 12)).status).toBe(204);
    await moved(there, f.owner.handle);
    expect((await get(f.owner, f.path)).body).toMatchObject({ days: DEPLOYMENT, inherited: true });
    const left = await inAccount(env.ORG.getByName(org.id), (sql) =>
      sql.exec("SELECT days FROM ci_retention WHERE scope = ?", f.repo.id).toArray(),
    );
    expect(left).toEqual([]);
  });
});

describe("the account object", () => {
  it("refuses a repository of another account, read or written; an account never recorded sets nothing", async () => {
    const mine = await orgWithRepo();
    const theirs = await orgWithRepo();
    const stub = env.ORG.getByName(mine.org.id);
    const actor = { principalId: mine.owner.principalId };
    expect(await stub.ciRetentionFor(theirs.repo.id)).toMatchObject({ code: "repo_not_found" });
    expect(await stub.ciRetention(theirs.repo.id)).toMatchObject({ code: "repo_not_found" });
    expect(await stub.ciSetRetention(actor, theirs.repo.id, 30)).toMatchObject({
      code: "repo_not_found",
    });
    expect(await stub.ciClearRetention(actor, theirs.repo.id)).toMatchObject({
      code: "repo_not_found",
    });
    expect(await stub.ciRetentionFor(mine.repo.id)).toEqual({
      ok: true,
      value: { org: null, repo: null },
    });
    const never = env.ORG.getByName(uniqueId("usr"));
    expect(await never.ciRetentionFor(mine.repo.id)).toEqual({
      ok: true,
      value: { org: null, repo: null },
    });
  });
});

describe("an organization's retention", () => {
  it("is set up to the deployment's, refused past it, and cleared back to it", async () => {
    const f = await orgWithRepo();
    expect((await get(f.owner, f.orgPath)).body).toEqual({
      days: DEPLOYMENT,
      maximum_allowed_days: DEPLOYMENT,
      inherited: true,
    });
    const refused = await put(f.owner, f.orgPath, DEPLOYMENT + 1);
    expect(refused.status).toBe(422);
    expect(JSON.stringify(refused.body)).toContain(`from 7 to ${DEPLOYMENT}`);
    expect((await put(f.owner, f.orgPath, 6)).status).toBe(422);
    expect((await put(f.owner, f.orgPath, 45)).status).toBe(204);
    expect((await get(f.owner, f.orgPath)).body).toEqual({
      days: 45,
      maximum_allowed_days: DEPLOYMENT,
      inherited: false,
    });
    expect((await clear(f.owner, f.orgPath)).status).toBe(204);
    expect((await get(f.owner, f.orgPath)).body.inherited).toBe(true);
  });

  it("does not exist for a user's namespace", async () => {
    const owner = await user();
    const got = await get(owner, `/orgs/${owner.handle}`);
    expect(got.status).toBe(404);
    expect(got.body).toMatchObject({ code: "not_an_org" });
  });

  it("writes an audit row for a change, none for clearing nothing", async () => {
    const f = await orgWithRepo();
    expect((await put(f.owner, f.orgPath, 30)).status).toBe(204);
    expect((await put(f.owner, f.repoPath, 20)).status).toBe(204);
    expect((await clear(f.owner, f.repoPath)).status).toBe(204);
    expect((await clear(f.owner, f.repoPath)).status).toBe(204);
    const stub = env.ORG.getByName(f.org.id);
    await stub.deliverAudit();
    const { results } = await env.DIRECTORY.prepare(
      "SELECT action, details FROM audit_log WHERE target_id = ? AND action LIKE 'ci.retention.%' ORDER BY seq",
    )
      .bind(f.org.id)
      .all<{ action: string; details: string }>();
    const audited = results.map((r) => [r.action, JSON.parse(r.details)]);
    expect(audited).toEqual([
      ["ci.retention.set", { scope: "org", days: 30 }],
      ["ci.retention.set", { scope: f.repo.id, days: 20 }],
      ["ci.retention.clear", { scope: f.repo.id }],
    ]);
  });
});

describe("the MCP tools", () => {
  it("answer what REST answers", async () => {
    const f = await orgWithRepo();
    const call = async (name: string, args: Record<string, unknown>) => {
      const res = await exports.default.fetch("https://fyrden.test/mcp", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${f.owner.token}`,
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
          "MCP-Protocol-Version": "2026-07-28",
          "Mcp-Method": "tools/call",
          "Mcp-Name": name,
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: {
            name,
            arguments: args,
            _meta: {
              "io.modelcontextprotocol/protocolVersion": "2026-07-28",
              "io.modelcontextprotocol/clientInfo": { name: "fyrden-test", version: "0.0.0" },
              "io.modelcontextprotocol/clientCapabilities": {},
            },
          },
        }),
      });
      const text = await res.text();
      return JSON.parse(text.startsWith("{") ? text : (text.split("data: ")[1] ?? "{}"));
    };
    const repoArgs = { owner: f.org.login, repo: f.repo.name };
    expect((await call("set_org_actions_retention", { org: f.org.login, days: 21 })).error).toBe(
      undefined,
    );
    const refused = await call("set_repo_actions_retention", { ...repoArgs, days: 22 });
    expect(refused.result?.isError).toBe(true);
    expect(JSON.stringify(refused.result)).toContain("from 7 to 21");
    expect((await call("set_repo_actions_retention", { ...repoArgs, days: 15 })).error).toBe(
      undefined,
    );
    const viaMcp = await call("get_repo_actions_retention", repoArgs);
    expect(viaMcp.result.structuredContent).toEqual((await get(f.owner, f.repoPath)).body);
    expect(viaMcp.result.structuredContent).toEqual({
      days: 15,
      maximum_allowed_days: 21,
      inherited: false,
    });
    await call("delete_repo_actions_retention", repoArgs);
    expect(
      (await call("get_org_actions_retention", { org: f.org.login })).result.structuredContent,
    ).toEqual({ days: 21, maximum_allowed_days: DEPLOYMENT, inherited: false });
    expect((await get(f.owner, f.repoPath)).body.inherited).toBe(true);
  });
});
