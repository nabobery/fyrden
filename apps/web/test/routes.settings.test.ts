// The settings pages' revocations: what the page says is what the API did.
// A refused call (rate limited, gone) shows the API's problem, never success.

import { describe, expect, it } from "vitest";
import Agents, { action as agentsAction } from "../app/routes/settings.agents.js";
import { action as tokensAction } from "../app/routes/settings.tokens.js";
import { fakeApi, formPost, json } from "./helpers/context.js";
import { renderPage } from "./helpers/render.js";

const refused = () => json({ status: 429, code: "rate_limited", detail: "Slow down." }, 429);

const run = async (
  act: typeof agentsAction | typeof tokensAction,
  path: string,
  fields: Record<string, string>,
  answer: () => Response,
) => {
  const { context, calls } = fakeApi(answer);
  const args = { request: formPost(path, fields), context, params: {} };
  const result = await act(args as never);
  return { result, call: calls[0] };
};

describe("revoking on the settings pages", () => {
  it.each([
    ["disable-agent", { agent: "bot" }, "DELETE /api/agents/bot", "Agent disabled."],
    ["revoke-grant", { grant: "grt_1" }, "DELETE /api/grants/grt_1", "Grant revoked."],
  ])("%s says so only when the API did it", async (intent, fields, call, done) => {
    const ok = await run(agentsAction, "/settings/agents", { intent, ...fields }, () => json({}));
    expect(`${ok.call?.method} ${new URL(ok.call?.url ?? "").pathname}`).toBe(call);
    expect(ok.result).toEqual({ done });
    const no = await run(agentsAction, "/settings/agents", { intent, ...fields }, refused);
    expect(no.result).toEqual({ error: "Slow down." });
  });

  it("revokes a token only when the API did", async () => {
    const fields = { intent: "revoke", id: "tok_1" };
    const ok = await run(tokensAction, "/settings/tokens", fields, () =>
      json({ id: "tok_1", revoked: true }),
    );
    expect(ok.result).toEqual({ revoked: true });
    const no = await run(tokensAction, "/settings/tokens", fields, refused);
    expect(no.result).toEqual({ error: "Slow down." });
    const gone = await run(tokensAction, "/settings/tokens", fields, () => json(null, 404));
    expect(gone.result).toEqual({ error: "The token was not revoked." });
  });
});

describe("creating a grant", () => {
  const grant = { intent: "grant", agent: "bot", scopes: "contents:read", days: "7" };
  const stored = (repositories: string[] | null) => () =>
    json({ id: "grt_1", agent: "bot", scopes: ["contents:read"], repositories }, 201);
  const names = (count: number) => Array.from({ length: count }, (_, i) => `ada/r${i}`);

  it("limits the grant to the repositories named", async () => {
    const fields = { ...grant, reach: "selected", repositories: "ada/tides\n ada/charts  " };
    const { result, call } = await run(
      agentsAction,
      "/settings/agents",
      fields,
      stored(["repo_1", "repo_2"]),
    );
    expect(await call?.json()).toEqual({
      agent: "bot",
      scopes: ["contents:read"],
      repositories: ["ada/tides", "ada/charts"],
      expires_in_days: 7,
    });
    expect(result).toEqual({ done: "Grant created for 2 repositories." });
  });

  it("reports the repositories the API stored, not the names sent", async () => {
    const fields = { ...grant, reach: "selected", repositories: "ada/tides\nADA/TIDES" };
    const { result, call } = await run(
      agentsAction,
      "/settings/agents",
      fields,
      stored(["repo_1"]),
    );
    expect(await call?.json()).toMatchObject({ repositories: ["ada/tides", "ADA/TIDES"] });
    expect(result).toEqual({ done: "Grant created for 1 repository." });
  });

  it("covers every repository only when that was chosen", async () => {
    const fields = { ...grant, reach: "all", repositories: "ada/tides" };
    const { result, call } = await run(agentsAction, "/settings/agents", fields, stored(null));
    expect(await call?.json()).toEqual({
      agent: "bot",
      scopes: ["contents:read"],
      expires_in_days: 7,
    });
    expect(result).toEqual({ done: "Grant created for every repository you can reach." });
  });

  it("says what the API refused, and gives back what was sent", async () => {
    const fields = { ...grant, reach: "selected", repositories: "ada/tides" };
    const { result } = await run(agentsAction, "/settings/agents", fields, refused);
    expect(result).toEqual({
      error: "Slow down.",
      submittedGrant: {
        agent: "bot",
        scopes: ["contents:read"],
        reach: "selected",
        repositories: "ada/tides",
        days: "7",
      },
    });
  });

  it.each([
    ["100 names", names(100)],
    ["100 names and a repeat", [...names(100), "ada/r0"]],
  ])("sends %s", async (_case, lines) => {
    const fields = { ...grant, reach: "selected", repositories: lines.join("\n") };
    const { call } = await run(agentsAction, "/settings/agents", fields, stored(["repo_1"]));
    expect(await call?.json()).toMatchObject({ repositories: [...new Set(lines)] });
  });

  it.each([
    [
      "no choice of reach",
      { repositories: "ada/tides" },
      "Choose which repositories the grant covers.",
    ],
    [
      "no repository named",
      { reach: "selected", repositories: " \n" },
      "Name at least one repository, as owner/name.",
    ],
    [
      "a name that is not owner/name",
      { reach: "selected", repositories: "tides" },
      "tides is not a repository name: write owner/name.",
    ],
    [
      "more than 100 repositories",
      { reach: "selected", repositories: names(101).join("\n") },
      "A grant names 100 repositories at most; this one names 101.",
    ],
  ])("asks the API for nothing with %s", async (_case, fields, error) => {
    const { context, calls } = fakeApi(stored(null));
    const request = formPost("/settings/agents", { ...grant, ...fields });
    const result = await agentsAction({ request, context, params: {} } as never);
    expect(result).toMatchObject({ error });
    expect(calls).toEqual([]);
  });

  const emptyPage = {
    agents: [],
    grants: [],
    agentPages: { next: null, first: null },
    grantPages: { next: null, first: null },
  };
  const formDefaults = (html: string) => ({
    agent: html.match(/<input[^>]*id="grant-agent"[^>]*value="([^"]*)"/)?.[1],
    scopes: (html.match(/<input[^>]*name="scopes"[^>]*>/g) ?? [])
      .filter((input) => input.includes('checked=""'))
      .map((input) => input.match(/value="([^"]+)"/)?.[1]),
    selected: /<input[^>]*id="grant-reach-selected"[^>]*checked=""/.test(html),
    all: /<input[^>]*id="grant-reach-all"[^>]*checked=""/.test(html),
    repositories: html.match(/<textarea[^>]*id="grant-repositories"[^>]*>([^<]*)<\/textarea>/)?.[1],
    days: html.match(/<input[^>]*id="grant-days"[^>]*value="([^"]*)"/)?.[1],
  });

  it("gives back what was typed when the names are refused, and keeps its lifetime", async () => {
    const typed = "ada/tides\ntides";
    const fields = { ...grant, reach: "selected", repositories: typed };
    const { result } = await run(agentsAction, "/settings/agents", fields, stored(null));
    expect(result).toEqual({
      error: "tides is not a repository name: write owner/name.",
      submittedGrant: {
        agent: "bot",
        scopes: ["contents:read"],
        reach: "selected",
        repositories: typed,
        days: "7",
      },
    });
    const shown = formDefaults(renderPage(Agents, "/settings/agents", emptyPage, result));
    expect(shown).toEqual({
      agent: "bot",
      scopes: ["contents:read"],
      selected: true,
      all: false,
      repositories: typed,
      days: "7",
    });

    const corrected = {
      intent: "grant",
      agent: shown.agent ?? "",
      scopes: shown.scopes[0] ?? "",
      reach: "selected",
      repositories: "ada/tides\nada/charts",
      days: shown.days ?? "",
    };
    const again = await run(agentsAction, "/settings/agents", corrected, stored(["r1", "r2"]));
    expect(await again.call?.json()).toEqual({
      agent: "bot",
      scopes: ["contents:read"],
      repositories: ["ada/tides", "ada/charts"],
      expires_in_days: 7,
    });
  });

  it("gives back what was typed when the API cannot find a repository", async () => {
    const typed = "ada/tides\nada/chatr";
    const fields = { ...grant, reach: "selected", repositories: typed };
    const missing = () =>
      json({ status: 404, code: "not_found", detail: "No repository ada/chatr." }, 404);
    const { result } = await run(agentsAction, "/settings/agents", fields, missing);
    expect(result).toMatchObject({ error: "No repository ada/chatr." });
    const html = renderPage(Agents, "/settings/agents", emptyPage, result);
    expect(formDefaults(html)).toEqual({
      agent: "bot",
      scopes: ["contents:read"],
      selected: true,
      all: false,
      repositories: typed,
      days: "7",
    });
  });

  it.each([
    ["no reach", {}],
    ["an unknown reach", { reach: "everything" }],
  ])("keeps the grant restricted after %s", async (_case, reach) => {
    const fields = { ...grant, repositories: "ada/tides", ...reach };
    const { result } = await run(agentsAction, "/settings/agents", fields, stored(null));
    const html = renderPage(Agents, "/settings/agents", emptyPage, result);
    expect(formDefaults(html)).toMatchObject({ selected: true, all: false });
  });

  it("gives back nothing for another request", async () => {
    const fields = { intent: "create-agent", handle: "bot", agent: "bot", days: "7" };
    const { result } = await run(agentsAction, "/settings/agents", fields, refused);
    expect(result).toEqual({ error: "Slow down." });
    const html = renderPage(Agents, "/settings/agents", emptyPage, result);
    expect(formDefaults(html)).toMatchObject({ agent: undefined, scopes: [], days: "30" });
  });
});

describe("the grants listing", () => {
  const listed = (id: string, repositories: string[] | null) => ({
    id,
    agent: "bot",
    scopes: ["contents:read"],
    expires_at: Date.UTC(2027, 0, 15),
    revoked_at: null,
    depth: 1,
    repositories,
  });
  const page = {
    agents: [],
    grants: [
      listed("grt_A", ["repo_tides"]),
      listed("grt_B", ["repo_charts"]),
      listed("grt_C", null),
    ],
    agentPages: { next: null, first: null },
    grantPages: { next: null, first: null },
  };

  it("tells two grants of the same size apart by their repository ids", () => {
    const html = renderPage(Agents, "/settings/agents", page);
    const rows = html.split("<tr>").filter((row) => row.includes('name="grant"'));
    const row = (grant: string) => rows.find((r) => r.includes(`value="${grant}"`)) ?? "";
    expect(row("grt_A")).toContain("1 repository");
    expect(row("grt_A")).toContain("<details>");
    expect(row("grt_A")).toContain("repo_tides");
    expect(row("grt_A")).not.toContain("repo_charts");
    expect(row("grt_B")).toContain("repo_charts");
    expect(row("grt_B")).not.toContain("repo_tides");
    expect(row("grt_C")).toContain("every repository you can reach");
    expect(row("grt_C")).not.toContain("<details>");
  });
});

describe("the settings pages' listings", () => {
  it("page agents and grants each on its own", async () => {
    const { loader } = await import("../app/routes/settings.agents.js");
    const { context, calls } = fakeApi((request) => {
      const path = new URL(request.url).pathname;
      if (path === "/auth/session") return json({ user: { id: "usr_1", handle: "ada" } });
      if (path === "/api/agents") return json({ agents: [], next_cursor: "A2" });
      return json({ grants: [], next_cursor: null });
    });
    const request = new Request("https://fyrden.test/settings/agents?agents=A1&grants=G1", {
      headers: { Cookie: "__Host-fyrden_session=s" },
    });
    const data = await loader({ request, context, params: {} } as never);
    const asked = calls.map((c) => `${new URL(c.url).pathname}${new URL(c.url).search}`);
    expect(asked).toContain("/api/agents?per_page=100&cursor=A1");
    expect(asked).toContain("/api/grants?per_page=100&cursor=G1");
    expect(data).toMatchObject({
      agentPages: {
        next: "/settings/agents?agents=A2&grants=G1",
        first: "/settings/agents?grants=G1",
      },
      grantPages: { next: null, first: "/settings/agents?agents=A1" },
    });
  });

  it("page tokens", async () => {
    const { loader } = await import("../app/routes/settings.tokens.js");
    const { context, calls } = fakeApi((request) =>
      new URL(request.url).pathname === "/auth/session"
        ? json({ user: { id: "usr_1", handle: "ada" } })
        : json({ tokens: [], next_cursor: "T2" }),
    );
    const request = new Request("https://fyrden.test/settings/tokens", {
      headers: { Cookie: "__Host-fyrden_session=s" },
    });
    const data = await loader({ request, context, params: {} } as never);
    expect(calls.map((c) => new URL(c.url).search)).toContain("?per_page=100");
    expect(data).toMatchObject({ pages: { next: "/settings/tokens?cursor=T2", first: null } });
  });
});
