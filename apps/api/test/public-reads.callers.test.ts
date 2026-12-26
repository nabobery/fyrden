// A public repository's pull requests, issues, reviews, comments, statuses and
// check runs, read without a role: a signed-in caller reads them whether or not
// the deployment serves anonymous reads, a caller with no credential only where
// it does (REST alone; MCP and the issue and pull request twins stay closed to
// it), and a private repository answers both as a missing one. What those
// answers carry: a fork's id only for a caller who may see the fork, no
// viewer's own reactions for an anonymous caller, the check and status texts
// their producers wrote, and no email (commit reads, which carry git
// identities, are apart: see `docs/site/public-repositories.md`).
import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { uniqueId } from "@fyrden/testing";
import { beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { encodeBytesCursor } from "../src/ops/cursor.js";
import { api as apiFrom, json, user, type Who } from "./helpers/api.js";

const READS_ON = { FYRDEN_ANONYMOUS_READS: "on" };
const FLAGS = [
  { flag: "unset", overrides: {} },
  { flag: "on", overrides: READS_ON },
] as const;

/** The twelve reads of pull requests, issues and their checks that a public repository opens. */
const READS: readonly {
  readonly op: string;
  readonly rest: string;
  readonly tool: string;
  readonly args: Record<string, unknown>;
}[] = [
  { op: "pulls.list", rest: "pulls", tool: "list_pull_requests", args: {} },
  { op: "pulls.get", rest: "pulls/1", tool: "get_pull_request", args: { pull_number: 1 } },
  {
    op: "pulls.files.list",
    rest: "pulls/1/files",
    tool: "list_pull_request_files",
    args: { pull_number: 1 },
  },
  {
    op: "pulls.comments.list",
    rest: "pulls/1/comments",
    tool: "list_review_comments",
    args: { pull_number: 1 },
  },
  {
    op: "pulls.reviews.list",
    rest: "pulls/1/reviews",
    tool: "list_reviews",
    args: { pull_number: 1 },
  },
  {
    op: "pulls.status.get",
    rest: "pulls/1/status",
    tool: "get_pull_request_status",
    args: { pull_number: 1 },
  },
  {
    op: "stacks.summary",
    rest: "pulls/1/stack/summary",
    tool: "get_stack_summary",
    args: { pull_number: 1 },
  },
  {
    op: "checks.runs.list",
    rest: "commits/main/check-runs",
    tool: "list_check_runs",
    args: { ref: "main" },
  },
  {
    op: "statuses.combined",
    rest: "commits/main/status",
    tool: "get_combined_status",
    args: { ref: "main" },
  },
  { op: "issues.list", rest: "issues", tool: "list_issues", args: {} },
  { op: "issues.get", rest: "issues/2", tool: "get_issue", args: { issue_number: 2 } },
  {
    op: "issues.comments.list",
    rest: "issues/2/comments",
    tool: "list_comments",
    args: { issue_number: 2 },
  },
];

const SECRET = "only-collaborators-see-this";
const GIT_EMAIL = "ada@example.test";
const CHECK_SUMMARY = "3 tests passed";
const CHECK_URL = "https://ci.example.test/runs/7";
const STATUS_URL = "https://status.example.test/lint/7";

let owner: Who;
let stranger: Who;
let contributor: Who;
let shown: { id: string; name: string };
let hidden: { id: string; name: string };
let fork: { id: string; name: string };
let clientIp: string;

const api = (method: string, at: string, token: string, body?: unknown) =>
  apiFrom(method, at, token, body, clientIp);

const ok = async (res: Promise<Response>) => {
  const answered = await res;
  expect(answered.status, await answered.clone().text()).toBeLessThan(300);
  return answered;
};

/** A request to the app with `overrides` on its env. */
async function call(path: string, init: RequestInit, overrides: Record<string, unknown> = {}) {
  const ctx = createExecutionContext();
  const res = await createApp().fetch(
    new Request(`https://fyrden.test${path}`, init),
    { ...env, ...overrides } as Env,
    ctx,
  );
  const text = await res.text();
  await waitOnExecutionContext(ctx);
  return { status: res.status, headers: res.headers, text };
}

const anonymous = (): RequestInit => ({ headers: { "CF-Connecting-IP": clientIp } });
const bearer = (token: string): RequestInit => ({
  headers: { Authorization: `Bearer ${token}`, "CF-Connecting-IP": clientIp },
});

/** A body with the repository's name and the request's id taken out. */
const bodyShape = (text: string, repo: string) =>
  text.replaceAll(repo, "<r>").replace(/"request_id":"[^"]*"/, "");

const rest = (repo: string, at: string) => `/api/repos/${owner.handle}/${repo}/${at}`;

function mcp(token: string | null, tool: string, args: Record<string, unknown>): RequestInit {
  return {
    method: "POST",
    headers: {
      ...(token !== null && { Authorization: `Bearer ${token}` }),
      "CF-Connecting-IP": clientIp,
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      "MCP-Protocol-Version": "2026-07-28",
      "Mcp-Method": "tools/call",
      "Mcp-Name": tool,
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: {
        name: tool,
        arguments: args,
        _meta: {
          "io.modelcontextprotocol/protocolVersion": "2026-07-28",
          "io.modelcontextprotocol/clientInfo": { name: "fyrden-test", version: "0.0.0" },
          "io.modelcontextprotocol/clientCapabilities": {},
        },
      },
    }),
  };
}

/**
 * A tool call's result, from a JSON or an event-stream answer: the call must
 * have answered HTTP 200 with a JSON-RPC result (an error or a problem
 * document is no result).
 */
function toolResult(answer: { status: number; text: string }): {
  isError?: boolean;
  content?: { text: string }[];
  structuredContent?: unknown;
} {
  expect(answer.status, answer.text).toBe(200);
  const body = answer.text.startsWith("{")
    ? answer.text
    : (answer.text
        .split("\n")
        .find((l) => l.startsWith("data: "))
        ?.slice(6) ?? "");
  const message = JSON.parse(body) as {
    result?: { isError?: boolean; content?: { text: string }[]; structuredContent?: unknown };
    error?: unknown;
  };
  if (!message.result) throw new Error(`MCP error: ${body}`);
  return message.result;
}

/**
 * A pull request (1) from `contributor`'s fork with a review, a diff comment
 * and reactions, an issue (2) with a comment, and on main's commit (whose
 * git author has an email) a status and a finished check with its output.
 */
async function populate(repo: { id: string; name: string }, words: string) {
  const path = `/repos/${owner.handle}/${repo.name}`;
  await ok(
    api("PUT", `${path}/collaborators/${contributor.handle}`, owner.token, { permission: "pull" }),
  );
  const forked = await json<{ id: string; name: string }>(
    ok(api("POST", `${path}/forks`, contributor.token, { name: uniqueId("fork") })),
  );
  const forkPath = `/repos/${contributor.handle}/${forked.body.name}`;
  await ok(
    api("POST", `${forkPath}/file-commits`, contributor.token, {
      branch: "main",
      message: words,
      changes: [{ path: "b.txt", content: `${words}\n` }],
    }),
  );
  const opened = await json<{ head: { sha: string } }>(
    ok(
      api("POST", `${path}/pulls`, contributor.token, {
        title: words,
        body: words,
        head: `${contributor.handle}:main`,
        base: "main",
      }),
    ),
  );
  const head = opened.body.head.sha;
  const main = (
    await json<{ commit: { sha: string } }>(ok(api("GET", `${path}/branches/main`, owner.token)))
  ).body.commit.sha;
  const steps: [string, string, unknown][] = [
    ["POST", `${path}/pulls/1/reviews`, { commit_id: head, event: "COMMENT", body: words }],
    ["POST", `${path}/pulls/1/comments`, { body: words, commit_id: head, path: "b.txt", line: 1 }],
    ["POST", `${path}/issues/1/reactions`, { content: "heart" }],
    ["POST", `${path}/issues`, { title: words, body: words }],
    ["POST", `${path}/issues/2/reactions`, { content: "+1" }],
    [
      "POST",
      `${path}/statuses/${main}`,
      { state: "success", context: "lint", description: words, target_url: STATUS_URL },
    ],
  ];
  for (const [method, at, body] of steps) await ok(api(method, at, owner.token, body));
  const comment = await json<{ id: number }>(
    ok(api("POST", `${path}/issues/2/comments`, owner.token, { body: words })),
  );
  await ok(
    api("POST", `${path}/issues/comments/${comment.body.id}/reactions`, owner.token, {
      content: "rocket",
    }),
  );
  const stub = env.REPO.getByName(repo.id);
  await stub.startCheckAttempts(main, [{ name: "test", startKey: "other/test" }]);
  const [applied] = await stub.recordCheckUpdates([
    {
      sha: main,
      name: "test",
      attempt: 1,
      status: "completed",
      conclusion: "success",
      detailsUrl: CHECK_URL,
      output: { title: words, summary: CHECK_SUMMARY },
    },
  ]);
  expect(applied).toBe("applied");
  return { id: forked.body.id, name: forked.body.name };
}

async function makeRepo(visibility: "public" | "private") {
  const name = uniqueId("r");
  const made = await json<{ id: string; name: string }>(
    ok(api("POST", "/user/repos", owner.token, { name })),
  );
  await ok(
    api("POST", `/repos/${owner.handle}/${name}/file-commits`, owner.token, {
      branch: "main",
      message: "first",
      author: { name: "Ada", email: GIT_EMAIL },
      changes: [{ path: "a.txt", content: "a\n" }],
    }),
  );
  if (visibility === "public")
    await ok(api("PUT", `/repos/${owner.handle}/${name}/visibility`, owner.token, { visibility }));
  return made.body;
}

beforeEach(async () => {
  clientIp = `2001:db8::${crypto.randomUUID().slice(0, 4)}:${crypto.randomUUID().slice(0, 4)}`;
  owner = await user();
  stranger = await user();
  contributor = await user();
  shown = await makeRepo("public");
  hidden = await makeRepo("private");
  fork = await populate(shown, "shown");
  await populate(hidden, SECRET);
});

describe.each(FLAGS)("with FYRDEN_ANONYMOUS_READS $flag", ({ flag, overrides }) => {
  it.each(READS)(
    "$op: a signed-in caller with no role reads it over REST and MCP",
    async ({ rest: at, tool, args }) => {
      const read = await call(rest(shown.name, at), bearer(stranger.token), overrides);
      expect([at, read.status]).toEqual([at, 200]);
      expect(read.text).not.toMatch(/email/i);
      const tooled = toolResult(
        await call(
          "/mcp",
          mcp(stranger.token, tool, { owner: owner.handle, repo: shown.name, ...args }),
          overrides,
        ),
      );
      expect([tool, tooled.isError ?? false]).toEqual([tool, false]);
      expect(tooled.content?.[0]?.text ?? "").not.toBe("");
    },
  );

  it.each(READS)(
    "$op: a caller with no credential reads it over REST only where the deployment serves anonymous reads",
    async ({ rest: at, tool, args }) => {
      const read = await call(rest(shown.name, at), anonymous(), overrides);
      expect([at, read.status]).toEqual([at, flag === "on" ? 200 : 401]);
      if (flag === "on") {
        expect(read.headers.get("Cache-Control")).toBe("no-store");
        expect(read.text).not.toMatch(/email/i);
      }
      const tooled = await call(
        "/mcp",
        mcp(null, tool, { owner: owner.handle, repo: shown.name, ...args }),
        overrides,
      );
      expect([tool, tooled.status]).toEqual([tool, 401]);
    },
  );

  it.each(READS)(
    "$op: a private repository answers both as a missing one",
    async ({ rest: at, tool, args }) => {
      const missing = uniqueId("r");
      const strangerRead = await call(rest(hidden.name, at), bearer(stranger.token), overrides);
      const strangerNone = await call(rest(missing, at), bearer(stranger.token), overrides);
      expect([at, strangerRead.status]).toEqual([at, 404]);
      expect(bodyShape(strangerRead.text, hidden.name)).toBe(bodyShape(strangerNone.text, missing));
      expect(strangerRead.text).not.toContain(SECRET);
      const anonRead = await call(rest(hidden.name, at), anonymous(), overrides);
      expect([at, anonRead.status]).toEqual([at, flag === "on" ? 404 : 401]);
      expect(anonRead.text).not.toContain(SECRET);
      const tooled = await call(
        "/mcp",
        mcp(stranger.token, tool, { owner: owner.handle, repo: hidden.name, ...args }),
        overrides,
      );
      const result = toolResult(tooled);
      expect([tool, result.isError]).toEqual([tool, true]);
      expect(result.content?.[0]?.text).toContain("404");
      expect(tooled.text).not.toContain(SECRET);
    },
  );

  it("serves the issue and pull request twins to a signed-in caller with no role, not to one with no credential", async () => {
    for (const twin of ["issues/2.md", "pull/1.md"]) {
      const signedIn = await call(
        `/${owner.handle}/${shown.name}/${twin}`,
        bearer(stranger.token),
        overrides,
      );
      expect([twin, signedIn.status]).toEqual([twin, 200]);
      expect(signedIn.text).toContain("shown");
      const none = await call(`/${owner.handle}/${shown.name}/${twin}`, anonymous(), overrides);
      expect([twin, none.status]).toEqual([twin, flag === "on" ? 404 : 401]);
      const secret = await call(
        `/${owner.handle}/${hidden.name}/${twin}`,
        bearer(stranger.token),
        overrides,
      );
      expect([twin, secret.status]).toEqual([twin, 404]);
      expect(secret.text).not.toContain(SECRET);
    }
  });
});

describe("what a public read's answer carries", () => {
  const read = async (at: string, init: RequestInit) => {
    const answered = await call(rest(shown.name, at), init, READS_ON);
    expect([at, answered.status]).toEqual([at, 200]);
    return JSON.parse(answered.text);
  };

  it("names a fork the head is in only to a caller who may see the fork", async () => {
    for (const init of [anonymous(), bearer(stranger.token), bearer(owner.token)]) {
      const pull = await read("pulls/1", init);
      expect(pull).toMatchObject({ head_repo_id: null, head_is_fork: true });
      const [listed] = (await read("pulls", init)).pull_requests;
      expect(listed).toMatchObject({ number: 1, head_repo_id: null, head_is_fork: true });
    }
    const theirs = await read("pulls/1", bearer(contributor.token));
    expect(theirs).toMatchObject({ head_repo_id: fork.id, head_is_fork: true });
  });

  it("marks no reactions as the viewer's own for a caller with no credential", async () => {
    const pull = await read("pulls/1", anonymous());
    expect(pull.reactions).toMatchObject({ total_count: 1, heart: 1 });
    expect(pull.reactions.viewer).toBeUndefined();
    const issue = await read("issues/2", anonymous());
    expect(issue.reactions).toMatchObject({ total_count: 1, "+1": 1 });
    expect(issue.reactions.viewer).toBeUndefined();
    const [comment] = (await read("issues/2/comments", anonymous())).comments;
    expect(comment.reactions).toMatchObject({ total_count: 1, rocket: 1 });
    expect(comment.reactions.viewer).toBeUndefined();
    const own = await read("pulls/1", bearer(owner.token));
    expect(own.reactions.viewer).toEqual([expect.objectContaining({ content: "heart" })]);
  });

  it("shows check runs and statuses as their producers wrote them", async () => {
    const checks = await read("commits/main/check-runs", anonymous());
    expect(checks.check_runs).toEqual([
      expect.objectContaining({
        name: "test",
        conclusion: "success",
        details_url: CHECK_URL,
        output: { title: "shown", summary: CHECK_SUMMARY },
      }),
    ]);
    const combined = await read("commits/main/status", anonymous());
    expect(combined).toMatchObject({ state: "success" });
    expect(combined.statuses).toEqual([
      expect.objectContaining({
        context: "lint",
        description: "shown",
        target_url: STATUS_URL,
        creator: { id: owner.principalId },
      }),
    ]);
  });

  it("keeps a commit's git identities, emails too, in commit reads", async () => {
    const commit = await read("commits/main", anonymous());
    expect(commit.commit.author).toMatchObject({ name: "Ada", email: GIT_EMAIL });
  });
});

describe("a fork's visibility after a committed change", () => {
  /** `env.DIRECTORY` whose lookup of repositories by id (the fork's visibility) fails. */
  const failingForkLookup = () => {
    let failed = 0;
    const wrap = (db: object): object =>
      new Proxy(db, {
        get(inner, prop) {
          const value = Reflect.get(inner, prop);
          if (prop === "prepare")
            return (query: string) => {
              if (query.includes("WHERE r.id IN (SELECT value FROM json_each(?))")) {
                failed++;
                throw new Error("directory down");
              }
              return (value as (q: string) => unknown).call(inner, query);
            };
          if (prop === "withSession")
            return (...args: unknown[]) =>
              wrap((value as (...a: unknown[]) => object).apply(inner, args));
          return typeof value === "function" ? value.bind(inner) : value;
        },
      });
    return { DIRECTORY: wrap(env.DIRECTORY), failed: () => failed };
  };

  it("answers a committed update 200, the fork shown as unseen, when its visibility can't be read", async () => {
    const lookup = failingForkLookup();
    const changed = await call(
      rest(shown.name, "pulls/1"),
      {
        method: "PATCH",
        headers: {
          Authorization: `Bearer ${contributor.token}`,
          "CF-Connecting-IP": clientIp,
          "Content-Type": "application/json",
          "Idempotency-Key": crypto.randomUUID(),
        },
        body: JSON.stringify({ title: "renamed" }),
      },
      { DIRECTORY: lookup.DIRECTORY },
    );
    expect(lookup.failed()).toBeGreaterThan(0);
    expect(changed.status, changed.text).toBe(200);
    expect(JSON.parse(changed.text)).toMatchObject({
      title: "renamed",
      head_repo_id: null,
      head_is_fork: true,
    });
    const read = await call(rest(shown.name, "pulls/1"), bearer(contributor.token));
    expect(JSON.parse(read.text)).toMatchObject({ title: "renamed", head_repo_id: fork.id });
  });

  it("still fails a read whose fork visibility can't be read", async () => {
    const lookup = failingForkLookup();
    const read = await call(rest(shown.name, "pulls/1"), bearer(contributor.token), {
      DIRECTORY: lookup.DIRECTORY,
    });
    expect(lookup.failed()).toBeGreaterThan(0);
    expect(read.status).toBe(500);
  });
});

describe("issues.list filters", () => {
  /** A cursor for the default listing (open, created, desc) of `repoId` that binds no filter. */
  const unfiltered = (repoId: string) =>
    encodeBytesCursor(
      new TextEncoder().encode(
        JSON.stringify({
          v: 1,
          r: repoId,
          s: "created",
          d: "desc",
          st: "open",
          t: "both",
          k: 1,
          n: 1,
        }),
      ),
    );

  it("answers a cursor alike whether a handle names anyone", async () => {
    const answers = [];
    for (const handle of [contributor.handle, `nobody${crypto.randomUUID().slice(0, 8)}`])
      for (const filter of ["creator", "assignee"]) {
        const answered = await call(
          rest(shown.name, `issues?${filter}=${handle}&cursor=${unfiltered(shown.id)}`),
          anonymous(),
          READS_ON,
        );
        answers.push({
          filter,
          status: answered.status,
          code: (JSON.parse(answered.text) as { code?: string }).code,
        });
      }
    expect(answers).toEqual([
      { filter: "creator", status: 422, code: "invalid_cursor" },
      { filter: "assignee", status: 422, code: "invalid_cursor" },
      { filter: "creator", status: 422, code: "invalid_cursor" },
      { filter: "assignee", status: 422, code: "invalid_cursor" },
    ]);
  });

  it("goes on to the next page with the cursor it gave, the filter unchanged", async () => {
    for (let i = 0; i < 2; i++)
      await ok(
        api("POST", `/repos/${owner.handle}/${shown.name}/issues`, contributor.token, {
          title: `more ${i}`,
        }),
      );
    const first = await call(
      rest(shown.name, `issues?creator=${contributor.handle}&per_page=1`),
      anonymous(),
      READS_ON,
    );
    const page = JSON.parse(first.text) as { next_cursor: string | null };
    expect(page.next_cursor).not.toBeNull();
    const next = await call(
      rest(
        shown.name,
        `issues?creator=${contributor.handle.toUpperCase()}&per_page=1&cursor=${page.next_cursor}`,
      ),
      anonymous(),
      READS_ON,
    );
    expect(next.status).toBe(200);
  });
});

describe("a public read's input refusals", () => {
  const STALE = [
    "pulls?cursor=%21",
    "pulls/1/files?cursor=%21",
    "pulls/1/comments?cursor=%21",
    "pulls/1/reviews?cursor=%21",
    "issues/2/comments?cursor=%21",
    "issues?cursor=%21",
    "commits/main/status?cursor=%21",
    "commits/main/check-runs?cursor=%21",
    "commits/main/check-runs?filter=all",
  ];

  it.each(STALE)(
    "%s answers 422 for a public repository, anonymously too, and 404 for a private one",
    async (at) => {
      for (const init of [anonymous(), bearer(stranger.token)]) {
        const answered = await call(rest(shown.name, at), init, READS_ON);
        expect([at, answered.status]).toEqual([at, 422]);
        const secret = await call(rest(hidden.name, at), init, READS_ON);
        const none = await call(rest(uniqueId("r"), at), init, READS_ON);
        expect([at, secret.status, none.status]).toEqual([at, 404, 404]);
      }
    },
  );
});
