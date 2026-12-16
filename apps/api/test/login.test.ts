// Human sign-in: a session from a full-rights personal access token, then
// passkeys (WebAuthn) added and used; nothing from another origin.

import { env, exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import {
  COSE_ALGS,
  coseToJwk,
  decodeCbor,
  importPublicKey,
  WebAuthnError,
} from "../src/auth/webauthn.js";
import { SESSION_COOKIE } from "../src/oauth/session.js";
import { agentFor } from "./helpers/agents.js";
import { api, user, type Who } from "./helpers/api.js";
import { authenticator } from "./helpers/authenticator.js";
import { ORIGIN } from "./helpers/git-http.js";
import { testSession } from "./helpers/oauth.js";
import { scopedToken } from "./helpers/principals.js";

const call = (path: string, init: RequestInit = {}) =>
  exports.default.fetch(`${ORIGIN}${path}`, { redirect: "manual", ...init });

const post = (path: string, body: unknown, headers: Record<string, string> = {}) =>
  call(path, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: ORIGIN, ...headers },
    body: JSON.stringify(body),
  });

/** A passkey operation with the session cookie, as Fyrden's own pages call it. */
const passkeys = (
  method: "GET" | "DELETE",
  cookie: string,
  id?: string,
  headers: Record<string, string> = {},
) =>
  call(`/api/user/passkeys${id === undefined ? "" : `/${id}`}`, {
    method,
    headers: { Cookie: cookie, "X-Fyrden-Session": "1", Origin: ORIGIN, ...headers },
  });

/** The session cookie a response sets, as a request header. */
function sessionOf(res: Response): string {
  const set = res.headers.get("Set-Cookie") ?? "";
  expect(set).toMatch(/^__Host-fyrden_session=fyrden_ses_\w+;/);
  expect(set).toContain("HttpOnly");
  expect(set).toContain("Secure");
  expect(set).toContain("SameSite=Lax");
  return set.split(";")[0] as string;
}

describe("signing in", () => {
  it("takes a full-rights personal access token, and signs out", async () => {
    const who = await user();
    const res = await post("/auth/token", { token: who.token });
    expect(res.status).toBe(200);
    const cookie = sessionOf(res);
    expect(
      await (await call("/auth/session", { headers: { Cookie: cookie } })).json(),
    ).toMatchObject({
      user: { id: who.principalId },
    });
    expect((await post("/auth/logout", {}, { Cookie: cookie })).status).toBe(204);
    expect((await call("/auth/session", { headers: { Cookie: cookie } })).status).toBe(401);
  });

  it("refuses a narrowed token, a wrong one, and any request from another origin", async () => {
    const who = await user();
    const narrow = await scopedToken(who.principalId, ["contents:read"]);
    expect((await post("/auth/token", { token: narrow })).status).toBe(401);
    expect((await post("/auth/token", { token: "fyrden_pat_nope" })).status).toBe(401);
    expect(
      (await post("/auth/token", { token: who.token }, { Origin: "https://evil.example" })).status,
    ).toBe(403);
  });

  it("adds a passkey for a signed-in user, then signs in with it alone", async () => {
    const who = await user();
    const cookie = sessionOf(await post("/auth/token", { token: who.token }));
    const key = await authenticator();
    const options = await (
      await post("/auth/passkeys/registration-options", {}, { Cookie: cookie })
    ).json<{
      challenge_id: string;
      publicKey: { challenge: string; rp: { id: string }; user: { id: string } };
    }>();
    expect(options.publicKey.rp.id).toBe(new URL(ORIGIN).hostname);
    const parallel = await (
      await post("/auth/passkeys/registration-options", {}, { Cookie: cookie })
    ).json<typeof options>();
    const added = await post(
      "/auth/passkeys/registration",
      {
        challenge_id: options.challenge_id,
        credential: await key.register(options.publicKey, ORIGIN),
        name: "laptop",
      },
      { Cookie: cookie },
    );
    expect(added.status).toBe(201);
    const second = await authenticator();
    expect(
      (
        await post(
          "/auth/passkeys/registration",
          {
            challenge_id: parallel.challenge_id,
            credential: await second.register(parallel.publicKey, ORIGIN),
          },
          { Cookie: cookie },
        )
      ).status,
    ).toBe(403);
    expect((await post("/auth/passkeys/registration-options", {}, { Cookie: cookie })).status).toBe(
      403,
    );
    const unproven = await passkeys("DELETE", cookie, key.credentialId);
    expect(unproven.status).toBe(403);
    expect(await unproven.json()).toMatchObject({ code: "passkey_required" });
    const seen = await (await passkeys("GET", cookie)).json<{ passkeys: { id: string }[] }>();
    expect(seen.passkeys.map((p) => p.id)).toEqual([key.credentialId]);
    // Signed out, the passkey alone signs in.
    const signIn = async (tweak?: Parameters<typeof key.signIn>[2], origin = ORIGIN) => {
      const opts = await (await post("/auth/passkeys/sign-in-options", {})).json<{
        challenge_id: string;
        publicKey: { challenge: string; rpId: string };
      }>();
      return post("/auth/passkeys/sign-in", {
        challenge_id: opts.challenge_id,
        credential: await key.signIn(opts.publicKey, origin, tweak),
      });
    };
    const res = await signIn();
    expect(res.status).toBe(200);
    const fresh = sessionOf(res);
    expect(
      await (await call("/auth/session", { headers: { Cookie: fresh } })).json(),
    ).toMatchObject({
      user: { id: who.principalId },
    });
    expect((await post("/auth/passkeys/registration-options", {}, { Cookie: fresh })).status).toBe(
      200,
    );
    // A signature changed after signing, or made by another key: refused.
    const other = (await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, false, [
      "sign",
      "verify",
    ])) as CryptoKeyPair;
    expect((await signIn({ corrupt: true })).status).toBe(401);
    expect((await signIn({ signer: other.privateKey })).status).toBe(401);
    // A counter that does not move, no user verification, or a ceremony on another origin: refused.
    expect((await signIn({ counter: 1 })).status).toBe(401);
    expect((await signIn({ userVerified: false })).status).toBe(401);
    expect((await signIn(undefined, "https://evil.example")).status).toBe(401);
    // Attested data on a sign-in, a backup state without eligibility, a reserved bit, or no
    // (or another user's) handle: refused.
    for (const flags of [0x45, 0x15, 0x07])
      expect((await signIn({ flags })).status, `flags ${flags}`).toBe(401);
    expect((await signIn({ userHandle: "" })).status).toBe(401);
    expect((await signIn({ userHandle: "dXNyX290aGVy" })).status).toBe(401);
    // Listed, then removed: it signs in no more.
    const listed = await (await passkeys("GET", fresh)).json<{
      passkeys: { id: string; name: string }[];
    }>();
    expect(listed.passkeys).toEqual([
      expect.objectContaining({ id: key.credentialId, name: "laptop" }),
    ]);
    expect((await passkeys("DELETE", fresh, key.credentialId)).status).toBe(204);
    expect((await signIn()).status).toBe(401);
  });

  it("takes each challenge once", async () => {
    const who = await user();
    const cookie = sessionOf(await post("/auth/token", { token: who.token }));
    const key = await authenticator();
    const options = await (
      await post("/auth/passkeys/registration-options", {}, { Cookie: cookie })
    ).json<{
      challenge_id: string;
      publicKey: { challenge: string; rp: { id: string }; user: { id: string } };
    }>();
    const body = {
      challenge_id: options.challenge_id,
      credential: await key.register(options.publicKey, ORIGIN),
    };
    expect((await post("/auth/passkeys/registration", body, { Cookie: cookie })).status).toBe(201);
    expect((await post("/auth/passkeys/registration", body, { Cookie: cookie })).status).toBe(400);
  });

  it("serves a sign-in page that goes back only to a path on this origin", async () => {
    const page = async (returnTo: string) =>
      (await call(`/auth/sign-in?return_to=${encodeURIComponent(returnTo)}`)).text();
    expect(await page("/oauth/authorize?client_id=x")).toContain(
      'data-return-to="/oauth/authorize?client_id=x"',
    );
    // Browsers drop tabs and newlines from a URL, so each of these is `//evil.example`.
    for (const bad of [
      "//evil.example/x",
      "https://evil.example/",
      "/\\evil.example",
      "/\t/evil.example/x",
      "/\n/evil.example/x",
      "/\r/evil.example/x",
      // Dot segments that canonicalize to `//evil.example`.
      "/.%2e//evil.example",
      "/a/..//evil.example",
    ])
      expect(await page(bad), JSON.stringify(bad)).toContain('data-return-to="/"');
    // A local path comes back as the browser reads it.
    expect(await page("/a/../b?x=1#y")).toContain('data-return-to="/b?x=1#y"');
    const res = await call("/auth/sign-in");
    expect(res.headers.get("Content-Security-Policy")).toMatch(/script-src 'nonce-[^']+'/);
  });

  it("refuses a malformed public key as such, never with an unexpected error", async () => {
    const ec = (x: number, y: number) =>
      new Map<number, unknown>([
        [1, 2],
        [3, COSE_ALGS.ES256],
        [-1, 1],
        [-2, new Uint8Array(x)],
        [-3, new Uint8Array(y)],
      ]);
    // Coordinates of the wrong size, an Ed25519 key of the wrong size, a small RSA modulus.
    expect(() => coseToJwk(ec(1, 1))).toThrow(WebAuthnError);
    expect(() =>
      coseToJwk(
        new Map<number, unknown>([
          [1, 1],
          [3, COSE_ALGS.EdDSA],
          [-1, 6],
          [-2, new Uint8Array(31)],
        ]),
      ),
    ).toThrow(WebAuthnError);
    expect(() =>
      coseToJwk(
        new Map<number, unknown>([
          [1, 3],
          [3, COSE_ALGS.RS256],
          [-1, new Uint8Array(64)],
          [-2, Uint8Array.of(1, 0, 1)],
        ]),
      ),
    ).toThrow(WebAuthnError);
    // Well formed, but no point on the curve: refused when it is imported.
    const { jwk, alg } = coseToJwk(ec(32, 32));
    await expect(importPublicKey(jwk, alg)).rejects.toThrow(WebAuthnError);
  });

  it("refuses malformed CBOR as such, never with an unexpected error", () => {
    for (const bytes of [
      Uint8Array.of(0x1a, 0x00), // a 32-bit length cut short
      Uint8Array.of(0x19, 0x01), // a 16-bit length cut short
      Uint8Array.of(0x62, 0xff, 0xfe), // text that is not UTF-8
      Uint8Array.of(0x5a, 0xff, 0xff, 0xff, 0xff), // a byte string longer than the input
      Uint8Array.of(0x9f), // an indefinite-length array
    ])
      expect(() => decodeCbor(bytes)).toThrow(WebAuthnError);
  });
});

describe("a user's passkeys", () => {
  type Signed = Who & { cookie: string };

  async function signedIn(): Promise<Signed> {
    const who = await user();
    const { cookie } = await testSession(who.principalId);
    return { ...who, cookie: `${SESSION_COOKIE}=${cookie}` };
  }

  async function keyOf(who: Who, name: string | null = null, createdAt = 1): Promise<string> {
    const id = crypto.randomUUID();
    await env.DIRECTORY.prepare(
      `INSERT INTO passkeys (id, user_id, public_key, alg, name, created_at)
       VALUES (?, ?, '{"kty":"EC"}', -7, ?, ?)`,
    )
      .bind(id, who.principalId, name, createdAt)
      .run();
    return id;
  }

  const kept = async (id: string) =>
    (await env.DIRECTORY.prepare("SELECT 1 FROM passkeys WHERE id = ?").bind(id).first()) !== null;

  const removals = async (id: string) =>
    (
      await env.DIRECTORY.prepare(
        `SELECT actor_id, target_id, details, request_id FROM audit_log
         WHERE action = 'passkey.remove' AND target_id = ?`,
      )
        .bind(id)
        .all<{ actor_id: string; target_id: string; details: null; request_id: string | null }>()
    ).results;

  const codeOf = async (res: Response) => {
    const body = await res.text();
    return {
      status: res.status,
      code: body ? (JSON.parse(body) as { code: string }).code : undefined,
    };
  };

  it("are listed oldest first, with nothing of the credential but its id", async () => {
    const who = await signedIn();
    const newer = await keyOf(who, null, 2);
    const older = await keyOf(who, "laptop", 1);
    await keyOf(await user());
    const res = await passkeys("GET", who.cookie);
    expect(res.status).toBe(200);
    expect(res.headers.get("Cache-Control")).toContain("no-store");
    expect(await res.json()).toEqual({
      passkeys: [
        { id: older, name: "laptop", created_at: 1, last_used_at: null },
        { id: newer, name: null, created_at: 2, last_used_at: null },
      ],
    });
  });

  it("are removed with one audit row, a retry of the request included", async () => {
    const who = await signedIn();
    const id = await keyOf(who);
    const retried = { "Idempotency-Key": crypto.randomUUID() };
    const removed = await passkeys("DELETE", who.cookie, id, retried);
    expect(removed.status).toBe(204);
    expect(await removed.text()).toBe("");
    expect(await kept(id)).toBe(false);
    for (const origin of [ORIGIN, "https://evil.example"]) {
      const replay = await passkeys("DELETE", who.cookie, id, { ...retried, Origin: origin });
      expect(replay.status).toBe(204);
      expect(replay.headers.get("Idempotent-Replayed")).toBe("true");
    }
    expect(await codeOf(await passkeys("DELETE", who.cookie, id))).toEqual({
      status: 404,
      code: "passkey_not_found",
    });
    expect(await removals(id)).toEqual([
      {
        actor_id: who.principalId,
        target_id: id,
        details: null,
        request_id: expect.any(String),
      },
    ]);
  });

  it("answer another user's id as one that does not exist, and record nothing", async () => {
    const [owner, stranger] = [await signedIn(), await signedIn()];
    const id = await keyOf(owner);
    const answer = async (named: string) => {
      const res = await passkeys("DELETE", stranger.cookie, named);
      const { request_id: _, ...problem } = await res.json<Record<string, unknown>>();
      return { status: res.status, problem };
    };
    const theirs = await answer(id);
    expect(theirs).toMatchObject({ status: 404, problem: { code: "passkey_not_found" } });
    expect(theirs).toEqual(await answer(crypto.randomUUID()));
    expect(await kept(id)).toBe(true);
    expect(await removals(id)).toEqual([]);
  });

  it("are removed only by a request from this origin's own pages", async () => {
    const who = await signedIn();
    const id = await keyOf(who);
    const keyed = { "Idempotency-Key": crypto.randomUUID() };
    for (const origin of ["https://evil.example", "null", `${ORIGIN}.evil.example`])
      expect(
        await codeOf(await passkeys("DELETE", who.cookie, id, { ...keyed, Origin: origin })),
        origin,
      ).toEqual({ status: 403, code: "cross_origin" });
    const without = await call(`/api/user/passkeys/${id}`, {
      method: "DELETE",
      headers: { Cookie: who.cookie, "X-Fyrden-Session": "1" },
    });
    expect(await codeOf(without)).toEqual({ status: 403, code: "cross_origin" });
    // The cookie alone is no credential here, whatever the origin.
    const unmarked = await call(`/api/user/passkeys/${id}`, {
      method: "DELETE",
      headers: { Cookie: who.cookie, Origin: ORIGIN },
    });
    expect(unmarked.status).toBe(401);
    expect(await kept(id)).toBe(true);
    expect(await removals(id)).toEqual([]);
    expect((await passkeys("DELETE", who.cookie, id, keyed)).status).toBe(204);
  });

  it("are managed from a web session only", async () => {
    const who = await signedIn();
    const id = await keyOf(who);
    const agent = await agentFor(who, ["metadata:read"]);
    for (const token of [who.token, agent.delegated, agent.own])
      for (const [method, path] of [
        ["GET", "/user/passkeys"],
        ["DELETE", `/user/passkeys/${id}`],
      ] as const)
        expect(await codeOf(await api(method, path, token))).toEqual({
          status: 403,
          code: "session_required",
        });
    expect(await kept(id)).toBe(true);
    for (const scope of ["passkeys:read", "passkeys:write"])
      expect((await api("POST", "/user/tokens", who.token, { scopes: [scope] })).status).toBe(422);
  });
});
