// A repository administrator lists the repository's action bindings and
// clears one, audited, only while the repository is as the request was
// authorized for it.
import { env } from "cloudflare:workers";
import { uniqueId } from "@fyrden/testing";
import { afterEach, describe, expect, it } from "vitest";
import { actionsAccessHooks } from "../src/repos/actions-access.js";
import { api, json, user } from "./helpers/api.js";
import { type OrgFixture, orgRepo, siblingRepo } from "./helpers/runners.js";

afterEach(() => {
  delete actionsAccessHooks.afterAuthorize;
});

const bind = (consumer: string, owner: string, name: string, repoId: string | null, at = 5) =>
  env.DIRECTORY.prepare(
    "INSERT INTO ci_action_bindings (consumer_repo_id, owner, name, repo_id, bound_at) VALUES (?, ?, ?, ?, ?)",
  )
    .bind(consumer, owner, name, repoId, at)
    .run();

const path = (f: OrgFixture) => `/repos/${f.org.login}/${f.repo.name}/actions/action-bindings`;

const remaining = async (consumer: string) =>
  (
    await env.DIRECTORY.prepare(
      "SELECT owner, name FROM ci_action_bindings WHERE consumer_repo_id = ? ORDER BY owner, name",
    )
      .bind(consumer)
      .all<{ owner: string; name: string }>()
  ).results;

const audited = async (repoId: string) =>
  (
    await env.DIRECTORY.prepare(
      "SELECT actor_id, details FROM audit_log WHERE action = 'repo.actions_binding_delete' AND target_id = ?",
    )
      .bind(repoId)
      .all<{ actor_id: string; details: string }>()
  ).results.map((r) => ({ actor: r.actor_id, details: JSON.parse(r.details) as unknown }));

describe("repos.actions.bindings", () => {
  it("lists every binding of the repository, github.com and forge alike", async () => {
    const f = await orgRepo();
    expect(await json(api("GET", path(f), f.owner.token))).toEqual({
      status: 200,
      body: { total_count: 0, bindings: [] },
    });
    await bind(f.repo.id, "actions", "checkout", null, 7);
    await bind(f.repo.id, f.org.login, f.repo.name, f.repo.id, 9);
    await bind(uniqueId("rep"), "actions", "setup-node", null);
    expect(await json(api("GET", path(f), f.owner.token))).toEqual({
      status: 200,
      body: {
        total_count: 2,
        bindings: [
          {
            owner: "actions",
            name: "checkout",
            source: "github",
            repository_id: null,
            bound_at: 7,
          },
          {
            owner: f.org.login,
            name: f.repo.name,
            source: "forge",
            repository_id: f.repo.id,
            bound_at: 9,
          },
        ].sort((a, b) => (a.owner < b.owner ? -1 : 1)),
      },
    });
  });

  it("lists a binding as unavailable exactly when its jobs would fail", async () => {
    const f = await orgRepo();
    const shared = await siblingRepo(f);
    const unshared = await siblingRepo(f);
    const renamed = await siblingRepo(f);
    const share = await api(
      "PUT",
      `/repos/${f.org.login}/${shared.repo.name}/actions/permissions/access`,
      f.owner.token,
      { access_level: "organization" },
    );
    expect(share.status).toBe(204);
    await bind(f.repo.id, f.org.login, shared.repo.name, shared.repo.id, 1);
    await bind(f.repo.id, f.org.login, unshared.repo.name, unshared.repo.id, 2);
    await bind(f.repo.id, f.org.login, renamed.repo.name, renamed.repo.id, 3);
    const rename = await api("PATCH", `/repos/${f.org.login}/${renamed.repo.name}`, f.owner.token, {
      name: uniqueId("moved"),
    });
    expect(rename.status).toBe(200);
    const listed = await json<{
      bindings: { name: string; source: string; repository_id: string | null }[];
    }>(api("GET", path(f), f.owner.token));
    const byName = new Map(listed.body.bindings.map((b) => [b.name, b]));
    expect(
      byName.get(shared.repo.name.toLowerCase()) ?? byName.get(shared.repo.name),
    ).toMatchObject({
      source: "forge",
      repository_id: shared.repo.id,
    });
    for (const gone of [unshared, renamed])
      expect(byName.get(gone.repo.name.toLowerCase()) ?? byName.get(gone.repo.name)).toMatchObject({
        source: "unavailable",
        repository_id: null,
      });
  });

  it("names no deleted repository a binding holds", async () => {
    const f = await orgRepo();
    const removed = await siblingRepo(f);
    await env.DIRECTORY.prepare("UPDATE repos SET state = 'deleted' WHERE id = ?")
      .bind(removed.repo.id)
      .run();
    await bind(f.repo.id, f.org.login, removed.repo.name, removed.repo.id, 6);
    const listed = await json<{ bindings: unknown[] }>(api("GET", path(f), f.owner.token));
    expect(listed.body.bindings).toEqual([
      {
        owner: f.org.login,
        name: removed.repo.name,
        source: "unavailable",
        repository_id: null,
        bound_at: 6,
      },
    ]);
  });

  it("names no repository a binding holds outside the repository's account", async () => {
    const f = await orgRepo();
    const elsewhere = await orgRepo();
    await bind(f.repo.id, elsewhere.org.login, "tools", elsewhere.repo.id, 3);
    await bind(f.repo.id, f.org.login, "gone", uniqueId("rep"), 4);
    await bind(f.repo.id, f.org.login, f.repo.name, f.repo.id, 5);
    const listed = await json<{ bindings: unknown[] }>(api("GET", path(f), f.owner.token));
    expect(listed.body.bindings).toEqual(
      expect.arrayContaining([
        {
          owner: elsewhere.org.login,
          name: "tools",
          source: "unavailable",
          repository_id: null,
          bound_at: 3,
        },
        {
          owner: f.org.login,
          name: "gone",
          source: "unavailable",
          repository_id: null,
          bound_at: 4,
        },
        {
          owner: f.org.login,
          name: f.repo.name,
          source: "forge",
          repository_id: f.repo.id,
          bound_at: 5,
        },
      ]),
    );
  });

  it("clears one binding, whatever the case written, and audits it; clearing none answers alike", async () => {
    const f = await orgRepo();
    await bind(f.repo.id, "actions", "checkout", null);
    await bind(f.repo.id, f.org.login, "tools", "rep_tools");
    const cleared = await api("DELETE", `${path(f)}/Actions/CHECKOUT`, f.owner.token);
    expect(cleared.status).toBe(204);
    expect(await remaining(f.repo.id)).toEqual([{ owner: f.org.login, name: "tools" }]);
    expect(await audited(f.repo.id)).toEqual([
      {
        actor: f.owner.principalId,
        details: { owner: "actions", name: "checkout", repo_id: null },
      },
    ]);
    expect((await api("DELETE", `${path(f)}/actions/checkout`, f.owner.token)).status).toBe(204);
    expect(await audited(f.repo.id)).toHaveLength(1);
  });

  it("is for repository administrators only", async () => {
    const f = await orgRepo();
    await bind(f.repo.id, "actions", "checkout", null);
    const stranger = await user();
    expect((await api("GET", path(f), stranger.token)).status).toBe(404);
    expect((await api("DELETE", `${path(f)}/actions/checkout`, stranger.token)).status).toBe(404);
    expect(await remaining(f.repo.id)).toHaveLength(1);
  });

  it("clears nothing once the repository moved after the request was authorized", async () => {
    const f = await orgRepo();
    await bind(f.repo.id, "actions", "checkout", null);
    actionsAccessHooks.afterAuthorize = async () => {
      const moved = await api(
        "POST",
        `/repos/${f.org.login}/${f.repo.name}/transfer`,
        f.owner.token,
        {
          new_owner: f.owner.handle,
        },
      );
      expect(moved.status).toBe(200);
    };
    expect((await api("DELETE", `${path(f)}/actions/checkout`, f.owner.token)).status).toBe(404);
    expect(await remaining(f.repo.id)).toHaveLength(1);
    expect(await audited(f.repo.id)).toEqual([]);
  });
});
