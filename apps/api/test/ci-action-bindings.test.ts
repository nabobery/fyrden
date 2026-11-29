import { env } from "cloudflare:workers";
import {
  type ActionOutcome,
  type ActionPair,
  decideAction,
  type ResolutionRun,
} from "@fyrden/domain/ci";
import { uniqueId } from "@fyrden/testing";
import { describe, expect, it } from "vitest";
import {
  bindAndRead,
  forgeActionsSettings,
  MAX_ACTION_BINDINGS_PER_REPO,
  pairKey,
} from "../src/ci/action-bindings.js";
import { api, json, user, type Who } from "./helpers/api.js";
import { newOrg } from "./helpers/runners.js";

type Org = { id: string; login: string };
type Repo = { id: string; name: string; org: Org };

async function newRepo(owner: Who, org: Org, name = uniqueId("r")): Promise<Repo> {
  const made = await json<{ id: string; name: string }>(
    api("POST", `/orgs/${org.login}/repos`, owner.token, { name }),
  );
  expect(made.status).toBe(201);
  return { ...made.body, org };
}

async function newUserRepo(owner: Who, mine: Org): Promise<Repo> {
  const made = await json<{ id: string; name: string }>(
    api("POST", "/user/repos", owner.token, { name: uniqueId("u") }),
  );
  expect(made.status).toBe(201);
  return { ...made.body, org: mine };
}

const repoPath = (repo: Repo) => `/repos/${repo.org.login}/${repo.name}`;

async function share(owner: Who, repo: Repo, level: "none" | "organization" = "organization") {
  const res = await api("PUT", `${repoPath(repo)}/actions/permissions/access`, owner.token, {
    access_level: level,
  });
  expect(res.status).toBe(204);
}

async function rename(owner: Who, repo: Repo): Promise<Repo> {
  const name = uniqueId("renamed");
  const res = await api("PATCH", repoPath(repo), owner.token, { name });
  expect(res.status).toBe(200);
  return { ...repo, name };
}

async function transfer(owner: Who, repo: Repo, to: Org): Promise<Repo> {
  const moved = await json<{ state: string }>(
    api("POST", `${repoPath(repo)}/transfer`, owner.token, { new_owner: to.login }),
  );
  expect(moved).toMatchObject({ status: 200, body: { state: "transferred" } });
  return { ...repo, org: to };
}

async function remove(owner: Who, repo: Repo) {
  expect((await api("DELETE", repoPath(repo), owner.token)).status).toBeLessThan(300);
}

const lastTransfer = async (repoId: string) =>
  (
    await env.DIRECTORY.prepare("SELECT transfer_id FROM repo_transfers WHERE repo_id = ?")
      .bind(repoId)
      .first<{ transfer_id: string }>()
  )?.transfer_id ?? null;

const holdTransfer = (repo: Repo, transferId: string) =>
  env.DIRECTORY.prepare(
    `INSERT INTO repo_transfers (repo_id, transfer_id, from_owner, from_name, to_owner,
       to_name, step, created_at, updated_at)
     SELECT id, ?2, owner_id, name, ?3, name, 'freeze', 0, 0 FROM repos WHERE id = ?1`,
  )
    .bind(repo.id, transferId, uniqueId("org"))
    .run();

const releaseTransfer = (repo: Repo) =>
  env.DIRECTORY.prepare("DELETE FROM repo_transfers WHERE repo_id = ?").bind(repo.id).run();

async function newRunner(accountId: string, selected?: readonly string[]): Promise<number> {
  const row = await env.DIRECTORY.prepare(
    `INSERT INTO ci_runners (uuid, account_id, token_hash, name, created_at, repository_access)
     VALUES (?, ?, 'x', 'r', 0, ?) RETURNING id`,
  )
    .bind(uniqueId("runner"), accountId, selected ? "selected" : "all")
    .first<{ id: number }>();
  if (!row) throw new Error("no runner");
  for (const repoId of selected ?? []) {
    await env.DIRECTORY.prepare("INSERT INTO ci_runner_repos (runner_id, repo_id) VALUES (?, ?)")
      .bind(row.id, repoId)
      .run();
  }
  return row.id;
}

const pairOf = (owner: string, name: string): ActionPair => ({
  owner: owner.toLowerCase(),
  name: name.toLowerCase(),
  refs: ["v1"],
  bindable: true,
});
const pairAt = (repo: Pick<Repo, "org" | "name">) => pairOf(repo.org.login, repo.name);

type Resolution = { outcomes: ActionOutcome[]; runnerDedicated: boolean };

async function resolve(
  consumer: Repo,
  pairs: readonly ActionPair[],
  options: {
    run?: Partial<ResolutionRun>;
    runnerId?: number;
    consumerLastTransfer?: string | null;
  } = {},
): Promise<Resolution> {
  const run: ResolutionRun = {
    accountId: consumer.org.id,
    accountHandle: consumer.org.login,
    runOwnerId: consumer.org.id,
    runRepoId: consumer.id,
    fork: false,
    forgeActions: true,
    ...options.run,
  };
  const read = await bindAndRead(
    env,
    {
      run,
      consumerLastTransfer:
        options.consumerLastTransfer === undefined
          ? await lastTransfer(consumer.id)
          : options.consumerLastTransfer,
      runnerId: options.runnerId ?? (await newRunner(run.accountId)),
    },
    pairs,
  );
  const ctx = { ...run, deliveryStopped: false, runnerDedicated: read.runnerDedicated };
  return {
    outcomes: pairs.map((p) => {
      const binding = read.bindings.get(pairKey(p));
      if (!binding) throw new Error(`no binding read for ${pairKey(p)}`);
      return decideAction(p, binding, ctx);
    }),
    runnerDedicated: read.runnerDedicated,
  };
}

const rowsOf = async (consumerId: string) =>
  (
    await env.DIRECTORY.prepare(
      "SELECT owner, name, repo_id FROM ci_action_bindings WHERE consumer_repo_id = ? ORDER BY owner, name",
    )
      .bind(consumerId)
      .all<{ owner: string; name: string; repo_id: string | null }>()
  ).results;

const local = (repo: Repo) => expect.objectContaining({ kind: "local", repoId: repo.id });
const changed = { kind: "unavailable", reason: "binding_changed" };

async function fixture() {
  const owner = await user();
  const org = await newOrg(owner);
  const action = await newRepo(owner, org);
  const consumer = await newRepo(owner, org);
  return { owner, org, action, consumer };
}

describe("bindAndRead", () => {
  it("keeps a binding through a transfer of its consumer, which then fails closed under the new owner", async () => {
    const { owner, org, action, consumer } = await fixture();
    await share(owner, action);
    expect((await resolve(consumer, [pairAt(action)])).outcomes).toEqual([local(action)]);
    const elsewhere = await newOrg(owner);
    const moved = await transfer(owner, consumer, elsewhere);
    const outcomes = (await resolve(moved, [pairAt(action)])).outcomes;
    expect(outcomes).toEqual([changed]);
    expect(await rowsOf(consumer.id)).toEqual([
      { owner: org.login.toLowerCase(), name: action.name.toLowerCase(), repo_id: action.id },
    ]);
  });

  it("shares a user's repository with the user's other repositories, naming its last transfer", async () => {
    const owner = await user();
    const mine: Org = { id: owner.principalId, login: owner.handle };
    const org = await newOrg(owner);
    const action = await transfer(owner, await newRepo(owner, org), mine);
    const consumer = await newUserRepo(owner, mine);
    expect((await resolve(consumer, [pairAt(action)])).outcomes).toEqual([{ kind: "github" }]);
    const other = await newUserRepo(owner, mine);
    const res = await api("PUT", `${repoPath(action)}/actions/permissions/access`, owner.token, {
      access_level: "user",
    });
    expect(res.status).toBe(204);
    const transferId = await lastTransfer(action.id);
    expect(transferId).not.toBeNull();
    expect((await resolve(other, [pairAt(action)])).outcomes).toEqual([
      expect.objectContaining({ kind: "local", repoId: action.id, lastTransfer: transferId }),
    ]);
  });

  it("binds a shared repository of the account on first use and keeps it", async () => {
    const { owner, action, consumer } = await fixture();
    await share(owner, action);
    expect((await resolve(consumer, [pairAt(action)])).outcomes).toEqual([local(action)]);
    expect(await rowsOf(consumer.id)).toEqual([
      {
        owner: action.org.login.toLowerCase(),
        name: action.name.toLowerCase(),
        repo_id: action.id,
      },
    ]);
    expect((await resolve(consumer, [pairAt(action)])).outcomes).toEqual([local(action)]);
  });

  it("agrees between concurrent first resolutions", async () => {
    const { owner, action, consumer } = await fixture();
    await share(owner, action);
    const pairs = [pairAt(action), pairOf(action.org.login, "missing-action")];
    const runnerId = await newRunner(consumer.org.id);
    const both = await Promise.all([
      resolve(consumer, pairs, { runnerId }),
      resolve(consumer, pairs, { runnerId }),
    ]);
    expect(both[0]).toEqual(both[1]);
    expect(both[0]?.outcomes).toEqual([local(action), { kind: "github" }]);
    expect(await rowsOf(consumer.id)).toHaveLength(2);
  });

  it("gives each repository its own answer when another repository used the pair first", async () => {
    const { action, consumer } = await fixture();
    const dedicated = await newRunner(action.org.id, [action.id]);
    expect((await resolve(consumer, [pairAt(action)])).outcomes).toEqual([{ kind: "github" }]);
    expect((await resolve(action, [pairAt(action)], { runnerId: dedicated })).outcomes).toEqual([
      local(action),
    ]);
    expect(await rowsOf(consumer.id)).toMatchObject([{ repo_id: null }]);
    expect(await rowsOf(action.id)).toMatchObject([{ repo_id: action.id }]);
  });

  it("gives each repository its own answer when the action repository used the pair first", async () => {
    const { action, consumer } = await fixture();
    const dedicated = await newRunner(action.org.id, [action.id]);
    expect((await resolve(action, [pairAt(action)], { runnerId: dedicated })).outcomes).toEqual([
      local(action),
    ]);
    expect((await resolve(consumer, [pairAt(action)])).outcomes).toEqual([{ kind: "github" }]);
    expect(await rowsOf(action.id)).toMatchObject([{ repo_id: action.id }]);
    expect(await rowsOf(consumer.id)).toMatchObject([{ repo_id: null }]);
  });

  it("keeps a github.com binding after the repository is shared", async () => {
    const { owner, action, consumer } = await fixture();
    expect((await resolve(consumer, [pairAt(action)])).outcomes).toEqual([{ kind: "github" }]);
    await share(owner, action);
    expect((await resolve(consumer, [pairAt(action)])).outcomes).toEqual([{ kind: "github" }]);
  });

  it("asks for a runner limited to the run's repository for its own unshared action", async () => {
    const { action } = await fixture();
    const broad = await resolve(action, [pairAt(action)]);
    expect(broad).toEqual({ outcomes: [{ kind: "wait" }], runnerDedicated: false });
    const two = await newRunner(action.org.id, [action.id, uniqueId("repo")]);
    expect((await resolve(action, [pairAt(action)], { runnerId: two })).outcomes).toEqual([
      { kind: "wait" },
    ]);
    const foreign = await newRunner(uniqueId("acct"), [action.id]);
    expect((await resolve(action, [pairAt(action)], { runnerId: foreign })).runnerDedicated).toBe(
      false,
    );
    const alone = await newRunner(action.org.id, [action.id]);
    expect((await resolve(action, [pairAt(action)], { runnerId: alone })).outcomes).toEqual([
      local(action),
    ]);
  });

  it("never binds a repository of another account, whatever handle the run names", async () => {
    const { owner, consumer } = await fixture();
    const elsewhere = await newOrg(owner);
    const foreign = await newRepo(owner, elsewhere);
    await share(owner, foreign);
    const result = await resolve(consumer, [pairAt(foreign)], {
      run: { accountHandle: elsewhere.login },
    });
    expect(result.outcomes).toEqual([{ kind: "github" }]);
    expect(await rowsOf(consumer.id)).toMatchObject([{ repo_id: null }]);
  });

  it("matches the pair to a repository name ignoring case", async () => {
    const { owner, org, consumer } = await fixture();
    const action = await newRepo(owner, org, uniqueId("Tools"));
    await share(owner, action);
    expect((await resolve(consumer, [pairAt(action)])).outcomes).toEqual([local(action)]);
  });

  it("binds nothing on first use while the repository is being deleted", async () => {
    const { owner, action, consumer } = await fixture();
    await share(owner, action);
    await env.DIRECTORY.prepare("UPDATE repos SET state = 'deleting' WHERE id = ?")
      .bind(action.id)
      .run();
    expect((await resolve(consumer, [pairAt(action)])).outcomes).toEqual([
      { kind: "unavailable", reason: "repository_changing" },
    ]);
    expect(await rowsOf(consumer.id)).toEqual([]);
  });

  it("binds nothing on first use while a transfer moves the repository, which may yet fail", async () => {
    const { owner, action, consumer } = await fixture();
    await share(owner, action);
    await holdTransfer(action, uniqueId("xfer"));
    expect((await resolve(consumer, [pairAt(action)])).outcomes).toEqual([
      { kind: "unavailable", reason: "repository_changing" },
    ]);
    expect(await rowsOf(consumer.id)).toEqual([]);
    await releaseTransfer(action);
    expect((await resolve(consumer, [pairAt(action)])).outcomes).toEqual([local(action)]);
  });

  it("never binds through a redirect: an old name binds to github.com", async () => {
    const { owner, action, consumer } = await fixture();
    await share(owner, action);
    const old = pairAt(action);
    await rename(owner, action);
    expect((await resolve(consumer, [old])).outcomes).toEqual([{ kind: "github" }]);
    expect(await rowsOf(consumer.id)).toMatchObject([{ repo_id: null }]);
  });

  describe("fails closed once the bound repository changes", () => {
    it("on a rename, and never uses a new repository at the old name", async () => {
      const { owner, org, action, consumer } = await fixture();
      await share(owner, action);
      const pair = pairAt(action);
      expect((await resolve(consumer, [pair])).outcomes).toEqual([local(action)]);
      await rename(owner, action);
      expect((await resolve(consumer, [pair])).outcomes).toEqual([changed]);
      const squatter = await newRepo(owner, org, action.name);
      await share(owner, squatter);
      expect((await resolve(consumer, [pair])).outcomes).toEqual([changed]);
      expect(await rowsOf(consumer.id)).toMatchObject([{ repo_id: action.id }]);
    });

    it("on a transfer to another account, and never uses a new repository at the old name", async () => {
      const { owner, org, action, consumer } = await fixture();
      await share(owner, action);
      const pair = pairAt(action);
      expect((await resolve(consumer, [pair])).outcomes).toEqual([local(action)]);
      const moved = await transfer(owner, action, await newOrg(owner));
      await share(owner, moved);
      expect((await resolve(consumer, [pair])).outcomes).toEqual([changed]);
      const squatter = await newRepo(owner, org, action.name);
      await share(owner, squatter);
      expect((await resolve(consumer, [pair])).outcomes).toEqual([changed]);
    });

    it("on a transfer away and back, which leaves it unshared", async () => {
      const { owner, org, action, consumer } = await fixture();
      await share(owner, action);
      const pair = pairAt(action);
      expect((await resolve(consumer, [pair])).outcomes).toEqual([local(action)]);
      const away = await transfer(owner, action, await newOrg(owner));
      await transfer(owner, away, org);
      expect((await resolve(consumer, [pair])).outcomes).toEqual([changed]);
    });

    it("on a deletion", async () => {
      const { owner, action, consumer } = await fixture();
      await share(owner, action);
      const pair = pairAt(action);
      expect((await resolve(consumer, [pair])).outcomes).toEqual([local(action)]);
      await remove(owner, action);
      expect((await resolve(consumer, [pair])).outcomes).toEqual([changed]);
      expect(await rowsOf(consumer.id)).toMatchObject([{ repo_id: action.id }]);
    });

    it("on unsharing", async () => {
      const { owner, action, consumer } = await fixture();
      await share(owner, action);
      const pair = pairAt(action);
      expect((await resolve(consumer, [pair])).outcomes).toEqual([local(action)]);
      await share(owner, action, "none");
      expect((await resolve(consumer, [pair])).outcomes).toEqual([changed]);
    });
  });

  it("keeps a consumer's rows while a transfer stops its deletion", async () => {
    const { owner, action, consumer } = await fixture();
    await share(owner, action);
    expect((await resolve(consumer, [pairAt(action)])).outcomes).toEqual([local(action)]);
    await holdTransfer(consumer, uniqueId("xfer"));
    expect((await api("DELETE", repoPath(consumer), owner.token)).status).toBeGreaterThanOrEqual(
      400,
    );
    expect(await rowsOf(consumer.id)).toHaveLength(1);
    await releaseTransfer(consumer);
  });

  it("deletes a deleted consumer's rows only, and keeps rows bound to a deleted repository", async () => {
    const { owner, org, action, consumer } = await fixture();
    const sibling = await newRepo(owner, org);
    await share(owner, action);
    for (const repo of [consumer, sibling]) {
      expect((await resolve(repo, [pairAt(action)])).outcomes).toEqual([local(action)]);
    }
    await remove(owner, consumer);
    expect(await rowsOf(consumer.id)).toEqual([]);
    expect(await rowsOf(sibling.id)).toMatchObject([{ repo_id: action.id }]);
    await remove(owner, action);
    expect(await rowsOf(sibling.id)).toMatchObject([{ repo_id: action.id }]);
  });

  describe("writes nothing once the consumer changed after the offer read it", () => {
    it("transferred to another account", async () => {
      const { owner, action, consumer } = await fixture();
      await share(owner, action);
      await transfer(owner, consumer, await newOrg(owner));
      expect((await resolve(consumer, [pairAt(action)])).outcomes).toEqual([
        { kind: "unavailable", reason: "not_bound" },
      ]);
      expect(await rowsOf(consumer.id)).toEqual([]);
    });

    it("while a transfer moves it", async () => {
      const { owner, action, consumer } = await fixture();
      await share(owner, action);
      const moving = uniqueId("xfer");
      await holdTransfer(consumer, moving);
      expect(
        (await resolve(consumer, [pairAt(action)], { consumerLastTransfer: moving })).outcomes,
      ).toEqual([{ kind: "unavailable", reason: "not_bound" }]);
      expect(await rowsOf(consumer.id)).toEqual([]);
      await releaseTransfer(consumer);
    });

    it("transferred away and back", async () => {
      const { owner, org, action, consumer } = await fixture();
      await share(owner, action);
      const away = await transfer(owner, consumer, await newOrg(owner));
      await transfer(owner, away, org);
      expect(
        (await resolve(consumer, [pairAt(action)], { consumerLastTransfer: null })).outcomes,
      ).toEqual([{ kind: "unavailable", reason: "not_bound" }]);
      expect(await rowsOf(consumer.id)).toEqual([]);
      expect((await resolve(consumer, [pairAt(action)])).outcomes).toEqual([local(action)]);
    });

    it("deleted", async () => {
      const { owner, action, consumer } = await fixture();
      await share(owner, action);
      await remove(owner, consumer);
      expect((await resolve(consumer, [pairAt(action)])).outcomes).toEqual([
        { kind: "unavailable", reason: "not_bound" },
      ]);
      expect(await rowsOf(consumer.id)).toEqual([]);
    });
  });

  describe("binding limit", () => {
    const fill = (consumer: Repo, count: number, owner = "someone") =>
      env.DIRECTORY.prepare(
        `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?2)
         INSERT INTO ci_action_bindings (consumer_repo_id, owner, name, repo_id, bound_at)
         SELECT ?1, ?3, 'filler-' || i, NULL, 0 FROM n`,
      )
        .bind(consumer.id, count, owner)
        .run();

    it("binds none of a job's new pairs when they would not all fit", async () => {
      const { org, consumer } = await fixture();
      await fill(consumer, MAX_ACTION_BINDINGS_PER_REPO - 1);
      const pairs = [pairOf(org.login, "one"), pairOf(org.login, "two")];
      expect((await resolve(consumer, pairs)).outcomes).toEqual([
        { kind: "unavailable", reason: "not_bound" },
        { kind: "unavailable", reason: "not_bound" },
      ]);
      expect(await rowsOf(consumer.id)).toHaveLength(MAX_ACTION_BINDINGS_PER_REPO - 1);
    });

    it("binds all of them when they fit exactly", async () => {
      const { org, consumer } = await fixture();
      await fill(consumer, MAX_ACTION_BINDINGS_PER_REPO - 2);
      const pairs = [pairOf(org.login, "one"), pairOf(org.login, "two")];
      expect((await resolve(consumer, pairs)).outcomes).toEqual([
        { kind: "github" },
        { kind: "github" },
      ]);
      expect(await rowsOf(consumer.id)).toHaveLength(MAX_ACTION_BINDINGS_PER_REPO);
    });

    it("does not count a pair the job already has bound twice", async () => {
      const { org, consumer } = await fixture();
      await fill(consumer, MAX_ACTION_BINDINGS_PER_REPO - 1, org.login);
      const pairs = [pairOf(org.login, "filler-1"), pairOf(org.login, "new")];
      expect((await resolve(consumer, pairs)).outcomes).toEqual([
        { kind: "github" },
        { kind: "github" },
      ]);
      expect(await rowsOf(consumer.id)).toHaveLength(MAX_ACTION_BINDINGS_PER_REPO);
    });

    it("leaves pairs that are not candidates out of the count", async () => {
      const { consumer } = await fixture();
      await fill(consumer, MAX_ACTION_BINDINGS_PER_REPO);
      expect((await resolve(consumer, [pairOf("actions", "checkout")])).outcomes).toEqual([
        { kind: "github" },
      ]);
    });
  });

  describe("untrusted runs read bindings and write none", () => {
    it("a fork run", async () => {
      const { owner, org, action, consumer } = await fixture();
      await share(owner, action);
      const fresh = pairOf(org.login, "fresh");
      expect((await resolve(consumer, [pairAt(action)])).outcomes).toEqual([local(action)]);
      expect(
        (await resolve(consumer, [pairAt(action), fresh], { run: { fork: true } })).outcomes,
      ).toEqual([{ kind: "unavailable", reason: "fork_run" }, { kind: "github" }]);
      expect(await rowsOf(consumer.id)).toHaveLength(1);
      expect((await resolve(consumer, [fresh])).outcomes).toEqual([{ kind: "github" }]);
      expect(await rowsOf(consumer.id)).toHaveLength(2);
    });

    it("a run made before its repository moved to another account", async () => {
      const { owner, action, consumer } = await fixture();
      await share(owner, action);
      const result = await resolve(consumer, [pairAt(action)], {
        run: { runOwnerId: uniqueId("former") },
      });
      expect(result.outcomes).toEqual([{ kind: "github" }]);
      expect(await rowsOf(consumer.id)).toEqual([]);
    });

    it("a run with new bindings off, which still honours existing ones", async () => {
      const { owner, org, action, consumer } = await fixture();
      await share(owner, action);
      expect((await resolve(consumer, [pairAt(action)])).outcomes).toEqual([local(action)]);
      const off = await resolve(consumer, [pairAt(action), pairOf(org.login, "fresh")], {
        run: { forgeActions: false },
      });
      expect(off.outcomes).toEqual([local(action), { kind: "github" }]);
      expect(await rowsOf(consumer.id)).toHaveLength(1);
    });
  });
});

describe("the deployment's forge action settings", () => {
  it("bind new pairs unless turned off, and deliver unless stopped", () => {
    expect(forgeActionsSettings({})).toEqual({ bind: true, deliver: true });
    expect(forgeActionsSettings({ FYRDEN_CI_FORGE_ACTIONS: "" }).bind).toBe(true);
    expect(forgeActionsSettings({ FYRDEN_CI_FORGE_ACTIONS: "on" }).bind).toBe(true);
    for (const value of ["off", "On", "yes", "1"])
      expect(forgeActionsSettings({ FYRDEN_CI_FORGE_ACTIONS: value }).bind, value).toBe(false);
    expect(forgeActionsSettings({ FYRDEN_CI_FORGE_ACTIONS_DELIVERY: "off" })).toEqual({
      bind: true,
      deliver: false,
    });
  });
});
