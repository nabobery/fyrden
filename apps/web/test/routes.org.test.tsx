import { matchRoutes } from "react-router";
import { describe, expect, it } from "vitest";
import { ORG_SETTINGS } from "../app/components/settings-shell.js";
import Organization, { loader, meta } from "../app/routes/org.js";
import routes from "../app/routes.js";
import { fakeApi, json, ORIGIN } from "./helpers/context.js";
import { ACTIVE_TAG, escaped, HOSTILE, renderPage } from "./helpers/render.js";

const repo = (name: string) => ({
  id: `rep_${name}`,
  owner: "acme",
  name,
  full_name: `acme/${name}`,
  visibility: "internal",
  description: `About ${name}`,
  default_branch: "main",
  fork: false,
});
const MEMBERS = {
  members: [
    { id: "usr_1", login: "ada", role: "admin" },
    { id: "usr_2", login: "bo", role: "member" },
  ],
  next_cursor: "m2",
};
const TEAMS = { teams: [{ slug: "core", name: "Core" }], next_cursor: null };
const MINE = [
  { login: "Acme", id: "org_1", repos_url: "", members_url: "", description: null, role: "admin" },
];

type Answers = Partial<
  Record<"repos" | "members" | "teams" | "mine", (() => Response) | undefined>
>;

async function load(org: string, answers: Answers, query = "") {
  const { context, calls } = fakeApi((request) => {
    const { pathname } = new URL(request.url);
    const which = pathname.endsWith("/repos")
      ? "repos"
      : pathname.endsWith("/members")
        ? "members"
        : pathname.endsWith("/teams")
          ? "teams"
          : "mine";
    return answers[which]?.() ?? json({ status: 500 }, 500);
  });
  const data = await loader({
    request: new Request(`${ORIGIN}/${org}${query}`),
    context,
    params: { org },
  } as never).catch((thrown: unknown) => thrown);
  return { data, asked: calls.map((c) => new URL(c.url).pathname + new URL(c.url).search) };
}

const everything: Answers = {
  repos: () => json({ repos: [repo("api"), repo("web")], next_cursor: "n" }),
  members: () => json(MEMBERS),
  teams: () => json(TEAMS),
  mine: () => json(MINE),
};

describe("an organization's page data", () => {
  it("is its repositories, its first members and teams, and the viewer's role", async () => {
    const { data, asked } = await load("acme", everything);
    expect(asked).toEqual([
      "/api/orgs/acme/repos?per_page=30",
      "/api/orgs/acme/members?per_page=20",
      "/api/orgs/acme/teams?per_page=20",
      "/api/user/orgs?per_page=100&page=1",
    ]);
    expect(data).toMatchObject({
      login: "Acme",
      role: "admin",
      repos: [{ name: "api" }, { name: "web" }],
      pages: { next: "/acme?cursor=n", first: null },
      members: { list: MEMBERS.members, more: true },
      teams: { list: TEAMS.teams, more: false },
    });
  });

  it("is one plain 404 for an organization that is missing or not the viewer's, asking nothing more", async () => {
    const { data, asked } = await load("ghost", {
      repos: () => json({ status: 404, detail: "No organization ghost was found." }, 404),
    });
    expect(data).toMatchObject({ init: { status: 404 }, data: "Not found" });
    expect(asked).toEqual(["/api/orgs/ghost/repos?per_page=30"]);
  });

  it.each(["settings", "search", "a--b", "-a", "x".repeat(40), "favicon.ico"])(
    "is not found for %s, never asking the API",
    async (org) => {
      const { data, asked } = await load(org, everything);
      expect(data).toMatchObject({ init: { status: 404 }, data: "Not found" });
      expect(asked).toEqual([]);
    },
  );

  it("is still the page when members, teams or the viewer's role cannot be read", async () => {
    const { data } = await load("acme", {
      repos: everything.repos,
      members: () => json({ status: 403 }, 403),
      teams: () => {
        throw new Error("down");
      },
      mine: () => json({ status: 500 }, 500),
    });
    expect(data).toMatchObject({ login: "acme", role: null, members: null, teams: null });
  });

  it("looks for the viewer's role on a second page of their organizations, and no further", async () => {
    const full = Array.from({ length: 100 }, (_, i) => ({ ...MINE[0], login: `org${i}` }));
    let pages = 0;
    const { data, asked } = await load("acme", {
      ...everything,
      mine: () => (++pages === 1 ? json(full) : json(full)),
    });
    expect(asked.filter((a) => a.startsWith("/api/user/orgs"))).toEqual([
      "/api/user/orgs?per_page=100&page=1",
      "/api/user/orgs?per_page=100&page=2",
    ]);
    expect(data).toMatchObject({ role: null });
  });

  it("is a page to sign in on, signed out", async () => {
    const out = (await load("acme", { repos: () => json({ status: 401 }, 401) })).data as Response;
    expect(out.status).toBe(302);
    expect(out.headers.get("Location")).toContain("/auth/sign-in?return_to=");
  });

  it("is the page at /:org, which every static top-level page still wins over", () => {
    const routeOf = (path: string) =>
      matchRoutes(routes as never, path)?.at(-1)?.route as
        | { file?: string; id?: string }
        | undefined;
    expect(routeOf("/acme")?.file).toBe("routes/org.tsx");
    for (const r of routes)
      if (r.path && !r.path.startsWith(":") && !r.path.includes("/"))
        expect(routeOf(`/${r.path}`)?.file, r.path).toBe(r.file);
    expect(routeOf("/acme/web")?.file).toBe("routes/repo.tsx");
  });
});

describe("an organization's page", () => {
  type Shown = {
    login: string;
    role: "admin" | "member" | null;
    repos: ReturnType<typeof repo>[];
    pages: { next: string | null; first: string | null };
    members: { list: { id: string; login: string; role: string }[]; more: boolean } | null;
    teams: { list: { slug: string; name: string }[]; more: boolean } | null;
  };
  const data: Shown = {
    login: "acme",
    role: "admin",
    repos: [repo("api")],
    pages: { next: null, first: null },
    members: { list: MEMBERS.members, more: true },
    teams: { list: TEAMS.teams, more: false },
  };
  const shown = (overrides: Partial<Shown> = {}) =>
    renderPage(Organization, "/acme", { ...data, ...overrides });
  const hrefs = (html: string) =>
    [...html.slice(html.indexOf("<main")).matchAll(/href="([^"]+)"/g)].map((m) => m[1]);

  it("links its repositories, names members and teams, and links an owner to its settings", () => {
    const html = shown();
    const links = hrefs(html);
    expect(links).toContain("/acme/api");
    for (const entry of ORG_SETTINGS)
      expect(links).toContain(entry.path({ kind: "organization", org: "acme" }));
    expect(links).toContain("/settings/organizations");
    expect(html).toContain("ada");
    expect(html).toContain("Core");
    expect(html).toContain("Only the first 20 are listed.");
  });

  it("links a repository named _ by its own page", () => {
    expect(hrefs(shown({ repos: [repo("_")] }))).toContain("/acme/%5F");
  });

  it("links a member to no settings, and leaves out what could not be read", () => {
    const html = shown({ role: "member", members: null, teams: null });
    const links = hrefs(html);
    expect(links.filter((l) => l?.startsWith("/settings/orgs/"))).toEqual([]);
    expect(html).toContain("Owners only.");
    expect(html).not.toContain(">Members<");
    expect(html).not.toContain(">Teams<");
  });

  it("says when it has no repositories, or none past the last page", () => {
    expect(shown({ repos: [] })).toContain("No repositories yet.");
    expect(shown({ repos: [], pages: { next: null, first: "/acme" } })).toContain(
      "No more repositories.",
    );
  });

  it("shows names as text", () => {
    const html = shown({
      repos: [{ ...repo("x"), description: HOSTILE }],
      members: { list: [{ id: "u", login: HOSTILE, role: "member" }], more: false },
    });
    expect(html).not.toMatch(ACTIVE_TAG);
    expect(html).toContain(escaped(HOSTILE));
  });

  it("has a title", () => {
    expect(meta({ params: { org: "acme" } } as never)).toEqual([{ title: "acme · Fyrden" }]);
  });
});
