import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import type { TokenRecord } from "@fyrden/adapters-cloudflare/auth";
import { createLogger, createMetrics } from "@fyrden/adapters-cloudflare/obs";
import { createFakeDataset } from "@fyrden/adapters-cloudflare/obs/testing";
import { type OperationDef, registry } from "@fyrden/api-contract";
import { createIdFactory, PRINCIPAL_ID_PREFIX, secureRandomBytes } from "@fyrden/domain";
import { uniqueId } from "@fyrden/testing";
import { beforeAll, describe, expect, it } from "vitest";
import type { RepoDO } from "../src/do/RepoDO.js";
import { DIGEST_POLICY } from "../src/do/repo/digests.js";
import { executeOperation, type OpContext, type OpHandler } from "../src/ops/execute.js";
import { handlers } from "../src/ops/handlers.js";
import { reconcileSource } from "../src/search/reconcile.js";
import { agentFor } from "./helpers/agents.js";
import { api, json, user, type Who } from "./helpers/api.js";
import { caseKeysOf } from "./helpers/authz-classes.js";
import { callOperation, outcomeOf } from "./helpers/authz-requests.js";
import {
  digestRepo,
  drain,
  open,
  PUSHED,
  pastSeal,
  type Repo,
  startWindow,
  stubOf,
} from "./helpers/digests.js";
import { entry } from "./helpers/feed.js";
import { scopedToken } from "./helpers/principals.js";

// Operations open to any authenticated principal: a request without a
// credential is refused; each principal type the operation allows gets
// what it should; and what they answer of repositories leaves out those
// the caller cannot read, checked against a reader's same request.

const op = (id: string) => {
  const found = registry.find((o) => o.id === id);
  if (!found) throw new Error(`${id} is not in the registry`);
  return found;
};

let admin: Who;

beforeAll(async () => {
  admin = await user(true);
  expect((await api("PUT", "/admin/search/indexing", admin.token, { enabled: true })).status).toBe(
    200,
  );
});

/** A private repository of a new owner's with issue #1, which `reader` reads. */
async function readRepo() {
  const [owner, reader] = [await user(), await user()];
  const made = await json<{ id: string; name: string }>(
    api("POST", "/user/repos", owner.token, { name: uniqueId("a") }),
  );
  expect(made.status).toBe(201);
  const repo = { id: made.body.id, fullName: `${owner.handle}/${made.body.name}` };
  expect(
    (
      await api("PUT", `/repos/${repo.fullName}/collaborators/${reader.handle}`, owner.token, {
        permission: "pull",
      })
    ).status,
  ).toBeLessThan(300);
  expect(
    (await api("POST", `/repos/${repo.fullName}/issues`, owner.token, { title: "Issue 1" })).status,
  ).toBe(201);
  return { owner, reader, repo };
}

/** Puts an item about issue #1 of `repoId` into `who`'s feed, as the repository would; its key. */
async function tell(who: string, repoId: string): Promise<string> {
  const conversation = await runInDurableObject(stubOf(repoId), (_: RepoDO, state) =>
    String(
      state.storage.sql
        .exec<{ c: string }>("SELECT conversation_id AS c FROM issues WHERE number = 1")
        .one().c,
    ),
  );
  await env.USER.getByName(who).applyFeed([
    entry({
      repoId,
      thread: 1,
      subject: "issue",
      kind: "assigned",
      version: 1,
      principal: who,
      conversation,
    }),
  ]);
  return `${repoId}:issue/1:assigned`;
}

type Feed = { items: { item_key: string }[] };
const feedKeys = async (path: string, token: string) => {
  const res = await json<Feed>(api("GET", path, token));
  expect(res.status).toBe(200);
  return res.body.items.map((i) => i.item_key);
};

/**
 * Records issue `number` in a digest window, credit given, and seals it, as
 * the repository's events and jobs would: its window and generation. The
 * clock moves past the window, so tokens are minted after.
 */
async function sealedDigest(repo: Repo, number: number, actor: string) {
  const window = startWindow();
  const epoch = await runInDurableObject(stubOf(repo.id), (instance: RepoDO, state) => {
    state.storage.transactionSync(() => {
      state.storage.sql.exec(
        `INSERT INTO digest_credit (subject, epoch_gen, units, expires_at, wanted, pending,
           retry_at, refusals)
         VALUES ('issue', ?1, 10000, ?2, 0, NULL, 0, 0)
         ON CONFLICT (subject) DO UPDATE SET epoch_gen = ?1, units = 10000, expires_at = ?2,
           wanted = 0, pending = NULL`,
        instance.events.epochGen(),
        Date.now() + 3_600_000,
      );
      const subject = instance.threads.subjectOf(number);
      if (!subject) throw new Error(`no conversation ${number}`);
      instance.digests.record({
        subject: "issue",
        conversation: subject.conversation,
        number,
        at: window * DIGEST_POLICY.windowMs + 1_000,
        actorRoot: actor,
        floor: { revision: 1, principal: PUSHED.at(-1) ?? "" },
      });
      instance.git.jobs.ensure("digest_seal", "digest_seal");
    });
    return instance.events.epochGen();
  });
  pastSeal(window);
  await drain(repo.id);
  return `/feed/digests/${repo.id}/issue/${window}/${epoch}`;
}

async function searchable() {
  const { owner, reader, repo } = await readRepo();
  const term = `q${crypto.randomUUID().replaceAll("-", "").slice(0, 16)}`;
  expect(
    (await api("POST", `/repos/${repo.fullName}/issues`, owner.token, { title: `About ${term}` }))
      .status,
  ).toBe(201);
  for (let i = 0; i < 20; i++)
    if ((await reconcileSource(env, { repoId: repo.id, shard: "default" })) === "done")
      return { owner, reader, repo, term };
  throw new Error("not reconciled");
}

const searchIssues = (token: string, q: string) =>
  api("GET", `/search/issues?q=${encodeURIComponent(q)}`, token);

/** For each operation in the class, what it leaves out for a caller who may not read. */
const CASES: Record<string, () => Promise<void>> = {
  "meta.whoami": async () => {
    // Each caller is told who it is, and an agent acting for a user names itself in the act chain.
    const owner = await user();
    expect((await json(api("GET", "/user", owner.token))).body).toMatchObject({
      id: owner.principalId,
      type: "user",
      act: [],
    });
    const agent = await agentFor(owner, ["metadata:read"]);
    expect((await json(api("GET", "/user", agent.own))).body).toMatchObject({
      id: agent.id,
      type: "agent",
      act: [],
    });
    // Acting for the user, it is the user, with the agent in the act chain.
    expect((await json(api("GET", "/user", agent.delegated))).body).toMatchObject({
      id: owner.principalId,
      type: "user",
      act: [{ id: agent.id, handle: agent.handle }],
      token: { grant_id: agent.grantId },
    });
  },

  "meta.signing_keys.list": async () => {
    // The platform's public keys, the same for every caller.
    const [one, two] = [await user(), await user()];
    const first = await json<{ keys: unknown[] }>(api("GET", "/meta/signing-keys", one.token));
    expect(first.status).toBe(200);
    expect(first.body.keys.length).toBeGreaterThan(0);
    expect((await json(api("GET", "/meta/signing-keys", two.token))).body).toEqual(first.body);
  },

  "feed.list": async () => {
    const { owner, reader, repo } = await readRepo();
    const key = await tell(reader.principalId, repo.id);
    expect(await feedKeys("/feed", reader.token)).toEqual([key]);
    // Told of a repository it cannot read, a stranger is shown nothing of it.
    const stranger = await user();
    await tell(stranger.principalId, repo.id);
    expect(await feedKeys("/feed", stranger.token)).toEqual([]);
    // Neither is an agent whose grant names another repository.
    const elsewhere = await json<{ name: string }>(
      api("POST", "/user/repos", reader.token, { name: uniqueId("e") }),
    );
    const agent = await agentFor(
      reader,
      ["issues:read"],
      [`${reader.handle}/${elsewhere.body.name}`],
    );
    expect(await feedKeys("/feed", agent.delegated)).toEqual([]);
    // Nor the reader, once it no longer reads the repository.
    await api("DELETE", `/repos/${repo.fullName}/collaborators/${reader.handle}`, owner.token);
    expect(await feedKeys("/feed", reader.token)).toEqual([]);
  },

  "feed.sync": async () => {
    const { owner, reader, repo } = await readRepo();
    const key = await tell(reader.principalId, repo.id);
    expect(await feedKeys("/feed/sync", reader.token)).toEqual([key]);
    const within = await agentFor(reader, ["issues:read"], [repo.fullName]);
    expect(await feedKeys("/feed/sync", within.delegated)).toEqual([key]);
    const stranger = await user();
    await tell(stranger.principalId, repo.id);
    expect(await feedKeys("/feed/sync", stranger.token)).toEqual([]);
    await api("DELETE", `/repos/${repo.fullName}/collaborators/${reader.handle}`, owner.token);
    expect(await feedKeys("/feed/sync", reader.token)).toEqual([]);
  },

  "feed.ack": async () => {
    const { reader, repo } = await readRepo();
    const key = await tell(reader.principalId, repo.id);
    const ack = (token: string) =>
      api("POST", "/feed/ack", token, { item_key: key, epoch: 1, version: 1 });
    const acked = async () =>
      (
        await json<{ items: { item_key: string; acked_version: number }[] }>(
          api("GET", "/feed", reader.token),
        )
      ).body.items.map((i) => `${i.item_key} ${i.acked_version}`);
    const stranger = await user();
    await tell(stranger.principalId, repo.id);
    expect(await outcomeOf(await ack(stranger.token))).toEqual({
      status: 404,
      code: "feed_item_not_found",
    });
    // An agent acting for the reader under a grant naming another repository acknowledges nothing.
    const elsewhere = await json<{ full_name: string }>(
      api("POST", "/user/repos", reader.token, { name: uniqueId("e") }),
    );
    const agent = await agentFor(reader, ["issues:read"], [elsewhere.body.full_name]);
    expect(await outcomeOf(await ack(agent.delegated))).toEqual({
      status: 404,
      code: "feed_item_not_found",
    });
    expect(await acked()).toEqual([`${key} 0`]);
    const within = await agentFor(reader, ["issues:read"], [repo.fullName]);
    expect(await outcomeOf(await ack(within.delegated))).toEqual({ status: 200 });
    expect(await acked()).toEqual([`${key} 1`]);
  },

  "feed.digest": async () => {
    const { owner, readers, repo } = await digestRepo(1);
    const reader = readers[0] as Who;
    const number = await open(owner, repo);
    const path = await sealedDigest(repo, number, owner.principalId);
    const read = async (who: Who) =>
      outcomeOf(await api("GET", path, await scopedToken(who.principalId, [])));
    expect(await read(reader)).toEqual({ status: 200 });
    const within = await agentFor(reader, ["issues:read"], [repo.fullName]);
    const answer = await json<{ threads: { number: number }[] }>(
      api("GET", path, within.delegated),
    );
    expect(answer.status).toBe(200);
    expect(answer.body.threads.map((t) => t.number)).toEqual([number]);
    expect(await read(await user())).toEqual({ status: 404, code: "feed_digest_not_found" });
  },

  "search.issues": async () => {
    const { owner, reader, repo, term } = await searchable();
    const count = async (token: string, q: string) => {
      const res = await json<{ total_count: number }>(searchIssues(token, q));
      expect(res.status).toBe(200);
      return res.body.total_count;
    };
    expect(await count(reader.token, `repo:${repo.fullName} ${term}`)).toBe(1);
    expect(await count(reader.token, `user:${owner.handle} ${term}`)).toBe(1);
    const within = await agentFor(reader, ["issues:read"], [repo.fullName]);
    const found = await json<{ items: { title: string; repository: { id: string } }[] }>(
      searchIssues(within.delegated, `user:${owner.handle} ${term}`),
    );
    expect(found.body.items.map((i) => `${i.repository.id} ${i.title}`)).toEqual([
      `${repo.id} About ${term}`,
    ]);
    // A stranger is told the repository is not there, and finds nothing of it by its owner.
    const stranger = await user();
    expect(
      await outcomeOf(await searchIssues(stranger.token, `repo:${repo.fullName} ${term}`)),
    ).toEqual({ status: 404, code: "repo_not_found" });
    expect(await count(stranger.token, `user:${owner.handle} ${term}`)).toBe(0);
    // A reader's token limited to another repository finds nothing of it either.
    const elsewhere = await json<{ id: string }>(
      api("POST", "/user/repos", reader.token, { name: uniqueId("e") }),
    );
    const limited = await scopedToken(reader.principalId, [], "pat", [elsewhere.body.id]);
    expect(await count(limited, `user:${owner.handle} ${term}`)).toBe(0);
  },
};

const classOps = registry.filter((o) => caseKeysOf("authenticated only").includes(o.id));

/** Path values for the class's operations; none decides whether the caller is authenticated. */
const PARAMS = {
  repository_id: "rep_checked",
  subject: "issue",
  window: "1",
  epoch: "1",
};

type Outcome = { status: number; code?: string };

/**
 * The principal types each operation allows, and what each of them gets
 * past authentication with no item, digest or scope named: answered, not
 * refused for who it is.
 */
const ALLOWED: Record<
  string,
  { principals: string[]; input: Record<string, unknown>; expected: Outcome }
> = {
  "meta.whoami": {
    principals: ["user", "org", "agent", "installation"],
    input: {},
    expected: { status: 200 },
  },
  "meta.signing_keys.list": {
    principals: ["user", "org", "agent", "installation"],
    input: {},
    expected: { status: 200 },
  },
  "feed.list": { principals: ["user", "agent"], input: {}, expected: { status: 200 } },
  "feed.sync": { principals: ["user", "agent"], input: {}, expected: { status: 200 } },
  "feed.ack": {
    principals: ["user", "agent"],
    input: { item_key: "rep_checked:issue/1:assigned", epoch: 1, version: 1 },
    expected: { status: 404, code: "feed_item_not_found" },
  },
  "feed.digest": {
    principals: ["user", "agent"],
    input: {},
    expected: { status: 404, code: "feed_digest_not_found" },
  },
  "search.issues": {
    principals: ["user", "agent"],
    input: { q: "is:open" },
    expected: { status: 422, code: "search_scope_required" },
  },
};

const send = (o: OperationDef, token: string | null) =>
  callOperation(o, token, PARAMS, ALLOWED[o.id]?.input ?? {});

const newId = createIdFactory(() => Date.now(), secureRandomBytes);

/**
 * A caller of a type no credential reaches the REST API as in a test (an
 * organization's or an installation's), run through the executor both
 * surfaces share, with the operation's own handler.
 */
async function asType(o: OperationDef, type: "org" | "installation") {
  const allow = { limit: async () => ({ success: true }) };
  const record = {
    id: newId("tok"),
    type: "pat",
    principalId: newId(PRINCIPAL_ID_PREFIX[type]),
    principalType: type,
    principalHandle: uniqueId(type),
    isInstanceAdmin: false,
    lifecycleGen: 0,
    scopes: [],
    repoIds: null,
    act: [],
    grantId: null,
    expiresAt: Date.now() + 60_000,
  } as unknown as TokenRecord;
  const ctx: OpContext = {
    env: {
      ...env,
      RATE_LIMIT_READ: allow,
      RATE_LIMIT_WRITE: allow,
      RATE_LIMIT_EXPENSIVE: allow,
    } as unknown as Env,
    auth: record,
    authState: { record, mode: "read", verifyForWrite: async () => ({ ok: true, record }) },
    log: createLogger({}, () => {}),
    metrics: createMetrics(createFakeDataset().dataset),
    requestId: uniqueId("req"),
    requestHost: "api.fyrden.test",
    requestOrigin: "https://api.fyrden.test",
    waitUntil: () => {},
  };
  const handler = handlers[o.id as keyof typeof handlers] as OpHandler<OperationDef>;
  return { record, result: await executeOperation(o, handler, ctx, ALLOWED[o.id]?.input ?? {}) };
}

describe("operations open to any authenticated principal", () => {
  it("have a case here for each operation the class lists", () => {
    expect(classOps.map((o) => o.id).sort()).toEqual([...caseKeysOf("authenticated only")].sort());
    expect(Object.keys(CASES).sort()).toEqual(classOps.map((o) => o.id).sort());
    expect(Object.keys(ALLOWED).sort()).toEqual(classOps.map((o) => o.id).sort());
    for (const o of classOps)
      expect([...o.principals].sort(), o.id).toEqual([...(ALLOWED[o.id]?.principals ?? [])].sort());
  });

  it.each(classOps.map((o) => [o.id, o] as const))(
    "%s refuses a request without a credential",
    async (_, o) => {
      expect(await outcomeOf(await send(o, null))).toEqual({
        status: 401,
        code: "unauthenticated",
      });
    },
  );

  it.each(classOps.map((o) => [o.id, o] as const))(
    "%s answers each principal type it allows",
    async (_, o) => {
      const allowed = ALLOWED[o.id];
      if (!allowed) throw new Error(`${o.id} has no case`);
      const owner = await user();
      const agent = await agentFor(owner, ["metadata:read"]);
      const outcomes: Record<string, Outcome> = {};
      for (const type of allowed.principals) {
        if (type === "user") outcomes.user = await outcomeOf(await send(o, owner.token));
        if (type === "agent") {
          outcomes.agent = await outcomeOf(await send(o, agent.own));
          outcomes.delegated = await outcomeOf(await send(o, agent.delegated));
        }
        if (type === "org" || type === "installation") {
          const { result } = await asType(o, type);
          outcomes[type] = result.ok
            ? { status: 200 }
            : { status: result.problem.status, code: result.problem.code };
        }
      }
      const types = allowed.principals.flatMap((t) =>
        t === "agent" ? ["agent", "delegated"] : [t],
      );
      expect(outcomes).toEqual(Object.fromEntries(types.map((t) => [t, allowed.expected])));
    },
  );

  it("tell an organization or installation caller who it is", async () => {
    for (const type of ["org", "installation"] as const) {
      const { record, result } = await asType(op("meta.whoami"), type);
      expect(result.ok && result.output).toMatchObject({ id: record.principalId, type, act: [] });
    }
  });

  it.each(Object.entries(CASES))("%s leaves out what its caller may not read", async (_, check) => {
    await check();
  });
});
