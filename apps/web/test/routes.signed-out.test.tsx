// A visitor without the session cookie: the API is called with no
// credential (an anonymous read where the deployment serves them), a public
// repository's pages show no write control and lead to sign in, and a
// repository the API does not show (private or missing), or a refusal for
// want of a credential, sends the visitor to sign in as before.

import { describe, expect, it } from "vitest";
import { apiCall } from "../app/lib/api.server.js";
import Blob, { loader as blobLoader } from "../app/routes/repo.blob.js";
import { loader as commitsLoader } from "../app/routes/repo.commits.js";
import IssuePage, { loader as issueLoader } from "../app/routes/repo.issue.js";
import { loader as issuesLoader } from "../app/routes/repo.issues.js";
import RepoHome, { loader as repoLoader } from "../app/routes/repo.js";
import CodeOwnersPage, { loader as codeOwnersLoader } from "../app/routes/repo.pull.code-owners.js";
import Pull, { loader as pullLoader } from "../app/routes/repo.pull.js";
import Pulls, { loader as pullsLoader } from "../app/routes/repo.pulls.js";
import { loader as rawLoader } from "../app/routes/repo.raw.js";
import Tree, { loader as treeLoader } from "../app/routes/repo.tree.js";
import { fakeApi, json, ORIGIN } from "./helpers/context.js";
import { pullRequest, repo } from "./helpers/pulls.js";
import { base64, png } from "./helpers/raster.js";
import { renderPage, renderTab } from "./helpers/render.js";

const SESSION = "__Host-fyrden_session=s";
const PUBLIC_REPO = {
  ...repo,
  id: "rep_demo",
  visibility: "public",
  stargazers_count: 0,
  fork: false,
  is_template: false,
  permissions: { admin: false, maintain: false, push: false, triage: false, pull: true },
};
const ISSUE = {
  ...pullRequest({ number: 8, title: "Crash on start" }),
  id: 8,
  state_reason: null,
  duplicate_of: null,
  closed_by: null,
  version: 1,
};
const FILE = {
  type: "file",
  name: "a.txt",
  path: "a.txt",
  sha: "a".repeat(40),
  size: 3,
  encoding: "base64",
  content: btoa("hi\n"),
};

const IMAGE = {
  type: "file",
  name: "logo.png",
  path: "logo.png",
  sha: "b".repeat(40),
  size: png(3, 2).length,
  encoding: "base64",
  content: base64(png(3, 2)),
  download_url: `${ORIGIN}/api/repos/ada/demo/raw/logo.png?ref=${"c".repeat(40)}`,
};

/** The API as an anonymous visitor reads a public repository `ada/demo`. */
function publicApi(request: Request): Response {
  const url = new URL(request.url);
  const path = url.pathname.replace("/api/repos/ada/demo", "");
  if (url.pathname === "/auth/session") return json({ code: "unauthenticated" }, 401);
  if (!url.pathname.startsWith("/api/repos/ada/demo") || request.method !== "GET")
    return json({ code: "unauthenticated" }, 401);
  const replies: Record<string, unknown> = {
    "": PUBLIC_REPO,
    "/contents": { type: "dir", entries: [], next_cursor: null },
    "/contents/a.txt": FILE,
    "/contents/logo.png": IMAGE,
    "/contents/docs": { type: "dir", entries: [], next_cursor: null },
    "/commits": { commits: [], next_cursor: null },
    "/issues": { issues: [], next_cursor: null },
    "/readme": FILE,
    "/branches": {
      branches: [{ name: "main", commit: { sha: "a".repeat(40) } }],
      next_cursor: null,
    },
    "/tags": { tags: [], next_cursor: null },
    "/pulls": { pull_requests: [pullRequest()], next_cursor: null },
    "/pulls/7": pullRequest(),
    "/pulls/7/reviews": { reviews: [], next_cursor: null },
    "/issues/7/comments": { comments: [], next_cursor: null },
    "/issues/8": ISSUE,
    "/issues/8/comments": { comments: [], next_cursor: null },
  };
  const body = replies[path];
  return body === undefined ? json({ code: "not_found" }, 404) : json(body);
}

// biome-ignore lint/suspicious/noExplicitAny: each loader's own argument type
type Loader = (args: any) => Promise<unknown>;

const PAGES: readonly { name: string; loader: Loader; path: string; params: object }[] = [
  { name: "the repository's home", loader: repoLoader, path: "/ada/demo", params: {} },
  { name: "a folder", loader: treeLoader, path: "/ada/demo/tree/main/docs", params: {} },
  { name: "a file", loader: blobLoader, path: "/ada/demo/blob/main/a.txt", params: {} },
  { name: "the history", loader: commitsLoader, path: "/ada/demo/commits", params: {} },
  { name: "the pull requests", loader: pullsLoader, path: "/ada/demo/pulls", params: {} },
  { name: "a pull request", loader: pullLoader, path: "/ada/demo/pull/7", params: { number: "7" } },
  { name: "the issues", loader: issuesLoader, path: "/ada/demo/issues", params: {} },
  { name: "an issue", loader: issueLoader, path: "/ada/demo/issues/8", params: { number: "8" } },
];

async function load(
  loader: Loader,
  path: string,
  params: object,
  answer: (r: Request) => Response,
  cookie?: string,
): Promise<{ value?: unknown; thrown?: unknown; calls: Request[] }> {
  const { context, calls } = fakeApi(answer);
  const request = new Request(`${ORIGIN}${path}`, cookie ? { headers: { Cookie: cookie } } : {});
  const outcome = await loader({
    request,
    context,
    params: { owner: "ada", repo: "demo", ...params },
  }).then(
    (value) => ({ value }),
    (thrown: unknown) => ({ thrown }),
  );
  return { ...outcome, calls };
}

const signInFor = (path: string) => `/auth/sign-in?return_to=${encodeURIComponent(path)}`;

/** The prompt where the conversation's form would be, as the server writes it. */
const signInHere = (path: string) =>
  `<a href="${signInFor(path)}">Sign in</a> <!-- -->to join this conversation.`;

describe("a visitor without the session cookie", () => {
  it("calls the API with no session header, and with it only beside the session cookie", async () => {
    for (const [cookie, header] of [
      [undefined, null],
      ["other=1", null],
      [`other=1; ${SESSION}`, "1"],
    ] as const) {
      const { context, calls } = fakeApi(() => json({}));
      await apiCall(
        context,
        new Request(`${ORIGIN}/ada/demo`, cookie ? { headers: { Cookie: cookie } } : {}),
        "GET",
        "/repos/ada/demo",
      );
      expect([cookie, calls[0]?.headers.get("X-Fyrden-Session") ?? null]).toEqual([cookie, header]);
    }
  });

  it.each(PAGES)(
    "is sent to sign in from $name of a repository the API does not show",
    async ({ loader, path, params }) => {
      const hidden = await load(loader, path, params, () =>
        json({ code: "repo_not_found", detail: "No repository ada/demo was found." }, 404),
      );
      expect((hidden.thrown as Response).headers.get("Location")).toBe(signInFor(path));
      expect((hidden.thrown as Response).headers.get("X-Remix-Reload-Document")).toBe("true");
      expect(hidden.calls.every((c) => c.headers.get("X-Fyrden-Session") === null)).toBe(true);
    },
  );

  it.each(PAGES)(
    "is sent to sign in from $name where the deployment serves no anonymous reads",
    async ({ loader, path, params }) => {
      const refused = await load(loader, path, params, () =>
        json({ code: "unauthenticated" }, 401),
      );
      expect((refused.thrown as Response).headers.get("Location")).toBe(signInFor(path));
      expect((refused.thrown as Response).headers.get("X-Remix-Reload-Document")).toBe("true");
    },
  );

  it.each(PAGES)("reads $name of a public repository", async ({ loader, path, params }) => {
    const shown = await load(loader, path, params, publicApi);
    expect(shown.thrown ?? null).toBeNull();
    expect(shown.calls.some((c) => c.headers.get("X-Fyrden-Session") !== null)).toBe(false);
  });
});

describe("a signed-in visitor", () => {
  it("still sees the 404 of a repository the API does not show", async () => {
    const hidden = await load(
      pullLoader,
      "/ada/demo/pull/7",
      { number: "7" },
      (r) =>
        new URL(r.url).pathname === "/auth/session"
          ? json({ user: { id: "usr_viewer", handle: "viewer" } })
          : json({ code: "repo_not_found", detail: "No repository ada/demo was found." }, 404),
      SESSION,
    );
    expect(hidden.thrown).toMatchObject({ init: { status: 404 } });
  });
});

describe("a public repository's pages, signed out", () => {
  const page = async (loader: Loader, path: string, params: object = {}) => {
    const { value } = await load(loader, path, params, publicApi);
    return value;
  };

  it("shows a pull request's conversation, with no form and a way to sign in", async () => {
    const path = "/ada/demo/pull/7";
    const html = renderPage(
      Pull,
      path,
      await page(pullLoader, path, { number: "7" }),
      undefined,
      null,
    );
    expect(html).toContain("Add a feature");
    expect(html).toContain(signInHere(path));
    expect(html).not.toMatch(/<form[^>]*method="post"/i);
    expect(html).not.toContain("<textarea");
  });

  it("shows an issue, with no form and a way to sign in", async () => {
    const path = "/ada/demo/issues/8";
    const html = renderPage(
      IssuePage,
      path,
      await page(issueLoader, path, { number: "8" }),
      undefined,
      null,
    );
    expect(html).toContain("Crash on start");
    expect(html).toContain(signInHere(path));
    expect(html).not.toMatch(/<form[^>]*method="post"/i);
    expect(html).not.toContain("<textarea");
  });

  it("leads from the pull requests to sign in, not to a new one", async () => {
    const path = "/ada/demo/pulls";
    const html = renderTab(
      PUBLIC_REPO,
      Pulls,
      path,
      await page(pullsLoader, path),
      undefined,
      null,
    );
    expect(html).toContain(`href="${signInFor(path)}">Sign in to propose changes</a>`);
    expect(html).not.toContain('href="/ada/demo/compare"');
  });

  it("offers no file to add or edit", async () => {
    const home = renderPage(
      RepoHome,
      "/ada/demo",
      await page(repoLoader, "/ada/demo"),
      undefined,
      null,
    );
    expect(home).not.toContain("Add a file");
    expect(home).not.toMatch(/<form[^>]*method="post"/i);
    const tree = renderPage(
      Tree,
      "/ada/demo/tree/main/docs",
      await page(treeLoader, "/ada/demo/tree/main/docs"),
      undefined,
      null,
    );
    expect(tree).not.toContain("/edit/");
    const blob = renderPage(
      Blob,
      "/ada/demo/blob/main/a.txt",
      await page(blobLoader, "/ada/demo/blob/main/a.txt"),
      undefined,
      null,
    );
    expect(blob).toContain("hi");
    expect(blob).not.toContain("/edit/");
  });

  it("offers sign-in in place of an image's preview, whose bytes need a role", async () => {
    const path = "/ada/demo/blob/main/logo.png";
    const html = renderPage(Blob, path, await page(blobLoader, path), undefined, null);
    expect(html).toContain(
      `<a href="${signInFor(path)}">Sign in</a> <!-- -->to preview this image.`,
    );
    expect(html).not.toContain("<img");
    expect(html).not.toContain("can&#x27;t be previewed");
  });

  it("labels Raw as sign-in and keeps Copy only for whole text files when signed out", async () => {
    const wholePath = "/ada/demo/blob/main/a.txt";
    const wholeHtml = renderPage(
      Blob,
      wholePath,
      await page(blobLoader, wholePath),
      undefined,
      null,
    );
    expect(wholeHtml).toContain("Sign in for raw");
    expect(wholeHtml).toContain("Copy");

    const bigText = `${Array.from({ length: 2_001 }, (_, i) => `line ${i + 1}`).join("\n")}\n`;
    const bigFile = {
      type: "file",
      name: "big.txt",
      path: "big.txt",
      sha: "d".repeat(40),
      size: new TextEncoder().encode(bigText).length,
      encoding: "base64",
      content: btoa(bigText),
      download_url: `${ORIGIN}/api/repos/ada/demo/raw/big.txt?ref=${"c".repeat(40)}`,
    };
    const bigOutcome = await load(blobLoader, "/ada/demo/blob/main/big.txt", {}, (r) => {
      const p = new URL(r.url).pathname;
      if (p === "/api/repos/ada/demo/contents/big.txt") return json(bigFile);
      return publicApi(r);
    });
    const bigHtml = renderPage(
      Blob,
      "/ada/demo/blob/main/big.txt",
      bigOutcome.value,
      undefined,
      null,
    );
    expect(bigHtml).toContain("Sign in for raw");
    expect(bigHtml).not.toContain("Copy");
  });

  it("redirects raw document navigations on 401 and leaves fetch/img requests as 401", async () => {
    const { context } = fakeApi(() => json({ code: "unauthenticated" }, 401));
    const callRaw = (headers: HeadersInit): Promise<{ res?: Response; thrown?: unknown }> =>
      rawLoader({
        request: new Request(`${ORIGIN}/ada/demo/raw/main/a.txt/`, { headers }),
        context,
        params: { owner: "ada", repo: "demo", ref: "main", "*": "a.txt" },
      } as never).then(
        (res) => ({ res }),
        (thrown: unknown) => ({ thrown }),
      );

    for (const headers of [
      { "Sec-Fetch-Mode": "navigate" },
      { Accept: "text/html,application/xhtml+xml" },
    ]) {
      const out = await callRaw(headers);
      const res = out.thrown as Response;
      expect(res.status).toBe(302);
      expect(res.headers.get("Location")).toBe(signInFor("/ada/demo/raw/main/a.txt/"));
      expect(res.headers.get("X-Remix-Reload-Document")).toBe("true");
      expect(res.headers.get("Cache-Control")).toBe("private, no-store");
    }

    for (const headers of [
      { "Sec-Fetch-Mode": "cors" },
      { "Sec-Fetch-Mode": "no-cors" },
      { Accept: "text/plain" },
    ]) {
      const out = await callRaw(headers);
      expect(out.thrown).toBeUndefined();
      expect(out.res?.status).toBe(401);
    }
  });

  it("shows sign-in prompts instead of token scope errors on signed-out PR pages", async () => {
    const path = "/ada/demo/pull/7";
    const status = {
      number: 7,
      state: "open",
      draft: false,
      merged: false,
      base_ref: "main",
      base_sha: "a".repeat(40),
      head_ref: "topic",
      head_sha: "b".repeat(40),
      head_ref_deleted: false,
      mergeability: { status: "clean", reason: null, stale: false },
      conflicts: { status: "none", count: 0, snapshot: null },
      reviews: {
        approvals: 0,
        changes_requested: 0,
        commented: 0,
        allow_agent_approvals: true,
        required_approvals: 0,
        require_last_push_approval: false,
        require_code_owner_review: false,
        satisfied: true,
        status: "ready",
      },
      threads: { unresolved: 0, require_resolved: false, satisfied: true },
      rules: {
        require_up_to_date: false,
        up_to_date: null,
        require_signatures: false,
        allowed_methods: ["merge", "squash", "rebase"],
      },
      required_checks: {
        status: "unavailable",
        head_sha: "b".repeat(40),
        strict: false,
        blocking: false,
        stale: false,
        checks: [],
      },
      failing_jobs: { status: "unavailable", truncated: false, jobs: [] },
    };
    const prOutcome = await load(pullLoader, path, { number: "7" }, (r) => {
      if (new URL(r.url).pathname === "/api/repos/ada/demo/pulls/7/status") return json(status);
      return publicApi(r);
    });
    const prHtml = renderPage(Pull, path, prOutcome.value, undefined, null);
    expect(prHtml).toContain("to view required checks.");
    expect(prHtml).toContain("to view CI job status.");
    expect(prHtml).not.toContain("Your token lacks");
    expect(prHtml).not.toContain("statuses:read");
    expect(prHtml).not.toContain("actions:read");

    const ownersPath = "/ada/demo/pull/7/code-owners";
    const ownersOutcome = await load(codeOwnersLoader, ownersPath, { number: "7" }, (r) => {
      if (new URL(r.url).pathname === "/api/repos/ada/demo/pulls/7/code-owners")
        return json({ detail: "A token is required." }, 401);
      return publicApi(r);
    });
    const ownersHtml = renderTab(
      pullRequest(),
      CodeOwnersPage,
      ownersPath,
      ownersOutcome.value,
      undefined,
      null,
    );
    expect(ownersHtml).toContain(
      `<a href="${signInFor(ownersPath)}">Sign in</a> <!-- -->to view code owners.`,
    );
    expect(ownersHtml).not.toContain("A token is required.");
  });
});
