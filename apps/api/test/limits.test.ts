import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { generateToken, secureRandomBytes } from "@fyrden/domain";
import { uniqueId } from "@fyrden/testing";
import { describe, expect, it, vi } from "vitest";
import { createApp } from "../src/app.js";
import { RATE_LIMIT_RETRY_AFTER_S } from "../src/ops/execute.js";
import wranglerConfig from "../wrangler.jsonc?raw";
import { principalWithToken } from "./helpers/principals.js";
import { logs } from "./setup/log-capture.js";

const deny = { limit: vi.fn(async () => ({ success: false })) };
const allow = { limit: vi.fn(async () => ({ success: true })) };

/** Runs the app against `env` with some bindings replaced, counting D1 statements. */
async function call(path: string, init: RequestInit = {}, overrides: Partial<Env> = {}) {
  const statements: string[] = [];
  const directory = new Proxy(env.DIRECTORY, {
    get(target, prop) {
      if (prop === "prepare") {
        return (query: string) => {
          statements.push(query);
          return target.prepare(query);
        };
      }
      if (prop === "withSession") return (...args: [string?]) => target.withSession(...args);
      const value = Reflect.get(target, prop);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  const ctx = createExecutionContext();
  const res = await createApp().fetch(
    new Request(`https://fyrden.test${path}`, init),
    { ...env, DIRECTORY: directory, ...overrides },
    ctx,
  );
  await waitOnExecutionContext(ctx);
  return { res, statements };
}

const mcpCall = (
  token: string,
  method: string,
  params: Record<string, unknown> = {},
): RequestInit => ({
  method: "POST",
  headers: {
    Authorization: `Bearer ${token}`,
    "Content-Type": "application/json",
    Accept: "application/json, text/event-stream",
    "MCP-Protocol-Version": "2026-07-28",
    "Mcp-Method": method,
    ...(typeof params.name === "string" && { "Mcp-Name": params.name }),
  },
  body: JSON.stringify({
    jsonrpc: "2.0",
    id: 1,
    method,
    params: {
      ...params,
      _meta: {
        "io.modelcontextprotocol/protocolVersion": "2026-07-28",
        "io.modelcontextprotocol/clientInfo": { name: "fyrden-test", version: "0.0.0" },
        "io.modelcontextprotocol/clientCapabilities": {},
      },
    },
  }),
});

describe("rate limits", () => {
  it("limits bootstrap attempts by client address before setup", async () => {
    const attempts = new Map<string, number>();
    const limiter: RateLimit = {
      limit: async ({ key }) => {
        const count = (attempts.get(key) ?? 0) + 1;
        attempts.set(key, count);
        return { success: count <= 2 };
      },
    };
    const attempt = (ip: string, secret = "wrong") =>
      call(
        "/v0/admin/bootstrap",
        {
          method: "POST",
          headers: { "CF-Connecting-IP": ip, "X-Fyrden-Bootstrap-Secret": secret },
        },
        { RATE_LIMIT_AUTH: limiter },
      );
    const ip = "203.0.113.42";
    for (const secret of ["wrong", "also-wrong"])
      expect((await attempt(ip, secret)).res.status).toBe(403);
    const { res, statements } = await attempt(ip);
    expect(res.status).toBe(429);
    expect(res.headers.get("Retry-After")).toBe("60");
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    expect(await res.json()).toMatchObject({ code: "rate_limited" });
    expect(statements).toEqual([]);
    expect((await attempt(ip, env.BOOTSTRAP_SECRET)).res.status).toBe(429);
    expect((await attempt("203.0.113.43")).res.status).toBe(403);
    expect(attempts.get(ip)).toBe(4);
  });

  it("limits authentication attempts per client before any token lookup", async () => {
    const { res, statements } = await call(
      "/api/user",
      {
        headers: {
          // A checksum-valid but unknown token: without the limiter it would reach D1.
          Authorization: `Bearer ${generateToken("pat", secureRandomBytes)}`,
          "CF-Connecting-IP": "203.0.113.7",
        },
      },
      { RATE_LIMIT_AUTH: deny as unknown as RateLimit },
    );
    expect(res.status).toBe(429);
    expect(statements).toEqual([]);
    expect(deny.limit).toHaveBeenCalledWith({ key: "203.0.113.7" });
  });

  it("applies the operation's rate limit on REST and MCP alike", async () => {
    const { token } = await principalWithToken();
    const limited = { RATE_LIMIT_READ: deny as unknown as RateLimit };
    const rest = await call(
      "/api/user",
      { headers: { Authorization: `Bearer ${token}` } },
      limited,
    );
    expect(rest.res.status).toBe(429);
    expect(rest.res.headers.get("Retry-After")).toBe(String(RATE_LIMIT_RETRY_AFTER_S));
    expect(await rest.res.json()).toMatchObject({
      code: "rate_limited",
      retry_after: RATE_LIMIT_RETRY_AFTER_S,
    });

    const mcp = await call(
      "/mcp",
      mcpCall(token, "tools/call", { name: "whoami", arguments: {} }),
      limited,
    );
    const text = await mcp.res.text();
    expect(text).toContain('"isError":true');
    expect(text).not.toContain("structuredContent");
    const data = text.startsWith("{")
      ? text
      : (text
          .split("\n")
          .find((l) => l.startsWith("data: "))
          ?.slice(6) ?? "");
    const answer = JSON.parse(data) as { result: { content: { text: string }[] } };
    expect(JSON.parse(answer.result.content[0]?.text ?? "{}")).toMatchObject({
      code: "rate_limited",
      retry_after: RATE_LIMIT_RETRY_AFTER_S,
    });
  });

  it("tells a refused token to wait the operation rate limits' period, as wrangler.jsonc sets it", () => {
    for (const name of [
      "RATE_LIMIT_READ",
      "RATE_LIMIT_WRITE",
      "RATE_LIMIT_EXPENSIVE",
      "RATE_LIMIT_LIVE",
    ]) {
      const period = new RegExp(`"name": "${name}"[^}]*"period": (\\d+)`).exec(wranglerConfig)?.[1];
      expect([name, Number(period)]).toEqual([name, RATE_LIMIT_RETRY_AFTER_S]);
    }
  });

  it("limits expensive operations from their own bucket, apart from writes", async () => {
    const { token } = await principalWithToken();
    const expensive = { limit: vi.fn(async (_: { key: string }) => ({ success: false })) };
    const write = { limit: vi.fn(async (_: { key: string }) => ({ success: true })) };
    const limited = {
      RATE_LIMIT_EXPENSIVE: expensive as unknown as RateLimit,
      RATE_LIMIT_WRITE: write as unknown as RateLimit,
    };
    const repo = `/api/repos/${uniqueId("owner")}/${uniqueId("repo")}`;
    const post = (body: unknown): RequestInit => ({
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });

    for (const path of [`${repo}/pulls`, `${repo}/actions/workflows/ci.yml/dispatches`]) {
      const { res } = await call(path, post({ head: "a", base: "b", ref: "main" }), limited);
      expect([path, res.status]).toEqual([path, 429]);
    }
    const mcp = await call(
      "/mcp",
      mcpCall(token, "tools/call", {
        name: "create_pull_request",
        arguments: { owner: "o", repo: "r", title: "t", head: "a", base: "b" },
      }),
      limited,
    );
    expect(await mcp.res.text()).toContain("rate_limited");
    const keys = expensive.limit.mock.calls.map(([{ key }]) => key);
    expect(keys).toHaveLength(3);
    expect(new Set(keys).size).toBe(1);
    expect(write.limit).not.toHaveBeenCalled();

    const issue = await call(`${repo}/issues`, post({ title: "t" }), limited);
    expect(issue.res.status).not.toBe(429);
    expect(write.limit).toHaveBeenCalledExactlyOnceWith({ key: keys[0] });
    expect(expensive.limit).toHaveBeenCalledTimes(3);
  });

  it("runs concurrent health checks with the same request id without false failures", async () => {
    const init = { headers: { "X-Request-Id": "same-id" } };
    const overrides = { RATE_LIMIT_HEALTHZ: allow as unknown as RateLimit };
    const [a, b] = await Promise.all([
      call("/healthz", init, overrides),
      call("/healthz", init, overrides),
    ]);
    expect([a.res.status, b.res.status]).toEqual([200, 200]);
  });
});

describe("MCP authentication", () => {
  it("verifies MCP reads from the isolate cache once warm", async () => {
    const { token } = await principalWithToken("agent");
    await call("/mcp", mcpCall(token, "tools/list"));
    const second = await call("/mcp", mcpCall(token, "tools/list"));
    expect(second.res.status).toBe(200);
    expect(second.statements.filter((q) => q.includes("FROM tokens"))).toEqual([]);
  });
});

describe("request logging", () => {
  it("carries the authenticated principal on the completion line", async () => {
    const { token, principalId } = await principalWithToken();
    await call("/api/user", {
      headers: { Authorization: `Bearer ${token}`, "X-Request-Id": "req-principal-1" },
    });
    const done = logs
      .entries()
      .find((e) => e.msg === "request" && e.requestId === "req-principal-1");
    expect(done).toMatchObject({
      principalId,
      principalType: "user",
      route: "/api/user",
      status: 200,
    });
  });
});
