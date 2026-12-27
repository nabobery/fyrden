// A signed-in caller with no role reads a public repository only while it
// stays public: made private (and written to) after the access check let
// the caller in, every public read answers as for a missing repository,
// over REST, MCP and git, and shows nothing written after.
import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { registry } from "@fyrden/api-contract";
import { uniqueId } from "@fyrden/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/app.js";
import { RepoBrowse } from "../src/do/repo/browse.js";
import { lsRefsHooks } from "../src/git/advertise.js";
import { fetchPlanHooks } from "../src/git/fetch/plan.js";
import { actorHooks } from "../src/repos/actors.js";
import { api as apiFrom, json, user, type Who } from "./helpers/api.js";
import { basic } from "./helpers/git-http.js";

const SECRET = "secret";
const SECRET_B64 = btoa(`${SECRET}\n`);

let owner: Who;
let stranger: Who;
// Each test's own client address: the suite's calls stay under each address's auth limit.
let clientIp: string;

const api = (method: string, at: string, token: string, body?: unknown) =>
  apiFrom(method, at, token, body, clientIp);
let name: string;
let path: string;
let releaseId: number;
let commit: string;

const ok = async (res: Promise<Response>, status = 200) => {
  const answered = await res;
  expect(answered.status, await answered.clone().text()).toBe(status);
  return answered;
};

beforeEach(async () => {
  clientIp = `2001:db8::${crypto.randomUUID().slice(0, 4)}:${crypto.randomUUID().slice(0, 4)}`;
  owner = await user();
  stranger = await user();
  name = uniqueId("r");
  path = `/repos/${owner.handle}/${name}`;
  await ok(api("POST", "/user/repos", owner.token, { name }), 201);
  const made = await json<{ commit: { sha: string } }>(
    ok(
      api("POST", `${path}/file-commits`, owner.token, {
        branch: "main",
        message: "shown",
        changes: [
          { path: "a.txt", content: "a\n" },
          { path: "README.md", content: "shown\n" },
        ],
      }),
      201,
    ),
  );
  commit = made.body.commit.sha;
  await ok(api("POST", `${path}/git/refs`, owner.token, { ref: "refs/tags/v1", sha: commit }), 201);
  releaseId = (
    await json<{ id: number }>(
      ok(api("POST", `${path}/releases`, owner.token, { tag_name: "v1", body: "shown" }), 201),
    )
  ).body.id;
  await ok(
    api("POST", `${path}/git/refs`, owner.token, { ref: "refs/heads/topic", sha: commit }),
    201,
  );
  await ok(
    api("POST", `${path}/file-commits`, owner.token, {
      branch: "topic",
      message: "topic",
      changes: [{ path: "b.txt", content: "b\n" }],
    }),
    201,
  );
  await ok(
    api("POST", `${path}/pulls`, owner.token, { title: "shown", head: "topic", base: "main" }),
    201,
  );
  await ok(api("POST", `${path}/issues`, owner.token, { title: "shown" }), 201);
  await ok(api("POST", `${path}/issues/2/comments`, owner.token, { body: "shown" }), 201);
  await ok(api("PUT", `${path}/visibility`, owner.token, { visibility: "public" }));
});

afterEach(() => {
  delete actorHooks.beforeLookup;
  delete lsRefsHooks.beforeSnapshot;
  delete fetchPlanHooks.afterSnapshot;
});

/** Made private, then written to: a commit, a tag, a branch, a release's notes, the description and a star. */
async function makePrivateAndWrite(): Promise<void> {
  await ok(api("PUT", `${path}/visibility`, owner.token, { visibility: "private" }));
  const after = await json<{ commit: { sha: string } }>(
    ok(
      api("POST", `${path}/file-commits`, owner.token, {
        branch: "main",
        message: SECRET,
        changes: [
          { path: "a.txt", content: `${SECRET}\n` },
          { path: "README.md", content: `${SECRET}\n` },
          { path: `${SECRET}.txt`, content: `${SECRET}\n` },
        ],
      }),
      201,
    ),
  );
  const sha = after.body.commit.sha;
  await ok(api("POST", `${path}/git/refs`, owner.token, { ref: `refs/tags/${SECRET}`, sha }), 201);
  await ok(api("POST", `${path}/git/refs`, owner.token, { ref: `refs/heads/${SECRET}`, sha }), 201);
  await ok(api("PATCH", `${path}/releases/${releaseId}`, owner.token, { body: SECRET }));
  await ok(api("PATCH", path, owner.token, { description: SECRET }));
  await ok(api("PUT", `/user/starred/${owner.handle}/${name}`, owner.token));
}

type Method = (...args: unknown[]) => unknown;

/** `env.REPO` whose stubs' methods `wrap` may replace (given the stub's own `method`). */
function rerouted(wrap: (key: string, method: Method) => Method | undefined) {
  return new Proxy(env.REPO, {
    get(repos, prop) {
      if (prop === "getByName")
        return (id: string) => {
          const stub = repos.getByName(id);
          return new Proxy(stub, {
            get(target, key) {
              // A stub is returned from async functions: it is no thenable.
              if (key === "then") return undefined;
              const method: Method = (...args) =>
                (target as unknown as Record<string | symbol, Method>)[key]?.(...args);
              return (typeof key === "string" && wrap(key, method)) || method;
            },
          });
        };
      const value = Reflect.get(repos, prop);
      return typeof value === "function" ? value.bind(repos) : value;
    },
  });
}

/**
 * `env.REPO` whose first access check (the repository object's answer of
 * the caller's role, or of one of `checks`) returns its answer only after
 * `flip` ran: by default, the repository made private and written to.
 * `flipped` rethrows what `flip` threw (inside the request it would only
 * fail the object's answer) and says it ran.
 */
function flippedAfterAccessCheck(
  checks: readonly string[] = ["roleOf", "readerOf"],
  flip: () => Promise<void> = makePrivateAndWrite,
) {
  let ran = false;
  let failed: { error: unknown } | undefined;
  const REPO = rerouted((key, method) =>
    checks.includes(key) && !ran
      ? async (...args) => {
          const answer = await method(...args);
          ran = true;
          await flip().catch((error: unknown) => {
            failed = { error };
          });
          return answer;
        }
      : undefined,
  );
  return {
    REPO,
    flipped: () => {
      if (failed) throw failed.error;
      return ran;
    },
  };
}

/** Made private and written to, then public again. */
async function roundTrip(): Promise<void> {
  await makePrivateAndWrite();
  await ok(api("PUT", `${path}/visibility`, owner.token, { visibility: "public" }));
}

/** Public again, with what was written while private there. */
async function expectRoundTripped(): Promise<void> {
  const repo = await json<{ visibility: string; description: string | null }>(
    ok(api("GET", path, owner.token)),
  );
  expect([repo.body.visibility, repo.body.description]).toEqual(["public", SECRET]);
}

/** `env.REPO` whose `methods` reject; `rejected` counts them. */
function rejecting(...methods: string[]) {
  let rejected = 0;
  const REPO = rerouted((key) =>
    methods.includes(key)
      ? async () => {
          rejected++;
          throw new Error("the repository object is unavailable");
        }
      : undefined,
  );
  return { REPO, rejected: () => rejected };
}

/** A request to the app with `overrides` on its env: its status, headers and body as text. */
async function call(
  url: string,
  init: RequestInit,
  overrides: Partial<Env> & { FYRDEN_ANONYMOUS_READS?: "on" } = {},
) {
  const ctx = createExecutionContext();
  const res = await createApp().fetch(
    new Request(`https://fyrden.test${url}`, init),
    { ...env, ...overrides } as Env,
    ctx,
  );
  const text = await res.text();
  await waitOnExecutionContext(ctx);
  return { status: res.status, headers: res.headers, text };
}

/** Headers that differ from one response to the next. */
const UNSTABLE = new Set(["x-request-id", "date", "server-timing", "traceparent"]);

/** What an answer tells apart, with the repository's name taken out. */
const shape = (answer: { status: number; headers: Headers; text: string }, repoName: string) => ({
  status: answer.status,
  headers: [...answer.headers]
    .filter(([k]) => !UNSTABLE.has(k))
    .map(([k, v]) => [k, v.replaceAll(repoName, "<name>")]),
  body: answer.text
    .replaceAll(repoName, "<name>")
    .replace(/request_id\\*":\\*"[^"\\]*/g, "request_id"),
});

/** Whether it shows the star given after the repository was made private. */
const starred = (text: string) => /\\?"stargazers_count\\?":1/.test(text);

const leaks = (text: string) => text.includes(SECRET) || text.includes(SECRET_B64);

const bearer = (token: string): RequestInit => ({
  headers: { Authorization: `Bearer ${token}`, "CF-Connecting-IP": clientIp },
});

function mcp(token: string, method: string, mcpName: string, params: Record<string, unknown>) {
  return {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "CF-Connecting-IP": clientIp,
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      "MCP-Protocol-Version": "2026-07-28",
      "Mcp-Method": method,
      "Mcp-Name": mcpName,
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method,
      params: {
        ...params,
        _meta: {
          "io.modelcontextprotocol/protocolVersion": "2026-07-28",
          "io.modelcontextprotocol/clientInfo": { name: "fyrden-test", version: "0.0.0" },
          "io.modelcontextprotocol/clientCapabilities": {},
        },
      },
    }),
  } satisfies RequestInit;
}

/** Every operation a public repository lets a caller with no role make (`publicRead`). */
const READS: readonly {
  readonly op: string;
  readonly rest: (repo: string) => string;
  readonly tool: string;
  readonly args: () => Record<string, unknown>;
}[] = [
  { op: "repos.get", rest: (r) => r, tool: "get_repo", args: () => ({}) },
  {
    op: "repos.branches.list",
    rest: (r) => `${r}/branches`,
    tool: "list_branches",
    args: () => ({}),
  },
  {
    op: "repos.branches.get",
    rest: (r) => `${r}/branches/main`,
    tool: "get_branch",
    args: () => ({ branch: "main" }),
  },
  { op: "repos.tags.list", rest: (r) => `${r}/tags`, tool: "list_tags", args: () => ({}) },
  { op: "repos.commits.list", rest: (r) => `${r}/commits`, tool: "list_commits", args: () => ({}) },
  {
    op: "repos.commits.get",
    rest: (r) => `${r}/commits/main`,
    tool: "get_commit",
    args: () => ({ ref: "main" }),
  },
  {
    op: "repos.contents.get",
    rest: (r) => `${r}/contents/a.txt`,
    tool: "get_file_contents",
    args: () => ({ path: "a.txt" }),
  },
  {
    op: "repos.contents.root",
    rest: (r) => `${r}/contents`,
    tool: "get_root_contents",
    args: () => ({}),
  },
  { op: "repos.readme.get", rest: (r) => `${r}/readme`, tool: "get_readme", args: () => ({}) },
  {
    op: "repos.trees.get",
    rest: (r) => `${r}/git/trees/main`,
    tool: "list_files",
    args: () => ({ tree_sha: "main" }),
  },
  { op: "releases.list", rest: (r) => `${r}/releases`, tool: "list_releases", args: () => ({}) },
  {
    op: "releases.latest",
    rest: (r) => `${r}/releases/latest`,
    tool: "get_latest_release",
    args: () => ({}),
  },
  {
    op: "releases.get_by_tag",
    rest: (r) => `${r}/releases/tags/v1`,
    tool: "get_release_by_tag",
    args: () => ({ tag: "v1" }),
  },
  {
    op: "releases.get",
    rest: (r) => `${r}/releases/${releaseId}`,
    tool: "get_release",
    args: () => ({ release_id: releaseId }),
  },
  { op: "pulls.list", rest: (r) => `${r}/pulls`, tool: "list_pull_requests", args: () => ({}) },
  {
    op: "pulls.get",
    rest: (r) => `${r}/pulls/1`,
    tool: "get_pull_request",
    args: () => ({ pull_number: 1 }),
  },
  {
    op: "pulls.files.list",
    rest: (r) => `${r}/pulls/1/files`,
    tool: "list_pull_request_files",
    args: () => ({ pull_number: 1 }),
  },
  {
    op: "pulls.comments.list",
    rest: (r) => `${r}/pulls/1/comments`,
    tool: "list_review_comments",
    args: () => ({ pull_number: 1 }),
  },
  {
    op: "pulls.reviews.list",
    rest: (r) => `${r}/pulls/1/reviews`,
    tool: "list_reviews",
    args: () => ({ pull_number: 1 }),
  },
  {
    op: "pulls.status.get",
    rest: (r) => `${r}/pulls/1/status`,
    tool: "get_pull_request_status",
    args: () => ({ pull_number: 1 }),
  },
  {
    op: "stacks.summary",
    rest: (r) => `${r}/pulls/1/stack/summary`,
    tool: "get_stack_summary",
    args: () => ({ pull_number: 1 }),
  },
  {
    op: "checks.runs.list",
    rest: (r) => `${r}/commits/main/check-runs`,
    tool: "list_check_runs",
    args: () => ({ ref: "main" }),
  },
  {
    op: "statuses.combined",
    rest: (r) => `${r}/commits/main/status`,
    tool: "get_combined_status",
    args: () => ({ ref: "main" }),
  },
  { op: "issues.list", rest: (r) => `${r}/issues`, tool: "list_issues", args: () => ({}) },
  {
    op: "issues.get",
    rest: (r) => `${r}/issues/2`,
    tool: "get_issue",
    args: () => ({ issue_number: 2 }),
  },
  {
    op: "issues.comments.list",
    rest: (r) => `${r}/issues/2/comments`,
    tool: "list_comments",
    args: () => ({ issue_number: 2 }),
  },
];

it("lists every public read", () => {
  expect(READS.map((r) => r.op).sort()).toEqual(
    registry
      .filter((op) => op.publicRead)
      .map((op) => op.id)
      .sort(),
  );
});

describe("repository reads in the access check", () => {
  it.each(["contents", "contents/a.txt", "readme", "pulls", "pulls/1", "issues", "issues/2"])(
    "reads %s in readerOf and checks visibility after the answer",
    async (route) => {
      const calls: string[] = [];
      const REPO = rerouted((key, method) => (...args) => {
        calls.push(key);
        return method(...args);
      });
      const answer = await call(`/api${path}/${route}`, bearer(stranger.token), { REPO });
      expect(answer.status).toBe(200);
      expect(calls).toEqual(["readerOf", "visibilityState"]);
    },
  );

  it.each(["anonymous", "signed-in", "collaborator"])(
    "reports a failed contents read once for %s callers",
    async (caller) => {
      if (caller === "collaborator") {
        const added = await api("PUT", `${path}/collaborators/${stranger.handle}`, owner.token, {
          permission: "pull",
        });
        expect(added.status).toBeLessThan(300);
      }
      const calls: string[] = [];
      const REPO = rerouted((key, method) => (...args) => {
        calls.push(key);
        return method(...args);
      });
      const read = vi
        .spyOn(RepoBrowse.prototype, "resolveTree")
        .mockRejectedValueOnce(new Error("storage unavailable"));
      try {
        const init =
          caller === "anonymous"
            ? { headers: { "CF-Connecting-IP": clientIp } }
            : bearer(stranger.token);
        const answer = await call(`/api${path}/contents/a.txt`, init, {
          REPO,
          FYRDEN_ANONYMOUS_READS: "on",
        });
        expect(read).toHaveBeenCalledOnce();
        expect(answer.status).toBe(500);
        expect(answer.text).not.toContain("storage unavailable");
        expect(calls).toEqual(
          caller === "collaborator" ? ["readerOf"] : ["readerOf", "visibilityState"],
        );
      } finally {
        read.mockRestore();
      }
    },
  );

  it.each(["anonymous", "signed-in", "collaborator", "private", "unreachable"])(
    "checks access without repeating a rejected contents RPC for %s",
    async (caller) => {
      if (caller === "collaborator") {
        const added = await api("PUT", `${path}/collaborators/${stranger.handle}`, owner.token, {
          permission: "pull",
        });
        expect(added.status).toBeLessThan(300);
      }
      if (caller === "private")
        await ok(api("PUT", `${path}/visibility`, owner.token, { visibility: "private" }));
      const calls: string[] = [];
      const REPO = rerouted((key, method) => async (...args) => {
        const combined = key === "readerOf" && args[2] !== undefined;
        calls.push(combined ? "combined" : key);
        if (combined || caller === "unreachable") throw new Error("RPC unavailable");
        return method(...args);
      });
      const init =
        caller === "anonymous"
          ? { headers: { "CF-Connecting-IP": clientIp } }
          : bearer(stranger.token);
      const answer = await call(`/api${path}/contents/a.txt`, init, {
        REPO,
        FYRDEN_ANONYMOUS_READS: "on",
      });
      expect(answer.status).toBe(caller === "private" || caller === "unreachable" ? 404 : 500);
      expect(answer.text).not.toContain("RPC unavailable");
      const extra =
        caller === "unreachable"
          ? ["roleOf"]
          : caller === "anonymous" || caller === "signed-in"
            ? ["visibilityState"]
            : [];
      expect(calls).toEqual(["combined", "readerOf", ...extra]);
    },
  );

  it("conceals a failed contents read after the repository becomes private", async () => {
    const flip = flippedAfterAccessCheck();
    const read = vi
      .spyOn(RepoBrowse.prototype, "resolveTree")
      .mockRejectedValueOnce(new Error("storage unavailable"));
    try {
      const answer = await call(`/api${path}/contents/a.txt`, bearer(stranger.token), {
        REPO: flip.REPO,
      });
      expect(read).toHaveBeenCalledOnce();
      expect(flip.flipped()).toBe(true);
      expect(answer.status).toBe(404);
      expect(answer.text).not.toContain("storage unavailable");
    } finally {
      read.mockRestore();
    }
  });

  it("uses the ordinary read after an older object returns only the public generation", async () => {
    const calls: string[] = [];
    const REPO = rerouted((key, method) => (...args) => {
      calls.push(key);
      return method(...(key === "readerOf" ? args.slice(0, 2) : args));
    });
    const answer = await call(`/api${path}/contents/a.txt`, bearer(stranger.token), { REPO });
    expect(answer.status).toBe(200);
    expect(calls).toEqual(["readerOf", "browseContents", "visibilityState"]);
  });

  it("refuses a visibility change during actor lookup", async () => {
    let changed = false;
    actorHooks.beforeLookup = async () => {
      delete actorHooks.beforeLookup;
      await roundTrip();
      changed = true;
    };
    const answer = await call(`/api${path}/pulls/1`, bearer(stranger.token));
    expect(changed).toBe(true);
    expect(answer.status).toBe(404);
    expect(answer.text).not.toContain("shown");
  });
});

describe("a public read made private after its access check", () => {
  it.each(READS)("$op over REST answers as for a missing repository", async ({ rest }) => {
    const shown = await call(`/api${rest(path)}`, bearer(stranger.token));
    expect([shown.status, leaks(shown.text)]).toEqual([200, false]);

    const flip = flippedAfterAccessCheck();
    const held = await call(`/api${rest(path)}`, bearer(stranger.token), { REPO: flip.REPO });
    expect(flip.flipped()).toBe(true);
    const missingName = uniqueId("r");
    const missing = await call(
      `/api${rest(`/repos/${owner.handle}/${missingName}`)}`,
      bearer(stranger.token),
    );
    expect([held.status, leaks(held.text)]).toEqual([404, false]);
    expect(shape(held, name)).toEqual(shape(missing, missingName));
  });

  it.each(READS)(
    "$op over MCP ($tool) answers as for a missing repository",
    async ({ tool, args }) => {
      const ask = (repo: string) =>
        mcp(stranger.token, "tools/call", tool, {
          name: tool,
          arguments: { owner: owner.handle, repo, ...args() },
        });
      const shown = await call("/mcp", ask(name));
      expect([shown.status, shown.text.includes('"isError":true')]).toEqual([200, false]);
      const flip = flippedAfterAccessCheck();
      const held = await call("/mcp", ask(name), { REPO: flip.REPO });
      expect(flip.flipped()).toBe(true);
      const missingName = uniqueId("r");
      const missing = await call("/mcp", ask(missingName));
      expect(leaks(held.text)).toBe(false);
      expect(shape(held, name)).toEqual(shape(missing, missingName));
    },
  );

  it.each(READS)(
    "$op over REST refuses one made private and public again after its access check",
    async ({ rest }) => {
      const flip = flippedAfterAccessCheck(undefined, roundTrip);
      const held = await call(`/api${rest(path)}`, bearer(stranger.token), { REPO: flip.REPO });
      expect(flip.flipped()).toBe(true);
      await expectRoundTripped();
      const missingName = uniqueId("r");
      const missing = await call(
        `/api${rest(`/repos/${owner.handle}/${missingName}`)}`,
        bearer(stranger.token),
      );
      expect([held.status, leaks(held.text)]).toEqual([404, false]);
      expect(shape(held, name)).toEqual(shape(missing, missingName));
    },
  );

  it.each(READS)(
    "$op over REST answers as for a missing repository when its object cannot say it stayed public",
    async ({ rest }) => {
      const unsure = rejecting("visibilityState");
      const held = await call(`/api${rest(path)}`, bearer(stranger.token), { REPO: unsure.REPO });
      expect(unsure.rejected()).toBeGreaterThan(0);
      const missingName = uniqueId("r");
      const missing = await call(
        `/api${rest(`/repos/${owner.handle}/${missingName}`)}`,
        bearer(stranger.token),
      );
      expect(shape(held, name)).toEqual(shape(missing, missingName));
    },
  );

  it("over MCP refuses one made private and public again, or whose object cannot say", async () => {
    const ask = (repo: string) =>
      mcp(stranger.token, "tools/call", "get_repo", {
        name: "get_repo",
        arguments: { owner: owner.handle, repo },
      });
    const missingName = uniqueId("r");
    const missing = shape(await call("/mcp", ask(missingName)), missingName);
    const rejected = rejecting("visibilityState");
    const unsure = await call("/mcp", ask(name), { REPO: rejected.REPO });
    expect(rejected.rejected()).toBeGreaterThan(0);
    expect(shape(unsure, name)).toEqual(missing);
    const flip = flippedAfterAccessCheck(undefined, roundTrip);
    const held = await call("/mcp", ask(name), { REPO: flip.REPO });
    expect(flip.flipped()).toBe(true);
    await expectRoundTripped();
    expect(leaks(held.text)).toBe(false);
    expect(shape(held, name)).toEqual(missing);
  });

  it("a file resource over MCP answers as for a missing repository", async () => {
    const ask = (repo: string) => {
      const uri = `fyrden://repos/${owner.handle}/${repo}/files/a.txt`;
      return mcp(stranger.token, "resources/read", uri, { uri });
    };
    expect((await call("/mcp", ask(name))).text).toContain('"text":"a\\n"');
    const flip = flippedAfterAccessCheck();
    const held = await call("/mcp", ask(name), { REPO: flip.REPO });
    expect(flip.flipped()).toBe(true);
    const missingName = uniqueId("r");
    const missing = await call("/mcp", ask(missingName));
    expect(leaks(held.text)).toBe(false);
    expect(shape(held, name)).toEqual(shape(missing, missingName));
  });

  it.each([
    { via: "REST", ask: (token: string) => ["/api/user/subscriptions", bearer(token)] as const },
    {
      via: "MCP",
      ask: (token: string) =>
        [
          "/mcp",
          mcp(token, "tools/call", "list_watched_repositories", {
            name: "list_watched_repositories",
            arguments: {},
          }),
        ] as const,
    },
  ])("a watched repository listed over $via is left out", async ({ ask }) => {
    // A collaborator watches it, then loses the role: it watches only because it is public.
    const collaborator = `${path}/collaborators/${stranger.handle}`;
    const added = await api("PUT", collaborator, owner.token, { permission: "pull" });
    expect(added.status).toBeLessThan(300);
    await ok(api("PUT", `${path}/subscription`, stranger.token, { subscribed: true }));
    expect((await api("DELETE", collaborator, owner.token)).status).toBeLessThan(300);
    const [url, init] = ask(stranger.token);
    const shown = await call(url, init);
    expect([shown.status, shown.text.includes(name), starred(shown.text)]).toEqual([
      200,
      true,
      false,
    ]);

    const flip = flippedAfterAccessCheck(["watchedBy"]);
    const held = await call(url, init, { REPO: flip.REPO });
    expect(flip.flipped()).toBe(true);
    expect([held.status, held.text.includes(name), starred(held.text)]).toEqual([
      200,
      false,
      false,
    ]);
  });

  it("a watched repository an earlier object answers for is listed only with a role", async () => {
    const collaborator = `${path}/collaborators/${stranger.handle}`;
    const added = await api("PUT", collaborator, owner.token, { permission: "pull" });
    expect(added.status).toBeLessThan(300);
    await ok(api("PUT", `${path}/subscription`, stranger.token, { subscribed: true }));
    await ok(api("PUT", `${path}/subscription`, owner.token, { subscribed: true }));
    expect((await api("DELETE", collaborator, owner.token)).status).toBeLessThan(300);
    // An earlier object's answer: whether it watches, never why it reads.
    const earlier = rerouted((key, method) =>
      key === "watchedBy"
        ? async (...args) => {
            const {
              role: _,
              publicGen: __,
              ...rest
            } = (await method(...args)) as Record<string, unknown>;
            return rest;
          }
        : undefined,
    );
    const listed = (who: Who) =>
      call("/api/user/subscriptions", bearer(who.token), { REPO: earlier });
    expect((await listed(owner)).text).toContain(`"name":"${name}"`);
    const held = await listed(stranger);
    expect([held.status, held.text.includes(name)]).toEqual([200, false]);
  });

  it("still answers a collaborator", async () => {
    const flip = flippedAfterAccessCheck();
    const held = await call(`/api${path}/branches/main`, bearer(owner.token), { REPO: flip.REPO });
    expect(flip.flipped()).toBe(true);
    expect(held.status).toBe(200);
  });
});

const LS_REFS = "0014command=ls-refs\n0017object-format=sha1\n0001000csymrefs\n000bunborn\n0000";
const fetchBody = (want: string) =>
  `0012command=fetch\n0017object-format=sha1\n00010032want ${want}\n0009done\n0000`;
const uploadPack = (token: string, body: string): RequestInit => ({
  method: "POST",
  headers: {
    Authorization: basic(token),
    "CF-Connecting-IP": clientIp,
    "Content-Type": "application/x-git-upload-pack-request",
    "Git-Protocol": "version=2",
  },
  body,
});
const gitPath = (repo: string) => `/${owner.handle}/${repo}.git/git-upload-pack`;

/** Holds the next `hooks[at]` until `release`; `holding` once it is held. */
function holdSnapshot<K extends string>(
  hooks: Partial<Record<K, () => Promise<void> | void>>,
  at: K,
) {
  let release = () => {};
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  let entered = () => {};
  const holding = new Promise<void>((resolve) => {
    entered = resolve;
  });
  hooks[at] = async () => {
    delete hooks[at];
    entered();
    await held;
  };
  return { holding, release };
}

describe("a signed-in stranger's git fetch of a repository made private", () => {
  it("lists no ref written after the access check, as for a missing repository", async () => {
    const flip = flippedAfterAccessCheck();
    const held = await call(gitPath(name), uploadPack(stranger.token, LS_REFS), {
      REPO: flip.REPO,
    });
    expect(flip.flipped()).toBe(true);
    const missingName = uniqueId("r");
    const missing = await call(gitPath(missingName), uploadPack(stranger.token, LS_REFS));
    expect([held.status, leaks(held.text)]).toEqual([404, false]);
    expect(shape(held, name)).toEqual(shape(missing, missingName));
  });

  it("sends no pack once private after the access check", async () => {
    const flip = flippedAfterAccessCheck();
    const held = await call(gitPath(name), uploadPack(stranger.token, fetchBody(commit)), {
      REPO: flip.REPO,
    });
    expect(flip.flipped()).toBe(true);
    expect(held.status).toBe(404);
  });

  it.each([
    { command: "ls-refs", body: () => LS_REFS },
    { command: "fetch", body: () => fetchBody(commit) },
  ])(
    "answers $command as for a missing repository once made private and public again after the access check",
    async ({ body }) => {
      const flip = flippedAfterAccessCheck(undefined, roundTrip);
      const held = await call(gitPath(name), uploadPack(stranger.token, body()), {
        REPO: flip.REPO,
      });
      expect(flip.flipped()).toBe(true);
      await expectRoundTripped();
      const missingName = uniqueId("r");
      const missing = await call(gitPath(missingName), uploadPack(stranger.token, body()));
      expect([held.status, leaks(held.text)]).toEqual([404, false]);
      expect(shape(held, name)).toEqual(shape(missing, missingName));
    },
  );

  it("answers as for a missing repository when its object fails, a role's caller as before", async () => {
    const missingName = uniqueId("r");
    for (const [body, method] of [
      [LS_REFS, "lsRefs"],
      [fetchBody(commit), "planFetch"],
    ] as const) {
      const failing = rejecting(method);
      const held = await call(gitPath(name), uploadPack(stranger.token, body), {
        REPO: failing.REPO,
      });
      expect(failing.rejected()).toBe(1);
      const missing = await call(gitPath(missingName), uploadPack(stranger.token, body));
      expect(shape(held, name)).toEqual(shape(missing, missingName));
      const owned = await call(gitPath(name), uploadPack(owner.token, body), {
        REPO: failing.REPO,
      });
      expect(failing.rejected()).toBe(2);
      expect(owned.status).toBe(500);
    }
  });

  it("refuses one already under way once the repository is made private", async () => {
    const ls = holdSnapshot(lsRefsHooks, "beforeSnapshot");
    const listing = call(gitPath(name), uploadPack(stranger.token, LS_REFS));
    await ls.holding;
    await makePrivateAndWrite();
    ls.release();
    const listed = await listing;
    expect([listed.status, leaks(listed.text)]).toEqual([404, false]);
    expect((await call(gitPath(name), uploadPack(owner.token, LS_REFS))).status).toBe(200);
  });

  it("refuses one whose repository is made private while it negotiates, as a missing one", async () => {
    const plan = holdSnapshot(fetchPlanHooks, "afterSnapshot");
    const fetching = call(gitPath(name), uploadPack(stranger.token, fetchBody(commit)));
    await plan.holding;
    await ok(api("PUT", `${path}/visibility`, owner.token, { visibility: "private" }));
    plan.release();
    const held = await fetching;
    const missingName = uniqueId("r");
    const missing = await call(gitPath(missingName), uploadPack(stranger.token, fetchBody(commit)));
    expect(shape(held, name)).toEqual(shape(missing, missingName));
  });
});
