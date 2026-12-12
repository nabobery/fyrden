import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { hashToken } from "@fyrden/domain";
import { uniqueId } from "@fyrden/testing";
import { expect, it, vi } from "vitest";
import { createApp } from "../src/app.js";
import { ACCESS_TOKEN_TYPE, TOKEN_EXCHANGE } from "../src/oauth/exchange.js";
import { issueHooks } from "../src/oauth/issue.js";
import { api, json, user } from "./helpers/api.js";
import { ORIGIN } from "./helpers/git-http.js";
import { code, form, REDIRECT, registered, signedIn, tokens } from "./helpers/oauth.js";
import { scopedToken } from "./helpers/principals.js";

async function details(token: string) {
  const row = await env.DIRECTORY.prepare(
    "SELECT id, source_id, expires_at, last_used_at, revoked_at FROM tokens WHERE token_hash=?",
  )
    .bind(await hashToken(token))
    .first<{
      id: string;
      source_id: string | null;
      expires_at: number;
      last_used_at: number | null;
      revoked_at: number | null;
    }>();
  if (!row) throw new Error("missing token");
  return row;
}

async function login(token: string) {
  const res = await exports.default.fetch(`${ORIGIN}/auth/token`, {
    method: "POST",
    headers: { Origin: ORIGIN, "Content-Type": "application/json" },
    body: JSON.stringify({ token }),
  });
  expect(res.status).toBe(200);
  return res.headers.get("Set-Cookie")?.split(";")[0] ?? "";
}

function sessionPost(cookie: string, path: string, body: unknown = {}) {
  return exports.default.fetch(`${ORIGIN}/api${path}`, {
    method: "POST",
    headers: {
      Cookie: cookie,
      "X-Fyrden-Session": "1",
      "Content-Type": "application/json",
      "Idempotency-Key": crypto.randomUUID(),
    },
    body: JSON.stringify(body),
  });
}

type Minted = { id: string; token: string; expires_at: number };

it("keeps administrative self-issuance and PAT session provisioning tied to the issuer", async () => {
  const admin = await user(true);
  const other = await user();
  const source = await details(admin.token);
  const self = await json<Minted>(
    api("POST", `/admin/users/${admin.principalId}/tokens`, admin.token, {}),
  );
  const provisioned = await json<Minted>(
    sessionPost(await login(admin.token), `/admin/users/${other.principalId}/tokens`),
  );
  for (const result of [self, provisioned]) {
    expect(result.status).toBe(201);
    expect(await details(result.body.token)).toMatchObject({
      source_id: source.id,
      expires_at: source.expires_at,
      revoked_at: null,
    });
  }
  expect((await api("DELETE", `/user/tokens/${source.id}`, admin.token)).status).toBe(200);
  for (const result of [self, provisioned])
    expect((await details(result.body.token)).revoked_at).not.toBeNull();
});

it("lets a passkey session issue an independent personal token", async () => {
  const { cookie, userId } = await signedIn();
  const issued = await json<Minted>(sessionPost(cookie, "/user/tokens", { expires_in_days: 365 }));
  expect(issued.status).toBe(201);
  const sessionEnd = await env.DIRECTORY.prepare("SELECT expires_at FROM sessions WHERE user_id=?")
    .bind(userId)
    .first<number>("expires_at");
  expect(issued.body.expires_at).toBeGreaterThan(sessionEnd as number);
  expect((await details(issued.body.token)).source_id).toBeNull();
});

it("refuses rotation when the source expires between refresh validation and claim", async () => {
  const owner = await user();
  const source = await details(owner.token);
  const clientId = await registered();
  const { refresh_token } = await tokens(clientId, await login(owner.token));
  issueHooks.beforeClaim = async () => {
    vi.setSystemTime(source.expires_at);
  };
  try {
    const response = await form("/oauth/token", {
      grant_type: "refresh_token",
      refresh_token,
      client_id: clientId,
    });
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: "invalid_grant" });
  } finally {
    delete issueHooks.beforeClaim;
  }
  const family = await env.DIRECTORY.prepare(
    "SELECT used_at, replaced_by, revoked_at FROM refresh_tokens WHERE client_id = ?",
  )
    .bind(clientId)
    .all();
  expect(family.results).toEqual([{ used_at: null, replaced_by: null, revoked_at: null }]);
});

it("bounds a PAT session, its descendants and its OAuth family to its source", async () => {
  const owner = await user();
  const source = await details(owner.token);
  const cookie = await login(owner.token);
  const agent = uniqueId("bot").slice(0, 39);
  expect((await sessionPost(cookie, "/agents", { handle: agent })).status).toBe(201);
  const session = await env.DIRECTORY.prepare("SELECT * FROM sessions WHERE user_id=?")
    .bind(owner.principalId)
    .first();
  expect(session).toMatchObject({ source_token_id: source.id, expires_at: source.expires_at });
  const pat = await json<Minted>(sessionPost(cookie, "/user/tokens", { expires_in_days: 365 }));
  const bot = await json<Minted>(sessionPost(cookie, `/agents/${agent}/tokens`));
  const grant = await json<Pick<Minted, "id" | "expires_at">>(
    sessionPost(cookie, "/grants", { agent, scopes: ["contents:read"] }),
  );
  for (const result of [pat, bot, grant])
    expect(result).toMatchObject({ status: 201, body: { expires_at: source.expires_at } });
  const next = await login(pat.body.token);
  const grandchild = await json<Minted>(sessionPost(next, "/user/tokens"));
  const last = await json<Minted>(api("POST", "/user/tokens", grandchild.body.token, {}));
  expect(last.status).toBe(201);
  const client = await registered();
  const pending = await code(client, cookie);
  const family = await tokens(client, cookie);
  const refresh = (token: string) =>
    form("/oauth/token", { client_id: client, grant_type: "refresh_token", refresh_token: token });
  const rotated = await refresh(family.refresh_token);
  expect(rotated.status).toBe(200);
  const pair = await rotated.json<{ access_token: string; refresh_token: string }>();
  expect(
    await env.DIRECTORY.prepare("SELECT family_expires_at FROM refresh_tokens WHERE token_hash=?")
      .bind(await hashToken(pair.refresh_token))
      .first("family_expires_at"),
  ).toBe(source.expires_at);
  expect((await api("DELETE", `/user/tokens/${source.id}`, owner.token)).status).toBe(200);
  for (const Cookie of [cookie, next])
    expect(
      (await exports.default.fetch(`${ORIGIN}/auth/session`, { headers: { Cookie } })).status,
    ).toBe(401);
  for (const token of [
    pat.body.token,
    bot.body.token,
    grandchild.body.token,
    last.body.token,
    pair.access_token,
  ])
    expect((await details(token)).revoked_at).not.toBeNull();
  expect((await refresh(pair.refresh_token)).status).toBe(400);
  expect(
    (
      await form("/oauth/token", {
        grant_type: "authorization_code",
        client_id: client,
        code: pending.back.searchParams.get("code") ?? "",
        code_verifier: pending.verifier,
        redirect_uri: REDIRECT,
      })
    ).status,
  ).toBe(400);
  expect(
    await env.DIRECTORY.prepare("SELECT revoked_at FROM grants WHERE id=?")
      .bind(grant.body.id)
      .first("revoked_at"),
  ).not.toBeNull();
});

it.each(["pat", "oat"] as const)("bounds agent credentials to the issuing %s", async (type) => {
  const owner = await user();
  const handle = uniqueId("bot").slice(0, 39);
  expect((await api("POST", "/agents", owner.token, { handle })).status).toBe(201);
  const token = await scopedToken(owner.principalId, [], type);
  const source = await details(token);
  const minted = await json<Minted>(api("POST", `/agents/${handle}/tokens`, token, {}));
  expect(minted.status).toBe(201);
  expect(minted.body.expires_at).toBe(source.expires_at);
  expect((await api("GET", "/user", minted.body.token)).status).toBe(200);
  await env.DIRECTORY.prepare("UPDATE tokens SET revoked_at=? WHERE id=?")
    .bind(Date.now(), source.id)
    .run();
  expect((await api("GET", "/user", minted.body.token)).status).toBe(401);
  expect((await api("POST", "/grants", minted.body.token, {})).status).toBe(401);
});

it.each(["login", "exchange"])("defers the last-use write on %s", async (kind) => {
  const owner = await user();
  const login = kind === "login";
  const token = owner.token;
  const ctx = createExecutionContext();
  const deferred = vi.spyOn(ctx, "waitUntil");
  const result = await createApp().request(
    ORIGIN + (login ? "/auth/token" : "/oauth/token"),
    {
      method: "POST",
      headers: {
        Origin: ORIGIN,
        "Content-Type": login ? "application/json" : "application/x-www-form-urlencoded",
      },
      body: login
        ? JSON.stringify({ token })
        : new URLSearchParams({
            grant_type: TOKEN_EXCHANGE,
            subject_token_type: ACCESS_TOKEN_TYPE,
            subject_token: token,
            grant_id: uniqueId("grant"),
          }).toString(),
    },
    env,
    ctx,
  );
  expect(result.status).toBe(login ? 200 : 400);
  await waitOnExecutionContext(ctx);
  const writes = await Promise.all(deferred.mock.calls.map(([promise]) => promise));
  expect(writes).toContainEqual(
    expect.objectContaining({ success: true, meta: expect.objectContaining({ changes: 1 }) }),
  );
  expect((await details(token)).last_used_at).not.toBeNull();
});
