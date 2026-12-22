import { env } from "cloudflare:workers";
import { uniqueId } from "@fyrden/testing";
import { afterEach, beforeEach, describe, expect, inject, it } from "vitest";
import type { OpContext } from "../src/ops/execute.js";
import { actorGrowth, actorHooks, actorsOf, withActors } from "../src/repos/actors.js";
import { agentFor } from "./helpers/agents.js";
import { api, json, user, type Who } from "./helpers/api.js";
import { scopedToken } from "./helpers/principals.js";
import { type PushTarget, postPush } from "./helpers/push.js";
import { pushBody, ZERO } from "./helpers/push-fixtures.js";

const fx = inject("pushFixtures");

type Actor = { id: string; login: string | null; type: string };
type Shown = {
  user: Actor;
  performed_via_agents: string[];
  performed_via_agent_actors: Actor[];
  assignees?: Actor[];
  assignee?: Actor | null;
  closed_by?: Actor | null;
  merged_by?: Actor | null;
};

let owner: Who;
let repo: { id: string; name: string };
let path: string;

const me = (who: Who): Actor => ({ id: who.principalId, login: who.handle, type: "user" });

afterEach(() => {
  delete actorHooks.beforeLookup;
});

beforeEach(async () => {
  owner = await user();
  repo = (
    await json<{ id: string; name: string }>(
      api("POST", "/user/repos", owner.token, { name: uniqueId("r") }),
    )
  ).body;
  path = `/repos/${owner.handle}/${repo.name}`;
});

function countingContext() {
  const counts = { prepared: 0, metered: 0 };
  const wrap = (db: D1Database | D1DatabaseSession): D1Database =>
    new Proxy(db, {
      get(target, key) {
        if (key === "prepare")
          return (query: string) => {
            counts.prepared++;
            return target.prepare(query);
          };
        if (key === "withSession")
          return (constraint?: string) =>
            wrap((target as D1Database).withSession(constraint as D1SessionConstraint));
        const value = Reflect.get(target, key);
        return typeof value === "function" ? value.bind(target) : value;
      },
    }) as D1Database;
  const ctx = {
    env: { ...env, DIRECTORY: wrap(env.DIRECTORY) },
    metrics: {
      count: (name: string) => {
        if (name === "d1.query") counts.metered++;
      },
    },
  } as unknown as OpContext;
  return { ctx, counts };
}

describe("the actor directory", () => {
  it("reads any number of principals in one query, unknown for the deleted, missing and others", async () => {
    const users = await Promise.all(Array.from({ length: 120 }, () => user()));
    const agent = await agentFor(owner, ["issues:read"]);
    const gone = await user();
    await env.DIRECTORY.prepare(
      "UPDATE principals SET lifecycle = 'deleted', disabled_at = 1 WHERE id = ?",
    )
      .bind(gone.principalId)
      .run();
    const org = uniqueId("org_");
    await env.DIRECTORY.prepare(
      "INSERT INTO principals (id, type, handle, created_at) VALUES (?, 'org', ?, 1)",
    )
      .bind(org, org.toLowerCase().replace("_", "-"))
      .run();
    const missing = uniqueId("usr_");

    const { ctx, counts } = countingContext();
    const found = await actorsOf(ctx, [
      ...users.map((u) => u.principalId),
      users[0]?.principalId ?? "",
      agent.id,
      gone.principalId,
      org,
      missing,
    ]);

    expect(counts).toEqual({ prepared: 1, metered: 1 });
    expect(found.size).toBe(121);
    for (const u of users)
      expect(found.get(u.principalId)).toEqual({ login: u.handle, type: "user" });
    expect(found.get(agent.id)).toEqual({ login: agent.handle, type: "agent" });
    expect(found.has(gone.principalId)).toBe(false);
    expect(found.has(org)).toBe(false);
    expect(found.has(missing)).toBe(false);
  });

  it("grow an answer by no more than the page budget counts for them", async () => {
    const author = await user();
    const agent = await agentFor(owner, ["issues:read"]);
    const bare = {
      items: [
        {
          user: { id: author.principalId },
          merged_by: null,
          assignees: [{ id: owner.principalId }, { id: uniqueId("usr_") }],
          performed_via_agents: [agent.id, uniqueId("agt_")],
          milestone: { creator: { id: owner.principalId } },
        },
      ],
    };
    const { ctx } = countingContext();
    const shown = await withActors<unknown>(ctx, bare as never);
    const grown = JSON.stringify(shown).length - JSON.stringify(bare).length;
    expect(grown).toBeGreaterThan(0);
    expect(grown).toBeLessThanOrEqual(actorGrowth(bare));
    expect((shown as typeof bare).items[0]?.milestone).toEqual({
      creator: { id: owner.principalId },
    });
  });

  it("reads nothing for an answer that names no one", async () => {
    const { ctx, counts } = countingContext();
    expect((await actorsOf(ctx, [])).size).toBe(0);
    expect(counts).toEqual({ prepared: 0, metered: 0 });
  });
});

describe("issues and comments", () => {
  it("name their author, acting agents, assignees and closer with handles and types", async () => {
    const agent = await agentFor(owner, ["issues:write"]);
    const reader = await user();
    expect(
      (
        await api("PUT", `${path}/collaborators/${reader.handle}`, owner.token, {
          permission: "pull",
        })
      ).status,
    ).toBe(200);
    const opened = await json<Shown & { number: number }>(
      api("POST", `${path}/issues`, agent.delegated, { title: "Bug" }),
    );
    expect(opened.status).toBe(201);
    const agentActor = { id: agent.id, login: agent.handle, type: "agent" };
    expect(opened.body).toMatchObject({
      user: me(owner),
      performed_via_agents: [agent.id],
      performed_via_agent_actors: [agentActor],
    });

    const { number } = opened.body;
    const assigned = await json<Shown>(
      api("POST", `${path}/issues/${number}/assignees`, owner.token, {
        assignees: [reader.handle],
      }),
    );
    expect(assigned.body.assignees).toEqual([me(reader)]);
    expect(assigned.body.assignee).toEqual(me(reader));

    const closed = await json<Shown>(
      api("PATCH", `${path}/issues/${number}`, owner.token, { state: "closed" }),
    );
    expect(closed.body.closed_by).toEqual(me(owner));

    const commented = await json<Shown>(
      api("POST", `${path}/issues/${number}/comments`, agent.delegated, { body: "Looked." }),
    );
    expect(commented.status).toBe(201);
    expect(commented.body).toMatchObject({
      user: me(owner),
      performed_via_agent_actors: [agentActor],
    });
    const listed = await json<{ comments: Shown[] }>(
      api("GET", `${path}/issues/${number}/comments`, reader.token),
    );
    expect(listed.body.comments.map((c) => c.performed_via_agent_actors)).toEqual([[agentActor]]);
  });

  it("show a deleted author as unknown, its id kept", async () => {
    const author = await user();
    expect(
      (
        await api("PUT", `${path}/collaborators/${author.handle}`, owner.token, {
          permission: "pull",
        })
      ).status,
    ).toBe(200);
    const opened = await json<{ number: number }>(
      api("POST", `${path}/issues`, author.token, { title: "Bug" }),
    );
    expect(opened.status).toBe(201);
    await env.DIRECTORY.prepare(
      "UPDATE principals SET lifecycle = 'deleted', disabled_at = 1 WHERE id = ?",
    )
      .bind(author.principalId)
      .run();
    const got = await json<Shown>(api("GET", `${path}/issues/${opened.body.number}`, owner.token));
    expect(got.body.user).toEqual({ id: author.principalId, login: null, type: "unknown" });
    expect(got.body.performed_via_agents).toEqual([]);
    expect(got.body.performed_via_agent_actors).toEqual([]);
  });
});

describe("pull requests and reviews", () => {
  async function commitOn(branch: string, content: string) {
    const made = await json<{ commit: { sha: string } }>(
      api("POST", `${path}/file-commits`, owner.token, {
        branch,
        message: "change",
        changes: [{ path: "a.txt", content }],
      }),
    );
    expect(made.status).toBe(201);
    return made.body.commit.sha;
  }

  async function branchAt(name: string, sha: string) {
    const target: PushTarget = {
      repo: { id: repo.id, name: repo.name, stub: env.REPO.getByName(repo.id) },
      owner: {
        principalId: owner.principalId,
        token: await scopedToken(owner.principalId, [], "git"),
      },
      path: `/${owner.handle}/${repo.name}.git`,
    };
    const pushed = await postPush(
      target,
      pushBody([{ old: ZERO, new: sha, ref: `refs/heads/${name}` }], { pack: fx.packEmpty }),
    );
    expect(pushed.report).toContain(`ok refs/heads/${name}\n`);
  }

  it("name their author, agents, reviewer and merger, at /api/v3 too", async () => {
    await branchAt("feature", await commitOn("main", "one\n"));
    const head = await commitOn("feature", "two\n");
    const agent = await agentFor(owner, ["pull_requests:write", "contents:read"]);
    const opened = await json<Shown & { number: number }>(
      api("POST", `${path}/pulls`, agent.delegated, {
        title: "Feature",
        head: "feature",
        base: "main",
      }),
    );
    expect(opened.status).toBe(201);
    const agentActor = { id: agent.id, login: agent.handle, type: "agent" };
    expect(opened.body).toMatchObject({
      user: me(owner),
      performed_via_agents: [agent.id],
      performed_via_agent_actors: [agentActor],
      merged_by: null,
    });

    const reviewer = await user();
    expect(
      (
        await api("PUT", `${path}/collaborators/${reviewer.handle}`, owner.token, {
          permission: "push",
        })
      ).status,
    ).toBe(200);
    const reviewed = await json<Shown>(
      api("POST", `${path}/pulls/1/reviews`, reviewer.token, {
        commit_id: head,
        event: "COMMENT",
        body: "Looked.",
      }),
    );
    expect(reviewed.status).toBe(200);
    expect(reviewed.body.user).toEqual(me(reviewer));
    const reviews = await json<{ reviews: Shown[] }>(
      api("GET", `${path}/pulls/1/reviews`, owner.token),
    );
    expect(reviews.body.reviews.map((r) => r.user)).toEqual([me(reviewer)]);

    const listed = await json<{ pull_requests: Shown[] }>(api("GET", `${path}/pulls`, owner.token));
    expect(listed.body.pull_requests.map((p) => p.performed_via_agent_actors)).toEqual([
      [agentActor],
    ]);

    const v3 = await json<Shown>(api("GET", `/v3${path}/pulls/1`, owner.token));
    expect(v3.status).toBe(200);
    expect(v3.body.user.login).toBe(owner.handle);
    const v3Issue = await json<Shown>(api("GET", `/v3${path}/issues/1`, owner.token));
    expect(v3Issue.body.user.login).toBe(owner.handle);
  });
});

describe("an unreadable directory", () => {
  const unreadable = () => {
    actorHooks.beforeLookup = async () => {
      throw new Error("directory unavailable");
    };
  };
  const unknown = (id: string): Actor => ({ id, login: null, type: "unknown" });

  it("still answers a committed change, its actors unknown", async () => {
    const agent = await agentFor(owner, ["issues:write"]);
    const opened = await json<{ number: number }>(
      api("POST", `${path}/issues`, owner.token, { title: "Bug" }),
    );
    expect(opened.status).toBe(201);

    unreadable();
    const commented = await json<Shown & { id: number; body: string }>(
      api("POST", `${path}/issues/${opened.body.number}/comments`, agent.delegated, {
        body: "Looked.",
      }),
    );
    expect(commented.status).toBe(201);
    expect(commented.body).toMatchObject({
      body: "Looked.",
      user: unknown(owner.principalId),
      performed_via_agents: [agent.id],
      performed_via_agent_actors: [unknown(agent.id)],
    });
    delete actorHooks.beforeLookup;

    const listed = await json<{ comments: (Shown & { id: number })[] }>(
      api("GET", `${path}/issues/${opened.body.number}/comments`, owner.token),
    );
    expect(listed.body.comments.map((c) => [c.id, c.user])).toEqual([
      [commented.body.id, me(owner)],
    ]);
  });

  it("fails a read", async () => {
    const opened = await json<{ number: number }>(
      api("POST", `${path}/issues`, owner.token, { title: "Bug" }),
    );
    expect(opened.status).toBe(201);
    unreadable();
    expect((await api("GET", `${path}/issues/${opened.body.number}`, owner.token)).status).toBe(
      500,
    );
  });
});
