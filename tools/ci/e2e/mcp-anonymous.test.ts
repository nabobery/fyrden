// The official MCP client against /mcp under `wrangler dev`, with anonymous reads on, in both
// protocol eras (2026-07-28 and 2025-11-25): with no credential it lists and calls get_repo
// alone, answers a private repository as a missing one, and is told by a 401 which scope
// another tool needs and where the resource's metadata is; a token without a tool's scope gets
// the 403 insufficient_scope step-up challenge.
import {
  Client,
  InsufficientScopeError,
  SdkHttpError,
  StreamableHTTPClientTransport,
} from "@modelcontextprotocol/client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type Forge, startForge } from "./forge.js";

let forge: Forge;

type Era = "2026-07-28" | "2025-11-25";

interface Answer {
  readonly method: string;
  readonly status: number;
  readonly challenge: string | null;
}

/** A client of `era`, recording each HTTP answer. */
async function connect(era: Era, token?: string) {
  const answers: Answer[] = [];
  const errors: unknown[] = [];
  const transport = new StreamableHTTPClientTransport(new URL(`${forge.origin}/mcp`), {
    ...(token !== undefined && { requestInit: { headers: { Authorization: `Bearer ${token}` } } }),
    fetch: async (input, init) => {
      const res = await fetch(input, init);
      answers.push({
        method: init?.method ?? "GET",
        status: res.status,
        challenge: res.headers.get("WWW-Authenticate"),
      });
      return res;
    },
  });
  const client = new Client(
    { name: "fyrden-e2e", version: "0.0.0" },
    era === "2026-07-28" ? { versionNegotiation: { mode: { pin: era } } } : {},
  );
  client.onerror = (error) => errors.push(error);
  await client.connect(transport);
  return { client, answers, errors };
}

const params = (repo: string) => ({ owner: forge.admin.handle, repo });

/** A tool's error text with the repository's name and the request id taken out. */
const shape = (result: { content?: unknown }, name: string) =>
  JSON.stringify(result.content)
    .replaceAll(name, "<name>")
    .replace(/\\"request_id\\":\\"[^\\]*\\"/, "");

/** The parameters of a `Bearer` challenge. */
const challengeOf = (header: string | null) =>
  Object.fromEntries(
    [...(header ?? "").matchAll(/([a-z_]+)="([^"]*)"/g)].map(([, key, value]) => [key, value]),
  );

beforeAll(async () => {
  forge = await startForge("mcp-anonymous", { vars: { FYRDEN_ANONYMOUS_READS: "on" } });
  for (const [name, visibility] of [
    ["shown", "public"],
    ["hidden", "private"],
  ] as const) {
    await forge.admin.api.call("repos.create", { name });
    await forge.admin.api.call("repos.file_commits.create", {
      owner: forge.admin.handle,
      repo: name,
      branch: "main",
      message: "first",
      changes: [{ path: "a.txt", content: "a\n" }],
    });
    if (visibility === "public")
      await forge.admin.api.call("repos.visibility.set", {
        owner: forge.admin.handle,
        repo: name,
        visibility,
      });
  }
}, 180_000);

afterAll(async () => {
  await forge?.stop();
});

describe.each(["2026-07-28", "2025-11-25"] as const)("anonymous MCP at %s", (era) => {
  it("lists get_repo alone and reads a public repository with it", async () => {
    const { client } = await connect(era);
    expect(client.getProtocolEra()).toBe(era === "2026-07-28" ? "modern" : "legacy");
    expect((await client.listTools()).tools.map((t) => t.name)).toEqual(["get_repo"]);
    const got = await client.callTool({ name: "get_repo", arguments: params("shown") });
    expect(got.structuredContent).toMatchObject({
      full_name: `${forge.admin.handle}/shown`,
      visibility: "public",
    });
    await client.close();
  });

  it("answers a private repository and a missing one alike", async () => {
    const { client } = await connect(era);
    const hidden = await client.callTool({ name: "get_repo", arguments: params("hidden") });
    const missing = await client.callTool({ name: "get_repo", arguments: params("missing") });
    expect([hidden.isError, missing.isError]).toEqual([true, true]);
    expect(shape(hidden, "hidden")).toBe(shape(missing, "missing"));
    await client.close();
  });

  it("is told by a 401 which scope another tool needs, and where the metadata is", async () => {
    const { client, answers } = await connect(era);
    const refused = await client
      .callTool({
        name: "get_file_contents",
        arguments: { ...params("shown"), path: "a.txt" },
      })
      .then(
        () => undefined,
        (error: unknown) => error,
      );
    expect(refused).toBeInstanceOf(SdkHttpError);
    const last = answers.findLast((a) => a.method === "POST");
    expect([last?.method, last?.status]).toEqual(["POST", 401]);
    const challenge = challengeOf(last?.challenge ?? null);
    expect(challenge.scope).toBe("contents:read");
    const metadata = await fetch(challenge.resource_metadata ?? "");
    expect(metadata.status).toBe(200);
    expect(await metadata.json()).toMatchObject({
      resource: `${forge.origin}/mcp`,
      authorization_servers: [forge.origin],
    });
    await client.close();
  });

  it("gives a token without a tool's scope the 403 insufficient_scope challenge", async () => {
    const { token } = await forge.admin.api.call("users.tokens.create", {
      scopes: ["metadata:read"],
    });
    const { client } = await connect(era, token);
    const refused = await client
      .callTool({ name: "create_issue", arguments: { ...params("shown"), title: "t" } })
      .then(
        () => undefined,
        (error: unknown) => error,
      );
    expect(refused).toBeInstanceOf(InsufficientScopeError);
    expect(refused).toMatchObject({
      requiredScope: "issues:write",
      resourceMetadataUrl: new URL(`${forge.origin}/.well-known/oauth-protected-resource/mcp`),
    });
    await client.close();
  });
});
