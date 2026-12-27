// Browsing a repository: the ref and path a page names reach the API as
// written (a literal `%2F` in a name stays a part of it), a README's link to
// a directory opens its listing, and the history says when it cannot be
// read rather than showing none.

import { describe, expect, it } from "vitest";
import Blob, { loader as blob } from "../app/routes/repo.blob.js";
import Commits, { loader as commits } from "../app/routes/repo.commits.js";
import Edit, { action as edit, loader as editor } from "../app/routes/repo.edit.js";
import RepoHome, { action as repoAction, loader as repoHome } from "../app/routes/repo.js";
import { loader as raw } from "../app/routes/repo.raw.js";
import Tree, { loader as tree } from "../app/routes/repo.tree.js";
import { fakeApi, formPost, json, ORIGIN } from "./helpers/context.js";
import { renderPage, SIGNED_IN } from "./helpers/render.js";

// biome-ignore lint/suspicious/noExplicitAny: each loader's own argument type
type Loader = (args: any) => Promise<unknown> | unknown;

/** Runs `route` on `path` as React Router would: its params decoded (twice, as it does). */
async function run(
  route: Loader,
  path: string,
  answer: (r: Request) => Response | Promise<Response>,
  init?: Request,
) {
  const { context, calls } = fakeApi(answer);
  const request = init ?? new Request(`${ORIGIN}${path}`);
  const [, owner, repo, , ref, ...rest] = path.split("?")[0]?.split("/") ?? [];
  const twice = (s: string) => decodeURIComponent(decodeURIComponent(s));
  const params = {
    owner,
    repo,
    ...(ref !== undefined && { ref: twice(ref) }),
    "*": twice(rest.join("/")),
  };
  const outcome = await Promise.resolve(route({ request, context, params })).then(
    (value) => ({ value }),
    (thrown: unknown) => ({ thrown }),
  );
  return { ...outcome, calls };
}

const file = (path: string) =>
  json({ type: "file", path, sha: "a".repeat(40), size: 2, encoding: "base64", content: "aGk=" });

const apiPath = (call: Request | undefined) => {
  const url = new URL(call?.url ?? "");
  return `${url.pathname}${url.search}`;
};

describe("the header's read of the repository", () => {
  const dir = () => json({ type: "dir", entries: [], next_cursor: null });
  it.each([
    [
      "a file",
      blob,
      "/ada/demo/blob/main/a",
      () => file("a"),
      [
        "/api/repos/ada/demo/contents/a",
        "/api/repos/ada/demo",
        "/api/repos/ada/demo/branches",
        "/api/repos/ada/demo/tags",
      ],
    ],
    [
      "a folder",
      tree,
      "/ada/demo/tree/main/docs",
      dir,
      [
        "/api/repos/ada/demo/contents/docs",
        "/api/repos/ada/demo",
        "/api/repos/ada/demo/branches",
        "/api/repos/ada/demo/tags",
      ],
    ],
    [
      "a file being edited",
      editor,
      "/ada/demo/edit/main/a",
      () => file("a"),
      ["/api/repos/ada/demo/contents/a", "/api/repos/ada/demo"],
    ],
  ])("loads %s alongside its header in one wave", async (_, route, path, contents, expected) => {
    let answerContents!: () => void;
    const answered = new Promise<void>((resolve) => {
      answerContents = resolve;
    });
    const order: string[] = [];
    const expectedAll = new Set(expected);
    let allAsked!: () => void;
    const ready = new Promise<void>((resolve) => {
      allAsked = resolve;
    });
    const loading = run(route, path, async (r) => {
      const at = new URL(r.url).pathname;
      order.push(at);
      if (expected.every((want) => order.includes(want))) allAsked();
      if (!at.startsWith("/api/repos/ada/demo/contents")) return json({ code: "not_found" }, 404);
      await answered;
      return contents();
    });
    await ready;
    expect(new Set(order)).toEqual(expectedAll);
    answerContents();
    expect(await loading).not.toHaveProperty("thrown");
  });

  it("loads a CODEOWNERS file's errors alongside its contents and header in one wave", async () => {
    let answerErrors!: () => void;
    const answered = new Promise<void>((resolve) => {
      answerErrors = resolve;
    });
    const order: string[] = [];
    const expected = [
      "/api/repos/ada/demo/contents/CODEOWNERS",
      "/api/repos/ada/demo",
      "/api/repos/ada/demo/branches",
      "/api/repos/ada/demo/tags",
      "/api/repos/ada/demo/codeowners/errors",
    ];
    let allAsked!: () => void;
    const ready = new Promise<void>((resolve) => {
      allAsked = resolve;
    });
    const loading = run(blob, "/ada/demo/blob/main/CODEOWNERS", async (r) => {
      const at = new URL(r.url).pathname;
      order.push(at);
      if (expected.every((want) => order.includes(want))) allAsked();
      if (at.startsWith("/api/repos/ada/demo/contents")) return file("CODEOWNERS");
      if (at === "/api/repos/ada/demo/codeowners/errors") {
        await answered;
        return json({ file: null, errors: [] });
      }
      return json({ code: "not_found" }, 404);
    });
    await ready;
    expect(new Set(order)).toEqual(new Set(expected));
    answerErrors();
    expect(await loading).not.toHaveProperty("thrown");
  });

  it("skips header, refs and CODEOWNERS calls when redirecting with ?goto=", async () => {
    const result = await run(blob, "/ada/demo/blob/main/CODEOWNERS?goto=1", () =>
      file("CODEOWNERS"),
    );
    expect(result.calls.map((c) => new URL(c.url).pathname)).toEqual([
      "/api/repos/ada/demo/contents/CODEOWNERS",
    ]);
    expect((result as { thrown: Response }).thrown.status).toBe(302);
  });
});

describe("a file page's 404", () => {
  it.each([
    [
      "the repository",
      "repo_not_found",
      { owner: "ada", name: "demo", visibility: null, defaultBranch: null },
      null,
    ],
    [
      "only the file",
      "path_not_found",
      { owner: "ada", name: "demo", visibility: "public", defaultBranch: "main" },
      { branches: ["main"], tags: [], moreBranches: false, moreTags: false },
    ],
  ])(
    "returns fallback heading and null refs when %s is missing",
    async (_, code, heading, refs) => {
      const { value, calls } = (await run(
        blob,
        "/ada/demo/blob/main/a",
        (r) => {
          const at = new URL(r.url).pathname;
          if (at === "/api/repos/ada/demo/contents/a") return json({ code }, 404);
          if (at === "/api/repos/ada/demo")
            return json({
              owner: "ada",
              name: "demo",
              visibility: "public",
              default_branch: "main",
            });
          if (at === "/api/repos/ada/demo/branches")
            return json({
              branches: [{ name: "main", commit: { sha: "a".repeat(40) }, protected: false }],
              next_cursor: null,
            });
          if (at === "/api/repos/ada/demo/tags") return json({ tags: [], next_cursor: null });
          return json({ code }, 404);
        },
        new Request(`${ORIGIN}/ada/demo/blob/main/a`, {
          headers: { Cookie: "__Host-fyrden_session=s" },
        }),
      )) as { value: unknown; calls: Request[] };
      expect(new Set(calls.map((c) => new URL(c.url).pathname))).toEqual(
        new Set([
          "/api/repos/ada/demo/contents/a",
          "/api/repos/ada/demo",
          "/api/repos/ada/demo/branches",
          "/api/repos/ada/demo/tags",
        ]),
      );
      expect(value).toMatchObject({
        init: { status: 404 },
        data: { kind: "missing", heading, refs },
      });
    },
  );
});

describe("a repository renamed since its URL", () => {
  const dir = () => json({ type: "dir", entries: [], next_cursor: null });
  const missing = () => json({ code: "path_not_found" }, 404);
  const loaded = (value: unknown) =>
    value && typeof value === "object" && "data" in value && "init" in value
      ? (value as { data: unknown }).data
      : value;
  const linksIn = (html: string) =>
    [...html.matchAll(/<a [^>]*href="([^"]*)"[^>]*>([^<]*)/g)].map(([, href, text]) => ({
      href,
      text,
    }));

  it.each([
    ["a file", blob, Blob, "/ada/before/blob/main/src/a", () => file("src/a")],
    ["a missing file", blob, Blob, "/ada/before/blob/main/src/a", missing],
    ["a folder", tree, Tree, "/ada/before/tree/main/src/a", dir],
    ["a file being edited", editor, Edit, "/ada/before/edit/main/src/a", () => file("src/a")],
  ])(
    "names %s's repository and path by its current name",
    async (_, route, Page, path, contents) => {
      const { value } = (await run(route, path, (r) =>
        new URL(r.url).pathname === "/api/repos/ada/before"
          ? json({ owner: "ada", name: "after", visibility: "public" })
          : contents(),
      )) as { value: unknown };
      const html = renderPage(Page, path, loaded(value));
      const heading = /<h1>[\s\S]*?<\/h1>/.exec(html)?.[0] ?? "";
      const trail = /<nav aria-label="Path"[\s\S]*?<\/nav>/.exec(html)?.[0] ?? "";
      expect(linksIn(heading).at(-1)).toEqual({ href: "/ada/after", text: "after" });
      expect(linksIn(trail)).toEqual([
        { href: "/ada/after", text: "after" },
        { href: "/ada/after/tree/main", text: "" },
        { href: "/ada/after/tree/main/src", text: "src" },
      ]);
    },
  );
});

describe("browsing a repository", () => {
  it("reads a file or branch whose name holds a literal %2F as that name", async () => {
    const shown = await run(blob, "/ada/demo/blob/main/x%252Fy", () => file("x%2Fy"));
    expect(apiPath(shown.calls[0])).toBe("/api/repos/ada/demo/contents/x%252Fy?ref=main");
    const branch = await run(blob, "/ada/demo/blob/topic%252Fnext/a", () => file("a"));
    expect(apiPath(branch.calls[0])).toBe("/api/repos/ada/demo/contents/a?ref=topic%252Fnext");
    const listed = await run(tree, "/ada/demo/tree/main/x%252Fy", () =>
      json({ type: "dir", entries: [], next_cursor: null }),
    );
    expect(apiPath(listed.calls[0])).toContain("/contents/x%252Fy?ref=main");
    const bytes = await run(raw, "/ada/demo/raw/main/x%252Fy", () => new Response("hi"));
    expect(apiPath(bytes.calls[0])).toBe("/api/repos/ada/demo/raw/x%252Fy?ref=main");
    const editing = await run(editor, "/ada/demo/edit/main/x%252Fy", () => file("x%2Fy"));
    expect(apiPath(editing.calls[0])).toBe("/api/repos/ada/demo/contents/x%252Fy?ref=main");
  });

  it("reads the ref and path of a navigation's data request as of its page", async () => {
    for (const [url, path] of [
      ["/ada/demo/blob/main/x%252Fy.data", "x%252Fy"],
      ["/ada/demo/blob/main/notes.data.data", "notes.data"],
      ["/ada/demo/tree/main/docs/_.data", "docs"],
    ] as const) {
      const route = url.includes("/tree/") ? tree : blob;
      const shown = await run(route, url, (r) =>
        new URL(r.url).pathname.includes("/docs")
          ? json({ type: "dir", entries: [], next_cursor: null })
          : file(path),
      );
      expect(apiPath(shown.calls[0]), url).toContain(`/contents/${path}?ref=main`);
    }
  });

  it("writes the file a literal %2F names, and shows it after", async () => {
    const path = "/ada/demo/edit/main/x%252Fy";
    const saved = await run(
      edit,
      path,
      (r) =>
        new URL(r.url).pathname === "/auth/session"
          ? json({ user: { id: "usr_1", handle: "ada" } })
          : json({}, 200),
      formPost(path, { content: "hi", sha: "a".repeat(40) }),
    );
    const put = saved.calls.find((c) => c.method === "PUT");
    expect(new URL(put?.url ?? "").pathname).toBe("/api/repos/ada/demo/contents/x%252Fy");
    expect((saved as { value: Response }).value.headers.get("Location")).toBe(
      "/ada/demo/blob/main/x%252Fy",
    );
  });

  it("opens a directory a link names without a trailing slash as its listing", async () => {
    const dir = await run(blob, "/ada/demo/blob/topic%2Fnext/docs", () =>
      json({ type: "dir", entries: [], next_cursor: null }),
    );
    const response = (dir as { thrown: Response }).thrown;
    expect(response.status).toBe(302);
    expect(response.headers.get("Location")).toBe("/ada/demo/tree/topic%2Fnext/docs");
  });

  describe("a file's history", () => {
    const REPO = { name: "demo", owner: "ada", default_branch: "main" };
    const commit = (
      sha: string,
      { message = `Commit ${sha}\n\nMore.`, date = "2026-11-06T00:00:00Z" } = {},
    ) => ({
      sha,
      commit: {
        message,
        author: { name: "Ada", email: "ada@example.test", date },
        committer: { name: "Ada", email: "ada@example.test", date },
        verification: {
          verified: false,
          reason: "unsigned",
          signature: null,
          payload: "author Ada <ada@example.test>",
          verified_at: null,
        },
      },
      parents: [],
    });
    const history =
      (commits: unknown, status = 200) =>
      (r: Request) =>
        new URL(r.url).pathname.endsWith("/commits") ? json(commits, status) : json(REPO);
    const commitsCall = (calls: Request[]) =>
      apiPath(calls.find((c) => new URL(c.url).pathname.endsWith("/commits")));
    const state = (outcome: unknown) => (outcome as { value: { history: unknown } }).value.history;

    it("gives the page each commit's names and dates, never its git identities' emails", async () => {
      const page = await run(
        commits,
        "/ada/demo/commits",
        history({ commits: [commit("a".repeat(40))], next_cursor: null }),
      );
      expect(JSON.stringify((page as { value: unknown }).value)).not.toContain("@example.test");
    });

    it("asks for the revision and path a page names, each as written", async () => {
      const { calls } = await run(
        commits,
        "/ada/demo/commits/topic%2Fnext/docs/a%252Fb.md?cursor=abc",
        history({ commits: [commit("a".repeat(40))], next_cursor: "n" }),
      );
      expect(commitsCall(calls)).toBe(
        "/api/repos/ada/demo/commits?per_page=50&sha=topic%2Fnext&path=docs%2Fa%252Fb.md&cursor=abc",
      );
    });

    it("leaves the path out of a revision's whole history", async () => {
      for (const page of ["/ada/demo/commits/main", "/ada/demo/commits/main/"]) {
        const { calls } = await run(commits, page, history({ commits: [], next_cursor: null }));
        expect(commitsCall(calls)).toBe("/api/repos/ada/demo/commits?per_page=50&sha=main");
      }
    });

    it("keeps today's page for the default branch", async () => {
      const { calls } = await run(
        commits,
        "/ada/demo/commits",
        history({ commits: [], next_cursor: null }),
      );
      expect(commitsCall(calls)).toBe("/api/repos/ada/demo/commits?per_page=50");
    });

    it("costs the repository and one page of history, however many rows", async () => {
      const rows = Array.from({ length: 50 }, (_, i) => commit(String(i).padStart(40, "0")));
      const { calls } = await run(
        commits,
        "/ada/demo/commits/main/a.md",
        history({ commits: rows, next_cursor: "n" }),
      );
      expect(calls).toHaveLength(2);
    });

    it("lists each commit as a row: its subject leading to the commit, who, when, its signature, its files and short SHA", async () => {
      const sha = "a".repeat(40);
      const url = "/ada/demo/commits/main/a.md";
      const { value } = (await run(
        commits,
        url,
        history({ commits: [commit(sha)], next_cursor: "n" }),
      )) as { value: unknown };
      const html = renderPage(Commits, url, value).replaceAll("<!-- -->", "");
      const rows = /<ul role="list" class="ruled-list" aria-label="Commits">([\s\S]*?)<\/ul>/.exec(
        html,
      )?.[1];
      expect(rows).toBeDefined();
      expect(rows).toContain(
        `<a class="ruled-row-title" aria-label="Commit ${sha}, commit aaaaaaa" href="/ada/demo/commit/${sha}" data-discover="true">Commit ${sha}</a>`,
      );
      expect(rows).toContain(
        `<a aria-label="Commit ${sha}, files at aaaaaaa" href="/ada/demo/tree/${sha}" data-discover="true">Files</a>`,
      );
      expect(rows).toContain(">Ada<");
      expect(rows).toContain('<time dateTime="2026-11-06T00:00:00Z">2026-11-06 00:00 UTC</time>');
      expect(rows).toContain('<span class="status-badge" data-tone="inactive">Unsigned</span>');
      expect(rows).toContain(
        `href="/ada/demo/blob/${sha}/a.md" data-discover="true">View file</a>`,
      );
      expect(rows).toContain('<code class="commit-sha">aaaaaaa</code>');
      expect(html).toMatch(
        /<nav class="pager" aria-label="Commit pages"><a class="button" href="[^"]*cursor=n"[^>]*>Older commits<\/a>/,
      );
    });

    const rowsOf = async (rows: unknown[]) => {
      const url = "/ada/demo/commits/main";
      const { value } = (await run(
        commits,
        url,
        history({ commits: rows, next_cursor: null }),
      )) as { value: unknown };
      return renderPage(Commits, url, value).replaceAll("<!-- -->", "");
    };
    const linksOf = (html: string, pattern: RegExp) =>
      [...html.matchAll(pattern)].map(([, attributes, shown]) => ({
        href: /href="([^"]*)"/.exec(attributes ?? "")?.[1],
        name: /aria-label="([^"]*)"/.exec(attributes ?? "")?.[1] ?? shown,
        shown,
      }));
    const titles = (html: string) =>
      linksOf(html, /<a ([^>]*class="ruled-row-title"[^>]*)>([\s\S]*?)<\/a>/g);
    const fileLinks = (html: string) =>
      linksOf(html, /<a ([^>]*href="\/ada\/demo\/tree\/[^>]*)>([\s\S]*?)<\/a>/g);

    it.each([
      ["an empty message", ""],
      ["a message starting with a newline", "\nBody only."],
      ["a first line of spaces", "   \nBody only."],
    ])("names a commit with %s and its files by its short SHA, shown", async (_, message) => {
      const sha = "a".repeat(40);
      const html = await rowsOf([commit(sha, { message })]);
      expect(titles(html)).toEqual([
        { href: `/ada/demo/commit/${sha}`, name: "Commit aaaaaaa", shown: "Commit aaaaaaa" },
      ]);
      expect(fileLinks(html)).toEqual([
        { href: `/ada/demo/tree/${sha}`, name: "Files at aaaaaaa", shown: "Files" },
      ]);
    });

    it("tells commits with one subject apart by their short SHAs, and keeps a long subject whole", async () => {
      const long = `Refactor ${"everything ".repeat(60)}at once`;
      const html = await rowsOf([
        commit("a".repeat(40), { message: "Fix\n\nOne." }),
        commit("b".repeat(40), { message: "Fix\n\nTwo." }),
        commit("c".repeat(40), { message: long }),
      ]);
      const shown = titles(html);
      expect(fileLinks(html).map((t) => t.name)).toEqual([
        "Fix, files at aaaaaaa",
        "Fix, files at bbbbbbb",
        `${long}, files at ccccccc`,
      ]);
      expect(shown.map((t) => t.name)).toEqual([
        "Fix, commit aaaaaaa",
        "Fix, commit bbbbbbb",
        `${long}, commit ccccccc`,
      ]);
      expect(shown.map((t) => t.shown)).toEqual(["Fix", "Fix", long]);
    });

    it("names a commit by its subject without a CRLF message's carriage return or outer spaces", async () => {
      const shown = titles(
        await rowsOf([commit("a".repeat(40), { message: "  Fix\r\n\r\nBody.\r\n" })]),
      );
      expect(shown).toEqual([
        { href: `/ada/demo/commit/${"a".repeat(40)}`, name: "Fix, commit aaaaaaa", shown: "Fix" },
      ]);
    });

    it("shows a date past the year 9999 to the minute", async () => {
      const html = await rowsOf([commit("a".repeat(40), { date: "+010000-01-01T00:00:00Z" })]);
      expect(html).toContain(
        '<time dateTime="+010000-01-01T00:00:00Z">+010000-01-01 00:00 UTC</time>',
      );
    });

    it("links pages within the revision and path", async () => {
      const outcome = await run(
        commits,
        "/ada/demo/commits/topic%2Fnext/docs/a%252Fb.md",
        history({ commits: [commit("a".repeat(40))], next_cursor: "n" }),
      );
      expect((outcome as { value: { firstPage: string } }).value.firstPage).toBe(
        "/ada/demo/commits/topic%2Fnext/docs/a%252Fb.md",
      );
    });

    it.each([
      ["rows", { commits: [commit("a".repeat(40))], next_cursor: "n" }, 200, "", "commits"],
      ["an empty stretch", { commits: [], next_cursor: "n" }, 200, "?cursor=c", "stretch-empty"],
      ["an empty first stretch", { commits: [], next_cursor: "n" }, 200, "", "stretch-empty"],
      ["a path nothing changed", { commits: [], next_cursor: null }, 200, "", "none-here"],
      ["the walk's end", { commits: [], next_cursor: null }, 200, "?cursor=c", "no-older"],
      ["a wide history", { code: "history_too_wide", detail: "x" }, 422, "?cursor=c", "too-wide"],
      ["an old cursor", { code: "invalid_cursor", detail: "x" }, 422, "?cursor=c", "stale-cursor"],
    ])("reads %s", async (_name, answer, status, query, expected) => {
      const outcome = await run(
        commits,
        `/ada/demo/commits/main/a.md${query}`,
        history(answer, status),
      );
      expect(state(outcome)).toBe(expected);
    });

    it("says a revision has no commits, without a path to blame", async () => {
      const outcome = await run(
        commits,
        "/ada/demo/commits/main",
        history({ commits: [], next_cursor: null }),
      );
      expect(state(outcome)).toBe("none-at-revision");
    });

    it("says an empty repository has no commits yet", async () => {
      const outcome = await run(
        commits,
        "/ada/demo/commits/main/a.md",
        history({ code: "repo_empty", detail: "x" }, 409),
      );
      expect(state(outcome)).toBe("repo-empty");
    });

    it("still fails as itself for anything else", async () => {
      const outcome = await run(
        commits,
        "/ada/demo/commits/main/a.md",
        history({ code: "invalid_path", detail: "x" }, 422),
      );
      expect((outcome as { thrown: { init: { status: number } } }).thrown.init.status).toBe(422);
    });
  });

  describe("a file that isn't there", () => {
    it("answers 404, naming where its history is, for a ref needing encoding", async () => {
      const outcome = await run(blob, "/ada/demo/blob/topic%2Fnext/gone/a%252Fb.md", () =>
        json({ code: "not_found", detail: "Not found" }, 404),
      );
      const { data: page, init } = (
        outcome as { value: { data: unknown; init: { status: number } } }
      ).value;
      expect(init.status).toBe(404);
      expect(page).toMatchObject({
        kind: "missing",
        ref: "topic/next",
        path: "gone/a%2Fb.md",
      });
    });
  });

  it("shows an empty history for an empty repository, and any other failure as one", async () => {
    const repo = { name: "demo", owner: { login: "ada" }, default_branch: "main" };
    const answer = (status: number, body: unknown) => (r: Request) =>
      new URL(r.url).pathname.endsWith("/commits") ? json(body, status) : json(repo);
    const empty = await run(
      commits,
      "/ada/demo/commits",
      answer(409, { code: "repo_empty", detail: "The repository is empty." }),
    );
    expect((empty as { value: { commits: unknown[] } }).value.commits).toEqual([]);
    for (const status of [422, 429, 500]) {
      const failed = await run(
        commits,
        "/ada/demo/commits",
        answer(status, { code: "x", detail: "no" }),
      );
      expect((failed as { thrown: { init: { status: number } } }).thrown.init.status).toBe(status);
    }
    const signedOut = await run(commits, "/ada/demo/commits", answer(401, {}));
    expect((signedOut as { thrown: Response }).thrown.status).toBe(302);
  });
});

describe("a repository renamed since its address was written", () => {
  const renamed = (contents: () => Response) => (r: Request) => {
    const at = new URL(r.url).pathname;
    if (at === "/api/repos/ada/demo")
      return json({ owner: "grace", name: "atlas", visibility: "private" });
    if (at.startsWith("/api/repos/ada/demo/contents")) return contents();
    return json({ code: "not_found" }, 404);
  };
  const resolved = (html: string, page: string) =>
    [...html.matchAll(/(?:href|action)="([^"]*)"/g)].map((m) => {
      const url = new URL((m[1] ?? "").replaceAll("&amp;", "&"), new URL(page, ORIGIN));
      return `${url.pathname}${url.search}`;
    });
  const readme = () =>
    json({
      type: "file",
      path: "docs/README.md",
      sha: "a".repeat(40),
      size: 5,
      encoding: "base64",
      content: btoa("# Hi\n"),
    });
  const folder = () =>
    json({
      type: "dir",
      entries: [{ type: "file", name: "a.md", path: "docs/a.md", sha: "b".repeat(40), size: 1 }],
      next_cursor: "N",
    });

  async function rendered(
    // biome-ignore lint/suspicious/noExplicitAny: each route's own props
    Page: Parameters<typeof renderPage>[0] | any,
    route: Loader,
    path: string,
    contents: () => Response,
  ) {
    const outcome = await run(route, path, renamed(contents));
    if (!("value" in outcome)) throw outcome.thrown;
    const { value } = outcome;
    const loaded =
      value && typeof value === "object" && "data" in value
        ? (value as { data: unknown }).data
        : value;
    return resolved(renderPage(Page, path, loaded), path);
  }

  const long = () =>
    json({
      type: "file",
      path: "docs/a.ts",
      sha: "a".repeat(40),
      size: 50_000,
      encoding: "base64",
      content: btoa(Array.from({ length: 4_500 }, (_, i) => `line ${i + 1}`).join("\n")),
    });

  it.each([
    ["a folder", Tree, tree, "/ada/demo/tree/topic%2Fnext/docs", folder],
    ["a file", Blob, blob, "/ada/demo/blob/topic%2Fnext/docs/a.ts", () => file("docs/a.ts")],
    ["a file sent in blocks", Blob, blob, "/ada/demo/blob/topic%2Fnext/docs/a.ts?from=2001", long],
    ["a Markdown file", Blob, blob, "/ada/demo/blob/topic%2Fnext/docs/README.md", readme],
    [
      "a missing file",
      Blob,
      blob,
      "/ada/demo/blob/topic%2Fnext/docs/gone.ts",
      () => json({ code: "not_found" }, 404),
    ],
  ] as const)(
    "links %s's actions, lines and forms by its current name",
    async (_, Page, route, path, contents) => {
      const links = await rendered(Page, route, path, contents);
      expect(links.filter((h) => h.startsWith("/grace/atlas/")).length).toBeGreaterThan(1);
      expect(links.filter((h) => /^\/ada(\/|\?|$)/.test(h))).toEqual([]);
    },
  );

  it("sends a file's line links, its pages and Go to line to its current address", async () => {
    const links = await rendered(
      Blob,
      blob,
      "/ada/demo/blob/topic%2Fnext/docs/a.ts?from=2001",
      long,
    );
    const here = "/grace/atlas/blob/topic%2Fnext/docs/a.ts";
    expect(links).toContain(`${here}?line=2001`);
    expect(links).toContain(`${here}?from=1`);
    expect(links).toContain(`${here}?from=4001`);
    expect(links).toContain(here);
  });

  it("sends a Markdown file's Source and a folder's More files to the current address", async () => {
    expect(
      await rendered(Blob, blob, "/ada/demo/blob/topic%2Fnext/docs/README.md", readme),
    ).toContain("/grace/atlas/blob/topic%2Fnext/docs/README.md?plain=1");
    expect(await rendered(Tree, tree, "/ada/demo/tree/topic%2Fnext/docs", folder)).toContain(
      "/grace/atlas/tree/topic%2Fnext/docs?cursor=N",
    );
    expect(await rendered(Tree, tree, "/ada/demo/tree/topic%2Fnext", folder)).toContain(
      "/grace/atlas/tree/topic%2Fnext?cursor=N",
    );
  });
});

describe("a repository whose default branch has no commits", () => {
  const home = async (push: boolean, branches: () => Response) => {
    const outcome = await run(repoHome, "/ada/demo", (r) => {
      const at = new URL(r.url).pathname;
      if (at === "/api/repos/ada/demo")
        return json({
          owner: "ada",
          name: "demo",
          full_name: "ada/demo",
          default_branch: "main",
          id: "rep_demo",
          description: null,
          visibility: "public",
          fork: false,
          is_template: false,
          stargazers_count: 0,
          permissions: { admin: push, maintain: push, push, triage: push, pull: true },
        });
      if (at === "/api/repos/ada/demo/branches") return branches();
      if (at === "/api/repos/ada/demo/tags") return json({ tags: [], next_cursor: null });
      return json({ code: "repo_empty", detail: "The repository is empty." }, 409);
    });
    if (!("value" in outcome)) throw outcome.thrown;
    const text = textOutsideTags(renderPage(RepoHome, "/ada/demo", outcome.value)).replaceAll(
      "&#x27;",
      "'",
    );
    return { text, calls: outcome.calls.map(apiPath) };
  };
  const none = () => json({ branches: [], next_cursor: null });
  const textOutsideTags = (html: string) => {
    let text = "";
    let inTag = false;
    for (const character of html) {
      if (character === "<") inTag = true;
      else if (character === ">") inTag = false;
      else if (!inTag) text += character;
    }
    return text;
  };

  it("says a repository with no branches has none, which a fresh and a tag-only repository share", async () => {
    const writer = await home(true, none);
    expect(writer.calls).toContain("/api/repos/ada/demo/branches?per_page=100");
    expect(writer.text).toContain("This repository has no branches");
    expect(writer.text).not.toContain("no commits");
    expect(writer.text).toContain(
      "If it has no tags either, you can start it here with Add a file.",
    );
    const reader = await home(false, none);
    expect(reader.text).toContain("This repository has no branches");
    expect(reader.text).not.toContain("no commits");
    expect(reader.text).not.toContain("Add a file.");
  });

  it("names a branch that has commits instead of calling the repository empty", async () => {
    const { text } = await home(false, () =>
      json({
        branches: [{ name: "topic", commit: { sha: "a".repeat(40) }, protected: false }],
        next_cursor: null,
      }),
    );
    expect(text).toContain("The default branch main has no commits");
    expect(text).toContain("Other branches have commits, such as topic");
    expect(text).not.toContain("empty");
    expect(text).not.toContain("no branches");
  });

  it("claims neither when the branches can't be read", async () => {
    const { text } = await home(true, () => json({ code: "rate_limited" }, 429));
    expect(text).toContain("The default branch main has no commits");
    expect(text).toContain("its commits are on other branches or tags");
    expect(text).not.toContain("This repository has no branches");
    expect(text).not.toContain("start it here");
  });
});

describe("the ref switcher", () => {
  const refs =
    (branches: string[], tags: string[], more = false, moreTags = false) =>
    (r: Request) => {
      const at = new URL(r.url).pathname;
      if (at === "/api/repos/ada/demo/branches")
        return json({
          branches: branches.map((name) => ({
            name,
            commit: { sha: "a".repeat(40) },
            protected: false,
          })),
          next_cursor: more ? "N" : null,
        });
      if (at === "/api/repos/ada/demo/tags")
        return json({
          tags: tags.map((name) => ({ name, commit: { sha: "b".repeat(40) } })),
          next_cursor: moreTags ? "N" : null,
        });
      if (at.startsWith("/api/repos/ada/demo/contents")) return file("docs/a.ts");
      return json({ owner: "ada", name: "demo", visibility: "public", default_branch: "main" });
    };
  const hrefs = (html: string) =>
    [...html.matchAll(/<a [^>]*href="([^"]*)"/g)].map((m) => m[1] ?? "");

  it("opens the same file at each branch and tag, a slash or a literal %2F kept in one segment", async () => {
    const path = "/ada/demo/blob/main/docs/a.ts";
    const { value, calls } = (await run(
      blob,
      path,
      refs(["main", "feature/x", "a%2Fb"], ["v1.0"]),
    )) as { value: unknown; calls: Request[] };
    expect(calls.map(apiPath)).toContain("/api/repos/ada/demo/branches?per_page=100");
    expect(calls.map(apiPath)).toContain("/api/repos/ada/demo/tags?per_page=100");
    const html = renderPage(Blob, path, value);
    expect(hrefs(html)).toEqual(
      expect.arrayContaining([
        "/ada/demo/blob/main/docs/a.ts",
        "/ada/demo/blob/feature%2Fx/docs/a.ts",
        "/ada/demo/blob/a%252Fb/docs/a.ts",
        "/ada/demo/blob/refs%2Ftags%2Fv1.0/docs/a.ts",
      ]),
    );
    expect(html).toMatch(/<a aria-current="page" href="\/ada\/demo\/blob\/main\/docs\/a.ts"/);
    expect(html).toContain('<details class="ref-switcher">');
  });

  it("names a tag the page is at as one, and says when only the first branches are listed", async () => {
    const path = "/ada/demo/tree/v1.0/docs";
    const folder = async (more: boolean) => {
      const answer = refs(["main"], ["v1.0"], more);
      const { value } = (await run(tree, path, (r) =>
        new URL(r.url).pathname.startsWith("/api/repos/ada/demo/contents")
          ? json({ type: "dir", entries: [], next_cursor: null })
          : answer(r),
      )) as { value: unknown };
      return renderPage(Tree, path, value);
    };
    expect(await folder(false)).toContain('<span class="ref-switcher-kind">Tag</span>');
    // A branch of that name past the first page would be read first.
    const html = await folder(true);
    expect(html).toContain('<span class="ref-switcher-kind">Ref</span>');
    expect(html).toContain("Only the first 1 branches are listed.");
    expect(hrefs(html)).toContain("/ada/demo/tree/main/docs");
  });

  it("links each tag, and a branch named like a commit id, by its full name, marking only the one shown", async () => {
    const sha = "c".repeat(40);
    const path = "/ada/demo/blob/v1.0/docs/a.ts";
    const { value } = (await run(blob, path, refs(["main", "v1.0", sha], ["v1.0"]))) as {
      value: unknown;
    };
    const html = renderPage(Blob, path, value);
    expect(hrefs(html)).toEqual(
      expect.arrayContaining([
        "/ada/demo/blob/v1.0/docs/a.ts",
        "/ada/demo/blob/refs%2Ftags%2Fv1.0/docs/a.ts",
        `/ada/demo/blob/refs%2Fheads%2F${sha}/docs/a.ts`,
      ]),
    );
    expect(html.match(/aria-current="page" href="\/ada\/demo\/blob\/[^"]*"/g)).toEqual([
      'aria-current="page" href="/ada/demo/blob/v1.0/docs/a.ts"',
    ]);
    const atTag = "/ada/demo/blob/refs%2Ftags%2Fv1.0/docs/a.ts";
    const tagged = (await run(blob, atTag, refs(["main", "v1.0"], ["v1.0"]))) as { value: unknown };
    const tagHtml = renderPage(Blob, atTag, tagged.value);
    expect(tagHtml).toContain('<span class="ref-switcher-kind">Tag</span>');
    expect(tagHtml.match(/aria-current="page" href="\/ada\/demo\/blob\/[^"]*"/g)).toEqual([
      'aria-current="page" href="/ada/demo/blob/refs%2Ftags%2Fv1.0/docs/a.ts"',
    ]);
    const atCommit = `/ada/demo/blob/${sha}/docs/a.ts`;
    const pinned = (await run(blob, atCommit, refs(["main", sha], []))) as { value: unknown };
    const pinnedHtml = renderPage(Blob, atCommit, pinned.value);
    expect(pinnedHtml).toContain('<span class="ref-switcher-kind">Commit</span>');
    expect(pinnedHtml).not.toContain('aria-current="page" href="/ada/demo/blob/');
  });

  it("offers writes only on a branch, by its short name", async () => {
    const sha = "c".repeat(40);
    const edits = (html: string) => hrefs(html).filter((href) => href.includes("/edit/"));
    const at = async (path: string, branches: string[], tags: string[]) => {
      const { value } = (await run(blob, path, refs(branches, tags))) as { value: unknown };
      return edits(renderPage(Blob, path, value, undefined, SIGNED_IN));
    };
    expect(await at("/ada/demo/blob/main/docs/a.ts", ["main"], ["v1.0"])).toEqual([
      "/ada/demo/edit/main/docs/a.ts",
    ]);
    expect(await at("/ada/demo/blob/v1.0/docs/a.ts", ["main"], ["v1.0"])).toEqual([]);
    expect(await at("/ada/demo/blob/refs%2Ftags%2Fv1.0/docs/a.ts", ["main"], ["v1.0"])).toEqual([]);
    expect(await at(`/ada/demo/blob/${sha}/docs/a.ts`, ["main"], [])).toEqual([]);
    expect(await at(`/ada/demo/blob/refs%2Fheads%2F${sha}/docs/a.ts`, [sha], [])).toEqual([
      `/ada/demo/edit/${sha}/docs/a.ts`,
    ]);
    const folder = async (path: string) => {
      const { value } = (await run(tree, path, (r) =>
        new URL(r.url).pathname.startsWith("/api/repos/ada/demo/contents")
          ? json({ type: "dir", entries: [], next_cursor: null })
          : refs(["main"], ["v1.0"])(r),
      )) as { value: unknown };
      return edits(renderPage(Tree, path, value, undefined, SIGNED_IN));
    };
    expect(await folder("/ada/demo/tree/main/docs")).toEqual(["/ada/demo/edit/main/docs?new=1"]);
    expect(await folder("/ada/demo/tree/refs%2Ftags%2Fv1.0/docs")).toEqual([]);
  });

  it("writes to a branch named like a full ref, which the API reads before the ref it names", async () => {
    const edits = (html: string) => hrefs(html).filter((href) => href.includes("/edit/"));
    const page = async (path: string, branches: string[], tags: string[]) => {
      const { value } = (await run(blob, path, refs(branches, tags))) as { value: unknown };
      return renderPage(Blob, path, value, undefined, SIGNED_IN);
    };
    const literal = await page(
      "/ada/demo/blob/refs%2Fheads%2Frelease/docs/a.ts",
      ["main", "release", "refs/heads/release"],
      [],
    );
    expect(literal).toContain('<span class="ref-switcher-kind">Branch</span>');
    expect(literal).toContain("<code>refs/heads/release</code>");
    expect(edits(literal)).toEqual(["/ada/demo/edit/refs%2Fheads%2Frelease/docs/a.ts"]);
    expect(literal.match(/aria-current="page" href="\/ada\/demo\/blob\/[^"]*"/g)).toEqual([
      'aria-current="page" href="/ada/demo/blob/refs%2Fheads%2Frelease/docs/a.ts"',
    ]);
    const shadowed = await page(
      "/ada/demo/blob/refs%2Ftags%2Fx/docs/a.ts",
      ["main", "refs/tags/x"],
      ["x"],
    );
    expect(shadowed).toContain('<span class="ref-switcher-kind">Branch</span>');
    expect(edits(shadowed)).toEqual(["/ada/demo/edit/refs%2Ftags%2Fx/docs/a.ts"]);
    const short = await page(
      "/ada/demo/blob/refs%2Fheads%2Frelease/docs/a.ts",
      ["main", "release"],
      [],
    );
    expect(edits(short)).toEqual(["/ada/demo/edit/release/docs/a.ts"]);

    // The editor reads and writes that same branch: the API reads `refs/heads/<name>` first.
    const LITERAL = "1".repeat(40);
    const SHORT = "2".repeat(40);
    const path = "/ada/demo/edit/refs%2Fheads%2Frelease/docs/a.ts";
    const editing = (await run(editor, path, (r) => {
      const ref = new URL(r.url).searchParams.get("ref");
      return json({
        type: "file",
        path: "docs/a.ts",
        sha: ref === "refs/heads/release" ? LITERAL : SHORT,
        size: 2,
        encoding: "base64",
        content: "aGk=",
      });
    })) as { value: { sha: string }; calls: Request[] };
    expect(apiPath(editing.calls[0])).toBe(
      "/api/repos/ada/demo/contents/docs/a.ts?ref=refs%2Fheads%2Frelease",
    );
    expect(editing.value.sha).toBe(LITERAL);
    const saved = await run(
      edit,
      path,
      (r) =>
        new URL(r.url).pathname === "/auth/session"
          ? json({ user: { id: "usr_1", handle: "ada" } })
          : json({}, 200),
      formPost(path, { content: "hi", sha: LITERAL }),
    );
    const put = saved.calls.find((c) => c.method === "PUT");
    expect(await put?.json()).toMatchObject({ branch: "refs/heads/release", sha: LITERAL });
  });

  it("edits a branch named like a commit id as that branch, not the commit", async () => {
    const name = "c".repeat(40);
    const path = `/ada/demo/edit/${name}/docs/a.ts`;
    const editing = (await run(editor, path, () =>
      json({
        type: "file",
        path: "docs/a.ts",
        sha: "3".repeat(40),
        size: 2,
        encoding: "base64",
        content: "aGk=",
      }),
    )) as { calls: Request[] };
    expect(apiPath(editing.calls[0])).toBe(
      `/api/repos/ada/demo/contents/docs/a.ts?ref=refs%2Fheads%2F${name}`,
    );
    const saved = (await run(
      edit,
      path,
      (r) =>
        new URL(r.url).pathname === "/auth/session"
          ? json({ user: { id: "usr_1", handle: "ada" } })
          : json({}, 200),
      formPost(path, { content: "hi", sha: "3".repeat(40) }),
    )) as { value: Response; calls: Request[] };
    const put = saved.calls.find((c) => c.method === "PUT");
    expect(await put?.json()).toMatchObject({ branch: name });
    expect(saved.value.headers.get("Location")).toBe(
      `/ada/demo/blob/refs%2Fheads%2F${name}/docs/a.ts`,
    );
  });

  const unreadTags = (answer: (r: Request) => Response) => (r: Request) =>
    new URL(r.url).pathname === "/api/repos/ada/demo/tags"
      ? json({ code: "rate_limited" }, 429)
      : answer(r);
  it.each([
    ["a tag past the first page of tags", "v9", refs(["main"], ["v1.0"], false, true), "Tag", null],
    [
      "a full tag name past the first page of tags",
      "refs%2Ftags%2Fv9",
      refs(["main"], ["v1.0"], false, true),
      "Tag",
      null,
    ],
    [
      "a full tag name that may be a branch's past its first page",
      "refs%2Ftags%2Fv1.0",
      refs(["dev"], ["v1.0"], true),
      "Ref",
      null,
    ],
    [
      "a full branch name past the first page of tags",
      "refs%2Fheads%2Fdev",
      refs(["dev"], [], false, true),
      "Ref",
      null,
    ],
    [
      "a tag that may share a branch's name past its first page",
      "v1.0",
      refs(["dev"], ["v1.0"], true),
      "Ref",
      null,
    ],
    ["a ref when the tags can't be read", "topic", unreadTags(refs(["topic"], [])), "Ref", null],
    [
      "the default branch when the tags can't be read",
      "main",
      unreadTags(refs(["main"], [])),
      "Branch",
      "main",
    ],
    [
      "the default branch past the first page of branches",
      "main",
      refs(["dev"], [], true),
      "Branch",
      "main",
    ],
  ])(
    "offers writes only where the ref is known to be a branch: %s",
    async (_, ref, answer, kind, branch) => {
      const path = `/ada/demo/blob/${ref}/docs/a.ts`;
      const { value } = (await run(blob, path, answer)) as { value: unknown };
      const html = renderPage(Blob, path, value, undefined, SIGNED_IN);
      expect(/<span class="ref-switcher-kind">(\w+)<\/span>/.exec(html)?.[1]).toBe(kind);
      expect(hrefs(html).filter((href) => href.includes("/edit/"))).toEqual(
        branch === null ? [] : [`/ada/demo/edit/${branch}/docs/a.ts`],
      );
    },
  );

  it("opens a file that a folder became at the ref chosen", async () => {
    const path = "/ada/demo/tree/v1.0/docs";
    const answer = await run(tree, path, (r) =>
      new URL(r.url).pathname.startsWith("/api/repos/ada/demo/contents")
        ? file("docs")
        : refs(["main"], ["v1.0"])(r),
    );
    const response = (answer as { thrown: Response }).thrown;
    expect(response.status).toBe(302);
    expect(response.headers.get("Location")).toBe("/ada/demo/blob/v1.0/docs");
  });

  it("keeps the switcher, and a way to the ref's top, where the path is missing", async () => {
    const gone = (r: Request) =>
      new URL(r.url).pathname.startsWith("/api/repos/ada/demo/contents")
        ? json({ code: "path_not_found" }, 404)
        : refs(["main", "feature/x"], [])(r);
    const file = (await run(blob, "/ada/demo/blob/feature%2Fx/docs/a.ts", gone)) as {
      value: { init: { status: number }; data: unknown };
    };
    expect(file.value.init.status).toBe(404);
    const fileHtml = renderPage(Blob, "/ada/demo/blob/feature%2Fx/docs/a.ts", file.value.data);
    expect(fileHtml).toContain('<details class="ref-switcher">');
    expect(hrefs(fileHtml)).toContain("/ada/demo/tree/feature%2Fx");
    const folder = (await run(tree, "/ada/demo/tree/feature%2Fx/docs", gone)) as {
      value: { init: { status: number }; data: unknown };
    };
    expect(folder.value.init.status).toBe(404);
    const folderHtml = renderPage(Tree, "/ada/demo/tree/feature%2Fx/docs", folder.value.data);
    expect(folderHtml).toContain("This folder doesn");
    expect(hrefs(folderHtml)).toEqual(
      expect.arrayContaining(["/ada/demo/tree/main/docs", "/ada/demo/tree/feature%2Fx"]),
    );
  });

  it("names the ref alone when the branches or tags can't be read, and still shows the file", async () => {
    const path = "/ada/demo/blob/main/docs/a.ts";
    const { value } = (await run(blob, path, (r) =>
      new URL(r.url).pathname === "/api/repos/ada/demo/tags"
        ? json({ code: "rate_limited" }, 429)
        : refs(["main"], [])(r),
    )) as { value: unknown };
    const html = renderPage(Blob, path, value);
    expect(html).not.toContain("ref-switcher-panel");
    expect(html).toContain('<span class="repo-branch">');
    expect(html).toContain("file-bar");
  });
});

describe("the repository's home", () => {
  const REPO = {
    id: "rep_demo",
    owner: "ada",
    name: "demo",
    full_name: "ada/demo",
    default_branch: "main",
    description: "A demonstration",
    visibility: "public",
    fork: true,
    is_template: true,
    stargazers_count: 3,
    permissions: { admin: false, maintain: false, push: false, triage: false, pull: true },
  };
  const session = { user: { id: "usr_grace", handle: "grace" } };
  const answer =
    (stars: () => Response) =>
    (r: Request): Response => {
      const at = new URL(r.url).pathname;
      if (at === "/auth/session") return json(session);
      if (at === "/api/repos/ada/demo") return json(REPO);
      if (at === "/api/user/starred") return stars();
      if (at === "/api/repos/ada/demo/contents")
        return json({ type: "dir", entries: [], next_cursor: null });
      if (at === "/api/repos/ada/demo/branches") return json({ branches: [], next_cursor: null });
      if (at === "/api/repos/ada/demo/tags") return json({ tags: [], next_cursor: null });
      return json({ code: "not_found" }, 404);
    };
  const signedIn = () =>
    new Request(`${ORIGIN}/ada/demo`, { headers: { Cookie: "__Host-fyrden_session=s" } });
  const starredPage = (ids: string[], next: string | null) => () =>
    json({ repos: ids.map((id) => ({ ...REPO, id })), next_cursor: next });
  const home = async (stars: () => Response, request = signedIn()) => {
    const { value, calls } = (await run(repoHome, "/ada/demo", answer(stars), request)) as {
      value: { starred: boolean | null };
      calls: Request[];
    };
    return { value, calls: calls.map(apiPath), html: renderPage(RepoHome, "/ada/demo", value) };
  };

  it.each([
    ["starred on the first page of stars", starredPage(["rep_x", "rep_demo"], "N"), true],
    ["not starred, on a last page", starredPage(["rep_x"], null), false],
    ["unknown past the first page", starredPage(["rep_x"], "N"), null],
    ["unknown when the stars can't be read", () => json({ code: "rate_limited" }, 429), null],
  ])("knows whether the viewer starred it: %s", async (_, stars, starred) => {
    const { value, calls, html } = await home(stars);
    expect(value.starred).toBe(starred);
    expect(calls).toContain("/api/user/starred?per_page=30");
    const offered = [...html.matchAll(/name="intent" value="(un)?star"/g)].map((m) => m[0]);
    expect(offered).toEqual([
      ...(starred !== false ? ['name="intent" value="unstar"'] : []),
      ...(starred !== true ? ['name="intent" value="star"'] : []),
    ]);
  });

  it("offers a reader Fork and Use template, names its stars and its badges", async () => {
    const { html } = await home(starredPage([], null));
    expect(html).toContain(">Fork<");
    expect(html).toContain(">Use template<");
    expect(html).toContain('value="generate"');
    expect(html).toContain('name="name"');
    expect(html).toContain("3 stars");
    expect(html).toContain('<span class="badge">Fork</span>');
    expect(html).toContain('<span class="badge">Template</span>');
    expect(html).toContain("A demonstration");
  });

  it("puts the clone URL, the MCP endpoint and the archives behind Code", async () => {
    const { html } = await home(starredPage([], null));
    const menu = /<details class="code-menu">([\s\S]*?)<\/details>/.exec(html)?.[1] ?? "";
    expect(menu).toContain(`value="${ORIGIN}/ada/demo.git"`);
    expect(menu).toContain(`value="${ORIGIN}/mcp"`);
    expect(menu).toContain('href="/ada/demo/archive/tar.gz?ref=main"');
    expect(menu).toContain('href="/ada/demo/archive/zip?ref=main"');
    expect(menu.match(/role="status"/g)).toHaveLength(2);
    expect(html).not.toContain("repo-downloads");
  });

  it.each([
    ["a template", true, ["Star", "Fork", "Use template"]],
    ["a repository", false, ["Star", "Fork"]],
  ])(
    "sends a signed-out visitor to sign in to act on %s, and reads no stars",
    async (_, template, actions) => {
      const anonymous = new Request(`${ORIGIN}/ada/demo`);
      const { value, calls } = (await run(
        repoHome,
        "/ada/demo",
        (r) =>
          new URL(r.url).pathname === "/api/repos/ada/demo"
            ? json({ ...REPO, is_template: template })
            : answer(starredPage([], null))(r),
        anonymous,
      )) as { value: unknown; calls: Request[] };
      const html = renderPage(RepoHome, "/ada/demo", value);
      expect(calls.map(apiPath)).not.toContain("/api/user/starred?per_page=30");
      expect(html).not.toContain('name="intent"');
      const signIns = [
        ...html.matchAll(
          /<a [^>]*href="\/auth\/sign-in\?return_to=%2Fada%2Fdemo"[^>]*>(.*?)<\/a>/g,
        ),
      ].map((m) => /(?:^|>)([A-Z][A-Za-z ]*)(?=<|$)/.exec(m[1] ?? "")?.[1]);
      expect(signIns).toEqual(actions);
    },
  );
});

describe("the repository home's actions", () => {
  const act = async (
    fields: Record<string, string>,
    write: (r: Request) => Response,
    init?: Request,
  ) => {
    const { context, calls } = fakeApi((r) =>
      new URL(r.url).pathname === "/auth/session"
        ? json({ user: { id: "usr_grace", handle: "grace" } })
        : write(r),
    );
    const outcome = await Promise.resolve(
      repoAction({
        request: init ?? formPost("/ada/demo", { viewer: "usr_grace", ...fields }),
        context,
        params: { owner: "ada", repo: "demo" },
      } as never),
    ).then(
      (value) => ({ value, thrown: undefined as unknown }),
      (thrown: unknown) => ({ value: undefined, thrown }),
    );
    const writes = calls.filter((c) => c.method !== "GET").map((c) => `${c.method} ${apiPath(c)}`);
    return { ...outcome, writes, calls };
  };

  it.each([
    ["star", "PUT /api/user/starred/ada/demo", true],
    ["unstar", "DELETE /api/user/starred/ada/demo", false],
  ])("%s answers on the page with the new state", async (intent, write, starred) => {
    const { value, writes } = await act({ intent }, () => json({ repo: "ada/demo", starred }));
    expect(writes).toEqual([write]);
    expect(value).toEqual({ intent, starred });
  });

  it.each([
    ["fork", "POST /api/repos/ada/demo/forks"],
    ["generate", "POST /api/repos/ada/demo/generate"],
  ])("%s sends the name and opens the new repository", async (intent, write) => {
    const { thrown, writes, calls } = await act({ intent, name: " mine " }, () =>
      json({ owner: "grace", name: "mine" }, 201),
    );
    expect(writes).toEqual([write]);
    const sent = calls.find((c) => c.method === "POST");
    expect(await sent?.json()).toEqual({ name: "mine" });
    expect((thrown as Response).status).toBe(302);
    expect((thrown as Response).headers.get("Location")).toBe("/grace/mine");
  });

  it("says why a fork was refused, on the page", async () => {
    const { value } = await act({ intent: "fork", name: "demo" }, () =>
      json({ code: "name_taken", detail: "You already have a repository named demo." }, 409),
    );
    expect(value).toEqual({ intent: "fork", error: "You already have a repository named demo." });
  });

  it("refuses a form from another site, another viewer's form and an unknown intent, writing nothing", async () => {
    const write = () => json({}, 200);
    const crossSite = new Request(`${ORIGIN}/ada/demo`, {
      method: "POST",
      headers: { Origin: "https://evil.test", Cookie: "__Host-fyrden_session=s" },
      body: new URLSearchParams({ intent: "star", viewer: "usr_grace" }),
    });
    const refused = await act({}, write, crossSite);
    expect((refused.thrown as { init?: { status: number } }).init?.status).toBe(403);
    expect(refused.writes).toEqual([]);
    const other = await act({ intent: "star", viewer: "usr_ada" }, write);
    expect(other.value).toMatchObject({
      intent: "star",
      error: expect.stringContaining("another account"),
    });
    expect(other.writes).toEqual([]);
    const unknown = await act({ intent: "delete" }, write);
    expect(unknown.value).toMatchObject({ intent: null });
    expect(unknown.writes).toEqual([]);
  });
});
