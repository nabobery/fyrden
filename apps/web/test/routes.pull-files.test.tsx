// A pull request's files: the server lists them (with their review threads)
// and draws the start of the first one's hunks, leaving the rest out of the
// page, which loads them a page at a time from its own route; diff comments, replies, resolving and suggestions
// reach the API as it takes them; hostile file names and comments stay text.

import { type ComponentProps, use } from "react";
import { describe, expect, it, vi } from "vitest";
import { FileChanges, type Patches } from "../app/components/diff/file-changes.js";
import { PLAIN_DIFF_MAX_BYTES, PLAIN_DIFF_MAX_LINES } from "../app/components/diff/patch.js";
import { LineCommentForm, pickedLines } from "../app/components/diff/thread.js";
import { Drafts } from "../app/components/drafts.js";
import { type ReviewComment, sameComparison } from "../app/lib/pulls.js";
import { filesByPath, threadsOf } from "../app/lib/review-threads.server.js";
import { holdsSuggestion } from "../app/lib/suggestion.client.js";
import {
  action,
  INLINE_PATCHES_MAX_BYTES,
  loader,
  default as PullFiles,
  shouldRevalidate,
  styleHref,
  withStyle,
} from "../app/routes/repo.pull.files.js";
import { loader as patches } from "../app/routes/repo.pull.patches.js";
import { fakeApi, formPost, json, ORIGIN } from "./helpers/context.js";
import { api, pathOf, pullRequest, VIEWER } from "./helpers/pulls.js";
import { ACTIVE_TAG, escaped, HOSTILE, renderPage } from "./helpers/render.js";

const neverReady = new Promise<never>(() => {});
vi.mock("../app/components/diff/file-diff.client.js", () => ({ default: () => use(neverReady) }));

const params = { owner: "ada", repo: "demo", number: "7" };
const HEAD = "b".repeat(40);
const BASE = "a".repeat(40);

const file = (filename: string, extra: Record<string, unknown> = {}) => ({
  sha: "c".repeat(40),
  filename,
  status: "modified",
  additions: 1,
  deletions: 1,
  changes: 2,
  patch: "@@ -1 +1 @@\n-a\n+b\n",
  ...extra,
});

const filesPage = (files: unknown[], next: string | null = null) =>
  json({ files, merge_base_sha: BASE, head_sha: HEAD, truncated: false, next_cursor: next });

function comment(extra: Record<string, unknown>): ReviewComment {
  return {
    id: 1,
    pull_request_review_id: null,
    thread_id: 1,
    user: { id: "usr_a", login: "ada", type: "user" },
    performed_via_agents: [],
    performed_via_agent_actors: [],
    body: "hi",
    commit_id: HEAD,
    original_commit_id: HEAD,
    path: "a.ts",
    side: "RIGHT",
    line: 1,
    original_line: 1,
    start_line: null,
    start_side: null,
    outdated: false,
    resolved: false,
    created_at: 1,
    updated_at: 1,
    reactions: {
      total_count: 0,
      "+1": 0,
      "-1": 0,
      laugh: 0,
      confused: 0,
      heart: 0,
      hooray: 0,
      rocket: 0,
      eyes: 0,
    },
    ...extra,
  } as ReviewComment;
}

describe("the files page", () => {
  it("lists a page of files, only the first one's hunks with them, and their threads", async () => {
    const { context, calls } = api({
      "GET /api/repos/ada/demo/pulls/7": () => json(pullRequest()),
      "GET /api/repos/ada/demo/pulls/7/files": () =>
        filesPage(
          [
            file("b.bin", { patch: undefined, patch_omitted: "binary" }),
            file("a.ts"),
            file("c.ts", { patch: "@@ -8 +8 @@\n-c\n+d\n" }),
          ],
          "n2",
        ),
      "GET /api/repos/ada/demo/pulls/7/comments": () =>
        json({
          comments: [
            comment({ id: 1, thread_id: 1 }),
            comment({ id: 2, thread_id: 1, in_reply_to_id: 1, body: "reply" }),
            comment({ id: 3, thread_id: 2, path: "elsewhere.ts" }),
          ],
          next_cursor: null,
        }),
    });
    const data = await loader({
      request: new Request(`${ORIGIN}/ada/demo/pull/7/files?cursor=c1&style=split`),
      context,
      params,
    } as never);
    expect(calls.map(pathOf)).toContain(
      "GET /api/repos/ada/demo/pulls/7/files?per_page=30&cursor=c1",
    );
    expect(data.files.map((f) => [f.filename, f.hasPatch, "patch" in f])).toEqual([
      ["b.bin", false, false],
      ["a.ts", true, false],
      ["c.ts", true, false],
    ]);
    expect(data.firstPatch).toEqual({
      filename: "a.ts",
      patch: "@@ -1 +1 @@\n-a\n+b\n",
      cut: false,
    });
    expect([data.headSha, data.mergeBaseSha]).toEqual([HEAD, BASE]);
    expect(data.threads.map((t) => [t.id, t.comments.map((c) => c.id)])).toEqual([[1, [1, 2]]]);
    expect(data.diffStyle).toBe("split");
    expect(data.pages.next).toBe("/ada/demo/pull/7/files?cursor=n2&style=split");
    expect(data.inlinePatches).toEqual([
      { filename: "b.bin", patch: null },
      { filename: "a.ts", patch: "@@ -1 +1 @@\n-a\n+b\n" },
      { filename: "c.ts", patch: "@@ -8 +8 @@\n-c\n+d\n" },
    ]);
    const html = renderPage(PullFiles, "/ada/demo/pull/7/files?cursor=c1&style=split", data);
    expect(html.match(/class="plain-diff"/g)).toHaveLength(1);
    expect(html).not.toContain('class="patch-alternative"');
    expect(html).not.toContain("@@ -8 +8 @@");
  });

  it("omits inlinePatches when total UTF-8 patch bytes exceed the budget", async () => {
    const header = "@@ -0,0 +1 @@\n+";
    const fill = (targetBytes: number, char: string, charBytes: number) =>
      `${header}${char.repeat(Math.floor((targetBytes - header.length) / charBytes))}`;
    const exactPatch = fill(INLINE_PATCHES_MAX_BYTES, "a", 1);
    const overPatch = fill(INLINE_PATCHES_MAX_BYTES + 1, "é", 2);
    const overUtf8Only = `@@ -0,0 +1 @@\n+${"é".repeat(Math.floor((INLINE_PATCHES_MAX_BYTES - header.length) / 2) + 1)}`;

    const loadWith = async (patch: string) => {
      const { context } = api({
        "GET /api/repos/ada/demo/pulls/7": () => json(pullRequest()),
        "GET /api/repos/ada/demo/pulls/7/files": () => filesPage([file("big.ts", { patch })]),
        "GET /api/repos/ada/demo/pulls/7/comments": () => json({ comments: [], next_cursor: null }),
      });
      return loader({
        request: new Request(`${ORIGIN}/ada/demo/pull/7/files`),
        context,
        params,
      } as never);
    };

    expect(Buffer.byteLength(exactPatch)).toBe(INLINE_PATCHES_MAX_BYTES);
    const atLimit = await loadWith(exactPatch);
    expect(atLimit.inlinePatches).toEqual([{ filename: "big.ts", patch: exactPatch }]);

    expect(Buffer.byteLength(overPatch)).toBeGreaterThan(INLINE_PATCHES_MAX_BYTES);
    const over = await loadWith(overPatch);
    expect(over.inlinePatches).toBeNull();
    expect(JSON.stringify(over)).not.toContain("é".repeat(100));

    expect(overUtf8Only.length).toBeLessThan(INLINE_PATCHES_MAX_BYTES);
    expect(Buffer.byteLength(overUtf8Only)).toBeGreaterThan(INLINE_PATCHES_MAX_BYTES);
    const multibyteOver = await loadWith(overUtf8Only);
    expect(multibyteOver.inlinePatches).toBeNull();
  });

  it("issues pull, files and comments concurrently in one wave", async () => {
    const seen = new Set<string>();
    const expected = [
      "GET /api/repos/ada/demo/pulls/7",
      "GET /api/repos/ada/demo/pulls/7/files",
      "GET /api/repos/ada/demo/pulls/7/comments",
    ];
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const { context } = fakeApi(async (request) => {
      const key = `${request.method} ${new URL(request.url).pathname}`;
      seen.add(key);
      if (expected.every((want) => seen.has(want))) release();
      await gate;
      if (key.endsWith("/files")) return filesPage([file("a.ts")]);
      if (key.endsWith("/comments")) return json({ comments: [], next_cursor: null });
      return json(pullRequest());
    });
    const data = await loader({
      request: new Request(`${ORIGIN}/ada/demo/pull/7/files`),
      context,
      params,
    } as never);
    expect(seen).toEqual(new Set(expected));
    expect(data.files).toHaveLength(1);
  });

  it("preserves cursor and comments in style links, keeps pager style in sync, and skips revalidation for style-only changes", () => {
    const params = new URLSearchParams("cursor=c2&comments=8%3Ap2");
    expect(styleHref("/ada/demo/pull/7", params, "split")).toBe(
      "/ada/demo/pull/7/files?cursor=c2&comments=8%3Ap2&style=split",
    );
    expect(
      styleHref(
        "/ada/demo/pull/7",
        new URLSearchParams("cursor=c2&comments=8%3Ap2&style=split"),
        "unified",
      ),
    ).toBe("/ada/demo/pull/7/files?cursor=c2&comments=8%3Ap2");
    expect(styleHref("/ada/demo/pull/7", new URLSearchParams("style=split"), "unified")).toBe(
      "/ada/demo/pull/7/files",
    );

    const links = {
      first: "/ada/demo/pull/7/files?comments=8%3Ap2",
      next: "/ada/demo/pull/7/files?cursor=c3&comments=8%3Ap2&style=split",
    };
    expect(withStyle(links, "split")).toEqual({
      first: "/ada/demo/pull/7/files?comments=8%3Ap2&style=split",
      next: "/ada/demo/pull/7/files?cursor=c3&comments=8%3Ap2&style=split",
    });
    expect(withStyle(links, "unified")).toEqual({
      first: "/ada/demo/pull/7/files?comments=8%3Ap2",
      next: "/ada/demo/pull/7/files?cursor=c3&comments=8%3Ap2",
    });
    expect(withStyle({ first: null, next: null }, "split")).toEqual({ first: null, next: null });

    const at = (path: string) => new URL(`${ORIGIN}${path}`);
    const check = (from: string, to: string, formMethod?: "GET" | "POST", def = true) =>
      shouldRevalidate({
        currentUrl: at(from),
        nextUrl: at(to),
        ...(formMethod !== undefined && { formMethod }),
        currentParams: {},
        nextParams: {},
        defaultShouldRevalidate: def,
      });
    expect(
      check("/ada/demo/pull/7/files?cursor=c1", "/ada/demo/pull/7/files?cursor=c1&style=split"),
    ).toBe(false);
    expect(
      check(
        "/ada/demo/pull/7/files?cursor=c1",
        "/ada/demo/pull/7/files?cursor=c1",
        undefined,
        true,
      ),
    ).toBe(true);
    expect(
      check(
        "/ada/demo/pull/7/files?style=split&cursor=c1&comments=2%3A",
        "/ada/demo/pull/7/files?comments=2%3A&cursor=c1",
      ),
    ).toBe(false);
    expect(
      check(
        "/ada/demo/pull/7/files?cursor=c1",
        "/ada/demo/pull/7/files?cursor=c2",
        undefined,
        true,
      ),
    ).toBe(true);
    expect(
      check(
        "/ada/demo/pull/7/files?comments=1%3A",
        "/ada/demo/pull/7/files?comments=2%3A",
        undefined,
        true,
      ),
    ).toBe(true);
    expect(check("/ada/demo/pull/7/files", "/ada/demo/pull/7", undefined, true)).toBe(true);
    expect(
      check("/ada/demo/pull/7/files", "/ada/demo/pull/7/files?style=split", "POST", true),
    ).toBe(true);
    expect(check("/ada/demo/pull/7/files", "/ada/demo/pull/7/files?cursor=c2", "GET", false)).toBe(
      false,
    );
  });

  it("sends no more of the first file's hunks than a plain diff may hold", async () => {
    const sent = async (patch: string) => {
      const { context } = api({
        "GET /api/repos/ada/demo/pulls/7": () => json(pullRequest()),
        "GET /api/repos/ada/demo/pulls/7/files": () => filesPage([file("a.ts", { patch })]),
        "GET /api/repos/ada/demo/pulls/7/comments": () => json({ comments: [], next_cursor: null }),
      });
      const data = await loader({
        request: new Request(`${ORIGIN}/ada/demo/pull/7/files`),
        context,
        params,
      } as never);
      return data.firstPatch;
    };
    const long = await sent(`@@ -0,0 +1,3000 @@\n${"+line\n".repeat(3000)}`);
    expect(long?.cut).toBe(true);
    expect(long?.patch.match(/\n/g)).toHaveLength(PLAIN_DIFF_MAX_LINES);
    const wide = await sent(`@@ -0,0 +1,100 @@\n${`+${"é".repeat(500)}\n`.repeat(100)}`);
    expect(wide?.cut).toBe(true);
    const bytes = Buffer.byteLength(wide?.patch ?? "");
    expect(bytes).toBeLessThanOrEqual(PLAIN_DIFF_MAX_BYTES);
    expect(bytes).toBeGreaterThan(PLAIN_DIFF_MAX_BYTES - 1002);
    expect(await sent(`@@ -0,0 +1 @@\n+${"x".repeat(1024 * 1024)}`)).toBeNull();
  });

  it("reads one page of review comments a navigation, within a source budget, losing none", async () => {
    // Bodies of 64 KiB: eight fit the budget of 512 KiB.
    const body = "x".repeat(64 * 1024);
    const all = Array.from({ length: 30 }, (_, i) =>
      comment({ id: i + 1, thread_id: i + 1, body: `${i + 1}${body}` }),
    );
    const read: string[] = [];
    const { context, calls } = api({
      "GET /api/repos/ada/demo/pulls/7": () => json(pullRequest()),
      "GET /api/repos/ada/demo/pulls/7/files": () => filesPage([file("a.ts")]),
      "GET /api/repos/ada/demo/pulls/7/comments": () => json({ comments: all, next_cursor: "p2" }),
    });
    const shown: number[] = [];
    const shownAfter: number[] = [];
    let at: string | null = null;
    for (let navigation = 0; navigation < 10; navigation++) {
      const query: string = at ? `?comments=${encodeURIComponent(at)}` : "";
      const before = calls.length;
      const data = await loader({
        request: new Request(`${ORIGIN}/ada/demo/pull/7/files${query}`),
        context,
        params,
      } as never);
      const asked = calls
        .slice(before)
        .map(pathOf)
        .filter((p) => p.includes("/comments"));
      expect(asked).toHaveLength(1);
      read.push(...asked);
      const sent = data.threads.flatMap((t) => t.comments);
      expect(sent.reduce((n, c) => n + c.body.length, 0)).toBeLessThanOrEqual(512 * 1024);
      shown.push(...sent.map((c) => c.id));
      if (sent.length > 0) shownAfter.push(sent.at(-1)?.id as number);
      const next = data.threadPages.next;
      if (!next) break;
      at = new URL(`${ORIGIN}${next}`).searchParams.get("comments");
      if (at === ":p2") break;
    }
    expect(shown).toEqual(all.map((c) => c.id));
    expect(at).toBe(":p2");
    expect(read[0]).toBe("GET /api/repos/ada/demo/pulls/7/comments?per_page=30");
    // Each later navigation asks for the comments after the last one shown, never the API page
    // again (it may hold fewer of them by then).
    expect(read.slice(1)).toEqual(
      // (the last page's goes on to the API's next page instead)
      shownAfter
        .slice(0, -1)
        .map((id) => `GET /api/repos/ada/demo/pulls/7/comments?per_page=30&after=${id}`),
    );
  });

  it("skips no comment when one is deleted between navigations", async () => {
    const body = "x".repeat(64 * 1024);
    let live = Array.from({ length: 30 }, (_, i) => comment({ id: i + 1, thread_id: i + 1, body }));
    const { context } = api({
      "GET /api/repos/ada/demo/pulls/7": () => json(pullRequest()),
      "GET /api/repos/ada/demo/pulls/7/files": () => filesPage([file("a.ts")]),
      "GET /api/repos/ada/demo/pulls/7/comments": () => json({ comments: live, next_cursor: null }),
    });
    const navigate = async (at: string | null) => {
      const query = at ? `?comments=${encodeURIComponent(at)}` : "";
      const data = await loader({
        request: new Request(`${ORIGIN}/ada/demo/pull/7/files${query}`),
        context,
        params,
      } as never);
      const next = data.threadPages.next;
      return {
        ids: data.threads.flatMap((t) => t.comments.map((c) => c.id)),
        at: next ? new URL(`${ORIGIN}${next}`).searchParams.get("comments") : null,
      };
    };
    const first = await navigate(null);
    expect(first.ids).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
    live = live.filter((c) => c.id !== 2 && c.id !== 12);
    const second = await navigate(first.at);
    expect(second.ids).toEqual([9, 10, 11, 13, 14, 15, 16, 17]);
  });

  it("sends review comments as their Markdown source, never rendered", async () => {
    const { context } = api({
      "GET /api/repos/ada/demo/pulls/7": () => json(pullRequest()),
      "GET /api/repos/ada/demo/pulls/7/files": () => filesPage([file("a.ts")]),
      "GET /api/repos/ada/demo/pulls/7/comments": () =>
        json({ comments: [comment({ body: "**bold**" })], next_cursor: null }),
    });
    const data = await loader({
      request: new Request(`${ORIGIN}/ada/demo/pull/7/files`),
      context,
      params,
    } as never);
    expect(data.threads[0]?.comments[0]?.body).toBe("**bold**");
    expect(JSON.stringify(data)).not.toContain("<strong>");
    expect(data.threadPages.next).toBeNull();
  });

  it("shows a renamed file's old-side threads with it", () => {
    const files = filesByPath([
      { filename: "new.ts", previous_filename: "old.ts" },
      { filename: "other.ts" },
    ]);
    const threads = threadsOf(
      [
        comment({ id: 1, thread_id: 1, path: "old.ts", side: "LEFT" }),
        comment({ id: 2, thread_id: 2, path: "new.ts", side: "RIGHT" }),
        comment({ id: 3, thread_id: 3, path: "gone.ts" }),
      ],
      pullRequest() as never,
      files,
    );
    expect(threads.map((t) => [t.path, t.file])).toEqual([
      ["old.ts", "new.ts"],
      ["new.ts", "new.ts"],
    ]);
    expect(
      filesByPath([{ filename: "a.ts" }, { filename: "b.ts", previous_filename: "a.ts" }]).get(
        "a.ts",
      ),
    ).toBe("a.ts");
  });

  it("reviews the head it shows, and says when that is older than the pull request's", () => {
    const old = "d".repeat(40);
    const html = renderPage(PullFiles, "/ada/demo/pull/7/files?cursor=c", {
      owner: "ada",
      repo: "demo",
      pull: pullRequest(),
      viewer: "usr_other",
      cursor: "c",
      files: [],
      headSha: old,
      mergeBaseSha: BASE,
      truncated: false,
      pages: { next: null, first: null },
      threads: [],
      threadPages: { next: null, first: null },
      diffStyle: "unified",
    });
    expect(html).toContain(`name="commit_id" value="${old}"`);
    expect(html).not.toContain(`name="commit_id" value="${HEAD}"`);
    expect(html).toContain("These are the changes of an older head");
    expect(html).toContain('href="/ada/demo/pull/7/files"');
  });

  it("takes a page of patches only for the comparison it listed", () => {
    const listed = { headSha: HEAD, mergeBaseSha: BASE };
    expect(sameComparison({ head_sha: HEAD, merge_base_sha: BASE }, listed)).toBe(true);
    expect(sameComparison({ head_sha: "d".repeat(40), merge_base_sha: BASE }, listed)).toBe(false);
    expect(sameComparison({ head_sha: HEAD, merge_base_sha: "d".repeat(40) }, listed)).toBe(false);
  });

  it("serves a page's patches alone, never cached", async () => {
    const { context, calls } = api({
      "GET /api/repos/ada/demo/pulls/7/files": () =>
        filesPage([file("a.ts"), file("b.bin", { patch: undefined, patch_omitted: "binary" })]),
    });
    const response = (await patches({
      request: new Request(`${ORIGIN}/ada/demo/pull/7/files/patches?cursor=c%2B1`),
      context,
      params,
    } as never)) as Response;
    expect(calls.map(pathOf)).toEqual([
      "GET /api/repos/ada/demo/pulls/7/files?per_page=30&cursor=c%2B1",
    ]);
    expect(response.headers.get("Cache-Control")).toBe("private, no-store");
    expect(await response.json()).toEqual({
      head_sha: HEAD,
      merge_base_sha: BASE,
      patches: [
        { filename: "a.ts", patch: "@@ -1 +1 @@\n-a\n+b\n" },
        { filename: "b.bin", patch: null },
      ],
    });
  });

  it("shows hostile file names, comments and authors as text", () => {
    const thread = threadsOf(
      [
        comment({
          path: HOSTILE,
          body: `${HOSTILE}\n\n<iframe src=javascript:alert(7)>`,
          user: { id: HOSTILE, login: HOSTILE, type: "user" },
        }),
      ],
      pullRequest() as never,
      new Map([[HOSTILE, HOSTILE]]),
    );
    const html = renderPage(PullFiles, "/ada/demo/pull/7/files", {
      owner: "ada",
      repo: "demo",
      pull: pullRequest({ title: HOSTILE }),
      viewer: VIEWER,
      cursor: null,
      files: [
        {
          ...file(HOSTILE, { previous_filename: HOSTILE, status: "renamed" }),
          patch: undefined,
          hasPatch: true,
        },
        { ...file("x"), patch: undefined, hasPatch: false, patch_omitted: "too_large" },
      ],
      headSha: HEAD,
      mergeBaseSha: BASE,
      truncated: true,
      pages: { next: null, first: null },
      threads: thread,
      threadPages: { next: null, first: null },
      diffStyle: "unified",
    });
    expect(html).not.toMatch(ACTIVE_TAG);
    expect(html).toContain(escaped(HOSTILE));
    expect(html).toContain("Loading changes");
    expect(html).toContain("Comments on this file");
    expect(html).toContain("This file is too large to compare here.");
    expect(html).toContain("only the first 3,000 are listed");
  });
});

describe("the files' totals", () => {
  const summaryOf = (files: unknown[]) => {
    const html = renderPage(PullFiles, "/ada/demo/pull/7/files", {
      owner: "ada",
      repo: "demo",
      pull: pullRequest(),
      viewer: VIEWER,
      cursor: null,
      files,
      headSha: HEAD,
      mergeBaseSha: BASE,
      truncated: false,
      pages: { next: null, first: null },
      threads: [],
      threadPages: { next: null, first: null },
      diffStyle: "unified",
    });
    const summary = /<p class="files-summary">([\s\S]*?)<\/p>/.exec(html)?.[1] ?? "";
    return summary
      .replace(/<!-- -->/g, "")
      .replace(/<[^>]+>/g, " ")
      .replace(/\s+/g, " ")
      .replace(/ ,/g, ",")
      .trim();
  };
  const shown = (name: string, extra: Record<string, unknown> = {}) => ({
    ...file(name, { additions: 3, deletions: 2, ...extra }),
    patch: undefined,
    hasPatch: !("patch_omitted" in extra),
  });
  const uncounted = (name: string, reason: string) =>
    shown(name, { additions: 0, deletions: 0, patch_omitted: reason });

  it("counts the lines of every file, a patch too large to show included", () => {
    expect(
      summaryOf([
        shown("a"),
        shown("b", { additions: 7, deletions: 0, patch_omitted: "patch_too_large" }),
      ]),
    ).toMatch(/^2 files changed 10 additions, 2 deletions Comparing/);
  });

  it("says which files its line totals leave out", () => {
    expect(summaryOf([shown("a"), uncounted("b", "too_large"), uncounted("c", "budget")])).toMatch(
      /^3 files changed 3 additions, 2 deletions, not counting 2 files Comparing/,
    );
  });

  it("claims no line totals when no file's lines were counted", () => {
    const summary = summaryOf([uncounted("a", "too_large")]);
    expect(summary).toMatch(/^1 file changed Changed lines not counted Comparing/);
    expect(summary).not.toMatch(/addition|deletion/);
  });
});

describe("a file named only by whitespace", () => {
  const draw = (files: unknown[]) =>
    renderPage(PullFiles, "/ada/demo/pull/7/files", {
      owner: "ada",
      repo: "demo",
      pull: pullRequest(),
      viewer: VIEWER,
      cursor: null,
      files: files.map((f) => ({ ...(f as object), patch: undefined, hasPatch: true })),
      headSha: HEAD,
      mergeBaseSha: BASE,
      truncated: false,
      pages: { next: null, first: null },
      threads: [],
      threadPages: { next: null, first: null },
      diffStyle: "unified",
    });

  it("is named escaped in the index and its heading, as its path does", () => {
    const html = draw([file(" "), file("src/ "), file("a/ /b", { previous_filename: " /b" })]);
    const named = (index: number, title: string, name: string) =>
      `<a href="#file-${index}" title="${title}"><span class="visually-hidden">${name}</span>`;
    expect(html).toContain(named(0, "%20", "%20"));
    expect(html).toContain(named(1, "src/%20", "%20"));
    expect(html).toContain("<summary>a/%20</summary>");
    expect(html).toContain(named(2, "a/%20/b", "b"));
    expect(html).toContain(
      '<h3 id="file-0-name" class="file-name"><span class="path-base">%20</span></h3>',
    );
    expect(html).toContain(
      '<h3 id="file-1-name" class="file-name"><span class="path-folder">src/</span><span class="path-base">%20</span></h3>',
    );
    expect(html).toMatch(
      /<h3 id="file-2-name" class="file-name"><span class="path-folder">%20\/b<\/span> →/,
    );
  });
});

describe("a file's changes before the renderer draws them", () => {
  const PATCH = "@@ -7,3 +7,3 @@ <b>\n same\n-old <i>\n+new\n end\n\\ No newline at end of file\n";
  const changes = (extra: Partial<ComponentProps<typeof FileChanges>>) =>
    renderPage(
      () => (
        <Drafts viewer={VIEWER} page="/ada/demo/pull/7">
          <FileChanges
            file={{ ...file("a.ts"), hasPatch: true } as never}
            patches={{ state: "loading" }}
            preview={undefined}
            near={false}
            threads={[]}
            viewer={VIEWER}
            canAct
            headSha={HEAD}
            mergeBaseSha={BASE}
            diffStyle="unified"
            onPick={() => {}}
            {...extra}
          />
        </Drafts>
      ),
      "/ada/demo/pull/7/files",
      null,
    );
  const rows = (html: string) =>
    [
      ...html.matchAll(
        /<span class="plain-diff-line" data-kind="(\w+)">(?:<span class="plain-diff-numbers">([^<]*)<\/span>)?<span class="plain-diff-text">([^<]*)<\/span>/g,
      ),
    ].map((m) => m.slice(1));
  const drawn = [
    ["hunk", undefined, "@@ -7,3 +7,3 @@ &lt;b&gt;"],
    ["context", "7 7", " same"],
    ["removed", "8  ", "-old &lt;i&gt;"],
    ["added", "  8", "+new"],
    ["context", "9 9", " end"],
    ["note", "   ", "\\ No newline at end of file"],
  ];
  const loaded = (patch: string): Patches => ({
    state: "loaded",
    byName: new Map([["a.ts", patch]]),
  });

  it("are the numbered lines sent with the page, while its patches load or fail to", () => {
    const preview = { patch: PATCH, cut: false };
    expect(rows(changes({ preview }))).toEqual(drawn);
    const failed = changes({ preview, patches: { state: "failed" } });
    expect(failed).toContain("could not be loaded");
    expect(rows(failed)).toEqual(drawn);
    expect(changes({})).toContain("Loading changes…");
  });

  it("give way to a reload when the pull request moved on", () => {
    const html = changes({ preview: { patch: PATCH, cut: false }, patches: { state: "stale" } });
    expect(html).toContain("The pull request changed since this page was loaded.");
    expect(html).toContain(">Reload</button>");
    expect(rows(html)).toEqual([]);
  });

  it("are the loaded patch's lines and its threads, whichever file it is, until it is drawn", () => {
    const threads = threadsOf(
      [comment({ body: "on a line" })],
      pullRequest() as never,
      new Map([["a.ts", "a.ts"]]),
    );
    const html = changes({ patches: loaded(PATCH), near: true, threads });
    expect(rows(html)).toEqual(drawn);
    expect(html).toContain("on a line");
    expect(html).not.toMatch(/Drawing/);
    expect(changes({ patches: loaded(PATCH) })).toContain("when you scroll to them");
  });

  it("never draw more rows than the bound, and say so", () => {
    // The hunk's own header, from the top of the file, counts and is not drawn.
    const patch = `@@ -0,0 +1,3000 @@\n${"+line\n".repeat(3000)}`;
    const html = changes({ patches: loaded(patch), near: true });
    expect(rows(html)).toHaveLength(PLAIN_DIFF_MAX_LINES - 1);
    expect(html).toContain("Only the start of these changes is shown");
    expect(changes({ patches: loaded(PATCH), near: true })).not.toContain("Only the start");
  });
});

describe("the files page as served", () => {
  const served = (extra: Record<string, unknown> = {}) =>
    renderPage(PullFiles, "/ada/demo/pull/7/files", {
      owner: "ada",
      repo: "demo",
      pull: pullRequest(),
      viewer: VIEWER,
      cursor: null,
      files: [file("src/a.ts"), file("src/lib/b.ts", { status: "added" }), file("c.ts")].map(
        (f) => ({ ...f, patch: undefined, hasPatch: true }),
      ),
      firstPatch: { filename: "src/a.ts", patch: "@@ -1 +1 @@\n-a\n+b\n", cut: false },
      headSha: HEAD,
      mergeBaseSha: BASE,
      truncated: false,
      pages: { next: null, first: null },
      threads: [],
      threadPages: { next: null, first: null },
      diffStyle: "unified",
      ...extra,
    });

  it("holds the first file's changes, and no other's", () => {
    const html = served();
    expect(html).not.toMatch(/Drawing/);
    expect(html.match(/class="plain-diff"/g)).toHaveLength(1);
    expect(html).toMatch(
      /aria-label="Changes to src\/a\.ts" tabindex="0"><pre class="plain-diff">/i,
    );
    expect(html.match(/Loading changes…/g)).toHaveLength(2);
  });

  it("names a review comment's author and agents by handle, never by id", () => {
    const threads = threadsOf(
      [
        comment({
          path: "src/a.ts",
          performed_via_agents: ["agt_atlas"],
          performed_via_agent_actors: [{ id: "agt_atlas", login: "atlas-bot", type: "agent" }],
        }),
      ],
      pullRequest() as never,
      new Map([["src/a.ts", "src/a.ts"]]),
    );
    const html = served({ threads });
    expect(html).toContain('<span class="identity-handle" title="atlas-bot">atlas-bot</span>');
    expect(html).toContain("acting for");
    expect(html).toContain('<span class="identity-handle" title="ada">ada</span>');
    expect(html).not.toMatch(/usr_a\b|agt_atlas/);
  });

  it("nests the files by folder, each with its status as a letter read in words and an unread Viewed mark", () => {
    const nav = /<nav aria-label="Changed files"[\s\S]*?<\/nav>/.exec(served())?.[0] ?? "";
    expect([...nav.matchAll(/<summary>([^<]*)<\/summary>/g)].map((m) => m[1])).toEqual([
      "Files",
      "src",
      "lib",
    ]);
    expect([...nav.matchAll(/<a href="([^"]*)" title="([^"]*)"/g)].map((m) => m.slice(1))).toEqual([
      ["#file-0", "src/a.ts"],
      ["#file-1", "src/lib/b.ts"],
      ["#file-2", "c.ts"],
    ]);
    expect(nav.match(/<details[^>]* open=""/g)).toHaveLength(3);
    expect(nav).toContain(
      'data-status="added" data-brief="true" title="added"><span aria-hidden="true">A</span><span class="visually-hidden">added</span>',
    );
    expect(nav).toMatch(/<input type="checkbox" aria-label="Viewed src\/a\.ts" disabled=""\/>/);
  });

  it("offers to jump to the review only where there is a form for one", () => {
    const link = 'href="#submit-review"';
    expect(served()).toContain(link);
    expect(served()).toContain('id="submit-review"');
    for (const html of [
      served({ viewer: null }),
      served({ pull: pullRequest({ state: "closed" }) }),
    ]) {
      expect(html).not.toContain(link);
      expect(html).not.toContain('id="submit-review"');
    }
  });
});

describe("a line comment's lines", () => {
  const drawn = (pick: ComponentProps<typeof LineCommentForm>["pick"]) =>
    renderPage(
      () => (
        <Drafts viewer={VIEWER} page="/ada/demo/pull/7">
          <LineCommentForm
            path="a.ts"
            headSha={HEAD}
            mergeBaseSha={BASE}
            pick={pick}
            open
            onToggle={() => {}}
          />
        </Drafts>
      ),
      "/ada/demo/pull/7/files",
      null,
    );

  it("are drawn by the server in the open, never folded where no script can unfold a refused field", () => {
    for (const pick of [null, { side: "RIGHT" as const, start: 3, end: 5 }]) {
      const html = drawn(pick);
      expect(html).not.toContain('<details class="disclosure line-fields"');
      expect(html).toMatch(/<fieldset class="line-fields"><legend[^>]*>Lines<\/legend>/);
      expect(html).toMatch(/<input[^>]*required=""[^>]*name="line"/);
    }
    expect(drawn({ side: "RIGHT", start: 3, end: 5 })).toMatch(/name="line"[^>]*value="5"/);
  });

  it("are named only when they could be sent", () => {
    const right = { side: "RIGHT" as const };
    expect(pickedLines({ ...right, start: "", line: "4" })).toBe("new line 4");
    expect(pickedLines({ ...right, start: "4", line: "4" })).toBe("new line 4");
    expect(pickedLines({ ...right, start: "9", line: "10" })).toBe("new lines 9–10");
    for (const [start, line] of [
      ["", ""],
      ["3", ""],
      ["", "0"],
      ["", "1.5"],
      ["", "1e3"],
      ["-1", "4"],
      ["5", "4"],
    ] as const)
      expect(pickedLines({ ...right, start, line }), `${start}-${line}`).toBeNull();
  });
});

describe("a review thread", () => {
  const pull = { state: "open" as const, head: { ref: "topic", sha: HEAD } };
  const suggestion = "```suggestion\nnew line\n```";

  it("marks a comment as on the current head's side only there, while open, without reading its body", () => {
    const onHead = (
      c: Record<string, unknown>,
      p: typeof pull | { state: "closed"; head: typeof pull.head } = pull,
    ) =>
      threadsOf([comment({ body: suggestion, ...c })], p, new Map([["a.ts", "a.ts"]]))[0]
        ?.comments[0]?.onHead;
    expect(onHead({})).toBe(true);
    expect(onHead({ side: "LEFT" })).toBe(false);
    expect(onHead({ commit_id: "d".repeat(40) })).toBe(false);
    expect(onHead({ outdated: true, line: null })).toBe(false);
    expect(onHead({}, { state: "closed", head: pull.head })).toBe(false);
    expect(onHead({ body: "no suggestion" })).toBe(true);
  });

  it("finds a suggestion in the browser as the API reads them", () => {
    expect(holdsSuggestion(suggestion)).toBe(true);
    expect(holdsSuggestion("no suggestion")).toBe(false);
    expect(holdsSuggestion("```suggestion\nunclosed")).toBe(false);
    expect(holdsSuggestion("<div>\n```suggestion\nx\n```")).toBe(false);
  });

  it("keeps an outdated thread's lines off the diff", () => {
    const [thread] = threadsOf(
      [comment({ outdated: true, line: null, original_line: 5, start_line: 3 })],
      pull,
      new Map([["a.ts", "a.ts"]]),
    );
    expect(thread).toMatchObject({ line: null, startLine: null, originalLine: 5, outdated: true });
  });
});

describe("diff comments", () => {
  async function act(fields: Record<string, string>) {
    const { context, calls } = api({
      "POST /api/repos/ada/demo/pulls/7/comments": () => json({ id: 1 }, 201),
      "PUT /api/repos/ada/demo/pulls/7/threads/4/resolution": () => json({ id: 4 }),
      "DELETE /api/repos/ada/demo/pulls/7/threads/4/resolution": () => json({ id: 4 }),
      "POST /api/repos/ada/demo/pulls/7/suggestions/apply": () => json({}, 201),
    });
    const outcome = await action({
      request: formPost("/ada/demo/pull/7/files", { viewer: VIEWER, ...fields }),
      context,
      params,
    } as never);
    const sent = calls.find((c) => c.method !== "GET");
    const text = sent ? await sent.text() : "";
    return { outcome, call: sent && pathOf(sent), body: text ? JSON.parse(text) : undefined };
  }

  const line = { intent: "comment", body: "nit", path: "dir/a b.ts", commit_id: HEAD };

  it("comment on a line or a range, on either side", async () => {
    expect(await act({ ...line, side: "RIGHT", line: "4" })).toEqual({
      outcome: { ok: "comment" },
      call: "POST /api/repos/ada/demo/pulls/7/comments",
      body: { body: "nit", commit_id: HEAD, path: "dir/a b.ts", line: 4, side: "RIGHT" },
    });
    expect((await act({ ...line, side: "LEFT", start_line: "2", line: "4" })).body).toEqual({
      body: "nit",
      commit_id: HEAD,
      path: "dir/a b.ts",
      line: 4,
      side: "LEFT",
      start_line: 2,
      start_side: "LEFT",
    });
    expect(
      (await act({ ...line, side: "RIGHT", start_line: "4", line: "4" })).body,
    ).not.toHaveProperty("start_line");
  });

  it("on a renamed file's old side name its old path, and its new side its new path", async () => {
    const renamed = { ...line, path: "new.ts", previous_path: "old.ts", line: "2" };
    expect((await act({ ...renamed, side: "LEFT" })).body).toMatchObject({
      path: "old.ts",
      side: "LEFT",
    });
    expect((await act({ ...renamed, side: "RIGHT" })).body).toMatchObject({
      path: "new.ts",
      side: "RIGHT",
    });
    expect((await act({ ...line, side: "LEFT", line: "2" })).body).toMatchObject({
      path: "dir/a b.ts",
    });
  });

  it("come back, refused, with their fields and why, to a page drawn without a script", async () => {
    const { context } = api({
      "POST /api/repos/ada/demo/pulls/7/comments": () =>
        json({ code: "invalid", detail: "Line 99 is not in the diff." }, 422),
    });
    const outcome = await action({
      request: formPost("/ada/demo/pull/7/files", {
        viewer: VIEWER,
        ...line,
        merge_base_sha: BASE,
        side: "RIGHT",
        line: "99",
      }),
      context,
      params,
    } as never);
    expect(outcome).toEqual({
      error: "Line 99 is not in the diff.",
      lineComment: {
        error: "Line 99 is not in the diff.",
        path: "dir/a b.ts",
        side: "RIGHT",
        start: "",
        line: "99",
        body: "nit",
        head: HEAD,
        base: BASE,
        viewer: VIEWER,
      },
    });
    const pageOf = (
      answer: unknown,
      files = [{ ...file("dir/a b.ts"), patch: undefined, hasPatch: true }],
    ) =>
      renderPage(
        PullFiles,
        "/ada/demo/pull/7/files",
        {
          owner: "ada",
          repo: "demo",
          pull: pullRequest(),
          viewer: VIEWER,
          viewerKnown: true,
          cursor: null,
          files,
          headSha: HEAD,
          mergeBaseSha: BASE,
          truncated: false,
          pages: { next: null, first: null },
          threads: [],
          threadPages: { next: null, first: null },
          diffStyle: "unified",
        },
        answer,
      ).replaceAll("<!-- -->", "");
    const html = pageOf(outcome);
    expect(html).toMatch(/<details class="line-comment" open=""[^>]*>/);
    expect(html).toContain('<p class="error" role="alert">Line 99 is not in the diff.</p>');
    expect(html).toMatch(/name="line" value="99"/);
    expect(html).toMatch(/<textarea[^>]*name="body"[^>]*>nit<\/textarea>/);
    const refused = (outcome as unknown as { lineComment: Record<string, string> }).lineComment;
    const moved = pageOf({
      ...(outcome as object),
      lineComment: { ...refused, head: "c".repeat(40) },
    });
    expect(moved).toContain("The pull request moved to");
    expect(moved).toMatch(/name="line" value=""/);
    expect(moved).toMatch(/<textarea[^>]*name="body"[^>]*>nit<\/textarea>/);
    const another = pageOf({
      ...(outcome as object),
      lineComment: { ...refused, viewer: "usr_other" },
    });
    expect(another).not.toContain("nit</textarea>");
    expect(another).not.toContain("Line 99 is not in the diff.");
    // A push took the file out of the comparison before the answer came back.
    const elsewhere = [{ ...file("other.ts"), patch: undefined, hasPatch: true }];
    const gone = pageOf(outcome, elsewhere);
    expect(gone).toContain("Line 99 is not in the diff.");
    expect(gone).toContain("<code>dir/a b.ts</code> is kept here");
    expect(gone.match(/>nit<\/textarea>/g)).toHaveLength(1);
    expect(gone).toMatch(/<textarea[^>]*readOnly=""[^>]*>nit<\/textarea>/);
    const goneAll = pageOf(outcome, []);
    expect(goneAll).toContain("Line 99 is not in the diff.");
    expect(goneAll).toMatch(/<textarea[^>]*readOnly=""[^>]*>nit<\/textarea>/);
    const goneAnother = pageOf(
      { ...(outcome as object), lineComment: { ...refused, viewer: "usr_other" } },
      elsewhere,
    );
    expect(goneAnother).not.toContain("nit</textarea>");
    expect(goneAnother).not.toContain("Line 99 is not in the diff.");
    // The merge base moved, the head did not: old-side lines are asked for again, new-side kept.
    const rebased = { ...refused, base: "e".repeat(40) };
    const left = pageOf({ ...(outcome as object), lineComment: { ...rebased, side: "LEFT" } });
    expect(left).toContain("The merge base moved to");
    expect(left).toMatch(/name="line" value=""/);
    expect(left).toMatch(/<textarea[^>]*name="body"[^>]*>nit<\/textarea>/);
    const right = pageOf({ ...(outcome as object), lineComment: rebased });
    expect(right).not.toContain("The merge base moved to");
    expect(right).toMatch(/name="line" value="99"/);
  });

  it("are refused without asking the API when their lines are not lines", async () => {
    for (const fields of [
      { ...line, line: "" },
      { ...line, line: "0" },
      { ...line, line: "1.5" },
      { ...line, line: "4", start_line: "5" },
      { ...line, line: "4", start_line: "x" },
      { ...line, line: "4", body: "  " },
    ]) {
      const { outcome, call } = await act(fields);
      expect(outcome, JSON.stringify(fields)).toHaveProperty("error");
      expect(call).toBeUndefined();
    }
  });

  it("reply, resolve, unresolve and apply suggestions", async () => {
    expect(await act({ intent: "reply", body: "ok", in_reply_to: "3" })).toMatchObject({
      call: "POST /api/repos/ada/demo/pulls/7/comments",
      body: { body: "ok", in_reply_to: 3 },
    });
    expect(await act({ intent: "resolve", thread_id: "4" })).toMatchObject({
      outcome: { ok: "resolve" },
      call: "PUT /api/repos/ada/demo/pulls/7/threads/4/resolution",
    });
    expect(await act({ intent: "unresolve", thread_id: "4" })).toMatchObject({
      outcome: { ok: "unresolve" },
      call: "DELETE /api/repos/ada/demo/pulls/7/threads/4/resolution",
    });
    expect(await act({ intent: "apply", comment_id: "9" })).toMatchObject({
      outcome: { ok: "apply" },
      call: "POST /api/repos/ada/demo/pulls/7/suggestions/apply",
      body: { comment_ids: [9] },
    });
    expect((await act({ intent: "resolve", thread_id: "../x" })).call).toBeUndefined();
  });
});

describe("the files page's forms", () => {
  it("send nothing from a page made for another viewer", async () => {
    const { context, calls } = api({});
    for (const fields of [
      { intent: "comment", body: "hi", line: "1", commit_id: "a".repeat(40), path: "a.ts" },
      { intent: "reply", body: "hi", comment_id: "3" },
      { intent: "resolve", thread_id: "3" },
      { intent: "review", event: "APPROVE", commit_id: "a".repeat(40) },
    ]) {
      const outcome = await action({
        request: formPost("/ada/demo/pull/7/files", { viewer: "usr_other", ...fields }),
        context,
        params,
      } as never);
      expect(outcome).toMatchObject({ error: expect.stringContaining("someone else") });
    }
    expect(calls.filter((c) => c.method !== "GET")).toEqual([]);
  });

  it("each carry the viewer they were made for", () => {
    const threads = threadsOf(
      [comment({ id: 1, thread_id: 1, path: "a.ts", body: "first" })],
      pullRequest() as never,
      new Map([["a.ts", "a.ts"]]),
    );
    const thread = renderPage(PullFiles, "/ada/demo/pull/7/files", {
      owner: "ada",
      repo: "demo",
      pull: pullRequest(),
      viewer: VIEWER,
      cursor: null,
      files: [{ ...file("a.ts"), patch: undefined, hasPatch: true }],
      headSha: HEAD,
      mergeBaseSha: BASE,
      truncated: false,
      pages: { next: null, first: null },
      threads,
      threadPages: { next: null, first: null },
      diffStyle: "unified",
    });
    expect(thread).toContain("first");
    const forms = thread.match(/<form[\s\S]*?<\/form>/g) ?? [];
    expect(forms.length).toBeGreaterThan(0);
    for (const form of forms)
      expect(form).toContain(`<input type="hidden" name="viewer" value="${VIEWER}"/>`);
  });
});
