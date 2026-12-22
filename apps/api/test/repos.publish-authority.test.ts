import { env, exports } from "cloudflare:workers";
import { createIdFactory, hashToken, secureRandomBytes } from "@fyrden/domain";
import { uniqueId } from "@fyrden/testing";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { DEFAULT_ORG_SHARD } from "../src/events/read-model.js";
import { SESSION_COOKIE } from "../src/oauth/session.js";
import { advanceDeletions } from "../src/repos/deletion.js";
import { publishHooks } from "../src/repos/directory.js";
import { agentFor, exchange } from "./helpers/agents.js";
import { api, json, user, type Who } from "./helpers/api.js";
import { ORIGIN } from "./helpers/git-http.js";
import { testSession } from "./helpers/oauth.js";

const newId = createIdFactory(() => Date.now(), secureRandomBytes);
const SCOPES = ["repos:create", "contents:read", "contents:write"];

let admin: Who;

beforeAll(async () => {
  admin = await user(true);
});

afterEach(() => {
  delete publishHooks.before;
});

type Credential = { readonly token: string } | { readonly cookie: string };

function call(caller: Credential, method: string, path: string, body?: unknown) {
  if ("token" in caller) return api(method, path, caller.token, body);
  return exports.default.fetch(`${ORIGIN}/api${path}`, {
    method,
    headers: {
      Cookie: caller.cookie,
      "X-Fyrden-Session": "1",
      "Content-Type": "application/json",
      "Idempotency-Key": crypto.randomUUID(),
    },
    ...(body !== undefined && { body: JSON.stringify(body) }),
  });
}

const run = (sql: string, ...args: unknown[]) =>
  env.DIRECTORY.prepare(sql)
    .bind(...args)
    .run()
    .then(() => {});

const revokeToken = async (token: string) =>
  run(
    "UPDATE tokens SET revoked_at = ? WHERE token_hash = ? AND revoked_at IS NULL",
    Date.now(),
    await hashToken(token),
  );

const revokeGrant = (grantId: string) =>
  run("UPDATE grants SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL", Date.now(), grantId);

async function expectStatus(res: Response | Promise<Response>, status: number) {
  const r = await res;
  expect(r.status, await r.clone().text()).toBe(status);
  return r;
}

interface Caller {
  readonly user: Who;
  readonly credential: Credential;
  readonly end: () => Promise<void>;
  readonly org?: string;
}

const CALLERS: Record<string, () => Promise<Caller>> = {
  "a revoked personal access token": async () => {
    const owner = await user();
    return { user: owner, credential: owner, end: () => revokeToken(owner.token) };
  },
  "a token whose source token was revoked": async () => {
    // An administrator's token issued to themselves is minted from the one that issued it.
    const owner = await user(true);
    const minted = await json<{ token: string }>(
      api("POST", `/admin/users/${owner.principalId}/tokens`, owner.token, {}),
    );
    expect(minted.status).toBe(201);
    return {
      user: owner,
      credential: { token: minted.body.token },
      end: () => revokeToken(owner.token),
    };
  },
  "a revoked session": async () => {
    const owner = await user();
    const session = await testSession(owner.principalId);
    return {
      user: owner,
      credential: { cookie: `${SESSION_COOKIE}=${session.cookie}` },
      end: () =>
        run("UPDATE sessions SET revoked_at = ? WHERE id = ?", Date.now(), session.sessionId),
    };
  },
  "a session whose source token was revoked": async () => {
    const owner = await user();
    const res = await exports.default.fetch(`${ORIGIN}/auth/token`, {
      method: "POST",
      headers: { Origin: ORIGIN, "Content-Type": "application/json" },
      body: JSON.stringify({ token: owner.token }),
    });
    expect(res.status).toBe(200);
    const cookie = res.headers.get("Set-Cookie")?.split(";")[0] ?? "";
    return { user: owner, credential: { cookie }, end: () => revokeToken(owner.token) };
  },
  "a revoked delegation grant": async () => {
    const owner = await user();
    const agent = await agentFor(owner, SCOPES);
    return {
      user: owner,
      credential: { token: agent.delegated },
      end: () => revokeGrant(agent.grantId),
    };
  },
  "a revoked parent grant": async () => {
    const owner = await user();
    const first = await agentFor(owner, [...SCOPES, "grants:write"]);
    const second = await agentFor(owner, ["metadata:read"]);
    const sub = await json<{ id: string }>(
      api("POST", "/grants", first.own, {
        agent: second.handle,
        scopes: SCOPES,
        parent: first.grantId,
      }),
    );
    expect(sub.status).toBe(201);
    // Only the parent: the grant passed down from it stays unrevoked.
    return {
      user: owner,
      credential: { token: await exchange(second.own, sub.body.id) },
      end: () => revokeGrant(first.grantId),
    };
  },
  "a disabled acting agent": async () => {
    const owner = await user();
    const agent = await agentFor(owner, SCOPES);
    return {
      user: owner,
      credential: { token: agent.delegated },
      end: () => run("UPDATE principals SET disabled_at = ? WHERE id = ?", Date.now(), agent.id),
    };
  },
  "a suspended user": async () => {
    const owner = await user();
    return {
      user: owner,
      credential: owner,
      end: async () => {
        await expectStatus(api("PUT", `/users/${owner.handle}/suspended`, admin.token, {}), 204);
      },
    };
  },
  "a user suspended and unsuspended since the request began": async () => {
    const owner = await user();
    return {
      user: owner,
      credential: owner,
      end: async () => {
        await expectStatus(api("PUT", `/users/${owner.handle}/suspended`, admin.token, {}), 204);
        await expectStatus(api("DELETE", `/users/${owner.handle}/suspended`, admin.token), 204);
      },
    };
  },
  "the user an agent acts for, suspended": async () => {
    const owner = await user();
    const agent = await agentFor(owner, SCOPES);
    return {
      user: owner,
      credential: { token: agent.delegated },
      end: async () => {
        await expectStatus(api("PUT", `/users/${owner.handle}/suspended`, admin.token, {}), 204);
      },
    };
  },
};

type Oracle = "none" | "name" | "quota";

async function fill(ownerId: string, name: string) {
  await run(
    `INSERT INTO repos (id, owner_id, name, network_id, org_shard, visibility, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, 'private', ?, ?)`,
    newId("rep"),
    ownerId,
    name,
    newId("net"),
    DEFAULT_ORG_SHARD,
    Date.now(),
    Date.now(),
  );
}

const idOf = async (handle: string) =>
  (
    await env.DIRECTORY.prepare("SELECT id FROM principals WHERE handle = ?")
      .bind(handle)
      .first<{ id: string }>()
  )?.id as string;

const activeRepos = async (ownerId: string) =>
  (
    await env.DIRECTORY.prepare(
      "SELECT count(*) AS n FROM repos WHERE owner_id = ? AND state = 'active'",
    )
      .bind(ownerId)
      .first<{ n: number }>()
  )?.n ?? 0;

interface Publication {
  readonly action: "repo.create" | "repo.fork";
  prepare(caller: Caller): Promise<{ ownerHandle: string; send(name: string): Promise<Response> }>;
}

const PUBLICATIONS: Record<string, Publication> = {
  "repos.create": {
    action: "repo.create",
    async prepare(caller) {
      return {
        ownerHandle: caller.user.handle,
        send: (name) => call(caller.credential, "POST", "/user/repos", { name }),
      };
    },
  },
  "orgs.repos.create": {
    action: "repo.create",
    async prepare(caller) {
      const login = caller.org ?? (await newOrg(caller.user));
      return {
        ownerHandle: login,
        send: (name) => call(caller.credential, "POST", `/orgs/${login}/repos`, { name }),
      };
    },
  },
  "repos.generate": {
    action: "repo.create",
    async prepare(caller) {
      const template = uniqueId("tpl");
      const path = `/repos/${caller.user.handle}/${template}`;
      await expectStatus(api("POST", "/user/repos", caller.user.token, { name: template }), 201);
      await expectStatus(
        api("PUT", `${path}/contents/a.txt`, caller.user.token, {
          message: "a",
          content: btoa("a"),
        }),
        200,
      );
      await expectStatus(api("PATCH", path, caller.user.token, { is_template: true }), 200);
      return {
        ownerHandle: caller.user.handle,
        send: (name) => call(caller.credential, "POST", `${path}/generate`, { name }),
      };
    },
  },
  "repos.fork": {
    action: "repo.fork",
    async prepare(caller) {
      const parent = uniqueId("p");
      const path = `/repos/${caller.user.handle}/${parent}`;
      await expectStatus(api("POST", "/user/repos", caller.user.token, { name: parent }), 201);
      await expectStatus(
        api("PUT", `${path}/contents/a.txt`, caller.user.token, {
          message: "a",
          content: btoa("a"),
        }),
        200,
      );
      return {
        ownerHandle: caller.user.handle,
        send: (name) => call(caller.credential, "POST", `${path}/forks`, { name }),
      };
    },
  },
};

async function publishAfterAuthorityEnds(
  publication: Publication,
  makeCaller: () => Promise<Caller>,
  oracle: Oracle,
) {
  const caller = await makeCaller();
  const { ownerHandle, send } = await publication.prepare(caller);
  const ownerId = await idOf(ownerHandle);
  const name = uniqueId("late");
  if (oracle === "quota")
    await expectStatus(
      api("PUT", `/admin/accounts/${ownerHandle}/quota`, admin.token, {
        max_repos: (await activeRepos(ownerId)) + 1,
      }),
      200,
    );
  publishHooks.before = async () => {
    delete publishHooks.before;
    await caller.end();
    if (oracle === "name") await fill(ownerId, name.toUpperCase());
    if (oracle === "quota") await fill(ownerId, uniqueId("filler"));
  };
  const before = Date.now();
  const sent = await send(name);
  const res = await json<{ code?: string }>(sent);
  expect(publishHooks.before, "the request reached the publishing batch").toBeUndefined();
  expect(res).toMatchObject({ status: 401, body: { code: "invalid_token" } });
  expect(sent.headers.get("WWW-Authenticate")).toBe(
    `Bearer realm="fyrden", resource_metadata="${ORIGIN}/.well-known/oauth-protected-resource/api", error="invalid_token"`,
  );

  const published = await env.DIRECTORY.prepare(
    `SELECT id, state FROM repos WHERE owner_id = ? AND name = ? COLLATE NOCASE
       AND created_at >= ? AND name <> ?`,
  )
    .bind(ownerId, name, before, name.toUpperCase())
    .all<{ id: string; state: string }>();
  expect(published.results).toEqual([]);
  const audited = await env.DIRECTORY.prepare(
    `SELECT count(*) AS n FROM audit_log
     WHERE action = ? AND at >= ? AND json_extract(details, '$.name') = ?`,
  )
    .bind(publication.action, before, name)
    .first<{ n: number }>();
  expect(audited?.n).toBe(0);

  if (publication.action !== "repo.fork") return;
  const { results: discarded } = await env.DIRECTORY.prepare(
    `SELECT r.id, r.state, d.step FROM repos r JOIN repo_deletions d ON d.repo_id = r.id
     WHERE r.owner_id = ? AND r.id = r.name AND r.created_at >= ?`,
  )
    .bind(ownerId, before)
    .all<{ id: string; state: string; step: string }>();
  expect(discarded.length).toBe(1);
  const [copy] = discarded;
  expect(copy?.state).not.toBe("active");
  await advanceDeletions(env, { limit: 100 });
  expect(
    await env.DIRECTORY.prepare("SELECT state FROM repos WHERE id = ?")
      .bind(copy?.id)
      .first<{ state: string }>(),
  ).toEqual({ state: "deleted" });
  expect(
    (
      await env.DIRECTORY.prepare(
        "SELECT count(*) AS n FROM audit_log WHERE action = 'repo.fork' AND target_id = ?",
      )
        .bind(copy?.id)
        .first<{ n: number }>()
    )?.n,
  ).toBe(0);
}

describe.each(Object.entries(PUBLICATIONS))("%s", (_, publication) => {
  it.each(Object.keys(CALLERS))("publishes nothing for %s", async (caller) => {
    await publishAfterAuthorityEnds(publication, CALLERS[caller] as () => Promise<Caller>, "none");
  });

  it.each([
    ["a revoked personal access token", "name"],
    ["a revoked personal access token", "quota"],
    ["a revoked delegation grant", "name"],
    ["a revoked session", "quota"],
  ] as const)("answers %s before a %s it would also refuse", async (caller, oracle) => {
    await publishAfterAuthorityEnds(publication, CALLERS[caller] as () => Promise<Caller>, oracle);
  });
});

const LIVE = [
  "a revoked personal access token",
  "a revoked session",
  "a revoked delegation grant",
  "a revoked parent grant",
];

describe.each(Object.entries(PUBLICATIONS))(
  "%s for a caller whose authority holds",
  (_, publication) => {
    it.each(LIVE)("still publishes, given %s not yet ended", async (key) => {
      const caller = await (CALLERS[key] as () => Promise<Caller>)();
      const { send } = await publication.prepare(caller);
      expect((await send(uniqueId("ok"))).status).toBe(201);
    });
  },
);

const tokenId = async (token: string) =>
  (
    await env.DIRECTORY.prepare("SELECT id FROM tokens WHERE token_hash = ?")
      .bind(await hashToken(token))
      .first<{ id: string }>()
  )?.id as string;

async function revokeOnly(token: string, minted: readonly string[]) {
  await revokeToken(token);
  for (const child of minted)
    await run("UPDATE tokens SET revoked_at = NULL WHERE id = ?", await tokenId(child));
}

async function selfIssued(admin: Who, using: string): Promise<string> {
  const minted = await json<{ token: string }>(
    api("POST", `/admin/users/${admin.principalId}/tokens`, using, {}),
  );
  expect(minted.status).toBe(201);
  return minted.body.token;
}

const expire = async (table: "tokens" | "sessions" | "grants", column: string, value: string) =>
  run(`UPDATE ${table} SET expires_at = ? WHERE ${column} = ?`, Date.now(), value);

const disable = (principalId: string) =>
  run("UPDATE principals SET disabled_at = ? WHERE id = ?", Date.now(), principalId);

async function newOrg(of: Who): Promise<string> {
  const login = uniqueId("org").slice(0, 39);
  await expectStatus(
    api("POST", "/admin/organizations", admin.token, { login, admin: of.handle }),
    201,
  );
  return login;
}

async function orgAgentFor(owner: Who, org: string, scopes: string[]) {
  const agent = await json<{ id: string; handle: string }>(
    api("POST", "/agents", owner.token, { handle: uniqueId("bot").slice(0, 39), org }),
  );
  expect(agent.status).toBe(201);
  const own = await json<{ token: string }>(
    api("POST", `/agents/${agent.body.handle}/tokens`, owner.token, {}),
  );
  expect(own.status).toBe(201);
  const granted = await json<{ id: string }>(
    api("POST", "/grants", owner.token, { agent: agent.body.handle, scopes }),
  );
  expect(granted.status).toBe(201);
  return {
    ...agent.body,
    own: own.body.token,
    grantId: granted.body.id,
    delegated: await exchange(own.body.token, granted.body.id),
  };
}

const PARTS: Record<string, readonly [keyof typeof PUBLICATIONS, () => Promise<Caller>]> = {
  "the token it was minted from, revoked alone": [
    "repos.create",
    async () => {
      const owner = await user(true);
      const child = await selfIssued(owner, owner.token);
      return {
        user: owner,
        credential: { token: child },
        end: () => revokeOnly(owner.token, [child]),
      };
    },
  ],
  "the token that one was minted from, revoked alone": [
    "repos.create",
    async () => {
      const owner = await user(true);
      const child = await selfIssued(owner, owner.token);
      const grandchild = await selfIssued(owner, child);
      return {
        user: owner,
        credential: { token: grandchild },
        end: () => revokeOnly(owner.token, [child, grandchild]),
      };
    },
  ],
  "an expired token": [
    "repos.create",
    async () => {
      const owner = await user();
      return {
        user: owner,
        credential: owner,
        end: async () => expire("tokens", "id", await tokenId(owner.token)),
      };
    },
  ],
  "an expired session": [
    "repos.create",
    async () => {
      const owner = await user();
      const session = await testSession(owner.principalId);
      return {
        user: owner,
        credential: { cookie: `${SESSION_COOKIE}=${session.cookie}` },
        end: () => expire("sessions", "id", session.sessionId),
      };
    },
  ],
  "an expired grant": [
    "repos.create",
    async () => {
      const owner = await user();
      const agent = await agentFor(owner, SCOPES);
      return {
        user: owner,
        credential: { token: agent.delegated },
        end: () => expire("grants", "id", agent.grantId),
      };
    },
  ],
  "an expired parent grant": [
    "repos.create",
    async () => {
      const { caller, first } = await subDelegated();
      return { ...caller, end: () => expire("grants", "id", first.grantId) };
    },
  ],
  "a disabled agent that passed the grant down": [
    "repos.create",
    async () => {
      const { caller, first } = await subDelegated();
      return { ...caller, end: () => disable(first.id) };
    },
  ],
  "the acting agent's owner, disabled": [
    "orgs.repos.create",
    async () => {
      const owner = await user();
      const org = await newOrg(owner);
      const agent = await orgAgentFor(owner, org, SCOPES);
      const orgId = await idOf(org);
      return {
        user: owner,
        org,
        credential: { token: agent.delegated },
        end: () => disable(orgId),
      };
    },
  ],
  "the owner of both agents of a chain, disabled": [
    "orgs.repos.create",
    async () => {
      const owner = await user();
      const org = await newOrg(owner);
      const first = await orgAgentFor(owner, org, [...SCOPES, "grants:write"]);
      const second = await orgAgentFor(owner, org, ["metadata:read"]);
      const sub = await json<{ id: string }>(
        api("POST", "/grants", first.own, {
          agent: second.handle,
          scopes: SCOPES,
          parent: first.grantId,
        }),
      );
      expect(sub.status).toBe(201);
      const orgId = await idOf(org);
      return {
        user: owner,
        org,
        credential: { token: await exchange(second.own, sub.body.id) },
        end: () => disable(orgId),
      };
    },
  ],
};

async function subDelegated() {
  const owner = await user();
  const first = await agentFor(owner, [...SCOPES, "grants:write"]);
  const second = await agentFor(owner, ["metadata:read"]);
  const sub = await json<{ id: string }>(
    api("POST", "/grants", first.own, {
      agent: second.handle,
      scopes: SCOPES,
      parent: first.grantId,
    }),
  );
  expect(sub.status).toBe(201);
  const caller: Caller = {
    user: owner,
    credential: { token: await exchange(second.own, sub.body.id) },
    end: async () => {},
  };
  return { caller, first };
}

describe("the publishing batch checks each part of the credential itself", () => {
  it.each(Object.keys(PARTS))("publishes nothing for %s", async (key) => {
    const [publication, makeCaller] = PARTS[key] as (typeof PARTS)[string];
    await publishAfterAuthorityEnds(PUBLICATIONS[publication] as Publication, makeCaller, "none");
  });
});
