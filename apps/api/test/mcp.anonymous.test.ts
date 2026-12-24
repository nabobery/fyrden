// MCP for a caller with no credential: the 401's scope hint, the anonymous calls a deployment
// serving anonymous reads lets through (the handshake, ping, tools/list and get_repo), and the
// HTTP 403 a token gets when only a scope it lacks refuses a tool.
import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { createLogger, createMetrics } from "@fyrden/adapters-cloudflare/obs";
import { createFakeDataset } from "@fyrden/adapters-cloudflare/obs/testing";
import { type OperationDef, registry } from "@fyrden/api-contract";
import { SCOPE_NAMES } from "@fyrden/domain";
import { uniqueId } from "@fyrden/testing";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/app.js";
import { runTool } from "../src/mcp/mount.js";
import type { OpContext } from "../src/ops/execute.js";
import { agentFor } from "./helpers/agents.js";
import { api, user, type Who } from "./helpers/api.js";
import { principalWithToken, scopedToken } from "./helpers/principals.js";

const ORIGIN = "https://fyrden.test";
const IP = "203.0.113.9";
const READS = { FYRDEN_ANONYMOUS_READS: "on" };
const METADATA = `${ORIGIN}/.well-known/oauth-protected-resource/mcp`;
const ALL_SCOPES = SCOPE_NAMES.join(" ");

type Era = "2026-07-28" | "2025-11-25";
const ERAS: readonly Era[] = ["2026-07-28", "2025-11-25"];

const toolOf = (id: string) => {
  const op = registry.find((o) => o.id === id);
  if (!op?.mcp) throw new Error(`${id} has no tool`);
  return op.mcp.tool;
};

/** A JSON-RPC request as a client of `era` sends it: 2026-07-28 with its headers and `_meta`. */
function message(
  era: Era,
  method: string,
  params: Record<string, unknown> = {},
  id: number | null = 1,
) {
  const name =
    typeof params.name === "string"
      ? params.name
      : typeof params.uri === "string"
        ? params.uri
        : undefined;
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    Accept: "application/json, text/event-stream",
    ...(method !== "initialize" && { "MCP-Protocol-Version": era }),
    ...(era === "2026-07-28" && { "Mcp-Method": method }),
    ...(era === "2026-07-28" && name !== undefined && { "Mcp-Name": name }),
  };
  const body = {
    jsonrpc: "2.0",
    ...(id !== null && { id }),
    method,
    params:
      era === "2026-07-28"
        ? {
            ...params,
            _meta: {
              "io.modelcontextprotocol/protocolVersion": era,
              "io.modelcontextprotocol/clientInfo": { name: "fyrden-test", version: "0.0.0" },
              "io.modelcontextprotocol/clientCapabilities": {},
            },
          }
        : params,
  };
  return { headers, body: JSON.stringify(body) };
}

const INITIALIZE = {
  protocolVersion: "2025-11-25",
  capabilities: {},
  clientInfo: { name: "fyrden-test", version: "0.0.0" },
};

/** `target` with its `prepare` calls recorded in `statements`, its sessions' too. */
function recorded<T extends object>(target: T, statements: string[]): T {
  return new Proxy(target, {
    get(inner, prop) {
      const value = Reflect.get(inner, prop);
      if (prop === "prepare")
        return (query: string) => {
          statements.push(query);
          return (value as (q: string) => unknown).call(inner, query);
        };
      if (prop === "withSession")
        return (...args: unknown[]) =>
          recorded((value as (...a: unknown[]) => object).apply(inner, args), statements);
      return typeof value === "function" ? value.bind(inner) : value;
    },
  });
}

/** A request to the app's /mcp with `overrides` on its env, and the storage it reached. */
async function mcp(init: RequestInit, overrides: Record<string, unknown> = {}, path = "/mcp") {
  const statements: string[] = [];
  const objects: string[] = [];
  const repos = new Proxy(env.REPO, {
    get(inner, prop) {
      const value = Reflect.get(inner, prop);
      if (prop === "getByName")
        return (name: string) => {
          objects.push(name);
          return inner.getByName(name);
        };
      return typeof value === "function" ? value.bind(inner) : value;
    },
  });
  const ctx = createExecutionContext();
  const streamed = await createApp().fetch(
    new Request(`${ORIGIN}${path}`, init),
    { ...env, DIRECTORY: recorded(env.DIRECTORY, statements), REPO: repos, ...overrides } as Env,
    ctx,
  );
  const text = await streamed.text();
  const res = new Response(text, streamed);
  await waitOnExecutionContext(ctx);
  return { res, text, statements, objects };
}

/** Sends `method` as a client of `era` with `headers` (an address by default). */
function send(
  era: Era,
  method: string,
  params: Record<string, unknown> = {},
  overrides: Record<string, unknown> = READS,
  headers: Record<string, string> = { "CF-Connecting-IP": IP },
  id: number | null = 1,
) {
  const sent = message(era, method, params, id);
  return mcp(
    { method: "POST", headers: { ...sent.headers, ...headers }, body: sent.body },
    overrides,
  );
}

/** The first JSON-RPC message of an answer (JSON, or the first SSE event). */
function rpcOf(text: string): {
  result?: Record<string, unknown> & {
    tools?: { name: string }[];
    isError?: boolean;
    content?: { text: string }[];
    structuredContent?: Record<string, unknown>;
  };
  error?: unknown;
} {
  const json = text.startsWith("{")
    ? text
    : (text
        .split("\n")
        .find((l) => l.startsWith("data: "))
        ?.slice(6) ?? "");
  return JSON.parse(json);
}

/** The parameters of a `Bearer` challenge. */
function challenge(res: Response): Record<string, string> {
  const header = res.headers.get("WWW-Authenticate") ?? "";
  expect(header.startsWith("Bearer ")).toBe(true);
  return Object.fromEntries(
    [...header.matchAll(/([a-z_]+)="([^"]*)"/g)].map(([, key, value]) => [key, value]),
  );
}

let owner: Who;
let shown: string;
let hidden: string;

beforeEach(async () => {
  owner = await user();
  const make = async () => {
    const name = uniqueId("r");
    expect((await api("POST", "/user/repos", owner.token, { name })).status).toBe(201);
    return name;
  };
  shown = await make();
  hidden = await make();
  expect(
    (
      await api("PUT", `/repos/${owner.handle}/${shown}/visibility`, owner.token, {
        visibility: "public",
      })
    ).status,
  ).toBe(200);
});

describe("MCP with no credential, while the deployment serves no anonymous reads", () => {
  it("answers 401 as before, its challenge naming the scope the call needs", async () => {
    for (const era of ERAS) {
      const listing = await send(era, "tools/list", {}, {});
      expect([era, listing.res.status]).toEqual([era, 401]);
      expect(JSON.parse(listing.text)).toMatchObject({ code: "unauthenticated" });
      expect(challenge(listing.res)).toEqual({
        realm: "fyrden",
        resource_metadata: METADATA,
        scope: ALL_SCOPES,
      });
    }
    const named = await send(
      "2026-07-28",
      "tools/call",
      { name: toolOf("repos.contents.get"), arguments: {} },
      {},
    );
    expect(challenge(named.res).scope).toBe("contents:read");
    // A 2025 client names its tool only in the body, which a request with no credential never
    // has read.
    const unnamed = await send(
      "2025-11-25",
      "tools/call",
      { name: toolOf("repos.contents.get"), arguments: {} },
      {},
    );
    expect(challenge(unnamed.res).scope).toBe(ALL_SCOPES);
    const anonymous = await send("2026-07-28", "tools/list", {}, {});
    expect([anonymous.statements, anonymous.objects]).toEqual([[], []]);
  });
});

describe("anonymous MCP, where the deployment serves anonymous reads", () => {
  it("serves the handshake, ping and tools/list, listing get_repo alone, never to be stored", async () => {
    const initialize = await send("2025-11-25", "initialize", INITIALIZE);
    expect(initialize.res.status).toBe(200);
    expect(initialize.res.headers.get("Cache-Control")).toBe("no-store");
    expect(rpcOf(initialize.text).result).toMatchObject({ protocolVersion: "2025-11-25" });
    const initialized = await send(
      "2025-11-25",
      "notifications/initialized",
      {},
      READS,
      undefined,
      null,
    );
    expect([initialized.res.status, initialized.res.headers.get("Cache-Control")]).toEqual([
      202,
      "no-store",
    ]);
    // 2026-07-28 removed ping.
    const ping = await send("2025-11-25", "ping");
    expect([ping.res.status, ping.res.headers.get("Cache-Control")]).toEqual([200, "no-store"]);
    for (const era of ERAS) {
      const listed = await send(era, "tools/list");
      expect([era, listed.res.status, listed.res.headers.get("Cache-Control")]).toEqual([
        era,
        200,
        "no-store",
      ]);
      expect(rpcOf(listed.text).result?.tools?.map((t) => t.name)).toEqual([toolOf("repos.get")]);
    }
  });

  it("calls get_repo on a public repository, and answers a private one as a missing one", async () => {
    const missing = uniqueId("r");
    for (const era of ERAS) {
      const call = (repo: string) =>
        send(era, "tools/call", {
          name: toolOf("repos.get"),
          arguments: { owner: owner.handle, repo },
        });
      const got = await call(shown);
      expect([era, got.res.status, got.res.headers.get("Cache-Control")]).toEqual([
        era,
        200,
        "no-store",
      ]);
      expect(rpcOf(got.text).result?.structuredContent).toMatchObject({
        full_name: `${owner.handle}/${shown}`,
        visibility: "public",
        permissions: { admin: false, maintain: false, push: false, triage: false, pull: true },
      });
      const [secret, none] = [await call(hidden), await call(missing)];
      const shape = (text: string, name: string) =>
        text.replaceAll(name, "<name>").replace(/\\"request_id\\":\\"[^\\]*\\"/, "");
      expect([era, secret.res.status]).toEqual([era, 200]);
      expect(rpcOf(secret.text).result?.isError).toBe(true);
      expect(shape(secret.text, hidden)).toBe(shape(none.text, missing));
      expect(
        [...secret.res.headers.entries()].filter(([k]) => k !== "date" && k !== "x-request-id"),
      ).toEqual(
        [...none.res.headers.entries()].filter(([k]) => k !== "date" && k !== "x-request-id"),
      );
    }
  });

  it("refuses every other tool, resources, listening and batches with the 401 challenge", async () => {
    for (const era of ERAS) {
      const refusals = [
        {
          sent: await send(era, "tools/call", {
            name: toolOf("repos.contents.get"),
            arguments: { owner: owner.handle, repo: shown, path: "a.txt" },
          }),
          scope: "contents:read",
        },
        {
          sent: await send(era, "tools/call", { name: "whoami", arguments: {} }),
          scope: ALL_SCOPES,
        },
        {
          sent: await send(era, "tools/call", { name: "no_such_tool", arguments: {} }),
          scope: ALL_SCOPES,
        },
        {
          sent: await send(era, "resources/read", {
            uri: `fyrden://repos/${owner.handle}/${shown}/files/a.txt`,
          }),
          scope: ALL_SCOPES,
        },
        { sent: await send(era, "resources/templates/list"), scope: ALL_SCOPES },
        { sent: await send(era, "prompts/list"), scope: ALL_SCOPES },
        { sent: await send(era, "subscriptions/listen", { filter: {} }), scope: ALL_SCOPES },
      ];
      for (const { sent, scope } of refusals) {
        expect([era, sent.res.status, sent.res.headers.get("Cache-Control")]).toEqual([
          era,
          401,
          "no-store",
        ]);
        expect(JSON.parse(sent.text)).toMatchObject({ code: "unauthenticated" });
        expect(challenge(sent.res)).toEqual({
          realm: "fyrden",
          resource_metadata: METADATA,
          scope,
        });
      }
    }
    const batch = await mcp(
      {
        method: "POST",
        headers: {
          ...message("2025-11-25", "ping").headers,
          "CF-Connecting-IP": IP,
        },
        body: JSON.stringify([
          { jsonrpc: "2.0", id: 1, method: "ping" },
          { jsonrpc: "2.0", id: 2, method: "tools/list" },
        ]),
      },
      READS,
    );
    expect([batch.res.status, batch.res.headers.get("Cache-Control")]).toEqual([401, "no-store"]);
    const stream = await mcp(
      {
        method: "GET",
        headers: {
          Accept: "text/event-stream",
          "MCP-Protocol-Version": "2025-11-25",
          "CF-Connecting-IP": IP,
        },
      },
      READS,
    );
    expect([stream.res.status, stream.res.headers.get("Cache-Control")]).toEqual([401, "no-store"]);
    const garbled = await mcp(
      {
        method: "POST",
        headers: { ...message("2025-11-25", "ping").headers, "CF-Connecting-IP": IP },
        body: "{not json",
      },
      READS,
    );
    expect(garbled.res.status).toBe(401);
  });

  it("keeps no-store on an anonymous request that fails", async () => {
    const broken = {
      limit: async () => {
        throw new Error("limiter down");
      },
    };
    const { res } = await send(
      "2025-11-25",
      "tools/list",
      {},
      { ...READS, RATE_LIMIT_ANONYMOUS: broken },
    );
    expect([res.status, res.headers.get("Cache-Control")]).toEqual([500, "no-store"]);
  });

  it("limits each address before it reads the body or any storage", async () => {
    const refuse = { limit: vi.fn(async (_: { key: string }) => ({ success: false })) };
    const streamed = () => {
      const read = { pulled: false };
      // No queue: the body is pulled only when something reads it.
      const body = new ReadableStream<Uint8Array>(
        {
          pull(controller) {
            read.pulled = true;
            controller.enqueue(new TextEncoder().encode(message("2025-11-25", "tools/list").body));
            controller.close();
          },
        },
        { highWaterMark: 0 },
      );
      const init = {
        method: "POST",
        headers: { ...message("2025-11-25", "tools/list").headers, "CF-Connecting-IP": IP },
        body,
        duplex: "half",
      } as RequestInit;
      return { read, init };
    };
    const refused = streamed();
    const limited = await mcp(refused.init, { ...READS, RATE_LIMIT_ANONYMOUS: refuse });
    expect([limited.res.status, limited.res.headers.get("Cache-Control")]).toEqual([
      429,
      "no-store",
    ]);
    expect(limited.res.headers.get("Retry-After")).toBe("60");
    expect([limited.statements, limited.objects, refused.read.pulled]).toEqual([[], [], false]);
    expect(refuse.limit.mock.calls.map(([{ key }]) => key)).toEqual([IP]);
    const admitted = streamed();
    expect((await mcp(admitted.init, READS)).res.status).toBe(200);
    expect(admitted.read.pulled).toBe(true);
  });

  it("never takes a credential presented, valid or not, as anonymous, nor a request with no address", async () => {
    for (const headers of [
      { Authorization: "Bearer fyrden_pat_not-a-token", "CF-Connecting-IP": IP },
      { Authorization: "Basic !!!", "CF-Connecting-IP": IP },
      { "X-Fyrden-Session": "1", "CF-Connecting-IP": IP },
      { "X-Fyrden-Session": "0", "CF-Connecting-IP": IP },
      {},
    ]) {
      const listed = await send("2026-07-28", "tools/list", {}, READS, headers);
      expect([headers, listed.res.status]).toEqual([headers, 401]);
    }
    const invalid = await send("2026-07-28", "tools/list", {}, READS, {
      Authorization: "Bearer fyrden_pat_not-a-token",
      "CF-Connecting-IP": IP,
    });
    expect(challenge(invalid.res)).toEqual({
      realm: "fyrden",
      resource_metadata: METADATA,
      error: "invalid_token",
    });
  });
});

describe("a token missing a tool's scope", () => {
  it("gets HTTP 403 insufficient_scope naming the scope, at the 401's metadata", async () => {
    const readOnly = await scopedToken(owner.principalId, ["metadata:read"]);
    for (const era of ERAS) {
      const refused = await send(
        era,
        "tools/call",
        {
          name: toolOf("issues.create"),
          arguments: { owner: owner.handle, repo: shown, title: "t" },
        },
        {},
        { Authorization: `Bearer ${readOnly}` },
      );
      expect([era, refused.res.status, refused.res.headers.get("Cache-Control")]).toEqual([
        era,
        403,
        "no-store",
      ]);
      expect(JSON.parse(refused.text)).toMatchObject({ code: "insufficient_scope" });
      expect(challenge(refused.res)).toEqual({
        error: "insufficient_scope",
        scope: "issues:write",
        resource_metadata: METADATA,
      });
    }
  });

  it("is offered only when the executor refuses for the scope alone, after every check before it", async () => {
    const readOnly = await scopedToken(owner.principalId, ["metadata:read"]);
    const create = (era: Era, overrides: Record<string, unknown>) =>
      send(
        era,
        "tools/call",
        {
          name: toolOf("issues.create"),
          arguments: { owner: owner.handle, repo: shown, title: "t" },
        },
        overrides,
        { Authorization: `Bearer ${readOnly}` },
      );
    const refuse = { limit: vi.fn(async (_: { key: string }) => ({ success: false })) };
    for (const era of ERAS) {
      for (const [blocked, overrides, code] of [
        ["maintenance", { FYRDEN_READ_MODEL_MAINTENANCE: "on" }, "read_model_maintenance"],
        ["rate limit", { RATE_LIMIT_WRITE: refuse }, "rate_limited"],
      ] as const) {
        const answer = await create(era, overrides);
        expect([era, blocked, answer.res.status]).toEqual([era, blocked, 200]);
        const result = rpcOf(answer.text).result;
        expect([era, blocked, result?.isError]).toEqual([era, blocked, true]);
        expect(JSON.parse(result?.content?.[0]?.text ?? "{}")).toMatchObject({ code });
      }
      const stepUp = await create(era, {});
      expect([era, stepUp.res.status]).toEqual([era, 403]);
      expect(challenge(stepUp.res)).toMatchObject({ scope: "issues:write" });
    }
  });

  it("keeps every refusal a step-up cannot satisfy in the tool's result", async () => {
    const agent = await principalWithToken("agent");
    const asAgent = await send(
      "2026-07-28",
      "tools/call",
      { name: toolOf("agents.create"), arguments: { handle: "never" } },
      {},
      { Authorization: `Bearer ${agent.token}` },
    );
    expect(asAgent.res.status).toBe(200);
    expect(rpcOf(asAgent.text).result?.content?.[0]?.text).toContain("principal_type_not_allowed");

    const notAdmin = await scopedToken(owner.principalId, ["instance:admin"]);
    const instance = await send(
      "2026-07-28",
      "tools/call",
      { name: toolOf("admin.users.create"), arguments: { handle: uniqueId("u") } },
      {},
      { Authorization: `Bearer ${notAdmin}` },
    );
    expect(instance.res.status).toBe(200);
    expect(rpcOf(instance.text).result?.isError).toBe(true);

    // grants:read is missing too, but no grant could give it: list_grants refuses a delegated token.
    const delegated = await agentFor(owner, ["metadata:read"], undefined, `${ORIGIN}/mcp`);
    const grants = await send(
      "2026-07-28",
      "tools/call",
      { name: toolOf("grants.list"), arguments: {} },
      {},
      { Authorization: `Bearer ${delegated.delegated}` },
    );
    expect(grants.res.status).toBe(200);
    expect(rpcOf(grants.text).result?.isError).toBe(true);
  });
});

/** `env.REPO` with each object's `method` replaced by `around(inner call)`. */
function aroundMethod(method: string, around: (inner: () => Promise<unknown>) => Promise<unknown>) {
  return new Proxy(env.REPO, {
    get(repos, prop) {
      if (prop === "getByName")
        return (name: string) => {
          const stub = repos.getByName(name) as unknown as Record<
            string | symbol,
            (...a: unknown[]) => Promise<unknown>
          >;
          return new Proxy(stub, {
            get(target, key) {
              // Not thenable: an async function returns the stub itself.
              if (key === "then") return undefined;
              if (key === method)
                return (...args: unknown[]) =>
                  around(() => target[method]?.(...args) as Promise<unknown>);
              return (...args: unknown[]) => target[key]?.(...args);
            },
          });
        };
      const value = Reflect.get(repos, prop);
      return typeof value === "function" ? value.bind(repos) : value;
    },
  });
}

/** `env.DIRECTORY` whose primary knows no token: re-verification there fails. */
function primaryWithoutTokens(): D1Database {
  return new Proxy(env.DIRECTORY, {
    get(db, prop) {
      if (prop === "withSession")
        return (constraint?: D1SessionConstraint | D1SessionBookmark) => {
          const session = db.withSession(constraint);
          if (constraint !== "first-primary") return session;
          return new Proxy(session, {
            get(inner, key) {
              if (key === "prepare")
                return (query: string) =>
                  query.includes("FROM tokens t JOIN principals")
                    ? { bind: () => ({ first: async () => null }) }
                    : inner.prepare(query);
              const value = Reflect.get(inner, key);
              return typeof value === "function" ? value.bind(inner) : value;
            },
          });
        };
      const value = Reflect.get(db, prop);
      return typeof value === "function" ? value.bind(db) : value;
    },
  });
}

describe("a tool call's step-up decision", () => {
  it("keeps a failed re-verification on the primary in the tool's result", async () => {
    const readOnly = await scopedToken(owner.principalId, ["metadata:read"]);
    for (const era of ERAS) {
      const answer = await send(
        era,
        "tools/call",
        {
          name: toolOf("issues.create"),
          arguments: { owner: owner.handle, repo: shown, title: "t" },
        },
        { DIRECTORY: primaryWithoutTokens() },
        { Authorization: `Bearer ${readOnly}` },
      );
      expect([era, answer.res.status]).toEqual([era, 200]);
      const result = rpcOf(answer.text).result;
      expect([era, result?.isError]).toEqual([era, true]);
      expect(JSON.parse(result?.content?.[0]?.text ?? "{}")).toMatchObject({ status: 401 });
    }
  });

  it("keeps a refusal for a session's alone in the tool's result, deciding no step-up", async () => {
    const op = registry.find((o) => o.id === "repos.get") as OperationDef;
    const auth = { id: uniqueId("tok"), type: "pat", principalType: "user", scopes: [] };
    const ctx = {
      env,
      auth,
      authState: { record: auth, mode: "write", verifyForWrite: vi.fn() },
      log: createLogger({}, () => {}),
      metrics: createMetrics(createFakeDataset().dataset),
      requestId: "req-mcp",
      requestHost: "api.fyrden.test",
      requestOrigin: "https://api.fyrden.test",
      waitUntil: () => {},
    } as unknown as OpContext;
    const decide = vi.fn();
    const handler = vi.fn();
    const result = await runTool(
      { ...op, permission: "emails:read" },
      handler,
      ctx,
      {},
      { decide },
    );
    expect(JSON.parse((result.content[0] as { text: string }).text)).toMatchObject({
      code: "session_required",
    });
    expect([result.isError, decide.mock.calls, handler.mock.calls]).toEqual([
      true,
      [[undefined]],
      [],
    ]);
  });

  it("streams a legacy SSE answer while its tool still runs", async () => {
    const token = await scopedToken(owner.principalId, ["metadata:read"]);
    let open = () => {};
    const gate = new Promise<void>((resolve) => {
      open = resolve;
    });
    let entered = () => {};
    const reached = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const repos = aroundMethod("details", async (inner) => {
      entered();
      await gate;
      return inner();
    });
    const sent = message("2025-11-25", "tools/call", {
      name: toolOf("repos.get"),
      arguments: { owner: owner.handle, repo: shown },
    });
    const ctx = createExecutionContext();
    const answering = createApp().fetch(
      new Request(`${ORIGIN}/mcp`, {
        method: "POST",
        headers: { ...sent.headers, Authorization: `Bearer ${token}` },
        body: sent.body,
      }),
      { ...env, REPO: repos } as Env,
      ctx,
    );
    await reached;
    const res = await answering;
    expect([res.status, res.headers.get("Content-Type"), res.headers.get("Cache-Control")]).toEqual(
      [200, "text/event-stream", "no-store"],
    );
    open();
    const text = await res.text();
    await waitOnExecutionContext(ctx);
    expect(rpcOf(text).result?.structuredContent).toMatchObject({ name: shown });
  });
});

describe("a toolset asked for anonymously", () => {
  it("narrows tools/list only: get_repo still answers a call at the same URL", async () => {
    const at = "/mcp?toolset=pulls";
    for (const era of ERAS) {
      const list = message(era, "tools/list");
      const listed = await mcp(
        { method: "POST", headers: { ...list.headers, "CF-Connecting-IP": IP }, body: list.body },
        READS,
        at,
      );
      expect([era, listed.res.status]).toEqual([era, 200]);
      expect(rpcOf(listed.text).result?.tools ?? []).toEqual([]);
      const called = message(era, "tools/call", {
        name: toolOf("repos.get"),
        arguments: { owner: owner.handle, repo: shown },
      });
      const answer = await mcp(
        {
          method: "POST",
          headers: { ...called.headers, "CF-Connecting-IP": IP },
          body: called.body,
        },
        READS,
        at,
      );
      expect([era, answer.res.status]).toEqual([era, 200]);
      const result = rpcOf(answer.text).result;
      expect([era, result?.isError ?? false]).toEqual([era, false]);
      expect(result?.content?.[0]?.text).toContain(shown);
    }
  });
});
