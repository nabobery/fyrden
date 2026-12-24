import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import RepoAgents, {
  activeGrantsFor,
  auditFilters,
  detailPhrases,
  action as repoAgentsAction,
  loader as repoAgentsLoader,
} from "../app/routes/repo.agents.js";
import { fakeApi, formPost, json, ORIGIN } from "./helpers/context.js";
import { escaped, HOSTILE, renderPage } from "./helpers/render.js";

const VIEWER = { id: "usr_ada", handle: "ada" };
const NOW = Date.UTC(2026, 11, 22, 12);
const REPO = {
  id: "rep_demo",
  owner: "ada",
  name: "demo",
  full_name: "ada/demo",
  visibility: "private",
};
const GRANT_ID = "grt_01J0000000000000000000000A";

function grant(overrides: Record<string, unknown> = {}) {
  return {
    id: GRANT_ID,
    grantor: "ada",
    grantor_id: VIEWER.id,
    agent: "atlas-bot",
    agent_id: "agt_atlas",
    parent_id: null,
    root_id: GRANT_ID,
    depth: 1,
    scopes: ["contents:read"],
    repositories: ["rep_demo"],
    repository_targets: [{ id: "rep_demo", full_name: "ada/demo" }],
    expires_at: NOW + 86_400_000,
    created_at: NOW - 86_400_000,
    revoked_at: null,
    ...overrides,
  };
}

const entry = (overrides: Record<string, unknown> = {}) => ({
  id: 9,
  at: NOW - 120_000,
  action: "pull_request.merge",
  actor: { id: VIEWER.id, login: "ada", type: "user" },
  performed_via_agents: ["agt_atlas"],
  performed_via_agent_actors: [{ id: "agt_atlas", login: "atlas-bot", type: "agent" }],
  details: { number: 12, method: "squash", sha: "c".repeat(40) },
  ...overrides,
});

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
});
afterEach(() => {
  vi.useRealTimers();
});

const get = (path: string) =>
  new Request(`${ORIGIN}${path}`, { headers: { Cookie: "__Host-fyrden_session=s" } });

function api(
  audit: () => Response,
  grants: () => Response = () => json({ grants: [], next_cursor: null }),
  repo: Record<string, unknown> = REPO,
) {
  return fakeApi((request) => {
    const path = new URL(request.url).pathname;
    if (path === "/auth/session") return json({ user: VIEWER });
    if (path === "/api/repos/ada/demo") return json(repo);
    if (path === "/api/grants" || path.startsWith("/api/grants/")) return grants();
    if (path === "/api/repos/ada/demo/audit") return audit();
    return json({ code: "not_found", detail: "Not found" }, 404);
  });
}

const load = (path: string, context: ReturnType<typeof api>["context"]) =>
  repoAgentsLoader({
    request: get(path),
    context,
    params: { owner: "ada", repo: "demo" },
  } as never);

const auditCalls = (calls: Request[]) =>
  calls
    .map((c) => new URL(c.url))
    .filter((u) => u.pathname === "/api/repos/ada/demo/audit")
    .map((u) => u.search);

describe("the repository's agents page", () => {
  it("asks the log only for the filters given, and keeps them on its next page", async () => {
    const { context, calls } = api(() =>
      json({ entries: [entry()], archived_before: null, next_cursor: "C2" }),
    );
    const data = await load("/ada/demo/agents?action=pull_request.merge&actor_id=", context);
    expect(auditCalls(calls)).toEqual(["?per_page=30&action=pull_request.merge"]);
    expect(data.audit).toMatchObject({
      state: "read",
      pages: { next: "/ada/demo/agents?action=pull_request.merge&actor_id=&cursor=C2&page=2" },
    });
  });

  it("refuses a malformed filter itself, never asking the API", async () => {
    const { context, calls } = api(() => json({}, 500));
    const data = await load("/ada/demo/agents?action=Not%20An%20Action", context);
    expect(auditCalls(calls)).toEqual([]);
    expect(data.audit).toEqual({
      state: "refused",
      detail: "An action is lower-case words joined by dots, such as pull_request.merge.",
    });
    expect(auditFilters(new URL(`${ORIGIN}/x?actor_id=${"a".repeat(65)}`)).refusal).toBe(
      "That is not an account's id.",
    );
  });

  it.each([
    [403, "forbidden"],
    [404, "repo_not_found"],
  ])(
    "explains a non-administrator's %i and still shows their grants and Connect agent",
    async (status, code) => {
      const { context } = api(
        () => json({ code, detail: "Refused." }, status),
        () => json({ grants: [grant()], next_cursor: null }),
      );
      const data = await load("/ada/demo/agents", context);
      expect(data.audit).toEqual({ state: "forbidden" });
      const html = renderPage(RepoAgents, "/ada/demo/agents", { ...data, now: NOW });
      expect(html).toContain("Only this repository&#x27;s administrators can read its audit log.");
      expect(html).toContain("atlas-bot");
      expect(html).toContain("Connect agent");
      expect(html).not.toContain("Audit log pages");
    },
  );

  it("tells a non-administrator so before judging their filters, never asking for the log", async () => {
    const { context, calls } = api(() => json({}, 500), undefined, {
      ...REPO,
      permissions: { admin: false, maintain: false, push: false, triage: false, pull: true },
    });
    const data = await load("/ada/demo/agents?action=Not%20one&cursor=junk", context);
    expect(data.audit).toEqual({ state: "forbidden" });
    expect(auditCalls(calls)).toEqual([]);
  });

  it("offers a stale cursor's way back: the newest entries, its filters kept", async () => {
    const { context } = api(() =>
      json({ code: "cursor_stale", detail: "The repository was restored." }, 409),
    );
    const data = await load("/ada/demo/agents?action=refs.update&cursor=OLD", context);
    expect(data.audit).toEqual({ state: "stale", restart: "/ada/demo/agents?action=refs.update" });
    const html = renderPage(RepoAgents, "/ada/demo/agents", { ...data, now: NOW });
    expect(html).toContain('href="/ada/demo/agents?action=refs.update"');
    expect(html).toContain("Start again from the newest entries");
  });

  it("says how far back the log is complete when rows were archived", async () => {
    const archived = Date.UTC(2026, 11, 1, 8, 30);
    const { context } = api(() =>
      json({ entries: [entry()], archived_before: archived, next_cursor: null }),
    );
    const data = await load("/ada/demo/agents", context);
    const html = renderPage(RepoAgents, "/ada/demo/agents", { ...data, now: NOW });
    expect(html).toContain("Complete only for events after");
    expect(html).toContain("2026-12-01 08:30 UTC");
  });

  it("goes on past a filtered page with no match, rather than say there are none", async () => {
    const { context } = api(() => json({ entries: [], archived_before: null, next_cursor: "C2" }));
    const data = await load("/ada/demo/agents?action=label.create", context);
    const html = renderPage(RepoAgents, "/ada/demo/agents", { ...data, now: NOW });
    expect(html).toContain("None of the entries this page looked at match");
    expect(html).not.toContain("No entries match these filters.");
    expect(html).toContain("Next page");
  });

  it("says a later filtered page holds no more matches, rather than none at all", async () => {
    const { context } = api(() => json({ entries: [], archived_before: null, next_cursor: null }));
    const data = await load("/ada/demo/agents?action=label.create&cursor=C2", context);
    const html = renderPage(RepoAgents, "/ada/demo/agents", { ...data, now: NOW });
    expect(html).toContain("No more matching entries.");
    expect(html).not.toContain("No entries match these filters.");
    expect(html).toMatch(
      /<p class="visually-hidden" role="status">No more matching entries\. Filters: action label\.create\.<\/p>/,
    );
  });

  const announced = async (path: string, page: unknown) => {
    const { context } = api(() => json(page));
    const data = await load(path, context);
    const html = renderPage(RepoAgents, "/ada/demo/agents", { ...data, now: NOW });
    return html.match(/<p class="visually-hidden" role="status">([^<]*)<\/p>/)?.[1];
  };

  it("names the filters when two searches in a row both find nothing", async () => {
    const none = { entries: [], archived_before: null, next_cursor: null };
    const created = await announced("/ada/demo/agents?action=label.create", none);
    const deleted = await announced("/ada/demo/agents?action=label.delete", none);
    expect(created).toBe("No entries match these filters. Filters: action label.create.");
    expect(deleted).toBe("No entries match these filters. Filters: action label.delete.");
  });

  it("tells one later page from the next when both hold as many entries", async () => {
    const pageOf = (newest: number) => ({
      entries: [entry({ id: newest }), entry({ id: newest - 1 })],
      archived_before: null,
      next_cursor: "C9",
    });
    const second = await announced("/ada/demo/agents?cursor=C2&page=2", pageOf(60));
    const third = await announced("/ada/demo/agents?cursor=C3&page=3", pageOf(58));
    expect(second).toBe("2 entries shown on page 2: log entries 60 back to 59.");
    expect(third).toBe("2 entries shown on page 3: log entries 58 back to 57.");
    expect(await announced("/ada/demo/agents?cursor=C2", pageOf(60))).toBe(
      "2 entries shown on a later page: log entries 60 back to 59.",
    );
    expect(await announced("/ada/demo/agents", { ...pageOf(9), entries: [entry()] })).toBe(
      "1 entry shown: log entry 9.",
    );
  });

  it("tells one empty later page from the next, each numbered by the link that led to it", async () => {
    const empty = { entries: [], archived_before: null, next_cursor: "C9" };
    const filter = "/ada/demo/agents?action=label.create";
    const second = await announced(`${filter}&cursor=C2&page=2`, empty);
    const third = await announced(`${filter}&cursor=C3&page=3`, empty);
    expect(second).toBe(
      "Page 2. None of the entries this page looked at match: go on to the next page. Filters: action label.create.",
    );
    expect(third).toBe(
      "Page 3. None of the entries this page looked at match: go on to the next page. Filters: action label.create.",
    );
    for (const page of ["0", "1", "x", "100001"])
      expect(await announced(`${filter}&cursor=C2&page=${page}`, empty)).toMatch(/^None of/);
  });

  it("numbers the next page in its link, and never the first or a restart", async () => {
    const { context } = api(() => json({ entries: [], archived_before: null, next_cursor: "C4" }));
    const later = await load("/ada/demo/agents?action=label.create&cursor=C3&page=3", context);
    expect(later.audit).toMatchObject({
      pages: {
        next: "/ada/demo/agents?action=label.create&cursor=C4&page=4",
        first: "/ada/demo/agents?action=label.create",
      },
    });
    const first = await load("/ada/demo/agents", context);
    expect(first.audit).toMatchObject({ pages: { next: "/ada/demo/agents?cursor=C4&page=2" } });
    const uncursored = await load("/ada/demo/agents?page=5", context);
    expect(uncursored.audit).toMatchObject({
      page: 1,
      pages: { next: "/ada/demo/agents?cursor=C4&page=2", first: null },
    });
    const emptyCursor = await load("/ada/demo/agents?cursor=&page=5", context);
    expect(emptyCursor.audit).toMatchObject({
      page: 1,
      pages: { next: "/ada/demo/agents?cursor=C4&page=2" },
    });
    const unnumbered = await load("/ada/demo/agents?cursor=C3", context);
    expect(unnumbered.audit).toMatchObject({ pages: { next: "/ada/demo/agents?cursor=C4" } });
    const stale = api(() => json({ code: "cursor_stale", detail: "Restored." }, 409));
    expect(
      (await load("/ada/demo/agents?action=a.b&cursor=OLD&page=5", stale.context)).audit,
    ).toEqual({ state: "stale", restart: "/ada/demo/agents?action=a.b" });
  });

  it("draws each entry's actor through its agents, its action, details and age, inertly", async () => {
    const { context } = api(() =>
      json({
        entries: [
          entry(),
          entry({
            id: 8,
            action: "label.create",
            actor: { id: "usr_gone", login: null, type: "unknown" },
            performed_via_agents: [],
            performed_via_agent_actors: [],
            details: { label: HOSTILE },
          }),
          entry({
            id: 7,
            actor: null,
            performed_via_agents: [],
            performed_via_agent_actors: [],
            details: {},
          }),
        ],
        archived_before: null,
        next_cursor: null,
      }),
    );
    const data = await load("/ada/demo/agents", context);
    const html = renderPage(RepoAgents, "/ada/demo/agents", { ...data, now: NOW });
    expect(html).not.toContain("<script>");
    expect(html).not.toContain("<img");
    expect(html).toContain(escaped(HOSTILE));
    expect(html).toContain("acting for");
    expect(html).toContain("(you)");
    expect(html).toContain("unavailable account");
    expect(html).not.toContain("usr_gone<");
    expect(html).toContain("The system");
    expect(html).toContain("#12 · by squash · ccccccc");
    expect(html).toContain("2 minutes ago");
    expect(html).toMatch(/<option value="usr_ada">ada<\/option>/);
    expect(html).not.toContain('<option value="agt_atlas">');
  });

  it("shows the log's unavailability without losing the grants", async () => {
    const { context } = api(
      () => json({}, 503),
      () => json({ grants: [grant()], next_cursor: null }),
    );
    const data = await load("/ada/demo/agents", context);
    expect(data.audit).toEqual({ state: "unavailable" });
    expect(data.grants).toMatchObject({ state: "read", grants: [{ id: GRANT_ID }] });
  });
});

describe("the grants it lists", () => {
  it("are the viewer's live ones that reach this repository, by id or reaching every one", () => {
    const grants = [
      grant({ id: "a" }),
      grant({ id: "b", repositories: null, repository_targets: null }),
      grant({ id: "c", repositories: ["rep_other"] }),
      grant({ id: "d", revoked_at: NOW - 1 }),
      grant({ id: "e", expires_at: NOW }),
    ];
    expect(activeGrantsFor(grants as never, "rep_demo", NOW).map((g) => g.id)).toEqual(["a", "b"]);
  });

  it("offer Revoke only on grants the viewer made", async () => {
    const theirs = grant({
      id: "grt_01J0000000000000000000000B",
      grantor: "grace",
      grantor_id: "usr_grace",
      agent: "scout-bot",
    });
    const { context } = api(
      () => json({}, 403),
      () => json({ grants: [grant(), theirs], next_cursor: "G2" }),
    );
    const data = await load("/ada/demo/agents", context);
    const html = renderPage(RepoAgents, "/ada/demo/agents", { ...data, now: NOW });
    expect(html.match(/value="revoke-grant"/g)).toHaveLength(1);
    expect(html).toContain(`<input type="hidden" name="grant" value="${GRANT_ID}"/>`);
    expect(html).not.toContain('value="grt_01J0000000000000000000000B"');
    expect(html).toContain("Only your newest grants were checked");
  });

  it("are revoked for the viewer the form was drawn for, by a well-formed id only", async () => {
    const { context, calls } = api(
      () => json({}),
      () => json(grant()),
    );
    const revoke = (fields: Record<string, string>) =>
      repoAgentsAction({
        request: formPost("/ada/demo/agents", fields),
        context,
        params: { owner: "ada", repo: "demo" },
      } as never);
    expect(await revoke({ intent: "revoke-grant", viewer: "usr_other", grant: GRANT_ID })).toEqual({
      error: expect.stringContaining("another account"),
    });
    expect(await revoke({ intent: "revoke-grant", viewer: VIEWER.id, grant: "../repos" })).toEqual({
      error: "No such grant.",
    });
    expect(calls.filter((c) => c.method === "DELETE")).toHaveLength(0);
    expect(await revoke({ intent: "revoke-grant", viewer: VIEWER.id, grant: GRANT_ID })).toEqual({
      done: "Grant revoked.",
    });
    expect(calls.filter((c) => c.method === "DELETE").map((c) => new URL(c.url).pathname)).toEqual([
      `/api/grants/${GRANT_ID}`,
    ]);
  });
});

describe("an entry's details", () => {
  it("read as short phrases in a fixed order", () => {
    expect(detailPhrases({ refs: 3, via: "push" })).toEqual(["3 refs", "via push"]);
    expect(detailPhrases({ number: 4, base: "main", head: "topic" })).toEqual([
      "#4",
      "topic into main",
    ]);
    expect(detailPhrases({})).toEqual([]);
  });
});
