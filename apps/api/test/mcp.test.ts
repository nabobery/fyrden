import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { mcpInput, mcpTools, type OperationDef, registry } from "@fyrden/api-contract";
import { isPermission, permissionDef } from "@fyrden/domain";
import { uniqueId } from "@fyrden/testing";
import {
  createMcpHandler,
  McpServer,
  type StandardSchemaWithJSON,
} from "@modelcontextprotocol/server";
import { beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { mcpOriginAllowed, withConvertedJsonSchema } from "../src/mcp/mount.js";
import { RATE_LIMIT_RETRY_AFTER_S } from "../src/ops/execute.js";
import { agentFor } from "./helpers/agents.js";
import { api, json, user } from "./helpers/api.js";
import { createRepo } from "./helpers/git-http.js";
import { callTool } from "./helpers/mcp.js";
import { principalWithToken, scopedToken } from "./helpers/principals.js";
import { logs } from "./setup/log-capture.js";

const MCP = "https://fyrden.test/mcp";

/**
 * Byte budgets of a `tools/list` JSON-RPC answer (UTF-8), by credential:
 * the measured sizes in docs/operations/limits.md with some headroom.
 * Raising one needs the measurement there updated.
 */
const TOOLS_LIST_BUDGET_BYTES = {
  admin: 900_000,
  user: 880_000,
  agent: 820_000,
  userReadOnly: 360_000,
  delegatedRead: 300_000,
  userCode: 90_000,
  userPulls: 210_000,
};
type Credential = keyof typeof TOOLS_LIST_BUDGET_BYTES;

let token = "";
let principalId = "";

beforeAll(async () => {
  ({ token, principalId } = await principalWithToken("agent"));
});

type Fetch = (url: string, init: RequestInit) => Promise<Response>;
const worker: Fetch = (url, init) => exports.default.fetch(url, init);

async function rpc(
  method: string,
  params: Record<string, unknown> = {},
  auth = `Bearer ${token}`,
  fetcher: Fetch = worker,
) {
  return fetcher("https://fyrden.test/mcp", {
    method: "POST",
    headers: {
      Authorization: auth,
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      "MCP-Protocol-Version": "2026-07-28",
      "Mcp-Method": method,
      // The tool or resource the request names (2026-07-28 routes on it).
      ...(typeof params.name === "string" && { "Mcp-Name": params.name }),
      ...(typeof params.uri === "string" && { "Mcp-Name": params.uri }),
    },
    // 2026-07-28 is stateless: every request carries its own envelope in _meta.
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
}

async function result<T>(res: Response): Promise<T> {
  const text = await res.text();
  // This helper reads the first SSE event. The verified transport also permits
  // notifications before the response:
  // https://modelcontextprotocol.io/specification/2026-07-28/basic/transports/streamable-http.
  const json = text.startsWith("{")
    ? text
    : (text
        .split("\n")
        .find((l) => l.startsWith("data: "))
        ?.slice(6) ?? "");
  const message = JSON.parse(json) as { result?: T; error?: unknown };
  if (!message.result) throw new Error(`MCP error: ${json}`);
  return message.result;
}

describe("MCP endpoint", () => {
  it("requires authentication", async () => {
    const res = await rpc("tools/list", {}, "Bearer nope");
    expect(res.status).toBe(401);
  });

  it("lists a user one tool per MCP-exposed operation a user may call, with the registry's schemas", async () => {
    const res = await rpc(
      "tools/list",
      {},
      `Bearer ${(await principalWithToken("user", "pat", { admin: true })).token}`,
    );
    expect(res.status).toBe(200);
    const { tools } = await result<{ tools: Record<string, unknown>[] }>(res);
    const userOps = new Set<string>(
      registry.filter((op) => op.principals.includes("user")).map((op) => op.id),
    );
    const expected = mcpTools(registry).filter((t) => userOps.has(t.operationId));
    expect(tools.map((t) => t.name)).toEqual(expected.map((t) => t.name));
    for (const want of expected) {
      const tool = tools.find((t) => t.name === want.name);
      expect(tool).toMatchObject({
        title: want.title,
        description: want.description,
        annotations: want.annotations,
        inputSchema: want.inputSchema,
        ...(want.outputSchema !== undefined && { outputSchema: want.outputSchema }),
      });
      // A tool that answers nothing declares no output schema.
      if (want.outputSchema === undefined) expect(tool).not.toHaveProperty("outputSchema");
    }
  });

  it("offers the tools that edit and delete a review comment and reopen a thread", async () => {
    const { tools } = await result<{ tools: { name: string; annotations: unknown }[] }>(
      await rpc("tools/list"),
    );
    const annotations = Object.fromEntries(tools.map((t) => [t.name, t.annotations]));
    expect(annotations).toMatchObject({
      update_review_comment: { readOnlyHint: false, idempotentHint: false, destructiveHint: true },
      delete_review_comment: { readOnlyHint: false, idempotentHint: true, destructiveHint: true },
      unresolve_thread: { readOnlyHint: false, idempotentHint: true, destructiveHint: true },
    });
  });

  it("offers what an agent's owner needs, and mints no credential but a short-lived git token", async () => {
    const owner = await principalWithToken("user");
    const names = new Set(
      (
        await result<{ tools: { name: string }[] }>(
          await rpc("tools/list", {}, `Bearer ${owner.token}`),
        )
      ).tools.map((t) => t.name),
    );
    for (const need of [
      "whoami",
      "create_repo",
      "create_git_token",
      "fork_repo",
      "update_repo",
      "create_or_update_file",
      "get_archive",
      "list_agents",
      "create_agent",
      "get_agent",
      "disable_agent",
      "list_agent_tokens",
      "revoke_agent_token",
      "create_grant",
      "list_grants",
      "revoke_grant",
      "list_tokens",
      "revoke_token",
      "update_org",
    ])
      expect(names.has(need), need).toBe(true);
    // Every secret-bearing operation but the git token stays off MCP.
    const secret = registry.filter((op) => op.secretResponse && op.mcp);
    expect(secret.map((op) => op.id)).toEqual(["users.git_tokens.create"]);
  });

  it("converts each tool's schemas once per isolate, and still validates with them", async () => {
    const tool = (name: string) => {
      const found = registry.find((o) => o.mcp && o.mcp.tool === name);
      if (!found) throw new Error(`no ${name} tool`);
      return found;
    };
    const op = tool("whoami");
    const schema = withConvertedJsonSchema(op.input);
    expect(withConvertedJsonSchema(op.input)).toBe(schema);
    const options = { target: "draft-2020-12" } as const;
    const first = schema["~standard"].jsonSchema.input(options);
    expect(schema["~standard"].jsonSchema.input(options)).toBe(first);
    expect(first).toEqual(op.input["~standard"].jsonSchema.input(options));
    // Shared by every request: frozen, so no request can change another's.
    expect(Object.isFrozen(first)).toBe(true);
    const checked = await withConvertedJsonSchema(tool("get_repo").input)["~standard"].validate({
      owner: 1,
    });
    expect(checked.issues?.length).toBeGreaterThan(0);
    const again = async () =>
      JSON.stringify(await result<{ tools: unknown[] }>(await rpc("tools/list")));
    expect(await again()).toBe(await again());
    // A keyed tool's input (the operation's, with its idempotency_key) is the same object each time.
    const keyed = tool("dispatch_workflow");
    expect(mcpInput(keyed)).not.toBe(keyed.input);
    expect(withConvertedJsonSchema(mcpInput(keyed))).toBe(withConvertedJsonSchema(mcpInput(keyed)));
  });

  it("passes on a valid value as sent, and an async refusal as a refusal", async () => {
    const issues = [{ message: "no" }];
    const schema = (validate: (value: unknown) => unknown): StandardSchemaWithJSON => ({
      "~standard": {
        version: 1,
        vendor: "test",
        validate: validate as StandardSchemaWithJSON["~standard"]["validate"],
        jsonSchema: { input: () => ({}), output: () => ({}) },
      },
    });
    const transforming = withConvertedJsonSchema(
      schema((value) => ({ value: { changed: value } })),
    );
    expect(await transforming["~standard"].validate("sent")).toEqual({ value: "sent" });
    const refusing = withConvertedJsonSchema(
      schema(() => ({
        // biome-ignore lint/suspicious/noThenProperty: a thenable that is no Promise, as another realm's is.
        then: (done: (r: unknown) => void) => done({ issues }),
      })),
    );
    expect(await refusing["~standard"].validate("sent")).toEqual({ issues });
  });

  it("lists tools without converting a schema again, across servers (the SDK uses the memo)", async () => {
    const conversions = { input: 0, output: 0 };
    const counting: StandardSchemaWithJSON = {
      "~standard": {
        version: 1,
        vendor: "test",
        validate: (value) => ({ value }),
        jsonSchema: {
          input: () => {
            conversions.input++;
            return { type: "object", properties: {} };
          },
          output: () => {
            conversions.output++;
            return { type: "object", properties: {} };
          },
        },
      },
    };
    const schema = withConvertedJsonSchema(counting);
    // One server per request, as the endpoint builds them.
    const list = async () => {
      const server = new McpServer({ name: "t", version: "0" }, { capabilities: { tools: {} } });
      server.registerTool("t", { inputSchema: schema, outputSchema: schema }, () => ({
        content: [],
        structuredContent: {},
      }));
      const res = await createMcpHandler(() => server).fetch(
        new Request("https://fyrden.test/mcp", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Accept: "application/json, text/event-stream",
            "MCP-Protocol-Version": "2026-07-28",
            "Mcp-Method": "tools/list",
          },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "tools/list",
            params: {
              _meta: {
                "io.modelcontextprotocol/protocolVersion": "2026-07-28",
                "io.modelcontextprotocol/clientInfo": { name: "t", version: "0" },
                "io.modelcontextprotocol/clientCapabilities": {},
              },
            },
          }),
        }),
      );
      return result<{ tools: { name: string }[] }>(res);
    };
    expect((await list()).tools.map((t) => t.name)).toEqual(["t"]);
    expect((await list()).tools.map((t) => t.name)).toEqual(["t"]);
    expect(conversions).toEqual({ input: 1, output: 1 });
  });

  it("answers a tool that throws with a generic error and logs it redacted", async () => {
    const leaked = `fyrden_pat_${"T".repeat(36)}`;
    // A storage binding that fails with a message carrying a credential.
    const failing = {
      ...env,
      RATE_LIMIT_READ: {
        limit: async () => {
          throw new Error(`rate limiter failed for ${leaked}`);
        },
      },
    } as unknown as Env;
    const app = createApp();
    const ctx = createExecutionContext();
    const res = await rpc("tools/call", { name: "whoami", arguments: {} }, undefined, (url, init) =>
      Promise.resolve(app.request(url, init, failing, ctx)),
    );
    await waitOnExecutionContext(ctx);
    const call = await result<{ isError?: boolean; content: { text: string }[] }>(res);
    expect(call.isError).toBe(true);
    const text = call.content.map((c) => c.text).join("\n");
    expect(JSON.parse(text)).toMatchObject({ status: 500, code: "internal_error" });
    expect(text).not.toContain("rate limiter failed");
    expect(logs.entries().find((e) => e.msg === "unhandled error")).toMatchObject({
      operation: "meta.whoami",
    });
    // The shared log capture also fails the test if the credential was logged.
  });

  it("passes a tool's arguments to the operation as sent, so a transforming input parses once", async () => {
    const owner = await user();
    for (const args of [{}, { all: "true", participating: "0" }]) {
      const listedNotifications = await call(owner.token, "list_notifications", args);
      expect(listedNotifications.isError ?? false, listedNotifications.content[0]?.text).toBe(
        false,
      );
    }
    const invalid = await call(owner.token, "list_notifications", { all: "maybe" });
    expect(invalid.isError).toBe(true);
  });

  it("calls whoami and returns structured content", async () => {
    const res = await rpc("tools/call", { name: "whoami", arguments: {} });
    const call = await result<{
      structuredContent: { id: string; type: string };
      isError?: boolean;
    }>(res);
    expect(call.isError ?? false).toBe(false);
    expect(call.structuredContent).toMatchObject({ id: principalId, type: "agent" });
  });
});

async function listed(token: string, query = "") {
  const res = await rpc("tools/list", {}, `Bearer ${token}`, (url, init) =>
    worker(`${url}${query}`, init),
  );
  expect(res.status).toBe(200);
  const text = await res.text();
  const message = text.startsWith("{")
    ? text
    : (text
        .split("\n")
        .find((l) => l.startsWith("data: "))
        ?.slice(6) ?? "");
  const { result: answer } = JSON.parse(message) as { result: { tools: { name: string }[] } };
  return {
    names: answer.tools.map((t) => t.name),
    bytes: new TextEncoder().encode(message).length,
  };
}

const toolOf = (id: string) => {
  const op = (registry as readonly OperationDef[]).find((o) => o.id === id);
  if (!op?.mcp) throw new Error(`${id} has no tool`);
  return op.mcp.tool;
};

async function call(token: string, name: string, args: Record<string, unknown>, query = "") {
  const res = await rpc("tools/call", { name, arguments: args }, `Bearer ${token}`, (url, init) =>
    worker(`${url}${query}`, init),
  );
  return result<{ isError?: boolean; content: { text: string }[] }>(res);
}

describe("tools/list narrowing", () => {
  it("lists only what each credential may call: its principal type, scopes and delegation", async () => {
    const owner = await user();
    const ownerList = new Set((await listed(owner.token)).names);
    expect(ownerList.has(toolOf("agents.create"))).toBe(true);
    expect(ownerList.has(toolOf("admin.users.create"))).toBe(false);
    const sessionOnly = registry.filter(
      (op) => isPermission(op.permission) && permissionDef(op.permission).sessionOnly,
    );
    expect(sessionOnly.length).toBeGreaterThan(0);
    for (const op of sessionOnly) expect([op.id, op.mcp]).toEqual([op.id, false]);

    const admin = new Set(
      (await listed((await principalWithToken("user", "pat", { admin: true })).token)).names,
    );
    expect(admin.has(toolOf("admin.users.create"))).toBe(true);

    const agent = new Set((await listed(token)).names);
    expect(agent.has("whoami")).toBe(true);
    expect(agent.has(toolOf("agents.create"))).toBe(false);
    expect(agent.has(toolOf("grants.list"))).toBe(true);

    const readOnly = await scopedToken(owner.principalId, ["metadata:read", "contents:read"]);
    const reads = new Set((await listed(readOnly)).names);
    expect(reads.has(toolOf("repos.contents.get"))).toBe(true);
    expect(reads.has(toolOf("repos.contents.put"))).toBe(false);
    expect(reads.has(toolOf("issues.create"))).toBe(false);

    const delegated = await agentFor(owner, ["metadata:read", "contents:read"], undefined, MCP);
    const granted = new Set((await listed(delegated.delegated)).names);
    expect(granted.has(toolOf("repos.contents.get"))).toBe(true);
    expect(granted.has(toolOf("issues.create"))).toBe(false);
    for (const op of registry.filter((o) => o.refusesDelegated && o.mcp))
      expect([op.id, granted.has(toolOf(op.id))]).toEqual([op.id, false]);
  });

  it("still dispatches a tool left out of the list, for the executor to answer by its tool name", async () => {
    const agentList = new Set((await listed(token)).names);
    const createAgent = toolOf("agents.create");
    expect(agentList.has(createAgent)).toBe(false);
    const refused = await call(token, createAgent, { handle: "never" });
    expect(refused.isError).toBe(true);
    expect(JSON.parse(refused.content[0]?.text ?? "{}")).toMatchObject({
      status: 403,
      code: "principal_type_not_allowed",
      detail: `agent principals cannot call ${createAgent}.`,
    });

    const owner = await user();
    const repo = uniqueId("r");
    expect((await api("POST", "/user/repos", owner.token, { name: repo })).status).toBe(201);
    const readOnly = await scopedToken(owner.principalId, ["metadata:read"]);
    const createIssue = toolOf("issues.create");
    expect((await listed(readOnly)).names).not.toContain(createIssue);
    // Only a scope the token lacks refuses it: an HTTP 403 asks for it (mcp.anonymous.test.ts).
    const missing = await rpc(
      "tools/call",
      { name: createIssue, arguments: { owner: owner.handle, repo, title: "t" } },
      `Bearer ${readOnly}`,
    );
    expect(missing.status).toBe(403);
    expect(await missing.json()).toMatchObject({
      status: 403,
      code: "insufficient_scope",
      detail: `${createIssue} needs the issues:write scope.`,
    });

    const delegated = await agentFor(owner, ["grants:read"], undefined, MCP);
    const listGrants = toolOf("grants.list");
    expect((await listed(delegated.delegated)).names).not.toContain(listGrants);
    const handler = await call(delegated.delegated, listGrants, {});
    expect(JSON.parse(handler.content[0]?.text ?? "{}")).toMatchObject({
      status: 403,
      code: "delegated_token",
    });

    const reader = await agentFor(owner, ["metadata:read", "notifications:read"], undefined, MCP);
    const repoNotifications = toolOf("notifications.repo_list");
    const readerList = await listed(reader.delegated);
    expect(readerList.names).toContain(toolOf("notifications.thread_get"));
    expect(readerList.names).not.toContain(repoNotifications);
    const listing = await call(reader.delegated, repoNotifications, {
      owner: "someone",
      repo: "something",
    });
    expect(JSON.parse(listing.content[0]?.text ?? "{}")).toMatchObject({
      status: 403,
      code: "delegated_listing",
    });
  });

  it("lists only the toolsets asked for, refuses an unknown one, and leaves calls alone", async () => {
    const owner = await user();
    const pulls = await listed(owner.token, "?toolset=pulls");
    const userOps = new Set<string>(
      registry.filter((op) => op.principals.includes("user")).map((op) => op.id),
    );
    const expected = mcpTools(registry)
      .filter((t) => t.toolset === "pulls" && userOps.has(t.operationId))
      .map((t) => t.name);
    expect(expected).toContain(toolOf("reactions.review_comment.create"));
    expect(pulls.names).toEqual(expected);
    const both = await listed(owner.token, "?toolset=pulls,code");
    const again = await listed(owner.token, "?toolset=pulls&toolset=code");
    expect(both.names).toEqual(again.names);
    expect(both.names).toEqual(expect.arrayContaining([...expected, toolOf("repos.contents.get")]));
    expect(both.names).not.toContain(toolOf("issues.create"));
    for (const query of ["?toolset=everything", "?toolset=", "?toolset=pulls,"]) {
      const res = await rpc("tools/list", {}, `Bearer ${owner.token}`, (url, init) =>
        worker(`${url}${query}`, init),
      );
      expect([query, res.status]).toEqual([query, 400]);
      expect(await res.json()).toMatchObject({ code: "invalid_toolset" });
    }
    const whoamiCall = await call(owner.token, "whoami", {}, "?toolset=pulls");
    expect(whoamiCall.isError ?? false).toBe(false);
  });

  it("measures tools/list by credential within its byte budgets", async () => {
    const owner = await user();
    const admin = (await principalWithToken("user", "pat", { admin: true })).token;
    const readOnly = await scopedToken(owner.principalId, [
      "metadata:read",
      "contents:read",
      "pull_requests:read",
      "issues:read",
    ]);
    const delegated = (await agentFor(owner, ["metadata:read", "contents:read"], undefined, MCP))
      .delegated;
    const measured = {
      admin: await listed(admin),
      user: await listed(owner.token),
      agent: await listed(token),
      userReadOnly: await listed(readOnly),
      delegatedRead: await listed(delegated),
      userCode: await listed(owner.token, "?toolset=code"),
      userPulls: await listed(owner.token, "?toolset=pulls"),
    };
    for (const [credential, { bytes }] of Object.entries(measured))
      expect([credential, bytes <= TOOLS_LIST_BUDGET_BYTES[credential as Credential]]).toEqual([
        credential,
        true,
      ]);
    for (const credential of [
      "user",
      "agent",
      "userReadOnly",
      "delegatedRead",
      "userCode",
    ] as const)
      expect(measured[credential].names.length).toBeLessThan(measured.admin.names.length);
    expect(measured.delegatedRead.names.length).toBeLessThan(measured.userReadOnly.names.length);
  });
});

describe("public reads", () => {
  it("stay off: an operation marked publicRead still refuses an anonymous caller, over REST and MCP", async () => {
    const reads = registry.filter((op) => op.publicRead);
    expect(reads.length).toBeGreaterThan(0);
    for (const op of reads) {
      const path = op.path.replace(/\{[a-z_]+\+?\}/g, "x");
      const res = await worker(`https://fyrden.test/api${path}`, { method: "GET", headers: {} });
      expect([op.id, res.status]).toEqual([op.id, 401]);
    }
    const anonymous = await worker(MCP, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
    });
    expect(anonymous.status).toBe(401);
  });
});

describe("MCP guide", () => {
  const NOT_TOOLS = new Set([
    "next_cursor",
    "head_cursor",
    "poll_after_ms",
    "cursor_expired",
    "idempotency_key",
    "retry_after",
  ]);

  it("names only registered tools in its instructions and prompts", async () => {
    const tools = new Set(mcpTools(registry).map((t) => t.name));
    const discovered = await result<{ instructions?: string }>(await rpc("server/discover"));
    const prompts = await result<{ prompts: { name: string }[] }>(await rpc("prompts/list"));
    expect(prompts.prompts.map((p) => p.name)).toEqual([
      "review_pull_request",
      "triage_issue",
      "catch_up_on_activity",
    ]);
    const texts = [discovered.instructions ?? ""];
    for (const { name } of prompts.prompts) {
      const got = await result<{ messages: { content: { text: string } }[] }>(
        await rpc("prompts/get", {
          name,
          arguments: { owner: "o", repo: "r", pull_number: "1", issue_number: "2" },
        }),
      );
      texts.push(...got.messages.map((m) => m.content.text));
    }
    expect(texts[0]).toContain("toolset=");
    const named = new Set(texts.join("\n").match(/\b[a-z]+(?:_[a-z]+)+\b/g) ?? []);
    for (const word of named)
      if (!NOT_TOOLS.has(word)) expect([word, tools.has(word)]).toEqual([word, true]);
  });
});

describe("MCP origins", () => {
  it("refuse a browser request from another site (DNS rebinding), not a native client's", async () => {
    const send = (origin?: string) =>
      exports.default.fetch("https://fyrden.test/mcp", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
          ...(origin !== undefined && { Origin: origin }),
        },
        body: "{}",
      });
    expect((await send("http://evil.example.com")).status).toBe(403);
    expect((await send("http://127.0.0.1:6274")).status).not.toBe(403);
    expect((await send()).status).not.toBe(403);
  });

  it("take this deployment's own Workers, not the same names on another account", () => {
    const at = "fyrden-api.alice.workers.dev";
    expect(mcpOriginAllowed({}, "https://fyrden-web.alice.workers.dev", at)).toBe(true);
    expect(mcpOriginAllowed({}, "https://fyrden-api.alice.workers.dev", at)).toBe(true);
    expect(mcpOriginAllowed({}, "https://fyrden-web.mallory.workers.dev", at)).toBe(false);
    expect(mcpOriginAllowed({}, "https://fyrden-web.alice.workers.dev.evil.example", at)).toBe(
      false,
    );
    expect(mcpOriginAllowed({}, "https://other.alice.workers.dev", at)).toBe(false);
    // On a custom domain: the listed hosts, and no workers.dev origin at all.
    const own = { FYRDEN_OWN_HOSTS: "git.example.com, api.example.com" };
    expect(mcpOriginAllowed(own, "https://git.example.com", "api.example.com")).toBe(true);
    expect(mcpOriginAllowed(own, "https://fyrden-web.alice.workers.dev", "api.example.com")).toBe(
      false,
    );
    expect(mcpOriginAllowed({}, "http://localhost:6274", at)).toBe(true);
    expect(mcpOriginAllowed({}, "not a url", at)).toBe(false);
  });
});

describe("MCP resources", () => {
  it("serve a repository's files through the same authorization as the tools", async () => {
    const owner = await user();
    const name = `r${Date.now()}`;
    await api("POST", "/user/repos", owner.token, { name });
    await api("PUT", `/repos/${owner.handle}/${name}/contents/docs/hello.md`, owner.token, {
      message: "add",
      content: btoa("# Hello\n"),
    });
    const as = `Bearer ${owner.token}`;
    const templates = await result<{ resourceTemplates: { uriTemplate: string }[] }>(
      await rpc("resources/templates/list", {}, as),
    );
    expect(templates.resourceTemplates.map((t) => t.uriTemplate)).toEqual([
      "fyrden://repos/{owner}/{repo}/files/{+path}",
      "fyrden://repos/{owner}/{repo}/refs/{ref}/files/{+path}",
      "fyrden://feed/{principal}",
    ]);
    const uri = `fyrden://repos/${owner.handle}/${name}/files/docs/hello.md`;
    const read = await result<{ contents: { uri: string; text?: string; mimeType: string }[] }>(
      await rpc("resources/read", { uri }, as),
    );
    expect(read.contents).toEqual([{ uri, mimeType: "text/plain", text: "# Hello\n" }]);
    // At a commit: what the file was then, after the branch moved on.
    const branch = await json<{ commit: { sha: string } }>(
      api("GET", `/repos/${owner.handle}/${name}/branches/main`, owner.token),
    );
    const first = branch.body.commit.sha;
    await api("PUT", `/repos/${owner.handle}/${name}/contents/docs/hello.md`, owner.token, {
      message: "change",
      content: btoa("# Changed\n"),
      sha: (
        await json<{ sha: string }>(
          api("GET", `/repos/${owner.handle}/${name}/contents/docs/hello.md`, owner.token),
        )
      ).body.sha,
    });
    const at = `fyrden://repos/${owner.handle}/${name}/refs/${first}/files/docs/hello.md`;
    const pinned = await result<{ contents: { uri: string; text?: string }[] }>(
      await rpc("resources/read", { uri: at }, as),
    );
    expect(pinned.contents).toEqual([{ uri: at, mimeType: "text/plain", text: "# Hello\n" }]);
    const current = await result<{ contents: { text?: string }[] }>(
      await rpc(
        "resources/read",
        { uri: `fyrden://repos/${owner.handle}/${name}/refs/main/files/docs/hello.md` },
        as,
      ),
    );
    expect(current.contents[0]?.text).toBe("# Changed\n");
    // Someone else's: not found, as over REST.
    const stranger = await user();
    const hidden = await (await rpc("resources/read", { uri }, `Bearer ${stranger.token}`)).text();
    expect(hidden).toContain("Resource not found");
  });

  it("carry a refusal's problem, retry_after included, in the error of a file or feed read", async () => {
    const limited = {
      ...env,
      RATE_LIMIT_READ: { limit: async () => ({ success: false }) },
    } as unknown as Env;
    const app = createApp();
    for (const uri of [
      "fyrden://repos/someone/something/files/README.md",
      `fyrden://feed/${principalId}`,
    ]) {
      const ctx = createExecutionContext();
      const res = await rpc("resources/read", { uri }, undefined, (url, init) =>
        Promise.resolve(app.request(url, init, limited, ctx)),
      );
      await waitOnExecutionContext(ctx);
      const text = await res.text();
      const data = text.startsWith("{")
        ? text
        : (text
            .split("\n")
            .find((l) => l.startsWith("data: "))
            ?.slice(6) ?? "");
      expect([uri, (JSON.parse(data) as { error?: { data?: unknown } }).error?.data]).toEqual([
        uri,
        expect.objectContaining({ code: "rate_limited", retry_after: RATE_LIMIT_RETRY_AFTER_S }),
      ]);
    }
  });

  it("answer an unexpected failure with a generic error and log it redacted", async () => {
    const leaked = `fyrden_pat_${"T".repeat(36)}`;
    const failing = {
      ...env,
      RATE_LIMIT_READ: {
        limit: async () => {
          throw new Error(`rate limiter failed for ${leaked}`);
        },
      },
    } as unknown as Env;
    const app = createApp();
    const ctx = createExecutionContext();
    const res = await rpc(
      "resources/read",
      { uri: "fyrden://repos/someone/something/files/README.md" },
      undefined,
      (url, init) => Promise.resolve(app.request(url, init, failing, ctx)),
    );
    await waitOnExecutionContext(ctx);
    const text = await res.text();
    expect(text).not.toContain("rate limiter failed");
    expect(text).toContain("An unexpected error occurred.");
    expect(logs.entries().find((e) => e.msg === "unhandled error")).toMatchObject({
      operation: "repos.contents.get",
    });
  });
});

describe("large tool calls", () => {
  it("takes a file write whose JSON is over the SDK's default 4 MiB", async () => {
    const user = await principalWithToken("user", "pat");
    const repo = await createRepo(user.principalId);
    // 3,200,000 bytes of content: about 4.3 MB of JSON once base64.
    const content = btoa("x".repeat(3_200_000));
    const res = await rpc(
      "tools/call",
      {
        name: "create_or_update_file",
        arguments: {
          owner: user.principalId.toLowerCase().replace("_", "-"),
          repo: repo.name,
          path: "big.txt",
          message: "big",
          content,
        },
      },
      `Bearer ${user.token}`,
    );
    expect(res.status).toBe(200);
    const call = await result<{
      isError?: boolean;
      content: { text: string }[];
      structuredContent: { content: { size: number } };
    }>(res);
    expect(call.isError ?? false, call.content[0]?.text).toBe(false);
    expect(call.structuredContent.content.size).toBe(3_200_000);
  });
});

describe("idempotent tool calls", () => {
  it("never answer a secret twice: a git token replayed with its key is named, not shown", async () => {
    const owner = await user();
    const key = crypto.randomUUID();
    const first = await callTool(owner.token, "create_git_token", { idempotency_key: key });
    expect(first.isError, first.text).toBe(false);
    expect(first.text).toContain("fyrden_git_");
    const again = await callTool(owner.token, "create_git_token", { idempotency_key: key });
    expect(again.isError).toBe(true);
    expect(again.text).not.toContain("fyrden_git_");
    expect(JSON.parse(again.text)).toMatchObject({ code: "secret_already_disclosed" });
    // A key is the token's own: another token's same key is another request.
    const other = await callTool((await user()).token, "create_git_token", {
      idempotency_key: key,
    });
    expect(other.isError, other.text).toBe(false);
    expect(other.text).toContain("fyrden_git_");
  });
});
