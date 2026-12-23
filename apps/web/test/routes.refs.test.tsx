import { describe, expect, it } from "vitest";
import type { RefsPage } from "../app/lib/ref-pages.server.js";
import Branches, { loader as branchesLoader, meta } from "../app/routes/repo.branches.js";
import Tags, { loader as tagsLoader } from "../app/routes/repo.tags.js";
import { fakeApi, json, ORIGIN } from "./helpers/context.js";
import { ACTIVE_TAG, escaped, HOSTILE, renderPage } from "./helpers/render.js";

const SHA = "a".repeat(40);
const OTHER = "b".repeat(40);
const REPO = {
  id: "rep_1",
  owner: "ada",
  name: "demo",
  full_name: "ada/demo",
  visibility: "private",
  default_branch: "main",
  description: null,
  permissions: { admin: true, push: true, pull: true },
};
const NONE = { next: null, first: null };

async function load(
  which: "branches" | "tags",
  answer: (url: URL) => Response,
  query = "",
): Promise<{ data: unknown; asked: string[] }> {
  const { context, calls } = fakeApi((request) => answer(new URL(request.url)));
  const loader = which === "branches" ? branchesLoader : tagsLoader;
  const data = await loader({
    request: new Request(`${ORIGIN}/ada/demo/${which}${query}`),
    context,
    params: { owner: "ada", repo: "demo" },
  } as never).catch((thrown: unknown) => thrown);
  return { data, asked: calls.map((c) => new URL(c.url).pathname + new URL(c.url).search) };
}

const page = (refs: RefsPage["refs"], pages: RefsPage["pages"] = NONE): RefsPage => ({
  repo: { owner: "ada", name: "demo", visibility: "private", default_branch: "main" },
  refs,
  pages,
});
const inMain = (html: string) => html.slice(html.indexOf("<main"), html.indexOf("</main>"));
const hrefs = (html: string) => [...inMain(html).matchAll(/href="([^"]+)"/g)].map((m) => m[1]);

describe("the branches and tags pages' data", () => {
  it("is a page of branches with what each points to and whether it is protected", async () => {
    const { data, asked } = await load("branches", (url) =>
      url.pathname.endsWith("/branches")
        ? json({
            branches: [
              { name: "main", commit: { sha: SHA }, protected: true },
              { name: "topic", commit: { sha: OTHER }, protected: false },
            ],
            next_cursor: "c2",
          })
        : json(REPO),
    );
    expect(asked.sort()).toEqual([
      "/api/repos/ada/demo",
      "/api/repos/ada/demo/branches?per_page=30",
    ]);
    expect(data).toEqual({
      repo: { owner: "ada", name: "demo", visibility: "private", default_branch: "main" },
      refs: [
        { name: "main", sha: SHA, protected: true },
        { name: "topic", sha: OTHER, protected: false },
      ],
      pages: { next: "/ada/demo/branches?cursor=c2", first: null },
    });
  });

  it("asks for the page its cursor names, and links back to the first", async () => {
    const { data, asked } = await load(
      "tags",
      (url) =>
        url.pathname.endsWith("/tags")
          ? json({ tags: [{ name: "v1", commit: { sha: SHA } }], next_cursor: null })
          : json(REPO),
      "?cursor=c2",
    );
    expect(asked).toContain("/api/repos/ada/demo/tags?per_page=30&cursor=c2");
    expect(data).toMatchObject({
      refs: [{ name: "v1", sha: SHA, protected: false }],
      pages: { next: null, first: "/ada/demo/tags" },
    });
  });

  it("is not found when the repository is not, and a page to sign in on, signed out", async () => {
    const missing = await load("branches", () => json({ status: 404, detail: "Not found" }, 404));
    expect(missing.data).toMatchObject({ init: { status: 404 } });
    const out = (await load("tags", () => json({ status: 401 }, 401))).data as Response;
    expect(out.status).toBe(302);
    expect(out.headers.get("Location")).toContain("/auth/sign-in?return_to=");
  });
});

describe("the branches page", () => {
  const shown = (refs: RefsPage["refs"], pages?: RefsPage["pages"]) =>
    renderPage(Branches, "/ada/demo/branches", page(refs, pages));

  it("links each branch to its files, its commit and a comparison with the default", () => {
    const html = shown([
      { name: "main", sha: SHA, protected: true },
      { name: "feature/x", sha: OTHER, protected: false },
      { name: OTHER, sha: OTHER, protected: false },
    ]);
    const links = hrefs(html);
    expect(links).toContain("/ada/demo/tree/main");
    expect(links).toContain(`/ada/demo/commit/${SHA}`);
    expect(links).toContain("/ada/demo/tree/feature%2Fx");
    expect(links).toContain("/ada/demo/compare/main...feature%2Fx");
    expect(links).toContain(`/ada/demo/tree/refs%2Fheads%2F${OTHER}`);
    expect(links).toContain(`/ada/demo/compare/main...refs%2Fheads%2F${OTHER}`);
    expect(links.filter((l) => l?.startsWith("/ada/demo/compare/main...main"))).toEqual([]);
    expect(html).toContain("Default");
    expect(html).toContain("Protected");
    expect(html).toContain('aria-current="page" href="/ada/demo/branches"');
  });

  it("marks only the default branch as default, and only protected ones as protected", () => {
    const html = shown([{ name: "topic", sha: OTHER, protected: false }]);
    expect(html).not.toContain(">Default<");
    expect(html).not.toContain("Protected");
  });

  it("says so when there are none, or none past the last page, and pages with links", () => {
    expect(shown([])).toContain("No branches yet.");
    const gap = shown([], { next: "/ada/demo/branches?cursor=n", first: null });
    expect(gap).toContain("No branches on this page.");
    expect(hrefs(gap)).toContain("/ada/demo/branches?cursor=n");
    const past = shown([], { next: null, first: "/ada/demo/branches" });
    expect(past).toContain("No more branches.");
    const more = shown([{ name: "a", sha: SHA, protected: false }], {
      next: "/ada/demo/branches?cursor=n",
      first: null,
    });
    expect(hrefs(more)).toContain("/ada/demo/branches?cursor=n");
  });

  it("shows a name as text", () => {
    const html = shown([{ name: HOSTILE, sha: SHA, protected: false }]);
    expect(html.replace(/<svg\b[\s\S]*?<\/svg>/g, "")).not.toMatch(ACTIVE_TAG);
    expect(html).toContain(escaped(HOSTILE));
  });

  it("has a title", () => {
    expect(meta({ params: { owner: "ada", repo: "demo" } } as never)).toEqual([
      { title: "Branches · ada/demo · Fyrden" },
    ]);
  });
});

describe("the tags page", () => {
  it("links each tag by its full ref, so a branch of the same name is never read instead", () => {
    const html = renderPage(
      Tags,
      "/ada/demo/tags",
      page([{ name: "v1", sha: SHA, protected: false }]),
    );
    const links = hrefs(html);
    expect(links).toContain("/ada/demo/tree/refs%2Ftags%2Fv1");
    expect(links).toContain(`/ada/demo/commit/${SHA}`);
    expect(links).toContain("/ada/demo/compare/refs%2Ftags%2Fv1...main");
    expect(html).not.toContain(">Default<");
    expect(html).toContain('aria-current="page" href="/ada/demo/tags"');
  });

  it("says a page is empty, keeping the pager, when a next page has tags", () => {
    const html = renderPage(
      Tags,
      "/ada/demo/tags",
      page([], { next: "/ada/demo/tags?cursor=n", first: null }),
    );
    expect(html).toContain("No tags on this page.");
    expect(hrefs(html)).toContain("/ada/demo/tags?cursor=n");
  });

  it("links a branch or tag named _ or ending .data so it is never read as a data request", () => {
    const html = renderPage(
      Branches,
      "/ada/demo/branches",
      page([
        { name: "_", sha: SHA, protected: false },
        { name: "x.data", sha: SHA, protected: false },
      ]),
    );
    const links = hrefs(html);
    expect(links).toContain("/ada/demo/tree/%5F");
    expect(links).toContain("/ada/demo/tree/x%2Edata");
    expect(links).toContain("/ada/demo/compare/main..._");
    expect(links).toContain("/ada/demo/compare/main...x%2Edata");
  });
});
