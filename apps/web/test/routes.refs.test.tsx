import type { RouterContextProvider } from "react-router";
import { describe, expect, it } from "vitest";
import type { RefsPage } from "../app/lib/ref-pages.server.js";
import Branches, {
  action as branchesAction,
  loader as branchesLoader,
  meta,
} from "../app/routes/repo.branches.js";
import Tags, { action as tagsAction, loader as tagsLoader } from "../app/routes/repo.tags.js";
import { fakeApi, formPost, json, ORIGIN } from "./helpers/context.js";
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
const KEY = "0d8f2a6e-3b1c-4c5d-9e7f-1a2b3c4d5e6f";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

async function load(
  which: "branches" | "tags",
  answer: (url: URL) => Response,
  query = "",
  headers: Record<string, string> = {},
): Promise<{ data: unknown; asked: string[] }> {
  const { context, calls } = fakeApi((request) => answer(new URL(request.url)));
  const loader = which === "branches" ? branchesLoader : tagsLoader;
  const data = await loader({
    request: new Request(`${ORIGIN}/ada/demo/${which}${query}`, { headers }),
    context,
    params: { owner: "ada", repo: "demo" },
  } as never).catch((thrown: unknown) => thrown);
  return { data, asked: calls.map((c) => new URL(c.url).pathname + new URL(c.url).search) };
}

const page = (
  refs: RefsPage["refs"],
  pages: RefsPage["pages"] = NONE,
  deleter: string | null = null,
): RefsPage => ({
  repo: { owner: "ada", name: "demo", visibility: "private", default_branch: "main" },
  refs,
  pages,
  deleter,
  outcome: null,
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
      deleter: null,
      outcome: null,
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

const SESSION = { Cookie: "__Host-fyrden_session=s" };
const signedIn = (repo: object) => (url: URL) =>
  url.pathname === "/auth/session"
    ? json({ user: { id: "usr_1", handle: "ada" } })
    : url.pathname.endsWith("/branches")
      ? json({ branches: [], next_cursor: null })
      : json(repo);

describe("deleting a branch or tag", () => {
  it("is offered to a signed-in viewer who can push, and to no one else", async () => {
    const can = await load("branches", signedIn(REPO), "", SESSION);
    expect(can.data).toMatchObject({ deleter: "usr_1" });
    const reader = { ...REPO, permissions: { admin: false, push: false, pull: true } };
    expect((await load("branches", signedIn(reader), "", SESSION)).data).toMatchObject({
      deleter: null,
    });
    expect((await load("branches", signedIn(REPO))).data).toMatchObject({ deleter: null });
  });

  it("offers each branch but the default its own confirmed delete form, and each tag one", () => {
    const refs = [
      { name: "main", sha: SHA, protected: true },
      { name: "feature/x#1", sha: OTHER, protected: false },
    ];
    const html = renderPage(Branches, "/ada/demo/branches", page(refs, NONE, "usr_1"));
    const forms = [...inMain(html).matchAll(/<form\b[\s\S]*?<\/form>/g)].map((m) => m[0]);
    expect(forms).toHaveLength(1);
    expect(forms[0]).toContain('method="post"');
    expect(forms[0]).toContain('name="name" value="feature/x#1"');
    expect(forms[0]).toContain('name="viewer" value="usr_1"');
    expect(forms[0]).toContain("Delete branch");
    expect(inMain(html)).toMatch(
      /<details[^>]*><summary[^>]*>Delete<span class="visually-hidden"> branch feature\/x#1<\/span><\/summary>/,
    );
    expect(inMain(html)).not.toContain('Delete<span class="visually-hidden"> branch main<');
    const tags = renderPage(
      Tags,
      "/ada/demo/tags",
      page([{ name: "v1", sha: SHA, protected: false }], NONE, "usr_1"),
    );
    expect(inMain(tags)).toContain('name="name" value="v1"');
    expect(inMain(tags)).toContain("Delete tag");
    const reader = renderPage(Branches, "/ada/demo/branches", page(refs));
    expect(inMain(reader)).not.toContain("<form");
  });

  const post = async (
    which: "branches" | "tags",
    fields: Record<string, string>,
    answer: (request: Request) => Response,
  ) => {
    const { context, calls } = fakeApi((request) =>
      new URL(request.url).pathname === "/auth/session"
        ? json({ user: { id: "usr_1", handle: "ada" } })
        : answer(request),
    );
    const act = which === "branches" ? branchesAction : tagsAction;
    const outcome = await act({
      request: formPost(`/ada/demo/${which}`, fields),
      context,
      params: { owner: "ada", repo: "demo" },
    } as never).catch((thrown: unknown) => thrown);
    const sent = calls
      .filter((c) => new URL(c.url).pathname !== "/auth/session")
      .map((c) => `${c.method} ${new URL(c.url).pathname}`);
    return { outcome, sent };
  };

  it("deletes the ref the route names, its name kept whole", async () => {
    const branch = await post(
      "branches",
      { viewer: "usr_1", name: "feature/x#1" },
      () => new Response(null, { status: 204 }),
    );
    expect(branch.sent).toEqual(["DELETE /api/repos/ada/demo/git/refs/heads/feature%2Fx%231"]);
    expect((branch.outcome as Response).headers.get("Location")).toBe(
      "/ada/demo/branches?deleted=feature%2Fx%231",
    );
    const tag = await post(
      "tags",
      { viewer: "usr_1", name: "v1%2" },
      () => new Response(null, { status: 204 }),
    );
    expect(tag.sent).toEqual(["DELETE /api/repos/ada/demo/git/refs/tags/v1%252"]);
    const dotted = await post("branches", { viewer: "usr_1", name: "x/../main" }, () =>
      json({ status: 422, code: "invalid_ref", detail: "not a valid ref name" }, 422),
    );
    expect(dotted.sent).toEqual(["DELETE /api/repos/ada/demo/git/refs/heads/x%2F..%2Fmain"]);
    const doubled = await post("branches", { viewer: "usr_1", name: "a//b" }, () =>
      json({ status: 422, code: "invalid_ref", detail: "not a valid ref name" }, 422),
    );
    expect(doubled.sent).toEqual(["DELETE /api/repos/ada/demo/git/refs/heads/a%2F%2Fb"]);
  });

  it("says why the API refused it, a rule's refusal at the commit too", async () => {
    const refused = await post("branches", { viewer: "usr_1", name: "topic" }, () =>
      json(
        { status: 422, code: "write_refused", detail: "required status check ci is expected" },
        422,
      ),
    );
    expect(refused.outcome).toEqual({
      name: "topic",
      error: "required status check ci is expected",
    });
    const ruleset = await post("branches", { viewer: "usr_1", name: "topic" }, () =>
      json({ status: 409, code: "ruleset_violation", detail: "Deletion is restricted." }, 409),
    );
    expect(ruleset.outcome).toEqual({ name: "topic", error: "Deletion is restricted." });
  });

  it("sends nothing for another viewer or without a name", async () => {
    const other = await post("branches", { viewer: "usr_2", name: "topic" }, () => json({}));
    expect(other.sent).toEqual([]);
    expect(other.outcome).toMatchObject({ error: expect.stringContaining("someone else") });
    const unnamed = await post("branches", { viewer: "usr_1", name: "" }, () => json({}));
    expect(unnamed.sent).toEqual([]);
    expect(unnamed.outcome).toMatchObject({ error: expect.any(String) });
  });

  it("gives each delete form a key of its own, made with the page", async () => {
    const listing = (url: URL) =>
      url.pathname.endsWith("/branches")
        ? json({
            branches: [
              { name: "one", commit: { sha: SHA }, protected: false },
              { name: "two", commit: { sha: OTHER }, protected: false },
            ],
            next_cursor: null,
          })
        : signedIn(REPO)(url);
    const loaded = (await load("branches", listing, "", SESSION)).data as RefsPage;
    const keys = loaded.refs.map((ref) => ref.deleteKey);
    expect(keys).toEqual([expect.stringMatching(UUID), expect.stringMatching(UUID)]);
    expect(new Set(keys).size).toBe(2);
    const again = (await load("branches", listing, "", SESSION)).data as RefsPage;
    expect(again.refs.map((ref) => ref.deleteKey)).not.toContain(keys[0]);
    const html = renderPage(Branches, "/ada/demo/branches", loaded);
    expect(inMain(html)).toContain(`name="op_key" value="${keys[0]}"`);
    expect(inMain(html)).toContain(`name="op_key" value="${keys[1]}"`);
  });

  /** An API that deletes `heads/<name>` from `branches` once per Idempotency-Key, as fyrden-api does. */
  const keyedApi = (branches: Set<string>) => {
    const answered = new Map<string, number>();
    const keys: (string | null)[] = [];
    const { context } = fakeApi((request) => {
      if (new URL(request.url).pathname === "/auth/session")
        return json({ user: { id: "usr_1", handle: "ada" } });
      const key = request.headers.get("Idempotency-Key");
      keys.push(key);
      const first = key === null ? undefined : answered.get(key);
      if (first !== undefined) return new Response(null, { status: first });
      const name = decodeURIComponent(new URL(request.url).pathname.split("/heads/")[1] ?? "");
      const status = branches.delete(name) ? 204 : 404;
      if (key !== null) answered.set(key, status);
      return status === 204
        ? new Response(null, { status })
        : json({ status, code: "ref_not_found", detail: "No such ref." }, status);
    });
    return { context, keys };
  };

  const sendDelete = (context: RouterContextProvider, fields: Record<string, string>, query = "") =>
    branchesAction({
      request: formPost(`/ada/demo/branches${query}`, fields),
      context,
      params: { owner: "ada", repo: "demo" },
    } as never).catch((thrown: unknown) => thrown);

  it("sends its form's key, so the same form sent again never deletes the branch pushed back since", async () => {
    const branches = new Set(["topic"]);
    const { context, keys } = keyedApi(branches);
    const fields = { viewer: "usr_1", name: "topic", op_key: KEY };
    const first = await sendDelete(context, fields, "?cursor=C2");
    expect(first).toBeInstanceOf(Response);
    expect((first as Response).status).toBe(302);
    expect((first as Response).headers.get("Location")).toBe(
      "/ada/demo/branches?cursor=C2&deleted=topic",
    );
    branches.add("topic");
    const again = await sendDelete(context, fields, "?cursor=C2");
    expect((again as Response).headers.get("Location")).toBe(
      "/ada/demo/branches?cursor=C2&deleted=topic",
    );
    expect(keys).toEqual([KEY, KEY]);
    expect(branches.has("topic")).toBe(true);
  });

  it("says a deletion sent twice at once is still going, not that it failed", async () => {
    const { context } = fakeApi((request) =>
      new URL(request.url).pathname === "/auth/session"
        ? json({ user: { id: "usr_1", handle: "ada" } })
        : json({ status: 409, code: "idempotency_key_in_use", detail: "Still running." }, 409),
    );
    const outcome = await sendDelete(context, { viewer: "usr_1", name: "topic", op_key: KEY });
    expect(outcome).toEqual({ deleting: "topic" });
    const refs = [{ name: "topic", sha: SHA, protected: false }];
    const html = renderPage(Branches, "/ada/demo/branches", page(refs, NONE, "usr_1"), outcome);
    expect(inMain(html)).toContain(
      "Branch topic is being deleted: reload to see whether it is gone.",
    );
    expect(inMain(html)).not.toContain('role="alert"');
  });

  it("says what it deleted after the redirect, and links to other pages without saying it again", async () => {
    const listing = (url: URL) =>
      url.pathname.endsWith("/branches")
        ? json({ branches: [], next_cursor: "C3" })
        : signedIn(REPO)(url);
    const loaded = (await load("branches", listing, "?cursor=C2&deleted=gone", SESSION))
      .data as RefsPage;
    expect(loaded.outcome).toEqual({ deleted: "gone" });
    expect(loaded.pages).toEqual({
      next: "/ada/demo/branches?cursor=C3",
      first: "/ada/demo/branches",
    });
    const html = renderPage(Branches, "/ada/demo/branches?cursor=C2&deleted=gone", loaded);
    expect(html).toContain("Branch gone deleted.");
    expect(((await load("branches", listing, "", SESSION)).data as RefsPage).outcome).toBeNull();
  });

  it("says nothing was deleted for a link naming a ref the page still lists, or to a viewer who cannot delete", async () => {
    const listing = (url: URL) =>
      url.pathname.endsWith("/branches")
        ? json({ branches: [{ name: "main", commit: { sha: SHA }, protected: false }] })
        : signedIn(REPO)(url);
    const still = (await load("branches", listing, "?deleted=main", SESSION)).data as RefsPage;
    expect(still.outcome).toBeNull();
    const signedOut = (await load("branches", listing, "?deleted=gone")).data as RefsPage;
    expect(signedOut.outcome).toBeNull();
  });

  it("shows what came of it", () => {
    const refs = [{ name: "topic", sha: SHA, protected: false }];
    const done = renderPage(Branches, "/ada/demo/branches", page(refs, NONE, "usr_1"), {
      deleted: "gone",
    });
    expect(done).toContain("Branch gone deleted.");
    const refused = renderPage(Tags, "/ada/demo/tags", page(refs, NONE, "usr_1"), {
      name: "v1",
      error: "Deletion is restricted.",
    });
    expect(refused).toContain("Tag v1 was not deleted: Deletion is restricted.");
    expect(refused).toContain('role="alert"');
  });
});
