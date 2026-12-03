import { env } from "cloudflare:workers";
import { registry } from "@fyrden/api-contract";
import { uniqueId } from "@fyrden/testing";
import { beforeAll, describe, expect, it } from "vitest";
import { reconcileSource } from "../src/search/reconcile.js";
import { agentFor } from "./helpers/agents.js";
import { api, json, user, type Who } from "./helpers/api.js";
import { caseKeysOf } from "./helpers/authz-classes.js";
import { outcomeOf } from "./helpers/authz-requests.js";
import { basic, gitFetch } from "./helpers/git-http.js";
import { scopedToken } from "./helpers/principals.js";

// Operations over many repositories, or naming them in their input: each
// shows or changes only those its caller may, per repository. A stranger,
// a token limited to some repositories, an agent whose grant names some,
// and an organization's outsider are each checked against what the owner
// gets with the same request.

type Repo = { id: string; name: string; full_name: string };

let admin: Who;

beforeAll(async () => {
  admin = await user(true);
  expect((await api("PUT", "/admin/search/indexing", admin.token, { enabled: true })).status).toBe(
    200,
  );
});

async function repoOf(owner: Who, path = "/user/repos", name = uniqueId("c")): Promise<Repo> {
  const made = await json<Repo>(api("POST", path, owner.token, { name }));
  expect(made.status).toBe(201);
  return made.body;
}

/** A term no other test's repositories hold. */
const term = () => `q${crypto.randomUUID().replaceAll("-", "").slice(0, 16)}`;

/** A user with two private repositories, both named with `shared`. */
async function ownerWithTwo(shared = term()) {
  const owner = await user();
  return {
    owner,
    shared,
    a: await repoOf(owner, "/user/repos", `${shared}-a`),
    b: await repoOf(owner, "/user/repos", `${shared}-b`),
  };
}

const names = async (res: Promise<Response>) => {
  const page = await json<{ repos?: Repo[]; items?: Repo[] }>(res);
  expect(page.status).toBe(200);
  return (page.body.repos ?? page.body.items ?? []).map((r) => r.full_name).sort();
};

/** The repository as its owner sees it now: 200 while it exists. */
const stillThere = async (owner: Who, repo: Repo) =>
  expect((await api("GET", `/repos/${repo.full_name}`, owner.token)).status).toBe(200);

async function reconciled(repo: Repo) {
  for (let i = 0; i < 20; i++)
    if ((await reconcileSource(env, { repoId: repo.id, shard: "default" })) === "done") return;
  throw new Error(`${repo.full_name} was not reconciled`);
}

/** The git token `token` mints, and what upload-pack's and receive-pack's discovery answer it for `repo`. */
async function gitAccess(token: string, repo: Repo) {
  const minted = await json<{ token: string; scopes: string[] }>(
    api("POST", "/user/git-tokens", token, {}),
  );
  expect(minted.status).toBe(201);
  const discover = async (service: string) =>
    (
      await gitFetch(`/${repo.full_name}/info/refs?service=${service}`, {
        headers: { "Git-Protocol": "version=2", Authorization: basic(minted.body.token) },
      })
    ).status;
  return {
    scopes: minted.body.scopes,
    fetch: await discover("git-upload-pack"),
    push: await discover("git-receive-pack"),
  };
}

/** A new organization owned by a new user, with a private repository. */
async function orgWithRepo() {
  const owner = await user();
  const login = uniqueId("org").slice(0, 39);
  expect(
    (await api("POST", "/admin/organizations", admin.token, { login, admin: owner.handle })).status,
  ).toBe(201);
  return { owner, login, repo: await repoOf(owner, `/orgs/${login}/repos`) };
}

/** For each operation in the class, its checks. A new operation needs an entry. */
const CASES: Record<string, () => Promise<void>> = {
  "repos.list": async () => {
    const { owner, a, b } = await ownerWithTwo();
    expect(await names(api("GET", "/user/repos", owner.token))).toEqual(
      [a.full_name, b.full_name].sort(),
    );
    const stranger = await user();
    expect(await names(api("GET", "/user/repos", stranger.token))).toEqual([]);
    const onlyA = await scopedToken(owner.principalId, ["metadata:read"], "pat", [a.id]);
    expect(await names(api("GET", "/user/repos", onlyA))).toEqual([a.full_name]);
    const agent = await agentFor(owner, ["metadata:read"], [a.full_name]);
    expect(await names(api("GET", "/user/repos", agent.delegated))).toEqual([a.full_name]);
  },

  "repos.delete_many": async () => {
    const { owner, a, b } = await ownerWithTwo();
    const both = { names: [a.name, b.name] };
    const results = async (token: string) =>
      (
        await json<{ results: { name: string; state: string }[] }>(
          api("POST", "/user/repos/delete", token, both),
        )
      ).body.results.map((r) => `${r.name} ${r.state}`);
    // A stranger's names are its own account's: none of the owner's is found.
    const stranger = await user();
    expect(await results(stranger.token)).toEqual([`${a.name} not_found`, `${b.name} not_found`]);
    // Without administration:write the request is refused before any lookup.
    const readOnly = await scopedToken(owner.principalId, ["metadata:read"]);
    expect(await outcomeOf(await api("POST", "/user/repos/delete", readOnly, both))).toEqual({
      status: 403,
      code: "missing_permission",
    });
    await stillThere(owner, a);
    await stillThere(owner, b);
    // An agent whose grant names one repository, and a token limited to one, delete that one
    // of a batch naming both, and nothing else.
    const mixed = async (token: string, allowed: Repo, other: Repo) => {
      const res = await json<{ results: { name: string; id: string | null; state: string }[] }>(
        api("POST", "/user/repos/delete", token, { names: [allowed.name, other.name] }),
      );
      expect(res.status).toBe(200);
      expect(res.body.results).toEqual([
        { name: allowed.name, id: allowed.id, state: expect.stringMatching(/^delet(ing|ed)$/) },
        { name: other.name, id: null, state: "not_found" },
      ]);
    };
    const agent = await agentFor(owner, ["administration:write"], [a.full_name]);
    await mixed(agent.delegated, a, b);
    await stillThere(owner, b);
    const second = await ownerWithTwo();
    const onlyA = await scopedToken(second.owner.principalId, ["administration:write"], "pat", [
      second.a.id,
    ]);
    await mixed(onlyA, second.a, second.b);
    await stillThere(second.owner, second.b);
  },

  "orgs.repos.list": async () => {
    const { owner, login, repo } = await orgWithRepo();
    const path = `/orgs/${login}/repos`;
    expect(await names(api("GET", path, owner.token))).toEqual([repo.full_name]);
    // Neither a stranger nor a collaborator from outside learns of the organization.
    const stranger = await user();
    expect(await outcomeOf(await api("GET", path, stranger.token))).toEqual({
      status: 404,
      code: "org_not_found",
    });
    const outsider = await user();
    expect(
      (
        await api("PUT", `/repos/${repo.full_name}/collaborators/${outsider.handle}`, owner.token, {
          permission: "pull",
        })
      ).status,
    ).toBeLessThan(300);
    expect(await outcomeOf(await api("GET", path, outsider.token))).toEqual({
      status: 404,
      code: "org_not_found",
    });
    // A member reads every repository by the base role; a token limited to others sees none of it.
    const member = await user();
    expect(
      (await api("PUT", `/orgs/${login}/memberships/${member.handle}`, owner.token, {})).status,
    ).toBe(200);
    expect(await names(api("GET", path, member.token))).toEqual([repo.full_name]);
    const elsewhere = await repoOf(member);
    const limited = await scopedToken(member.principalId, ["metadata:read"], "pat", [elsewhere.id]);
    expect(await names(api("GET", path, limited))).toEqual([]);
  },

  "search.repositories": async () => {
    const { owner, shared, a, b } = await ownerWithTwo();
    await reconciled(a);
    await reconciled(b);
    const q = (token: string) =>
      names(
        api(
          "GET",
          `/search/repositories?q=${encodeURIComponent(`user:${owner.handle} ${shared}`)}`,
          token,
        ),
      );
    expect(await q(owner.token)).toEqual([a.full_name, b.full_name].sort());
    expect(await q((await user()).token)).toEqual([]);
    expect(await q(await scopedToken(owner.principalId, ["metadata:read"], "pat", [a.id]))).toEqual(
      [a.full_name],
    );
    const agent = await agentFor(owner, ["metadata:read"], [b.full_name]);
    expect(await q(agent.delegated)).toEqual([b.full_name]);
  },

  "users.git_tokens.create": async () => {
    const { owner, a, b } = await ownerWithTwo();
    expect(await gitAccess(owner.token, a)).toEqual({
      scopes: ["contents:write"],
      fetch: 200,
      push: 200,
    });
    // A stranger's git token is its own: the owner's repository is not found to it.
    expect(await gitAccess((await user()).token, a)).toEqual({
      scopes: ["contents:write"],
      fetch: 404,
      push: 404,
    });
    // Minted from a token limited to one repository, it reaches that one only.
    const onlyA = await scopedToken(owner.principalId, ["contents:write"], "pat", [a.id]);
    expect(await gitAccess(onlyA, a)).toMatchObject({ fetch: 200, push: 200 });
    expect(await gitAccess(onlyA, b)).toMatchObject({ fetch: 404, push: 404 });
    // Minted from a token that only reads contents, it only fetches.
    const reads = await scopedToken(owner.principalId, ["contents:read"]);
    expect(await gitAccess(reads, a)).toEqual({ scopes: ["contents:read"], fetch: 200, push: 404 });
    // From a token that cannot read contents, nothing is minted.
    const meta = await scopedToken(owner.principalId, ["metadata:read"]);
    expect(await outcomeOf(await api("POST", "/user/git-tokens", meta, {}))).toEqual({
      status: 403,
      code: "missing_permission",
    });
  },
};

describe("operations over many repositories", () => {
  it("have a case here for each operation the class lists", () => {
    expect(Object.keys(CASES).sort()).toEqual([...caseKeysOf("repository collection")].sort());
    for (const id of Object.keys(CASES)) expect(registry.map((op) => op.id)).toContain(id);
  });

  it.each(Object.entries(CASES))(
    "%s shows and changes only the repositories its caller may",
    async (_, check) => {
      await check();
    },
  );
});
