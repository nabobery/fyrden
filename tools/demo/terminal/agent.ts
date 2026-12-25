// An agent's MCP session with the official client, on a token delegated to it under a grant and
// bound to a DPoP key of its own. Node runs this directly (in the terminal recordings), so it
// imports with `.ts` extensions and uses only erasable syntax, as packages/cli does.
import { createDpopKey, exchangeToken } from "@fyrden/sdk";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";

export interface AgentSession {
  readonly client: Client;
  /** The scopes the delegated token carries. */
  readonly scope: string;
  /** A tool's structured answer; an error answer throws with its text. */
  call<T = Record<string, unknown>>(name: string, args: Record<string, unknown>): Promise<T>;
  close(): Promise<void>;
}

export async function listToolNames(client: Client): Promise<string[]> {
  const names: string[] = [];
  let cursor: string | undefined;
  do {
    const page = await client.listTools(cursor === undefined ? {} : { cursor });
    names.push(...page.tools.map((t) => t.name));
    cursor = page.nextCursor;
  } while (cursor !== undefined);
  return names;
}

const newClient = () =>
  new Client(
    { name: "fyrden-demo-agent", version: "0.0.0" },
    { versionNegotiation: { mode: { pin: "2026-07-28" } } },
  );

export async function toolCountFor(origin: string, token: string): Promise<number> {
  const client = newClient();
  await client.connect(
    new StreamableHTTPClientTransport(new URL(`${origin}/mcp`), {
      requestInit: { headers: { Authorization: `Bearer ${token}` } },
    }),
  );
  try {
    return (await listToolNames(client)).length;
  } finally {
    await client.close();
  }
}

export async function agentSession(
  origin: string,
  agentToken: string,
  grantId: string,
): Promise<AgentSession> {
  const key = await createDpopKey();
  const resource = `${origin}/mcp`;
  const delegated = await exchangeToken(
    origin,
    { subjectToken: agentToken, grantId, resource },
    { dpop: key, signal: AbortSignal.timeout(30_000) },
  );
  const token = delegated.access_token;
  const transport = new StreamableHTTPClientTransport(new URL(resource), {
    fetch: async (input, init) => {
      const url = input instanceof Request ? input.url : String(input);
      const headers = new Headers(init?.headers);
      headers.set("Authorization", `DPoP ${token}`);
      headers.set("DPoP", await key.proof(init?.method ?? "GET", url, token));
      return fetch(input, { ...init, headers });
    },
  });
  const client = newClient();
  await client.connect(transport);
  return {
    client,
    scope: delegated.scope ?? "",
    async call<T>(name: string, args: Record<string, unknown>): Promise<T> {
      const result = await client.callTool({ name, arguments: args });
      const content = (result.content ?? []) as { type: string; text?: string }[];
      if (result.isError) throw new Error(`${name}: ${content[0]?.text ?? "failed"}`);
      return (result.structuredContent ?? JSON.parse(content[0]?.text ?? "{}")) as T;
    },
    close: () => client.close(),
  };
}
