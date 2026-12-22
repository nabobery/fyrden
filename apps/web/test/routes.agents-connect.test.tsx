import { renderToString } from "react-dom/server";
import { createRoutesStub, matchRoutes } from "react-router";
import { describe, expect, it } from "vitest";
import {
  ConnectAgentGuide,
  ConnectAgentSheet,
  connectSnippets,
  exchangeSnippet,
  grantPathFor,
} from "../app/components/connect-agent-sheet.js";
import ConnectAgent, { loader } from "../app/routes/settings.agents.connect.js";
import routes from "../app/routes.js";
import { fakeApi, json, ORIGIN } from "./helpers/context.js";
import { escaped, HOSTILE, renderPage } from "./helpers/render.js";

const ORIGIN_SEEN = "https://forge.example";

const textOf = (html: string) =>
  html
    .replace(/<[^>]*>/g, " ")
    .replace(/&quot;/g, '"')
    .replace(/&#x27;/g, "'")
    .replace(/&amp;/g, "&")
    .replace(/\s+/g, " ")
    .trim();

const inRouter = (element: React.ReactElement) => {
  const Stub = createRoutesStub([{ path: "/", Component: () => element }]);
  return renderToString(<Stub initialEntries={["/"]} />);
};

describe("the connection snippets", () => {
  it("point every client at this instance's /mcp, with no token in them", () => {
    const snippets = connectSnippets(ORIGIN_SEEN);
    expect(snippets.map((s) => s.client)).toEqual(["Claude Code", "Codex", "Other MCP clients"]);
    for (const s of snippets) {
      expect(s.text).toContain(`${ORIGIN_SEEN}/mcp`);
      expect(s.text).not.toMatch(/fyrden_[a-z]+_/);
    }
    expect(snippets[0]?.text).toBe(
      `claude mcp add --transport http fyrden ${ORIGIN_SEEN}/mcp \\\n  --header "Authorization: Bearer $FYRDEN_TOKEN"`,
    );
    expect(snippets[1]?.text).toBe(
      `[mcp_servers.fyrden]\nurl = "${ORIGIN_SEEN}/mcp"\nbearer_token_env_var = "FYRDEN_TOKEN"`,
    );
    expect(JSON.parse(snippets[2]?.text ?? "")).toEqual({
      mcpServers: {
        fyrden: {
          type: "http",
          url: `${ORIGIN_SEEN}/mcp`,
          headers: { Authorization: "Bearer <token>" },
        },
      },
    });
  });

  it("exchange the agent's own token for one for this instance's /mcp, with no token in it", () => {
    expect(exchangeSnippet(ORIGIN_SEEN)).toBe(
      [
        `curl ${ORIGIN_SEEN}/oauth/token \\`,
        "  -d grant_type=urn:ietf:params:oauth:grant-type:token-exchange \\",
        '  -d subject_token="$AGENT_TOKEN" \\',
        "  -d subject_token_type=urn:ietf:params:oauth:token-type:access_token \\",
        '  -d grant_id="$GRANT_ID" \\',
        `  -d resource=${ORIGIN_SEEN}/mcp`,
      ].join("\n"),
    );
  });

  it("lead to a grant of the repository named", () => {
    expect(grantPathFor(null)).toBe("/settings/agents#new-grant");
    expect(grantPathFor("ada/atlas")).toBe("/settings/agents?repository=ada%2Fatlas#new-grant");
  });
});

describe("the connection guide", () => {
  const guide = (repository: string | null = null) =>
    inRouter(<ConnectAgentGuide origin={ORIGIN_SEEN} repository={repository} />);

  it("warns that contents:write includes merging, and explains polling the feed", () => {
    const text = textOf(guide()).replace(/ ([.;,)])/g, "$1");
    expect(text).toContain("contents:write includes merging pull requests");
    expect(text).toMatch(
      /calls sync_feed and passes that answer's head_cursor as since to get_feed; each later get_feed passes the previous answer's next_cursor\. It waits poll_after_ms between calls\. On cursor_expired, it calls sync_feed again and goes on from its head_cursor\./,
    );
    expect(text).toContain(`with resource set to ${ORIGIN_SEEN}/mcp`);
    expect(text).toContain("The grant's id is listed with the grant under Agents.");
    expect(text).toContain("The answer's access_token is the token for the setup below.");
    expect(text).toContain("It lasts at most an hour, and expires_in gives its remaining seconds.");
    expect(text).toContain("No refresh token comes with it, so run the command again");
    expect(text).toContain(`grant_id="$GRANT_ID"`);
    expect(text).toContain(`${ORIGIN_SEEN}/mcp`);
  });

  it("narrows to one repository only when given one", () => {
    expect(textOf(guide())).not.toContain("tell the agent to work in");
    const scoped = guide("ada/atlas");
    expect(textOf(scoped)).toContain("tell the agent to work in ada/atlas");
    expect(scoped).toContain('href="/settings/agents?repository=ada%2Fatlas#new-grant"');
  });

  it("gives each copy button its value's name, and keeps ids apart for two guides", () => {
    const html = inRouter(
      <>
        <ConnectAgentGuide origin={ORIGIN_SEEN} />
        <ConnectAgentSheet origin={ORIGIN_SEEN} repository="ada/atlas" />
      </>,
    );
    const ids = [...html.matchAll(/\sid="([^"]+)"/g)].map((m) => m[1]);
    expect(new Set(ids).size).toBe(ids.length);
    expect(textOf(html)).toContain("Copy MCP server URL");
    expect(textOf(html)).toContain("Copy Claude Code setup");
    expect(textOf(html)).toContain("Copy token exchange command");
  });

  it("shows a hostile repository name as text", () => {
    const html = guide(HOSTILE);
    expect(html).not.toContain("<script");
    expect(html).not.toContain("<img");
    expect(html).toContain(escaped(HOSTILE));
  });
});

describe("the sheet", () => {
  it("is a disclosure that opens without scripts and links to the full guide for its repository", () => {
    const html = inRouter(<ConnectAgentSheet origin={ORIGIN_SEEN} repository="ada/atlas" />);
    expect(html).toMatch(/^<details class="connect-agent-sheet"><summary class="button">/);
    expect(html).toContain('href="/settings/agents/connect?repository=ada%2Fatlas"');
    expect(html).toMatch(/<h3 id="[^"]+">MCP server<\/h3>/);
  });
});

describe("the connection page", () => {
  const load = async (path: string) => {
    const { context } = fakeApi((request) =>
      new URL(request.url).pathname === "/auth/session"
        ? json({ user: { id: "usr_1", handle: "ada" } })
        : json({}, 404),
    );
    const request = new Request(`${ORIGIN}${path}`, {
      headers: { Cookie: "__Host-fyrden_session=s" },
    });
    return loader({ request, context, params: {} } as never);
  };

  it("is routed beside the agents page", () => {
    const matched = matchRoutes(routes as never, "/settings/agents/connect");
    expect(matched?.at(-1)?.route).toMatchObject({ file: "routes/settings.agents.connect.tsx" });
  });

  it("takes the origin the server saw, and a repository only when it is owner/name", async () => {
    expect(await load("/settings/agents/connect")).toEqual({ origin: ORIGIN, repository: null });
    expect(await load("/settings/agents/connect?repository=ada%2Fatlas")).toEqual({
      origin: ORIGIN,
      repository: "ada/atlas",
    });
    expect(await load("/settings/agents/connect?repository=not+a+name")).toEqual({
      origin: ORIGIN,
      repository: null,
    });
  });

  it("sends a visitor who is not signed in to sign in", async () => {
    const { context } = fakeApi(() => json({}, 401));
    const request = new Request(`${ORIGIN}/settings/agents/connect`);
    await expect(loader({ request, context, params: {} } as never)).rejects.toSatisfy(
      (thrown) => thrown instanceof Response && thrown.status === 302,
    );
  });

  it("is marked Agents in the account settings", () => {
    const html = renderPage(ConnectAgent, "/settings/agents/connect", {
      origin: ORIGIN_SEEN,
      repository: null,
    });
    expect(html).toMatch(/<a[^>]*aria-current="page"[^>]*>Agents<\/a>/);
    expect(html).toContain("<h1>Connect an agent</h1>");
  });
});
