import { describe, expect, it } from "vitest";
import { DRAWN_ROWS_PER_PAGE } from "../app/components/changed-files.js";
import {
  comparePage,
  compareSpecOf,
  diffRows,
  messageParts,
  shownCommit,
} from "../app/lib/commits.js";
import { default as CommitPage, loader as commitLoader } from "../app/routes/repo.commit.js";
import {
  default as ComparePage,
  action as compareAction,
  loader as compareLoader,
} from "../app/routes/repo.compare.js";
import { fakeApi, formPost, json, ORIGIN } from "./helpers/context.js";
import { api, pathOf, pullRequest, repo } from "./helpers/pulls.js";
import { ACTIVE_TAG, escaped, HOSTILE, renderPage } from "./helpers/render.js";

const repoParams = { owner: "ada", repo: "demo" };
const A = "a".repeat(40);
const B = "b".repeat(40);
const M = "m".repeat(40);

function commit(sha: string, overrides: { message?: string; parents?: string[] } = {}) {
  const person = { name: "Ada", email: "ada@fyrden.invalid", date: "2026-12-20T00:00:00Z" };
  return {
    sha,
    commit: {
      message: overrides.message ?? "Fix the thing\n\nBecause.",
      author: person,
      committer: person,
      tree: { sha: "t".repeat(40) },
      verification: {
        verified: false,
        reason: "unsigned",
        signature: null,
        payload: null,
        verified_at: null,
      },
    },
    parents: (overrides.parents ?? [B]).map((p) => ({ sha: p })),
  };
}

function changed(overrides: Record<string, unknown> = {}) {
  return {
    sha: "f".repeat(40),
    filename: "src/app.ts",
    status: "modified",
    additions: 1,
    deletions: 1,
    changes: 2,
    patch: "@@ -1,2 +1,2 @@\n context\n-old\n+new\n",
    ...overrides,
  };
}

const NOW = Date.parse("2026-12-22T00:00:00Z");

function oversized(times: number, fits: () => Response): () => Response {
  let asked = 0;
  return () => (asked++ < times ? json({ files: [{ patch: "\u0000".repeat(400_000) }] }) : fits());
}

describe("commit and compare helpers", () => {
  it("splits a message into its subject and body", () => {
    expect(messageParts("  Fix\r\n\r\n\r\nBody.\n\n")).toEqual({ subject: "Fix", body: "Body." });
    expect(messageParts("Only")).toEqual({ subject: "Only", body: "" });
    expect(messageParts("")).toEqual({ subject: "", body: "" });
  });

  it("reads a comparison from the page's own path, each side decoded once", () => {
    const spec = (path: string) => compareSpecOf(new Request(`${ORIGIN}${path}`));
    expect(spec("/ada/demo/compare")).toBeNull();
    expect(spec("/ada/demo/compare/")).toBeNull();
    expect(spec("/ada/demo/compare/main...topic%2Fnext")).toEqual({
      base: "main",
      head: "topic/next",
    });
    expect(spec("/ada/demo/compare/main...topic/next")).toEqual({
      base: "main",
      head: "topic/next",
    });
    expect(spec("/ada/demo/compare/a%252Fb...c")).toEqual({ base: "a%2Fb", head: "c" });
    expect(spec("/ada/demo/compare/topic.data")).toEqual({ base: null, head: "topic" });
    expect(spec("/ada/demo/compare/main...bob:topic")).toEqual({ base: "main", head: "bob:topic" });
    for (const bad of [
      "/ada/demo/compare/%E0...x",
      "/ada/demo/compare/...x",
      "/ada/demo/compare/x...",
    ])
      expect(() => spec(bad), bad).toThrow();
  });

  it("escapes a comparison React Router would read as a data request, and reads it back", () => {
    expect(comparePage("ada", "demo", null, "_")).toBe("/ada/demo/compare/%5F");
    expect(comparePage("ada", "demo", null, "report.data")).toBe("/ada/demo/compare/report%2Edata");
    expect(comparePage("ada", "demo", "main", "x.data")).toBe("/ada/demo/compare/main...x%2Edata");
    expect(comparePage("ada", "demo", "_", "main")).toBe("/ada/demo/compare/_...main");
    const spec = (path: string) => compareSpecOf(new Request(`${ORIGIN}${path}`));
    expect(spec("/ada/demo/compare/%5F")).toEqual({ base: null, head: "_" });
    expect(spec("/ada/demo/compare/%5F.data")).toEqual({ base: null, head: "_" });
    expect(spec("/ada/demo/compare/main...x%2Edata.data")).toEqual({
      base: "main",
      head: "x.data",
    });
  });

  it("stops reading a patch past the rows asked for", () => {
    const patch = `@@ -1,3 +1,0 @@\n-a\n-b\n-c\n`;
    expect(diffRows(patch, 4)).toHaveLength(4);
    expect(diffRows(patch, 3)).toBeNull();
  });

  it("numbers a patch's lines per side, from each hunk's start", () => {
    expect(
      diffRows(
        "@@ -3,3 +3,4 @@ fn\n a\n-b\n+c\n+d\n e\n\\ No newline at end of file\n@@ -20 +21 @@\n-x\n+y",
      ),
    ).toEqual([
      { kind: "hunk", text: "@@ -3,3 +3,4 @@ fn" },
      { kind: "ctx", old: 3, new: 3, text: "a" },
      { kind: "del", old: 4, new: null, text: "b" },
      { kind: "add", old: null, new: 4, text: "c" },
      { kind: "add", old: null, new: 5, text: "d" },
      { kind: "ctx", old: 5, new: 6, text: "e" },
      { kind: "note", text: "No newline at end of file" },
      { kind: "hunk", text: "@@ -20 +21 @@" },
      { kind: "del", old: 20, new: null, text: "x" },
      { kind: "add", old: null, new: 21, text: "y" },
    ]);
  });
});

describe("a commit's page", () => {
  const filesPage = (overrides: Record<string, unknown> = {}) => ({
    base_sha: B,
    head_sha: A,
    files: [changed()],
    truncated: false,
    next_cursor: null,
    ...overrides,
  });

  async function load(path: string, files: () => Response, shown = commit(A)) {
    const { context, calls } = api({
      "GET /api/repos/ada/demo": () => json(repo),
      [`GET /api/repos/ada/demo/commits/${path.split("?")[0]}`]: () => json(shown),
      [`GET /api/repos/ada/demo/commits/${path.split("?")[0]}/files`]: files,
    });
    const data = await commitLoader({
      request: new Request(`${ORIGIN}/ada/demo/commit/${path}`),
      context,
      params: { ...repoParams, sha: path },
    } as never);
    return { data, calls: calls.map(pathOf) };
  }

  it("gives the page the commit's names and dates, never its git identities' emails", async () => {
    const { data } = await load(A, () => json(filesPage()));
    expect(JSON.stringify(data.commit)).not.toContain("fyrden.invalid");
    expect(data.commit.sameCommitter).toBe(true);
  });

  it("asks for the commit and a page of its files by the ref as written", async () => {
    const { data, calls } = await load("topic%2Fnext?cursor=c2", () =>
      json(filesPage({ next_cursor: "c3" })),
    );
    expect(calls).toContain("GET /api/repos/ada/demo/commits/topic%2Fnext");
    expect(calls).toContain(
      "GET /api/repos/ada/demo/commits/topic%2Fnext/files?per_page=20&cursor=c2",
    );
    expect(data.files.state).toBe("listed");
    expect(data.pages.next).toBe("/ada/demo/commit/topic%2Fnext?cursor=c3");
    expect(data.pages.first).toBe("/ada/demo/commit/topic%2Fnext");
  });

  it("says when a page of files is no longer valid, or the branch moved while it loaded", async () => {
    const stale = await load(`${A}?cursor=old`, () =>
      json({ code: "invalid_cursor", detail: "Bad cursor." }, 422),
    );
    expect(stale.data.files).toEqual({ state: "stale-cursor" });
    const moved = await load("main", () => json(filesPage({ head_sha: M })), commit(A));
    expect(moved.data.files.state).toBe("refused");
    const busy = await load(A, () => json({ code: "busy", detail: "Try again." }, 409));
    expect(busy.data.files).toEqual({ state: "refused", detail: "Try again." });
  });

  it("asks again for fewer files when a page's answer is more than it reads, keeping the pager", async () => {
    const { data, calls } = await load(
      `${A}?cursor=c2`,
      oversized(2, () => json(filesPage({ next_cursor: "c3" }))),
    );
    expect(calls.filter((c) => c.includes("/files"))).toEqual([
      `GET /api/repos/ada/demo/commits/${A}/files?per_page=20&cursor=c2`,
      `GET /api/repos/ada/demo/commits/${A}/files?per_page=10&cursor=c2`,
      `GET /api/repos/ada/demo/commits/${A}/files?per_page=5&cursor=c2`,
    ]);
    expect(data.files.state).toBe("listed");
    expect(data.pages.next).toBe(`/ada/demo/commit/${A}?cursor=c3`);
  });

  it("refuses a page whose one file is more than a page reads", async () => {
    const { data, calls } = await load(
      A,
      oversized(Number.POSITIVE_INFINITY, () => json({})),
    );
    expect(
      calls.filter((c) => c.includes("/files")).map((c) => /per_page=(\d+)/.exec(c)?.[1]),
    ).toEqual(["20", "10", "5", "3", "2", "1"]);
    expect(data.files).toEqual({
      state: "refused",
      detail: "The next changed file is too large to show on a page.",
    });
  });

  it("shows the commit when its files can't be read at all", async () => {
    const { data, calls } = await load(
      A,
      () => new Response("<html>bad gateway</html>", { status: 502 }),
    );
    expect(data.files).toEqual({ state: "refused", detail: "The changes can't be listed." });
    expect(calls.filter((c) => c.includes("/files"))).toHaveLength(1);
    expect(data.commit.sha).toBe(A);
  });

  it("answers 404 for a commit the repository doesn't have", async () => {
    const { context } = api({ "GET /api/repos/ada/demo": () => json(repo) });
    const outcome = await commitLoader({
      request: new Request(`${ORIGIN}/ada/demo/commit/${A}`),
      context,
      params: { ...repoParams, sha: A },
    } as never).catch((e: unknown) => e);
    expect(outcome).toMatchObject({ init: { status: 404 } });
  });

  const render = (overrides: { commit?: unknown; files?: unknown } = {}) =>
    renderPage(CommitPage, `/ada/demo/commit/${A}`, {
      repo,
      commit: shownCommit(commit(A)),
      files: { state: "listed", page: filesPage() },
      pages: { next: null, first: null },
      now: NOW,
      ...overrides,
    }).replaceAll("<!-- -->", "");

  it("shows the message, the full SHA, parents, author, signature and a diff drawn on the server", () => {
    const html = render({ commit: shownCommit(commit(A, { parents: [B, M] })) });
    expect(html).toContain('<h2 class="commit-subject">Fix the thing</h2>');
    expect(html).toContain('<pre class="commit-body">Because.</pre>');
    expect(html).toContain(`<code class="commit-full-sha">${A}</code>`);
    expect(html).toContain(`href="/ada/demo/commit/${B}"`);
    expect(html).toContain(`href="/ada/demo/commit/${M}"`);
    expect(html).toContain("<dt>Parents</dt>");
    expect(html).toContain("2 days ago");
    expect(html).toContain("Unsigned");
    expect(html).toContain(`href="/ada/demo/tree/${A}"`);
    expect(html).toContain('<main class="wide">');
    expect(html).toContain(
      '<tr data-kind="del"><td class="changed-num">2</td><td class="changed-num"></td>',
    );
    expect(html).toContain('<span class="changed-sign">+</span>new');
    expect(html).not.toContain("Drawing changes");
    expect(html).not.toContain("Copy SHA");
  });

  it("says a root commit adds everything, and why a file has no hunks", () => {
    const html = render({
      commit: commit(A, { parents: [] }),
      files: {
        state: "listed",
        page: filesPage({
          base_sha: null,
          truncated: true,
          files: [
            changed({
              filename: "a.bin",
              status: "added",
              patch: undefined,
              patch_omitted: "binary",
            }),
            changed({ filename: "b", patch: undefined, patch_omitted: "budget" }),
            changed({ filename: "c", approximate: true }),
          ],
        }),
      },
    });
    expect(html).toContain("None: the first commit");
    expect(html).toContain("The first commit: every file it holds is added.");
    expect(html).toContain("Binary file: its changes are not shown.");
    expect(html).toContain("could not be read on this page");
    expect(html).toContain("approximate");
    expect(html).toContain("only the first 3,000 are listed");
    expect(html).toContain("not counting 1 file");
    expect(html.match(/lines not counted/g)).toHaveLength(2);
  });

  it("shows hostile messages, file names and patches as text", () => {
    const html = render({
      commit: commit(A, { message: `${HOSTILE}\n\n${HOSTILE}` }),
      files: {
        state: "listed",
        page: filesPage({
          files: [changed({ filename: HOSTILE, patch: `@@ -1 +1 @@\n-${HOSTILE}\n+${HOSTILE}\n` })],
        }),
      },
    });
    expect(html).not.toMatch(ACTIVE_TAG);
    expect(html).toContain(escaped(HOSTILE));
  });

  it("draws a page's rows as a table up to a bound, and the rest as plain text", () => {
    const big = `@@ -1,${DRAWN_ROWS_PER_PAGE} +1,0 @@\n${"-x\n".repeat(DRAWN_ROWS_PER_PAGE)}`;
    const html = render({
      files: {
        state: "listed",
        page: filesPage({
          files: [
            changed({ filename: "small" }),
            changed({ filename: "big", patch: big }),
            changed({ filename: "after", patch: "@@ -1 +1 @@\n-late\n+later\n" }),
          ],
        }),
      },
    });
    expect(html.match(/<table/g)).toHaveLength(1);
    expect(html).toContain('<pre class="changed-plain">@@ -1,');
    expect(html).toContain('<pre class="changed-plain">@@ -1 +1 @@\n-late');
  });
});

describe("the compare page", () => {
  const comparison = (overrides: Record<string, unknown> = {}) => ({
    status: "ahead",
    ahead_by: 1,
    behind_by: 0,
    total_commits: 1,
    base_commit: commit(B),
    merge_base_commit: commit(B),
    commits: [commit(A)],
    ...overrides,
  });
  const filesPage = {
    base_sha: B,
    merge_base_sha: B,
    head_sha: A,
    files: [changed()],
    truncated: false,
    next_cursor: null,
  };

  function stack(routes: Record<string, () => Response>) {
    return api({
      "GET /api/repos/ada/demo": () => json(repo),
      "GET /api/repos/ada/demo/branches": () =>
        json({ branches: [{ name: "main" }, { name: "topic/next" }], next_cursor: null }),
      ...routes,
    });
  }

  async function load(path: string, routes: Record<string, () => Response> = {}) {
    const { context, calls } = stack(routes);
    const outcome = await compareLoader({
      request: new Request(`${ORIGIN}/ada/demo/compare${path}`),
      context,
      params: { ...repoParams, "*": path.slice(1) },
    } as never).catch((e: unknown) => e);
    return { outcome, calls: calls.map(pathOf) };
  }

  const loaded = (outcome: unknown) =>
    ((outcome as { data?: unknown }).data ?? outcome) as {
      base: string;
      head: string;
      compared: { state: string; files?: { state: string } };
      branches: string[];
    };

  it("turns the picker's GET into the comparison's own path, slashes encoded", async () => {
    const { outcome } = await load("?base=release%2F1&head=topic%2Fnext");
    expect((outcome as Response).headers.get("Location")).toBe(
      "/ada/demo/compare/release%2F1...topic%2Fnext",
    );
    const headOnly = await load("?base=&head=topic");
    expect((headOnly.outcome as Response).headers.get("Location")).toBe("/ada/demo/compare/topic");
  });

  it("keeps a ref's own non-ASCII spaces, dropping only ASCII ones around it", async () => {
    const { outcome } = await load("?base=%20main%20&head=topic%C2%A0");
    expect((outcome as Response).headers.get("Location")).toBe(
      "/ada/demo/compare/main...topic%C2%A0",
    );
  });

  it("offers the form on the bare page, based on the default branch", async () => {
    const { outcome, calls } = await load("");
    const value = loaded(outcome);
    expect(value).toMatchObject({ base: "main", head: "", compared: { state: "none" } });
    expect(value.branches).toEqual(["main", "topic/next"]);
    expect(calls.some((c) => c.includes("/compare/"))).toBe(false);
  });

  it("compares the sides as written, each encoded once, with a page of files", async () => {
    const { outcome, calls } = await load("/main...topic%2Fnext?cursor=c2", {
      "GET /api/repos/ada/demo/compare/main...topic%2Fnext": () => json(comparison()),
      "GET /api/repos/ada/demo/compare/main...topic%2Fnext/files": () => json(filesPage),
    });
    expect(calls).toContain("GET /api/repos/ada/demo/compare/main...topic%2Fnext");
    expect(calls).toContain(
      "GET /api/repos/ada/demo/compare/main...topic%2Fnext/files?per_page=20&cursor=c2",
    );
    expect(loaded(outcome)).toMatchObject({
      base: "main",
      head: "topic/next",
      compared: { state: "compared", files: { state: "listed" } },
    });
  });

  it("asks again for fewer files when a page's answer is more than it reads", async () => {
    const { outcome, calls } = await load("/main...topic?cursor=c2", {
      "GET /api/repos/ada/demo/compare/main...topic": () => json(comparison()),
      "GET /api/repos/ada/demo/compare/main...topic/files": oversized(1, () =>
        json({ ...filesPage, next_cursor: "c3" }),
      ),
    });
    expect(calls.filter((c) => c.includes("/files"))).toEqual([
      "GET /api/repos/ada/demo/compare/main...topic/files?per_page=20&cursor=c2",
      "GET /api/repos/ada/demo/compare/main...topic/files?per_page=10&cursor=c2",
    ]);
    expect(loaded(outcome).compared.files).toMatchObject({
      state: "listed",
      pages: { next: "/ada/demo/compare/main...topic?cursor=c3" },
    });
  });

  it("compares a head alone with the default branch", async () => {
    const { calls } = await load("/topic", {
      "GET /api/repos/ada/demo/compare/main...topic": () => json(comparison()),
      "GET /api/repos/ada/demo/compare/main...topic/files": () => json(filesPage),
    });
    expect(calls).toContain("GET /api/repos/ada/demo/compare/main...topic");
  });

  it("lists no files when the head has nothing to add or no history in common", async () => {
    for (const shape of [
      comparison({ status: "identical", ahead_by: 0, commits: [] }),
      comparison({ status: "behind", ahead_by: 0, behind_by: 2, commits: [] }),
      comparison({ status: "diverged", behind_by: 2, merge_base_commit: null }),
    ]) {
      const { outcome } = await load("/main...topic", {
        "GET /api/repos/ada/demo/compare/main...topic": () => json(shape),
        "GET /api/repos/ada/demo/compare/main...topic/files": () =>
          json({ code: "no_merge_base", detail: "No history." }, 422),
      });
      expect(loaded(outcome).compared.files).toEqual({ state: "none" });
    }
  });

  it("shows no files of another comparison than the one shown", async () => {
    for (const [cursor, other, state] of [
      ["?cursor=old", { head_sha: M }, "stale-cursor"],
      ["", { merge_base_sha: M }, "refused"],
      ["", { base_sha: M }, "refused"],
    ] as const) {
      const { outcome } = await load(`/main...topic${cursor}`, {
        "GET /api/repos/ada/demo/compare/main...topic": () => json(comparison()),
        "GET /api/repos/ada/demo/compare/main...topic/files": () =>
          json({ ...filesPage, ...other }),
      });
      expect(loaded(outcome).compared.files?.state).toBe(state);
    }
  });

  it("keeps the comparison when the suggestions or the files can't be read", async () => {
    const { context } = fakeApi((request) => {
      const path = new URL(request.url).pathname;
      if (path.endsWith("/branches")) throw new Error("unavailable");
      if (path.endsWith("/files")) return new Response("not json", { status: 502 });
      if (path.endsWith("/compare/main...topic")) return json(comparison());
      return json(repo);
    });
    const outcome = await compareLoader({
      request: new Request(`${ORIGIN}/ada/demo/compare/main...topic`),
      context,
      params: { ...repoParams, "*": "main...topic" },
    } as never);
    expect(loaded(outcome)).toMatchObject({
      branches: [],
      compared: { state: "compared", files: { state: "refused" } },
    });
  });

  it("answers the repository's own refusal when the suggestions fail too", async () => {
    const { context } = fakeApi((request) =>
      new URL(request.url).pathname.endsWith("/branches")
        ? Promise.reject(new Error("unavailable"))
        : json({ detail: "Not found" }, 404),
    );
    const outcome = await compareLoader({
      request: new Request(`${ORIGIN}/ada/demo/compare`),
      context,
      params: repoParams,
    } as never).catch((e: unknown) => e);
    expect(outcome).toMatchObject({ init: { status: 404 } });
  });

  it("shows a refused comparison beside the picker, with the API's status", async () => {
    const { outcome } = await load("/main...nope", {
      "GET /api/repos/ada/demo/compare/main...nope": () =>
        json({ code: "ref_not_found", detail: "No commit nope was found." }, 404),
    });
    expect((outcome as { init: { status: number } }).init.status).toBe(404);
    expect(loaded(outcome).compared).toEqual({
      state: "refused",
      detail: "No commit nope was found.",
    });
  });

  it("shows a comparison it couldn't read as refused, so a refused submission keeps its draft", async () => {
    const { outcome } = await load("/main...topic", {
      "GET /api/repos/ada/demo/compare/main...topic": () =>
        new Response("<html>bad gateway</html>"),
    });
    expect((outcome as { init: { status: number } }).init.status).toBe(502);
    expect(loaded(outcome).compared).toEqual({
      state: "refused",
      detail: "These can't be compared just now.",
    });
  });

  it("doesn't compare a fork's branch, and keeps it for the pull request", async () => {
    const { outcome, calls } = await load("/main...bob:topic");
    expect(loaded(outcome)).toMatchObject({ head: "bob:topic", compared: { state: "fork" } });
    expect(calls.some((c) => c.includes("/compare/"))).toBe(false);
  });

  it("sends a signed-out visitor to sign in", async () => {
    const { outcome } = await load("/main...topic", {
      "GET /api/repos/ada/demo/compare/main...topic": () => json({ detail: "Sign in." }, 401),
      "GET /api/repos/ada/demo/compare/main...topic/files": () => json({ detail: "Sign in." }, 401),
    });
    expect((outcome as Response).headers.get("Location")).toContain("/sign-in");
  });

  const render = (compared: unknown, head = "topic") =>
    renderPage(ComparePage, `/ada/demo/compare/main...${head}`, {
      repo,
      base: "main",
      head,
      compared,
      branches: ["main", HOSTILE],
      now: NOW,
    }).replaceAll("<!-- -->", "");

  it("opens a pull request from the comparison, titled after its only commit", () => {
    const html = render({
      state: "compared",
      comparison: comparison(),
      files: { state: "listed", page: filesPage, pages: { next: null, first: null } },
    });
    expect(html).toContain("The head is 1 commit ahead of the base.");
    for (const label of [
      "Base branch (merge into)",
      "Head branch (with the changes)",
      "Fork&#x27;s repository name (optional)",
      "Title",
      "Description (Markdown, optional)",
      "Open as a draft",
      "Allow edits by maintainers",
    ])
      expect(html).toContain(`>${label}</label>`);
    expect(html).toContain('value="Fix the thing"');
    expect(html).toContain('action="/ada/demo/compare/main...topic" method="post"');
    expect(html).toContain('action="/ada/demo/compare" method="get"');
    expect(html).toContain(`href="/ada/demo/commit/${A}"`);
    expect(html).toContain("1 file changed");
    expect(html).not.toMatch(ACTIVE_TAG);
  });

  it("suggests a title no longer than a pull request's may be, counted in characters", () => {
    const suggested = (message: string) =>
      /id="pr-title"[^>]*value="([^"]*)"/.exec(
        render({
          state: "compared",
          comparison: comparison({ commits: [commit(A, { message })] }),
          files: { state: "none" },
        }),
      )?.[1];
    expect(suggested("x".repeat(300))).toBe("x".repeat(256));
    expect(suggested(`${"x".repeat(255)}😀😀`)).toBe(`${"x".repeat(255)}😀`);
    expect(suggested("😀".repeat(300))).toBe("😀".repeat(256));
  });

  it("says there is nothing to compare, and offers no pull request", () => {
    for (const [shape, text] of [
      [comparison({ status: "identical", ahead_by: 0, commits: [] }), "the same commit"],
      [
        comparison({ status: "behind", ahead_by: 0, behind_by: 3, commits: [] }),
        "3 commits behind",
      ],
      [
        comparison({ status: "diverged", behind_by: 3, merge_base_commit: null }),
        "share no history",
      ],
    ] as const) {
      const html = render({ state: "compared", comparison: shape, files: { state: "none" } });
      expect(html).toContain("Nothing to compare.");
      expect(html).toContain(text);
      expect(html).not.toContain("Open pull request");
    }
  });

  it("keeps a refused pull request's error and draft, even once there is nothing to merge", () => {
    const refused = {
      error: "No commits between main and topic.",
      submitted: {
        title: "My title",
        head: "topic",
        head_repo: "",
        base: "main",
        body: "My description",
        draft: true,
        maintainer_can_modify: true,
      },
    };
    for (const shape of [
      comparison(),
      comparison({ status: "identical", ahead_by: 0, commits: [] }),
    ]) {
      const html = renderPage(
        ComparePage,
        "/ada/demo/compare/main...topic",
        {
          repo,
          base: "main",
          head: "topic",
          compared: { state: "compared", comparison: shape, files: { state: "none" } },
          branches: [],
          now: NOW,
        },
        refused,
      );
      expect(html).toContain('role="alert">No commits between main and topic.</p>');
      expect(html).toContain('value="My title"');
      expect(html).not.toContain('value="Fix the thing"');
      expect(html).toMatch(/<textarea[^>]*id="pr-body"[^>]*>My description<\/textarea>/);
      expect(html).toMatch(/id="pr-draft"[^>]*checked=""/);
      expect(html).toMatch(/id="pr-maintainer"[^>]*checked=""/);
    }
  });

  it("names a diverged head's merge base, and how many commits are listed of all", () => {
    const html = render({
      state: "compared",
      comparison: comparison({
        status: "diverged",
        ahead_by: 250,
        behind_by: 4,
        merge_base_commit: commit(M),
      }),
      files: { state: "listed", page: filesPage, pages: { next: null, first: null } },
    });
    expect(html).toContain("250 commits ahead of and 4 commits behind");
    expect(html).toContain(`href="/ada/demo/commit/${M}"`);
    expect(html).toContain("Showing the newest 1 of 250, oldest first.");
  });

  it("keeps a fork's branch, a refusal and hostile names as text", () => {
    const fork = render({ state: "fork" }, HOSTILE);
    expect(fork).toContain("names a branch of a fork");
    expect(fork).toContain("Open pull request");
    expect(fork).not.toMatch(ACTIVE_TAG);
    const refused = render({ state: "refused", detail: HOSTILE });
    expect(refused).toContain(escaped(HOSTILE));
    expect(refused).not.toMatch(ACTIVE_TAG);
  });
});

describe("opening a pull request", () => {
  async function open(fields: Record<string, string>, reply: () => Response) {
    const { context, calls } = api({ "POST /api/repos/ada/demo/pulls": reply });
    const outcome = await compareAction({
      request: formPost("/ada/demo/compare", fields),
      context,
      params: repoParams,
    } as never);
    const post = calls.find((c) => c.method === "POST");
    return { outcome, sent: post ? await post.json() : undefined };
  }

  it("sends a branch of this repository, and goes to the new pull request", async () => {
    const { outcome, sent } = await open(
      {
        title: " Fix ",
        head: "topic",
        base: "main",
        body: "  indented",
        maintainer_can_modify: "on",
      },
      () => json(pullRequest({ number: 12 }), 201),
    );
    expect(sent).toEqual({
      title: "Fix",
      head: "topic",
      base: "main",
      body: "  indented",
      draft: false,
    });
    expect((outcome as Response).headers.get("Location")).toBe("/ada/demo/pull/12");
  });

  it("sends a fork's branch with its repository and the maintainers' consent", async () => {
    const { sent } = await open(
      {
        title: "Fix",
        head: "bob:topic",
        head_repo: "demo-fork",
        base: "main",
        draft: "on",
        maintainer_can_modify: "on",
      },
      () => json(pullRequest(), 201),
    );
    expect(sent).toEqual({
      title: "Fix",
      head: "bob:topic",
      head_repo: "demo-fork",
      base: "main",
      draft: true,
      maintainer_can_modify: true,
    });
  });

  it("sends a branch with its non-ASCII spaces as written", async () => {
    const { sent } = await open({ title: "Fix", head: " topic\u00a0", base: "main\n" }, () =>
      json(pullRequest(), 201),
    );
    expect(sent).toMatchObject({ head: "topic\u00a0", base: "main" });
  });

  it("says why the API refused it, and gives back what was typed", async () => {
    const { outcome } = await open(
      {
        title: " Fix ",
        head: "bob:topic",
        head_repo: "demo-fork",
        base: "main",
        body: "  indented\n",
        draft: "on",
        maintainer_can_modify: "on",
      },
      () => json({ code: "validation_failed", detail: "No commits between main and topic." }, 422),
    );
    expect(outcome).toEqual({
      error: "No commits between main and topic.",
      submitted: {
        title: " Fix ",
        head: "bob:topic",
        head_repo: "demo-fork",
        base: "main",
        body: "  indented\n",
        draft: true,
        maintainer_can_modify: true,
      },
    });
  });

  it("refuses a post from another origin before reading it", async () => {
    const { context, calls } = fakeApi(() => json({}));
    const outcome = await compareAction({
      request: new Request(`${ORIGIN}/ada/demo/compare`, {
        method: "POST",
        headers: { Origin: "https://evil.example" },
        body: new URLSearchParams({ title: "x" }),
      }),
      context,
      params: repoParams,
    } as never).catch((e: unknown) => e);
    expect(outcome).toMatchObject({ init: { status: 403 } });
    expect(calls).toEqual([]);
  });
});
