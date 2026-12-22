import { createExecutionContext, runInDurableObject } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { registry } from "@fyrden/api-contract";
import { secureRandomBytes } from "@fyrden/domain";
import { ed25519FromSeed, ed25519PublicKeyBlob } from "@fyrden/git-core";
import { uniqueId } from "@fyrden/testing";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import type { RepoDO } from "../src/do/RepoDO.js";
import { threadId } from "../src/do/user/inbox.js";
import { type EmailMessage, emailHooks } from "../src/email/provider.js";
import { SESSION_COOKIE } from "../src/oauth/session.js";
import { agentFor } from "./helpers/agents.js";
import { api, json, user, type Who } from "./helpers/api.js";
import { caseKeysOf } from "./helpers/authz-classes.js";
import { callOperation, outcomeOf } from "./helpers/authz-requests.js";
import { entry } from "./helpers/feed.js";
import { ORIGIN } from "./helpers/git-http.js";
import { testSession } from "./helpers/oauth.js";

// Operations on the caller's own account: its agents, grants, tokens,
// keys, passkeys, addresses, settings, notifications and lists. None reaches another
// user's: a stranger naming the owner's agent, grant, token, key, thread or
// address by id is told it is not there (the owner's same request
// succeeds) and changes nothing of it; a stranger's lists hold none of the
// owner's. An agent acting for a user does so only within its grant.

const classOps = registry.filter((o) => caseKeysOf("own account").includes(o.id));

let admin: Who;
let sent: EmailMessage[] = [];

beforeAll(async () => {
  admin = await user(true);
});

beforeEach(async () => {
  sent = [];
  emailHooks.provider = {
    name: "test",
    from: "Fyrden <notifications@fyrden.test>",
    async send(message) {
      sent.push(message);
      return { status: "accepted", id: `msg_${sent.length}` };
    },
  };
  emailHooks.sending = true;
  // The deployment's allowance: a test's mail spends no other's.
  await env.DIRECTORY.prepare("DELETE FROM email_spend").run();
});

afterEach(() => {
  delete emailHooks.provider;
  delete emailHooks.sending;
});

const status = async (res: Promise<Response>) => (await res).status;

/** Who the token authenticates as now; its status when it does not. */
async function whoAmI(token: string) {
  const res = await json<{ id: string }>(api("GET", "/user", token));
  return res.status === 200 ? res.body.id : res.status;
}

/** Whether the token or grant `id` is revoked, as the directory has it. */
async function revoked(table: "tokens" | "grants", id: string) {
  const row = await env.DIRECTORY.prepare(`SELECT revoked_at FROM ${table} WHERE id = ?`)
    .bind(id)
    .first<{ revoked_at: number | null }>();
  if (!row) throw new Error(`no ${table} row ${id}`);
  return row.revoked_at !== null;
}

/** An agent of `owner`'s with a token of its own. */
async function agentOf(owner: Who) {
  const made = await json<{ id: string; handle: string }>(
    api("POST", "/agents", owner.token, { handle: uniqueId("bot").slice(0, 39) }),
  );
  expect(made.status).toBe(201);
  const minted = await json<{ id: string; token: string }>(
    api("POST", `/agents/${made.body.handle}/tokens`, owner.token, {}),
  );
  expect(minted.status).toBe(201);
  return { ...made.body, tokenId: minted.body.id, token: minted.body.token };
}

/** A private repository of `owner`'s with issue #1, read by `reader`, and `reader`'s thread for it. */
async function threadFor(owner: Who, reader: Who) {
  const made = await json<{ id: string; name: string }>(
    api("POST", "/user/repos", owner.token, { name: uniqueId("n") }),
  );
  const fullName = `${owner.handle}/${made.body.name}`;
  expect(
    await status(
      api("PUT", `/repos/${fullName}/collaborators/${reader.handle}`, owner.token, {
        permission: "pull",
      }),
    ),
  ).toBeLessThan(300);
  expect(
    await status(api("POST", `/repos/${fullName}/issues`, owner.token, { title: "One" })),
  ).toBe(201);
  const conversation = await runInDurableObject(env.REPO.getByName(made.body.id), (_: RepoDO, s) =>
    String(
      s.storage.sql
        .exec<{ c: string }>("SELECT conversation_id AS c FROM issues WHERE number = 1")
        .one().c,
    ),
  );
  await env.USER.getByName(reader.principalId).applyFeed([
    entry({
      version: 1,
      thread: 1,
      subject: "issue",
      repoId: made.body.id,
      principal: reader.principalId,
      conversation,
      occurredAt: Date.now(),
    }),
  ]);
  return { id: threadId(made.body.id, conversation), fullName };
}

type Thread = { id: string; unread: boolean };
const threadIds = async (token: string) =>
  (
    await json<{ notifications: Thread[] }>(api("GET", "/notifications?all=true", token))
  ).body.notifications.map((t) => t.id);
const unread = async (who: Who, id: string) =>
  (await json<Thread>(api("GET", `/notifications/threads/${id}`, who.token))).body.unread;

/** A reader with a thread, and a stranger. */
async function inboxes() {
  const [owner, reader, stranger] = [await user(), await user(), await user()];
  const { id, fullName } = await threadFor(owner, reader);
  return { reader, stranger, id, fullName };
}

/** An SSH signing key line nobody has added. */
async function keyLine() {
  const pair = await ed25519FromSeed(secureRandomBytes(32));
  return `ssh-ed25519 ${btoa(String.fromCharCode(...ed25519PublicKeyBlob(pair.publicKey)))}`;
}

type Signed = Who & { cookie: string };
async function signedIn(): Promise<Signed> {
  const who = await user();
  const { cookie } = await testSession(who.principalId);
  return { ...who, cookie: `${SESSION_COOKIE}=${cookie}` };
}

/** A request with the user's web session, as the web UI's server makes it. */
async function asSession(
  who: Signed,
  method: string,
  path: string,
  body?: unknown,
  extra: Record<string, string> = {},
) {
  const res = await exports.default.fetch(`${ORIGIN}/api${path}`, {
    method,
    headers: {
      ...extra,
      Cookie: who.cookie,
      "X-Fyrden-Session": "1",
      ...(body !== undefined && { "Content-Type": "application/json" }),
      ...(method !== "GET" && { "Idempotency-Key": crypto.randomUUID() }),
    },
    ...(body !== undefined && { body: JSON.stringify(body) }),
  });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}

/** Asks for a live ticket with `token` while the deployment sends live hints. */
async function liveTicket(token: string): Promise<Response> {
  return await createApp().fetch(
    new Request(`${ORIGIN}/api/notifications/live`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
        "Idempotency-Key": crypto.randomUUID(),
      },
      body: "{}",
    }),
    { ...env, FYRDEN_LIVE: "on" },
    createExecutionContext(),
  );
}

const mailbox = () => `m${crypto.randomUUID().slice(0, 8)}@example.com`;

type Address = { email: string; verified: boolean };
const addresses = async (who: Signed) =>
  ((await asSession(who, "GET", "/user/emails")).body as Address[]).map(
    (a) => `${a.email} ${a.verified ? "verified" : "unverified"}`,
  );

/** An owner signed in with an unverified address it added, and the link mailed for it. */
async function withAddress() {
  const owner = await signedIn();
  const email = mailbox();
  expect((await asSession(owner, "POST", "/user/emails", { emails: [email] })).status).toBe(201);
  const text = sent.filter((m) => m.to === email).at(-1)?.text ?? "";
  const token = /[?&]token=([A-Za-z0-9_-]+)/.exec(text)?.[1];
  if (!token) throw new Error(`no confirmation was mailed to ${email}`);
  return { owner, email, token };
}

async function passkeyOf(owner: Who): Promise<string> {
  const id = uniqueId("passkey");
  await env.DIRECTORY.prepare(
    "INSERT INTO passkeys (id, user_id, public_key, alg, created_at) VALUES (?, ?, '{}', -7, 1)",
  )
    .bind(id, owner.principalId)
    .run();
  return id;
}

const passkeyIds = async (who: Signed) =>
  (
    (await asSession(who, "GET", "/user/passkeys")).body as { passkeys: { id: string }[] }
  ).passkeys.map((p) => p.id);

/** For each operation in the class, its checks. A new operation needs an entry. */
const CASES: Record<string, () => Promise<void>> = {
  "agents.create": async () => {
    const [owner, stranger] = [await user(), await user()];
    // Made for the caller's own account, never for another user's named as an organization.
    expect(
      await outcomeOf(
        await api("POST", "/agents", stranger.token, {
          handle: uniqueId("bot").slice(0, 39),
          org: owner.handle,
        }),
      ),
    ).toEqual({ status: 404, code: "org_not_found" });
    const made = await json<{ owner_id: string }>(
      api("POST", "/agents", stranger.token, { handle: uniqueId("bot").slice(0, 39) }),
    );
    expect(made).toMatchObject({ status: 201, body: { owner_id: stranger.principalId } });
    expect(
      (await json<{ agents: unknown[] }>(api("GET", "/agents", owner.token))).body.agents,
    ).toEqual([]);
    // For an organization, only by its owners: the same request from an outsider is refused.
    const login = uniqueId("org").slice(0, 39);
    expect(
      await status(
        api("POST", "/admin/organizations", admin.token, { login, admin: owner.handle }),
      ),
    ).toBe(201);
    const forOrg = () => ({ handle: uniqueId("bot").slice(0, 39), org: login });
    expect(await outcomeOf(await api("POST", "/agents", stranger.token, forOrg()))).toEqual({
      status: 404,
      code: "org_not_found",
    });
    const member = await user();
    expect(
      await status(api("PUT", `/orgs/${login}/memberships/${member.handle}`, owner.token, {})),
    ).toBe(200);
    expect(await outcomeOf(await api("POST", "/agents", member.token, forOrg()))).toEqual({
      status: 403,
      code: "forbidden",
    });
    expect(
      await json<{ owner: string }>(api("POST", "/agents", owner.token, forOrg())),
    ).toMatchObject({ status: 201, body: { owner: login } });
  },

  "agents.list": async () => {
    const [owner, stranger] = [await user(), await user()];
    const agent = await agentOf(owner);
    const ids = async (token: string) =>
      (await json<{ agents: { id: string }[] }>(api("GET", "/agents", token))).body.agents.map(
        (a) => a.id,
      );
    expect(await ids(owner.token)).toEqual([agent.id]);
    expect(await ids(stranger.token)).toEqual([]);
  },

  "agents.get": async () => {
    const [owner, stranger] = [await user(), await user()];
    const agent = await agentOf(owner);
    expect(await outcomeOf(await api("GET", `/agents/${agent.handle}`, stranger.token))).toEqual({
      status: 404,
      code: "agent_not_found",
    });
    expect(await outcomeOf(await api("GET", `/agents/${agent.handle}`, owner.token))).toEqual({
      status: 200,
    });
  },

  "agents.disable": async () => {
    const [owner, stranger] = [await user(), await user()];
    const agent = await agentOf(owner);
    expect(await outcomeOf(await api("DELETE", `/agents/${agent.handle}`, stranger.token))).toEqual(
      { status: 404, code: "agent_not_found" },
    );
    expect(
      (await json<{ disabled: boolean }>(api("GET", `/agents/${agent.handle}`, owner.token))).body
        .disabled,
    ).toBe(false);
    expect(await outcomeOf(await api("DELETE", `/agents/${agent.handle}`, owner.token))).toEqual({
      status: 200,
    });
  },

  "agents.tokens.create": async () => {
    const [owner, stranger] = [await user(), await user()];
    const agent = await agentOf(owner);
    const path = `/agents/${agent.handle}/tokens`;
    expect(await outcomeOf(await api("POST", path, stranger.token, {}))).toEqual({
      status: 404,
      code: "agent_not_found",
    });
    expect(await outcomeOf(await api("POST", path, owner.token, {}))).toEqual({ status: 201 });
  },

  "agents.tokens.list": async () => {
    const [owner, stranger] = [await user(), await user()];
    const agent = await agentOf(owner);
    const path = `/agents/${agent.handle}/tokens`;
    expect(await outcomeOf(await api("GET", path, stranger.token))).toEqual({
      status: 404,
      code: "agent_not_found",
    });
    const listed = await json<{ tokens: { id: string }[] }>(api("GET", path, owner.token));
    expect(listed.body.tokens.map((t) => t.id)).toEqual([agent.tokenId]);
  },

  "agents.tokens.revoke": async () => {
    const [owner, stranger] = [await user(), await user()];
    const agent = await agentOf(owner);
    const path = `/agents/${agent.handle}/tokens/${agent.tokenId}`;
    expect(await outcomeOf(await api("DELETE", path, stranger.token))).toEqual({
      status: 404,
      code: "agent_not_found",
    });
    expect(await revoked("tokens", agent.tokenId)).toBe(false);
    expect(await outcomeOf(await api("DELETE", path, owner.token))).toEqual({ status: 200 });
    expect(await revoked("tokens", agent.tokenId)).toBe(true);
  },

  "grants.create": async () => {
    // Any enabled agent may be granted the caller's own rights, never another user's: the grant
    // a stranger makes to the owner's agent acts for the stranger, and is not the owner's.
    const [owner, stranger] = [await user(), await user()];
    const agent = await agentOf(owner);
    const grant = { agent: agent.handle, scopes: ["metadata:read"] };
    const theirs = await json<{ id: string; grantor: string }>(
      api("POST", "/grants", stranger.token, grant),
    );
    expect(theirs).toMatchObject({ status: 201, body: { grantor: stranger.handle } });
    const ids = async (token: string) =>
      (await json<{ grants: { id: string }[] }>(api("GET", "/grants", token))).body.grants.map(
        (g) => g.id,
      );
    expect(await ids(owner.token)).toEqual([]);
    expect(await outcomeOf(await api("DELETE", `/grants/${theirs.body.id}`, owner.token))).toEqual({
      status: 404,
      code: "grant_not_found",
    });
    // A grant naming the owner's repository is refused: the stranger cannot read it.
    const made = await json<{ id: string; full_name: string }>(
      api("POST", "/user/repos", owner.token, { name: uniqueId("g") }),
    );
    expect(
      await outcomeOf(
        await api("POST", "/grants", stranger.token, {
          ...grant,
          repositories: [made.body.full_name],
        }),
      ),
    ).toEqual({ status: 404, code: "repo_not_found" });
    expect(
      await json(
        api("POST", "/grants", owner.token, { ...grant, repositories: [made.body.full_name] }),
      ),
    ).toMatchObject({
      status: 201,
      body: { grantor: owner.handle, repositories: [made.body.id] },
    });
  },

  "grants.list": async () => {
    const [owner, stranger] = [await user(), await user()];
    const agent = await agentFor(owner, ["metadata:read"]);
    const ids = async (token: string) =>
      (await json<{ grants: { id: string }[] }>(api("GET", "/grants", token))).body.grants.map(
        (g) => g.id,
      );
    expect(await ids(owner.token)).toEqual([agent.grantId]);
    // The agent sees the grants made to it.
    expect(await ids(agent.own)).toEqual([agent.grantId]);
    expect(await ids(stranger.token)).toEqual([]);
  },

  "grants.revoke": async () => {
    const [owner, stranger] = [await user(), await user()];
    const agent = await agentFor(owner, ["metadata:read"]);
    const path = `/grants/${agent.grantId}`;
    expect(await outcomeOf(await api("DELETE", path, stranger.token))).toEqual({
      status: 404,
      code: "grant_not_found",
    });
    // Nor does another agent of the same user: only who granted it, or the agent it was made to.
    const sibling = await agentFor(owner, ["metadata:read"]);
    expect(await outcomeOf(await api("DELETE", path, sibling.own))).toEqual({
      status: 404,
      code: "grant_not_found",
    });
    expect(await revoked("grants", agent.grantId)).toBe(false);
    expect(await outcomeOf(await api("DELETE", path, agent.own))).toEqual({ status: 200 });
    expect(await revoked("grants", agent.grantId)).toBe(true);
    const siblingPath = `/grants/${sibling.grantId}`;
    expect(await outcomeOf(await api("DELETE", siblingPath, owner.token))).toEqual({ status: 200 });
    expect(await revoked("grants", sibling.grantId)).toBe(true);
  },

  "notifications.list": async () => {
    const { reader, stranger, id } = await inboxes();
    expect(await threadIds(reader.token)).toEqual([id]);
    expect(await threadIds(stranger.token)).toEqual([]);
  },

  "notifications.thread_get": async () => {
    const { reader, stranger, id } = await inboxes();
    const path = `/notifications/threads/${id}`;
    expect(await outcomeOf(await api("GET", path, stranger.token))).toEqual({
      status: 404,
      code: "thread_not_found",
    });
    expect(await outcomeOf(await api("GET", path, reader.token))).toEqual({ status: 200 });
  },

  "notifications.thread_read": async () => {
    const { reader, stranger, id } = await inboxes();
    const path = `/notifications/threads/${id}`;
    expect(await outcomeOf(await api("PATCH", path, stranger.token))).toEqual({
      status: 404,
      code: "thread_not_found",
    });
    expect(await unread(reader, id)).toBe(true);
    expect((await api("PATCH", path, reader.token)).status).toBe(205);
    expect(await unread(reader, id)).toBe(false);
  },

  "notifications.thread_done": async () => {
    const { reader, stranger, id } = await inboxes();
    const path = `/notifications/threads/${id}`;
    expect(await outcomeOf(await api("DELETE", path, stranger.token))).toEqual({
      status: 404,
      code: "thread_not_found",
    });
    expect(await threadIds(reader.token)).toEqual([id]);
    expect((await api("DELETE", path, reader.token)).status).toBe(204);
  },

  "notifications.mark": async () => {
    const { reader, stranger, id } = await inboxes();
    expect((await api("PUT", "/notifications", stranger.token, {})).status).toBeLessThan(300);
    expect(await unread(reader, id)).toBe(true);
    expect((await api("PUT", "/notifications", reader.token, {})).status).toBeLessThan(300);
    expect(await unread(reader, id)).toBe(false);
  },

  "notifications.live_ticket": async () => {
    // A ticket for the caller's own streams, from its own credential only.
    const owner = await user();
    const agent = await agentFor(owner, ["notifications:read"]);
    expect(await outcomeOf(await liveTicket(agent.delegated))).toEqual({
      status: 403,
      code: "delegated_listing",
    });
    expect(await outcomeOf(await liveTicket(owner.token))).toEqual({ status: 200 });
  },

  "notifications.subscription_get": async () => {
    const { reader, stranger, id } = await inboxes();
    const path = `/notifications/threads/${id}/subscription`;
    expect(await outcomeOf(await api("GET", path, stranger.token))).toEqual({
      status: 404,
      code: "thread_not_found",
    });
    expect(await outcomeOf(await api("GET", path, reader.token))).toEqual({ status: 200 });
  },

  "notifications.subscription_put": async () => {
    const { reader, stranger, id } = await inboxes();
    const path = `/notifications/threads/${id}/subscription`;
    expect(await outcomeOf(await api("PUT", path, stranger.token, { ignored: true }))).toEqual({
      status: 404,
      code: "thread_not_found",
    });
    expect((await json(api("GET", path, reader.token))).body).toMatchObject({ ignored: false });
    expect(await outcomeOf(await api("PUT", path, reader.token, { ignored: true }))).toEqual({
      status: 200,
    });
  },

  "notifications.subscription_delete": async () => {
    const { reader, stranger, id } = await inboxes();
    const path = `/notifications/threads/${id}/subscription`;
    expect(await status(api("PUT", path, reader.token, { ignored: true }))).toBe(200);
    expect(await outcomeOf(await api("DELETE", path, stranger.token))).toEqual({
      status: 404,
      code: "thread_not_found",
    });
    expect((await json(api("GET", path, reader.token))).body).toMatchObject({ ignored: true });
    expect((await api("DELETE", path, reader.token)).status).toBe(204);
  },

  "quotas.user.get": async () => {
    const [owner, stranger] = [await user(), await user()];
    expect(await status(api("POST", "/user/repos", owner.token, { name: uniqueId("q") }))).toBe(
      201,
    );
    const quota = async (who: Who) =>
      (await json<{ account: string; repos: number }>(api("GET", "/user/quota", who.token))).body;
    expect(await quota(owner)).toMatchObject({ account: owner.handle, repos: 1 });
    expect(await quota(stranger)).toMatchObject({ account: stranger.handle, repos: 0 });
  },

  "repos.create": async () => {
    const [owner, stranger] = [await user(), await user()];
    const made = await json<{ full_name: string }>(
      api("POST", "/user/repos", stranger.token, { name: uniqueId("r") }),
    );
    expect(made.body.full_name.startsWith(`${stranger.handle}/`)).toBe(true);
    expect((await json<unknown[]>(api("GET", "/user/repos", owner.token))).body).toMatchObject({
      repos: [],
    });
    // An agent acting for the owner makes the owner's, only with the grant's leave.
    const without = await agentFor(owner, ["metadata:read"]);
    expect(
      await outcomeOf(await api("POST", "/user/repos", without.delegated, { name: uniqueId("r") })),
    ).toEqual({ status: 403, code: "missing_permission" });
    const allowed = await agentFor(owner, ["repos:create"]);
    const theirs = await json<{ full_name: string }>(
      api("POST", "/user/repos", allowed.delegated, { name: uniqueId("r") }),
    );
    expect(theirs.status).toBe(201);
    expect(theirs.body.full_name.startsWith(`${owner.handle}/`)).toBe(true);
  },

  "stars.list": async () => {
    const [owner, stranger] = [await user(), await user()];
    const made = await json<{ full_name: string }>(
      api("POST", "/user/repos", owner.token, { name: uniqueId("s") }),
    );
    expect(await status(api("PUT", `/user/starred/${made.body.full_name}`, owner.token))).toBe(200);
    const starred = async (who: Who) =>
      (
        await json<{ repos: { full_name: string }[] }>(api("GET", "/user/starred", who.token))
      ).body.repos.map((r) => r.full_name);
    expect(await starred(owner)).toEqual([made.body.full_name]);
    expect(await starred(stranger)).toEqual([]);
  },

  "watching.list": async () => {
    const [owner, stranger] = [await user(), await user()];
    const made = await json<{ full_name: string }>(
      api("POST", "/user/repos", owner.token, { name: uniqueId("w") }),
    );
    expect(
      await status(
        api("PUT", `/repos/${made.body.full_name}/subscription`, owner.token, { subscribed: true }),
      ),
    ).toBe(200);
    const watched = async (who: Who) =>
      (
        await json<{ repos: { full_name: string }[] }>(api("GET", "/user/subscriptions", who.token))
      ).body.repos.map((r) => r.full_name);
    expect(await watched(owner)).toContain(made.body.full_name);
    expect(await watched(stranger)).toEqual([]);
  },

  "users.emails.list": async () => {
    const { owner, email } = await withAddress();
    const stranger = await signedIn();
    expect(await addresses(owner)).toEqual([`${email} unverified`]);
    expect(await addresses(stranger)).toEqual([]);
  },

  "users.emails.add": async () => {
    const { owner, email } = await withAddress();
    const stranger = await signedIn();
    const theirs = mailbox();
    expect((await asSession(stranger, "POST", "/user/emails", { emails: [theirs] })).status).toBe(
      201,
    );
    expect(await addresses(stranger)).toEqual([`${theirs} unverified`]);
    expect(await addresses(owner)).toEqual([`${email} unverified`]);
  },

  "users.emails.delete": async () => {
    const { owner, email } = await withAddress();
    const stranger = await signedIn();
    expect((await asSession(stranger, "DELETE", "/user/emails", { emails: [email] })).status).toBe(
      204,
    );
    expect(await addresses(owner)).toEqual([`${email} unverified`]);
    expect((await asSession(owner, "DELETE", "/user/emails", { emails: [email] })).status).toBe(
      204,
    );
    expect(await addresses(owner)).toEqual([]);
  },

  "users.emails.confirm": async () => {
    const { owner, email, token } = await withAddress();
    const stranger = await signedIn();
    expect(await asSession(stranger, "POST", "/user/emails/confirm", { token })).toMatchObject({
      status: 404,
      body: { code: "confirmation_not_found" },
    });
    expect(await addresses(stranger)).toEqual([]);
    expect(await addresses(owner)).toEqual([`${email} unverified`]);
    // The link is still unspent for the account that added the address.
    expect((await asSession(owner, "POST", "/user/emails/confirm", { token })).status).toBe(200);
    expect(await addresses(owner)).toEqual([`${email} verified`]);
  },

  "users.emails.confirmation": async () => {
    const { owner, email } = await withAddress();
    const stranger = await signedIn();
    const before = sent.length;
    expect(await asSession(stranger, "POST", "/user/emails/confirmation", { email })).toMatchObject(
      { status: 404, body: { code: "email_not_found" } },
    );
    expect(sent.length).toBe(before);
    expect((await asSession(owner, "POST", "/user/emails/confirmation", { email })).status).toBe(
      204,
    );
    expect(sent.length).toBe(before + 1);
  },

  "users.notification_settings.get": async () => {
    const [owner, stranger] = [await signedIn(), await signedIn()];
    const path = "/user/notification-settings";
    const defaults = (await asSession(stranger, "GET", path)).body;
    const changed = { email: { direct: !defaults.email.direct } };
    expect((await asSession(owner, "PUT", path, changed)).status).toBe(200);
    expect((await asSession(owner, "GET", path)).body).toMatchObject(changed);
    expect((await asSession(stranger, "GET", path)).body).toEqual(defaults);
  },

  "users.notification_settings.put": async () => {
    const [owner, stranger] = [await signedIn(), await signedIn()];
    const path = "/user/notification-settings";
    const before = (await asSession(owner, "GET", path)).body;
    expect(
      (await asSession(stranger, "PUT", path, { email: { direct: false, watching: false } }))
        .status,
    ).toBe(200);
    expect((await asSession(owner, "GET", path)).body).toEqual(before);
  },

  "users.orgs.list": async () => {
    const [owner, stranger] = [await user(), await user()];
    const login = uniqueId("org").slice(0, 39);
    expect(
      await status(
        api("POST", "/admin/organizations", admin.token, { login, admin: owner.handle }),
      ),
    ).toBe(201);
    const logins = async (who: Who) =>
      (await json<{ login: string }[]>(api("GET", "/user/orgs", who.token))).body.map(
        (o) => o.login,
      );
    expect(await logins(owner)).toEqual([login]);
    expect(await logins(stranger)).toEqual([]);
  },

  "users.passkeys.list": async () => {
    const [owner, stranger] = [await signedIn(), await signedIn()];
    const id = await passkeyOf(owner);
    expect(await passkeyIds(owner)).toEqual([id]);
    expect(await passkeyIds(stranger)).toEqual([]);
  },

  "users.passkeys.delete": async () => {
    const [owner, stranger] = [await signedIn(), await signedIn()];
    const id = await passkeyOf(owner);
    const path = `/user/passkeys/${id}`;
    const remove = (who: Signed) => asSession(who, "DELETE", path, undefined, { Origin: ORIGIN });
    expect(await remove(stranger)).toMatchObject({
      status: 404,
      body: { code: "passkey_not_found" },
    });
    expect(await passkeyIds(owner)).toEqual([id]);
    expect((await remove(owner)).status).toBe(204);
    expect(await passkeyIds(owner)).toEqual([]);
  },

  "users.ssh_signing_keys.create": async () => {
    const [owner, stranger] = [await user(), await user()];
    const key = await keyLine();
    expect(
      await status(api("POST", "/user/ssh_signing_keys", owner.token, { title: "k", key })),
    ).toBe(201);
    // One key is one account's: another cannot claim it.
    expect(
      await outcomeOf(
        await api("POST", "/user/ssh_signing_keys", stranger.token, { title: "k", key }),
      ),
    ).toEqual({ status: 422, code: "key_in_use" });
  },

  "users.ssh_signing_keys.list": async () => {
    const [owner, stranger] = [await user(), await user()];
    const added = await json<{ id: string }>(
      api("POST", "/user/ssh_signing_keys", owner.token, { title: "k", key: await keyLine() }),
    );
    const ids = async (who: Who) =>
      (
        await json<{ keys: { id: string }[] }>(api("GET", "/user/ssh_signing_keys", who.token))
      ).body.keys.map((k) => k.id);
    expect(await ids(owner)).toEqual([added.body.id]);
    expect(await ids(stranger)).toEqual([]);
  },

  "users.ssh_signing_keys.get": async () => {
    const [owner, stranger] = [await user(), await user()];
    const added = await json<{ id: string }>(
      api("POST", "/user/ssh_signing_keys", owner.token, { title: "k", key: await keyLine() }),
    );
    const path = `/user/ssh_signing_keys/${added.body.id}`;
    expect(await outcomeOf(await api("GET", path, stranger.token))).toEqual({
      status: 404,
      code: "key_not_found",
    });
    expect(await outcomeOf(await api("GET", path, owner.token))).toEqual({ status: 200 });
  },

  "users.ssh_signing_keys.delete": async () => {
    const [owner, stranger] = [await user(), await user()];
    const added = await json<{ id: string }>(
      api("POST", "/user/ssh_signing_keys", owner.token, { title: "k", key: await keyLine() }),
    );
    const path = `/user/ssh_signing_keys/${added.body.id}`;
    expect(await outcomeOf(await api("DELETE", path, stranger.token))).toEqual({
      status: 404,
      code: "key_not_found",
    });
    expect(await outcomeOf(await api("GET", path, owner.token))).toEqual({ status: 200 });
    expect(await outcomeOf(await api("DELETE", path, owner.token))).toEqual({ status: 200 });
  },

  "users.tokens.create": async () => {
    const stranger = await user();
    const minted = await json<{ token: string }>(
      api("POST", "/user/tokens", stranger.token, { type: "pat", scopes: [] }),
    );
    expect(minted.status).toBe(201);
    expect(await whoAmI(minted.body.token)).toBe(stranger.principalId);
  },

  "users.tokens.list": async () => {
    const [owner, stranger] = [await user(), await user()];
    const ids = async (who: Who) =>
      (
        await json<{ tokens: { id: string }[] }>(api("GET", "/user/tokens", who.token))
      ).body.tokens.map((t) => t.id);
    const mine = (await json<{ token: { id: string } }>(api("GET", "/user", owner.token))).body
      .token.id;
    expect(await ids(owner)).toContain(mine);
    expect(await ids(stranger)).not.toContain(mine);
  },

  "users.tokens.revoke": async () => {
    const [owner, stranger] = [await user(), await user()];
    const minted = await json<{ id: string; token: string }>(
      api("POST", "/user/tokens", owner.token, { type: "pat", scopes: [] }),
    );
    const path = `/user/tokens/${minted.body.id}`;
    expect(await outcomeOf(await api("DELETE", path, stranger.token))).toEqual({
      status: 404,
      code: "token_not_found",
    });
    expect(await revoked("tokens", minted.body.id)).toBe(false);
    expect(await outcomeOf(await api("DELETE", path, owner.token))).toEqual({ status: 200 });
    expect(await revoked("tokens", minted.body.id)).toBe(true);
  },
};

type Outcome = { status: number; code?: string };

/**
 * For each operation an agent may call: the scopes its grant holds beside
 * the operation's own, the path and input (for the user it acts for), and
 * what it gets with the operation's permission and without it. Operations
 * on the agent's own account (keys, grants) and lists whose pages would
 * depend on what the grant may not read refuse a delegated token whatever
 * it holds.
 */
const AGENT_CASES: Record<
  string,
  {
    extra?: string[];
    setup?: (
      owner: Who,
    ) => Promise<{ params?: Record<string, string>; input?: Record<string, unknown> }>;
    granted: Outcome;
    /** How the request is sent, when not through the Worker as deployed here. */
    send?: (token: string) => Promise<Response>;
  }
> = {
  "grants.create": {
    setup: async (owner) => ({
      input: { agent: (await agentOf(owner)).handle, scopes: ["metadata:read"] },
    }),
    granted: { status: 403, code: "delegated_token" },
  },
  "grants.list": { granted: { status: 403, code: "delegated_token" } },
  "grants.revoke": {
    setup: async (owner) => ({
      params: { grant_id: (await agentFor(owner, ["metadata:read"])).grantId },
    }),
    granted: { status: 403, code: "delegated_token" },
  },
  "notifications.list": { granted: { status: 403, code: "delegated_listing" } },
  "notifications.mark": { granted: { status: 403, code: "delegated_listing" } },
  "notifications.live_ticket": {
    granted: { status: 403, code: "delegated_listing" },
    send: liveTicket,
  },
  "notifications.thread_get": { extra: ["issues:read"], setup: thread, granted: { status: 200 } },
  "notifications.thread_read": { extra: ["issues:read"], setup: thread, granted: { status: 205 } },
  "notifications.thread_done": { extra: ["issues:read"], setup: thread, granted: { status: 204 } },
  "notifications.subscription_get": {
    extra: ["issues:read"],
    setup: thread,
    granted: { status: 200 },
  },
  "notifications.subscription_put": {
    extra: ["issues:read"],
    setup: async (owner) => ({ ...(await thread(owner)), input: { ignored: true } }),
    granted: { status: 200 },
  },
  "notifications.subscription_delete": {
    extra: ["issues:read"],
    setup: thread,
    granted: { status: 204 },
  },
  "repos.create": {
    setup: async () => ({ input: { name: uniqueId("r") } }),
    granted: { status: 201 },
  },
  "users.ssh_signing_keys.list": { granted: { status: 403, code: "forbidden" } },
  "users.ssh_signing_keys.create": {
    setup: async () => ({ input: { title: "k", key: await keyLine() } }),
    granted: { status: 403, code: "forbidden" },
  },
  "users.ssh_signing_keys.get": { setup: ownKey, granted: { status: 403, code: "forbidden" } },
  "users.ssh_signing_keys.delete": { setup: ownKey, granted: { status: 403, code: "forbidden" } },
  "users.orgs.list": { granted: { status: 200 } },
  "watching.list": { granted: { status: 403, code: "delegated_listing" } },
};

async function thread(owner: Who) {
  return { params: { thread_id: (await threadFor(await user(), owner)).id } };
}

async function ownKey(owner: Who) {
  const added = await json<{ id: string }>(
    api("POST", "/user/ssh_signing_keys", owner.token, { title: "k", key: await keyLine() }),
  );
  expect(added.status).toBe(201);
  return { params: { key_id: added.body.id } };
}

const agentOps = classOps.filter((o) => o.principals.includes("agent"));

const THREAD_OPS: Record<
  string,
  { method: string; suffix: string; body?: unknown; successStatus: number }
> = {
  "notifications.thread_get": { method: "GET", suffix: "", successStatus: 200 },
  "notifications.thread_read": { method: "PATCH", suffix: "", successStatus: 205 },
  "notifications.thread_done": { method: "DELETE", suffix: "", successStatus: 204 },
  "notifications.subscription_get": { method: "GET", suffix: "/subscription", successStatus: 200 },
  "notifications.subscription_put": {
    method: "PUT",
    suffix: "/subscription",
    body: { ignored: false },
    successStatus: 200,
  },
  "notifications.subscription_delete": {
    method: "DELETE",
    suffix: "/subscription",
    successStatus: 204,
  },
};

describe("operations on the caller's own account", () => {
  it("have a case here for each operation the class lists", () => {
    expect(classOps.map((o) => o.id).sort()).toEqual([...caseKeysOf("own account")].sort());
    expect(Object.keys(CASES).sort()).toEqual(classOps.map((o) => o.id).sort());
    expect(Object.keys(AGENT_CASES).sort()).toEqual(agentOps.map((o) => o.id).sort());
  });

  it("declare refusesDelegated exactly where a delegated token is refused whatever its grant holds", () => {
    const refused = Object.entries(AGENT_CASES)
      .filter(([, c]) => c.granted.status === 403)
      .map(([id]) => id)
      .sort();
    expect(
      registry
        .filter((o) => o.refusesDelegated)
        .map((o) => o.id)
        .sort(),
    ).toEqual(refused);
  });

  it.each(Object.entries(CASES))("%s reaches nothing of another user's", async (_, check) => {
    await check();
  });

  it.each(Object.entries(THREAD_OPS))(
    "%s refuses an agent whose grant names another repository, not one naming the thread's",
    async (_, { method, suffix, body, successStatus }) => {
      const { reader, id, fullName } = await inboxes();
      const path = `/notifications/threads/${id}`;
      expect(
        await status(api("PUT", `${path}/subscription`, reader.token, { ignored: true })),
      ).toBe(200);
      const elsewhere = await json<{ full_name: string }>(
        api("POST", "/user/repos", reader.token, { name: uniqueId("e") }),
      );
      const agent = await agentFor(
        reader,
        ["notifications:write", "issues:read"],
        [elsewhere.body.full_name],
      );
      expect(await outcomeOf(await api(method, `${path}${suffix}`, agent.delegated, body))).toEqual(
        { status: 404, code: "thread_not_found" },
      );
      expect(await threadIds(reader.token)).toEqual([id]);
      expect(await unread(reader, id)).toBe(true);
      expect((await json(api("GET", `${path}/subscription`, reader.token))).body).toMatchObject({
        ignored: true,
      });
      const within = await agentFor(reader, ["notifications:write", "issues:read"], [fullName]);
      expect(
        await outcomeOf(await api(method, `${path}${suffix}`, within.delegated, body)),
      ).toEqual({ status: successStatus });
    },
  );

  it.each(agentOps.map((o) => [o.id, o] as const))(
    "%s lets an agent act for a user only within its grant",
    async (_, o) => {
      const c = AGENT_CASES[o.id];
      if (!c) throw new Error(`${o.id} has no agent case`);
      const call = async (scopes: string[]) => {
        // A request of its own each time: a write changes what the next one finds.
        const owner = await user();
        const { params = {}, input = {} } = (await c.setup?.(owner)) ?? {};
        const agent = await agentFor(owner, scopes);
        return outcomeOf(
          await (c.send?.(agent.delegated) ?? callOperation(o, agent.delegated, params, input)),
        );
      };
      const extra = c.extra ?? ["metadata:read"];
      expect(await call([o.permission, ...extra])).toEqual(c.granted);
      expect(await call(extra)).toEqual({ status: 403, code: "missing_permission" });
    },
  );
});
