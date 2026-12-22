// The settings pages' revocations: what the page says is what the API did.
// A refused call (rate limited, gone) shows the API's problem, never success.

import { matchRoutes } from "react-router";
import { describe, expect, it } from "vitest";
import { ACCOUNT_SETTINGS } from "../app/components/settings-shell.js";
import Agents, { action as agentsAction } from "../app/routes/settings.agents.js";
import Tokens, { action as tokensAction } from "../app/routes/settings.tokens.js";
import routes from "../app/routes.js";
import { fakeApi, formPost, json } from "./helpers/context.js";
import { renderPage } from "./helpers/render.js";

const refused = () => json({ status: 429, code: "rate_limited", detail: "Slow down." }, 429);

const PICKER = { viewer: "ada", repositories: [], moreRepositories: false, askedRepository: null };

const run = async (
  act: typeof agentsAction | typeof tokensAction,
  path: string,
  fields: Parameters<typeof formPost>[1],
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
    const fields = { ...grant, reach: "selected", repositories: "ada/tides\nada/tides-moved" };
    const { result, call } = await run(
      agentsAction,
      "/settings/agents",
      fields,
      stored(["repo_1"]),
    );
    expect(await call?.json()).toMatchObject({ repositories: ["ada/tides", "ada/tides-moved"] });
    expect(result).toEqual({ done: "Grant created for 1 repository." });
  });

  const pickedAndTyped = (picked: string[], typed: string) => [
    ...Object.entries({ ...grant, reach: "selected", repositories: typed }),
    ...picked.map((name) => ["repository", name] as const),
  ];

  it("counts a name once whatever its case, keeping the first spelling", async () => {
    const fields = pickedAndTyped(["ada/Tides", "ada/charts"], "ADA/TIDES\nada/CHARTS\nada/maps");
    const { call } = await run(agentsAction, "/settings/agents", fields, stored(["repo_1"]));
    expect(await call?.json()).toMatchObject({
      repositories: ["ada/Tides", "ada/charts", "ada/maps"],
    });
  });

  it("sends 100 picked repositories with one of them typed again in another case", async () => {
    const fields = pickedAndTyped(names(100), "ADA/R0");
    const { call } = await run(agentsAction, "/settings/agents", fields, stored(["repo_1"]));
    expect(await call?.json()).toMatchObject({ repositories: names(100) });
  });

  it("refuses 100 picked repositories and one more typed, counting each once", async () => {
    const fields = pickedAndTyped(names(100), "ADA/R0\nada/other");
    const { context, calls } = fakeApi(stored(null));
    const result = await agentsAction({
      request: formPost("/settings/agents", fields),
      context,
      params: {},
    } as never);
    expect(result).toMatchObject({
      error: "A grant names 100 repositories at most; this one names 101.",
    });
    expect(calls).toEqual([]);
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
        picked: [],
        repositories: "ada/tides",
        expiry: "",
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
    ...PICKER,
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
        picked: [],
        repositories: typed,
        expiry: "",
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
    grantor: "ada",
    agent: "bot",
    parent_id: null,
    scopes: ["contents:read"],
    expires_at: Date.UTC(2027, 0, 15),
    revoked_at: null,
    depth: 1,
    repositories,
    repository_targets:
      repositories?.map((repo) => ({ id: repo, full_name: `ada/${repo.slice(5)}` })) ?? null,
  });
  const page = {
    ...PICKER,
    agents: [],
    grants: [
      listed("grt_A", ["repo_tides"]),
      listed("grt_B", ["repo_charts"]),
      listed("grt_C", null),
    ],
    agentPages: { next: null, first: null },
    grantPages: { next: null, first: null },
  };

  it("tells two grants of the same size apart by their repositories' names", () => {
    const html = renderPage(Agents, "/settings/agents", page);
    const rows = html.split('<li class="ruled-row">').filter((row) => row.includes('name="grant"'));
    const row = (grant: string) => rows.find((r) => r.includes(`value="${grant}"`)) ?? "";
    expect(row("grt_A")).toContain("1 repository");
    expect(row("grt_A")).toContain("<details");
    expect(row("grt_A")).toContain("ada/tides");
    expect(row("grt_A")).not.toContain("ada/charts");
    expect(row("grt_B")).toContain("ada/charts");
    expect(row("grt_B")).not.toContain("ada/tides");
    expect(row("grt_A")).not.toContain("repo_tides");
    expect(row("grt_C")).toContain("every repository you can reach");
    expect(row("grt_C")).not.toContain("<details");
  });

  it("shows each grant's id, which the agent exchanges its token under", () => {
    const html = renderPage(Agents, "/settings/agents", page);
    for (const id of ["grt_A", "grt_B", "grt_C"]) {
      expect(html).toContain(`<span class="visually-hidden">Grant id: </span><code>${id}</code>`);
    }
  });
});

describe("the settings pages' listings", () => {
  it("page agents and grants each on its own", async () => {
    const { loader } = await import("../app/routes/settings.agents.js");
    const { context, calls } = fakeApi((request) => {
      const path = new URL(request.url).pathname;
      if (path === "/auth/session") return json({ user: { id: "usr_1", handle: "ada" } });
      if (path === "/api/agents") return json({ agents: [], next_cursor: "A2" });
      if (path === "/api/user/repos") return json({ repos: [], next_cursor: null });
      return json({ grants: [], next_cursor: null });
    });
    const request = new Request("https://fyrden.test/settings/agents?agents=A1&grants=G1", {
      headers: { Cookie: "__Host-fyrden_session=s" },
    });
    const data = await loader({ request, context, params: {} } as never);
    const asked = calls.map((c) => `${new URL(c.url).pathname}${new URL(c.url).search}`);
    expect(asked).toContain("/api/agents?per_page=100&cursor=A1");
    expect(asked).toContain("/api/grants?per_page=100&cursor=G1");
    expect(asked).toContain("/api/user/repos?per_page=100");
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

describe("the account settings pages", () => {
  const tokensPage = (created?: unknown) =>
    renderPage(
      Tokens,
      "/settings/tokens",
      { tokens: [], pages: { next: null, first: null }, host: "fyrden.test" },
      created,
    );

  it("lead to one another from a navigation beside the page, the one shown marked", () => {
    const html = tokensPage();
    const start = html.indexOf('<nav aria-label="Account settings"');
    const nav = html.slice(start, html.indexOf("</nav>", start));
    expect(start).toBeGreaterThanOrEqual(0);
    expect(start).toBeLessThan(html.indexOf("<main"));
    for (const page of ACCOUNT_SETTINGS) {
      expect(nav).toContain(`href="${page.path}"`);
      expect(matchRoutes(routes as never, page.path), page.path).not.toBeNull();
    }
    expect(nav.match(/aria-current="page"/g)).toHaveLength(1);
    expect(nav).toMatch(/<a[^>]*aria-current="page"[^>]*>Tokens<\/a>/);
  });

  it("show a new token once, whole, in a block of its own", () => {
    const token = "fyrden_git_0123456789abcdefghijklmnopqrstuvwxyz";
    const html = tokensPage({ created: token, type: "git" });
    expect(html.split(token)).toHaveLength(2);
    expect(html).toContain(`<pre class="secret" data-kind="token">${token}</pre>`);
    expect(html).toMatch(/role="status"[^>]*>[\s\S]*Copy it now/);
  });
});

const textOf = (html: string) =>
  html
    .replace(/<[^>]*>/g, " ")
    .replace(/\s+/g, " ")
    .trim();

describe("an empty listing page", () => {
  type Pages = { next: string | null; first: string | null };
  const firstPage: Pages = { next: null, first: null };
  const laterPage: Pages = { next: null, first: "/settings/agents" };
  const agentsPage = (agentPages: Pages, grantPages = firstPage) =>
    textOf(
      renderPage(Agents, "/settings/agents", {
        ...PICKER,
        agents: [],
        grants: [],
        agentPages,
        grantPages,
      }),
    );
  const tokensPage = (pages: Pages) =>
    textOf(renderPage(Tokens, "/settings/tokens", { tokens: [], pages, host: "fyrden.test" }));

  it("says there are none only on the first page", () => {
    expect(agentsPage(firstPage)).toContain("No agents yet.");
    expect(agentsPage(firstPage)).toContain("No grants: no agent acts for you.");
    expect(tokensPage(firstPage)).toContain("No tokens.");
  });

  it("says there are no more on a later page, never that there are none", () => {
    const laterAgents = agentsPage(laterPage, firstPage);
    expect(laterAgents).toContain("No more agents.");
    expect(laterAgents).not.toContain("No agents yet.");
    expect(laterAgents).toContain("No grants: no agent acts for you.");
    const laterGrants = agentsPage(firstPage, laterPage);
    expect(laterGrants).toContain("No more grants.");
    expect(laterGrants).not.toContain("no agent acts for you");
    expect(laterGrants).toContain("No agents yet.");
    expect(tokensPage(laterPage)).toContain("No more tokens.");
    expect(tokensPage(laterPage)).not.toContain("No tokens.");
  });
});

describe("a listed token or grant", () => {
  it("names its scopes as scopes", () => {
    const token = (id: string, scopes: string[]) => ({
      id,
      type: "pat",
      scopes,
      expires_at: Date.UTC(2027, 0, 15),
      created_at: Date.UTC(2026, 0, 15),
      last_used_at: null,
      revoked: false,
    });
    const tokens = textOf(
      renderPage(Tokens, "/settings/tokens", {
        tokens: [token("tok_A", ["contents:read", "issues:write"]), token("tok_B", [])],
        pages: { next: null, first: null },
        host: "fyrden.test",
      }),
    );
    expect(tokens).toContain("Scopes: contents:read, issues:write");
    expect(tokens).toContain("Scopes: all your rights");
    const grants = textOf(
      renderPage(Agents, "/settings/agents", {
        ...PICKER,
        agents: [],
        grants: [
          {
            id: "grt_A",
            grantor: "ada",
            agent: "bot",
            parent_id: null,
            scopes: ["metadata:read", "contents:write"],
            expires_at: Date.UTC(2027, 0, 15),
            revoked_at: null,
            depth: 1,
            repositories: null,
            repository_targets: null,
          },
        ],
        agentPages: { next: null, first: null },
        grantPages: { next: null, first: null },
      }),
    );
    expect(grants).toContain("Scopes: metadata:read, contents:write");
  });

  it("lists a grant's repositories by name, linked, and one the viewer can no longer read without its id", () => {
    const html = renderPage(Agents, "/settings/agents", {
      ...PICKER,
      agents: [],
      grants: [
        {
          id: "grt_A",
          grantor: "ada",
          agent: "bot",
          parent_id: null,
          scopes: ["contents:read"],
          expires_at: Date.UTC(2027, 0, 15),
          revoked_at: null,
          depth: 1,
          repositories: ["rep_tides", "rep_gone"],
          repository_targets: [
            { id: "rep_tides", full_name: "ada/tides" },
            { id: "rep_gone", full_name: null },
          ],
        },
      ],
      agentPages: { next: null, first: null },
      grantPages: { next: null, first: null },
    });
    expect(html).toMatch(/<ul(?=[^>]*\brole="list")(?=[^>]*aria-label="Its repositories")[^>]*>/);
    expect(html).toContain("<summary>2 repositories</summary>");
    expect(html).toContain('<a href="/ada/tides" data-discover="true">ada/tides</a>');
    expect(html).toContain("a repository you can no longer read");
    expect(html).not.toMatch(/rep_tides|rep_gone/);
  });
});

describe("the grant builder", () => {
  const post = (fields: [string, string][]) => {
    const { context, calls } = fakeApi(() =>
      json({ id: "grt_1", agent: "bot", scopes: ["contents:read"], repositories: ["r"] }, 201),
    );
    const request = new Request("https://fyrden.test/settings/agents", {
      method: "POST",
      headers: { Origin: "https://fyrden.test", Cookie: "__Host-fyrden_session=s" },
      body: new URLSearchParams([
        ["intent", "grant"],
        ["agent", "bot"],
        ["scopes", "contents:read"],
        ["reach", "selected"],
        ...fields,
      ]),
    });
    return { done: agentsAction({ request, context, params: {} } as never), calls };
  };
  const sent = async (fields: [string, string][]) => {
    const { done, calls } = post(fields);
    await done;
    return calls[0]?.json();
  };

  it("sends the repositories picked and those typed, each once", async () => {
    expect(
      await sent([
        ["repository", "ada/tides"],
        ["repository", "ada/charts"],
        ["repositories", "ada/charts\nada/buoys"],
        ["days", "30"],
      ]),
    ).toMatchObject({ repositories: ["ada/tides", "ada/charts", "ada/buoys"] });
  });

  it("takes a preset's lifetime over the typed days, and the typed days for Custom", async () => {
    const reach: [string, string][] = [["repository", "ada/tides"]];
    expect(await sent([...reach, ["expiry", "90"], ["days", "12"]])).toMatchObject({
      expires_in_days: 90,
    });
    expect(await sent([...reach, ["expiry", "custom"], ["days", "12"]])).toMatchObject({
      expires_in_days: 12,
    });
    expect(await sent([...reach, ["expiry", "1000"], ["days", "12"]])).toMatchObject({
      expires_in_days: 12,
    });
  });

  it.each([
    ["more than a year", "366"],
    ["no days", ""],
    ["part of a day", "1.5"],
    ["none at all", "0"],
  ])(
    "refuses a custom lifetime of %s before calling the API, keeping what was typed",
    async (_case, days) => {
      const { done, calls } = post([
        ["repository", "ada/tides"],
        ["expiry", "custom"],
        ["days", days],
      ]);
      expect(await done).toMatchObject({
        error: "A grant lasts 1 to 365 whole days: pick a length or write one.",
        submittedGrant: { expiry: "custom", days, picked: ["ada/tides"] },
      });
      expect(calls).toEqual([]);
    },
  );

  it("keeps picked repositories it can no longer list, beside those typed, after a refusal", () => {
    const refusedGrant = {
      error: "A grant lasts 1 to 365 whole days: pick a length or write one.",
      submittedGrant: {
        agent: "bot",
        scopes: ["contents:read"],
        reach: "selected",
        picked: ["ada/tides"],
        repositories: "ada/charts",
        expiry: "custom",
        days: "",
      },
    };
    const html = renderPage(
      Agents,
      "/settings/agents",
      {
        ...PICKER,
        repositoriesUnlisted: true,
        agents: [],
        grants: [],
        agentPages: { next: null, first: null },
        grantPages: { next: null, first: null },
      },
      refusedGrant,
    );
    expect(html).toMatch(
      /<textarea[^>]*id="grant-repositories"[^>]*>ada\/tides\nada\/charts<\/textarea>/,
    );
    expect(html).toMatch(/<input[^>]*id="grant-days"[^>]*value=""/);
    expect(html).toMatch(/<input[^>]*id="grant-expiry-custom"[^>]*checked=""/);
  });

  it.each(["1e", "0x10", "1.0000000000000001", "+7"])(
    "refuses a custom length of %s, which is not written as whole days",
    async (days) => {
      const { done, calls } = post([
        ["repository", "ada/tides"],
        ["expiry", "custom"],
        ["days", days],
      ]);
      expect(await done).toMatchObject({
        error: "A grant lasts 1 to 365 whole days: pick a length or write one.",
      });
      expect(calls).toEqual([]);
    },
  );

  it("takes a preset whatever the custom field holds", async () => {
    expect(
      await sent([
        ["repository", "ada/tides"],
        ["expiry", "7"],
        ["days", "366"],
      ]),
    ).toMatchObject({ expires_in_days: 7 });
  });

  it.each([
    ["refuses", () => json({ status: 503, code: "unavailable" }, 503)],
    ["answers what is not JSON", () => new Response("upstream down", { status: 503 })],
    [
      "cannot be reached",
      () => {
        throw new TypeError("network connection lost");
      },
    ],
  ])("keeps the page when listing the viewer's repositories %s", async (_case, listing) => {
    const { loader } = await import("../app/routes/settings.agents.js");
    const { context } = fakeApi((request) => {
      const path = new URL(request.url).pathname;
      if (path === "/auth/session") return json({ user: { id: "usr_1", handle: "ada" } });
      if (path === "/api/user/repos") return listing();
      if (path === "/api/agents") return json({ agents: [], next_cursor: null });
      return json({ grants: [], next_cursor: null });
    });
    const request = new Request("https://fyrden.test/settings/agents", {
      headers: { Cookie: "__Host-fyrden_session=s" },
    });
    const data = await loader({ request, context, params: {} } as never);
    expect(data).toMatchObject({ repositories: [], repositoriesUnlisted: true });
    const html = renderPage(Agents, "/settings/agents", data);
    expect(textOf(html)).toContain("Your repositories could not be listed just now");
    expect(html).toMatch(/<textarea[^>]*id="grant-repositories"/);
  });

  it("sends a viewer whose session ends while listing repositories to sign in", async () => {
    const { loader } = await import("../app/routes/settings.agents.js");
    const { context } = fakeApi((request) => {
      const path = new URL(request.url).pathname;
      if (path === "/auth/session") return json({ user: { id: "usr_1", handle: "ada" } });
      if (path === "/api/user/repos") return json({}, 401);
      if (path === "/api/agents") return json({ agents: [], next_cursor: null });
      return json({ grants: [], next_cursor: null });
    });
    const request = new Request("https://fyrden.test/settings/agents", {
      headers: { Cookie: "__Host-fyrden_session=s" },
    });
    await expect(loader({ request, context, params: {} } as never)).rejects.toSatisfy(
      (thrown) => thrown instanceof Response && thrown.status === 302,
    );
  });

  const builder = (extra: Record<string, unknown> = {}, path = "/settings/agents") =>
    renderPage(Agents, path, {
      ...PICKER,
      repositories: ["ada/tides", "ada/charts"],
      agents: [],
      grants: [],
      agentPages: { next: null, first: null },
      grantPages: { next: null, first: null },
      ...extra,
    });

  it("warns that contents:write includes merging, beside that scope alone", () => {
    const html = builder();
    const card = (risk: string) =>
      html.slice(
        html.indexOf(`data-risk="${risk}"`),
        html.indexOf("</fieldset>", html.indexOf(`data-risk="${risk}"`)),
      );
    expect(textOf(card("write"))).toContain("Includes merging pull requests");
    expect(textOf(card("read").split('data-risk="write"')[0] ?? "")).not.toContain("merging");
    for (const risk of ["read", "write", "admin"]) expect(html).toContain(`data-risk="${risk}"`);
    expect(html).toMatch(/aria-describedby="grant-contents:write-about"/);
    expect(textOf(card("write"))).toContain("Only with every repository you can reach");
  });

  it("offers the viewer's repositories to pick, the one asked for already picked", () => {
    const html = builder({ askedRepository: "ada/charts" });
    const box = (name: string) =>
      html.match(new RegExp(`<input[^>]*name="repository"[^>]*value="${name}"[^>]*>`))?.[0] ?? "";
    expect(box("ada/tides")).not.toContain('checked=""');
    expect(box("ada/charts")).toContain('checked=""');
    expect(html).toMatch(/<textarea[^>]*id="grant-repositories"[^>]*><\/textarea>/);
  });

  it("types an asked-for repository it does not list", () => {
    const html = builder({ askedRepository: "zed/elsewhere" });
    expect(html).toMatch(/<textarea[^>]*id="grant-repositories"[^>]*>zed\/elsewhere<\/textarea>/);
  });

  it("starts at 30 days, with the presets beside the typed length", () => {
    const html = builder();
    expect(html).toMatch(/<input[^>]*id="grant-expiry-30"[^>]*checked=""/);
    for (const days of ["7", "90", "custom"])
      expect(html).not.toMatch(new RegExp(`<input[^>]*id="grant-expiry-${days}"[^>]*checked=""`));
    expect(html).toMatch(/<input[^>]*id="grant-days"[^>]*value="30"/);
  });

  it("draws each grant's delegation chain, through the agent that passed it down", () => {
    const grant = (id: string, agent: string, parent: string | null) => ({
      id,
      grantor: "ada",
      agent,
      parent_id: parent,
      scopes: ["contents:read"],
      expires_at: Date.UTC(2027, 0, 15),
      revoked_at: null,
      depth: parent ? 2 : 1,
      repositories: null,
      repository_targets: null,
    });
    const html = builder({
      grants: [
        grant("grt_A", "atlas-bot", null),
        grant("grt_B", "scout-bot", "grt_A"),
        grant("grt_C", "lone-bot", "grt_gone"),
      ],
    });
    const chains = [
      ...html.matchAll(
        /<span class="grant-chain">([\s\S]*?)<\/span><span class="settings-row-facts"/g,
      ),
    ].map((m) => textOf(m[1] ?? ""));
    expect(chains).toEqual([
      "Acts for AD ada ab atlas-bot agent",
      "Acts for AD ada ab atlas-bot agent sb scout-bot agent",
      "Acts for AD ada another agent lb lone-bot agent",
    ]);
  });

  it("leads to the connection guide", () => {
    expect(builder()).toMatch(
      /<a[^>]*href="\/settings\/agents\/connect"[^>]*>[\s\S]*?Connect an agent<\/a>/,
    );
  });
});
