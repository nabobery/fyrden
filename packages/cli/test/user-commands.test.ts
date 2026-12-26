import { spawnSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { mkdir, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { runGroup } from "../src/user/command.ts";
import { configPath, readConfig } from "../src/user/config.ts";
import { nodeUserIo, USER_GROUPS } from "../src/user/node.ts";
import {
  ACTOR,
  fakeFetch,
  fakeIo,
  ISSUE,
  JOB,
  ORIGIN,
  PULL,
  REPO,
  type Routes,
  RUN,
  STATUS,
  TOKEN,
  tempConfigHome,
} from "./user-fakes.ts";

const WHOAMI = {
  id: "usr_1",
  type: "user",
  handle: "alice",
  is_instance_admin: false,
  act: [{ id: "agt_1", handle: "helper" }],
  token: {
    id: "tok_1",
    type: "delegated",
    scopes: ["repo", "issues:write"],
    expires_at: 1_800_000_000_000,
    grant_id: "grt_1",
  },
};

const REPO_PATH = "/api/repos/alice/demo";

let home: string;
beforeEach(async () => {
  home = await tempConfigHome();
});
afterEach(async () => {
  await rm(home, { recursive: true, force: true });
});

async function cli(
  argv: readonly string[],
  options: {
    routes?: Routes;
    env?: Record<string, string>;
    stdin?: string;
    remotes?: Record<string, string>;
    files?: Record<string, string>;
  } = {},
) {
  const { fetch, sent } = fakeFetch(options.routes ?? {});
  const io = fakeIo({
    env: { XDG_CONFIG_HOME: home, FYRDEN_URL: ORIGIN, FYRDEN_TOKEN: TOKEN, ...options.env },
    fetch,
    ...(options.stdin !== undefined && { stdin: options.stdin }),
    remotes: options.remotes ?? { origin: "git@forge.example:alice/demo.git" },
    ...(options.files && { files: options.files }),
  });
  const [group, ...rest] = argv;
  const code = await runGroup(USER_GROUPS.get(group as string) as never, rest, io);
  const stdout = io.stdout.join("");
  const stderr = io.stderr.join("");
  expect(stdout + stderr).not.toContain(TOKEN);
  // biome-ignore lint/suspicious/noControlCharactersInRegex: no escape sequence may reach the terminal.
  if (!argv.includes("--json")) expect(stdout + stderr).not.toMatch(/\x1b/);
  return {
    code,
    stdout,
    stderr,
    sent,
    json: () => JSON.parse(stdout),
    jsonError: () => JSON.parse(stderr),
  };
}

describe("fyrden auth", () => {
  it("logs in with a token on stdin, checks it with meta.whoami and saves it 0600", async () => {
    const run = await cli(["auth", "login", "--url", "https://forge.example/", "--token-stdin"], {
      env: { FYRDEN_TOKEN: "", FYRDEN_URL: "" },
      stdin: `${TOKEN}\n`,
      routes: { "GET /api/user": WHOAMI },
    });
    expect(run.code).toBe(0);
    expect(run.stdout).toMatch(/^Logged in to https:\/\/forge\.example as alice \(user\)/);
    expect(run.sent[0]?.headers.get("Authorization")).toBe(`Bearer ${TOKEN}`);
    expect(run.sent[0]?.redirect).toBe("manual");
    const path = configPath({ XDG_CONFIG_HOME: home });
    expect((await stat(path)).mode & 0o777).toBe(0o600);
    expect((await stat(join(home, "fyrden"))).mode & 0o777).toBe(0o700);
    expect(await readConfig(path)).toEqual({
      version: 1,
      current: ORIGIN,
      hosts: { [ORIGIN]: { token: TOKEN, principal: "alice" } },
    });
  });

  it("saves nothing when the API refuses the token, and never repeats it", async () => {
    const run = await cli(["auth", "login", "--url", ORIGIN, "--token-stdin", "--json"], {
      env: { FYRDEN_TOKEN: "" },
      stdin: TOKEN,
      routes: {
        "GET /api/user": Response.json(
          { code: "bad_token", detail: `token ${TOKEN} is not valid` },
          { status: 401 },
        ),
      },
    });
    expect(run.code).toBe(1);
    expect(run.jsonError()).toEqual({
      schemaVersion: 1,
      command: "auth login",
      error: {
        code: "bad_token",
        message: "token <redacted> is not valid",
        status: 401,
        retryAfter: null,
      },
    });
    await expect(readFile(configPath({ XDG_CONFIG_HOME: home }))).rejects.toThrow(/ENOENT/);
  });

  it.each([
    [["--url", "http://forge.example"], /--url must be the API's origin/],
    [["--url", "https://forge.example/api"], /--url must be the API's origin/],
    [[], /--url \(or FYRDEN_URL\) names the host/],
  ])("refuses login %j before sending anything", async (flags, message) => {
    const run = await cli(["auth", "login", ...flags], { env: { FYRDEN_URL: "" } });
    expect(run.code).toBe(2);
    expect(run.stderr).toMatch(message);
    expect(run.sent).toEqual([]);
  });

  it("refuses a token argument: there is no --token flag", async () => {
    const run = await cli(["auth", "login", "--url", ORIGIN, "--token", "abc"]);
    expect(run.code).toBe(2);
    expect(run.stderr).toMatch(/unknown flag --token/);
  });

  it("refuses a token from stdin that is not one, without printing it", async () => {
    const run = await cli(["auth", "login", "--url", ORIGIN, "--token-stdin"], {
      stdin: "two words",
    });
    expect(run.code).toBe(2);
    expect(run.stderr).not.toContain("two words");
  });

  it("shows the active login's principal, scopes, grant and agents", async () => {
    const run = await cli(["auth", "status"], { routes: { "GET /api/user": WHOAMI } });
    expect(run.code).toBe(0);
    expect(run.stdout).toContain("# https://forge.example");
    expect(run.stdout).toContain("- Scopes: repo, issues:write");
    expect(run.stdout).toContain("- Grant: grt_1");
    expect(run.stdout).toContain("- Token from: FYRDEN_TOKEN");
    expect(run.stdout).toContain("| helper | agt_1 |");
  });

  it("says when there is no token for the host", async () => {
    const run = await cli(["auth", "status", "--json"], { env: { FYRDEN_TOKEN: "" } });
    expect(run.code).toBe(1);
    expect(run.jsonError().error.code).toBe("not_logged_in");
  });

  it("uses a saved token only for the host it was saved for", async () => {
    await cli(["auth", "login", "--url", ORIGIN, "--token-stdin"], {
      env: { FYRDEN_TOKEN: "" },
      stdin: TOKEN,
      routes: { "GET /api/user": WHOAMI },
    });
    const same = await cli(["repo", "view", "alice/demo"], {
      env: { FYRDEN_TOKEN: "", FYRDEN_URL: "" },
      routes: { [`GET ${REPO_PATH}`]: REPO },
    });
    expect(same.sent[0]?.url.origin).toBe(ORIGIN);
    expect(same.sent[0]?.headers.get("Authorization")).toBe(`Bearer ${TOKEN}`);
    const other = await cli(["repo", "view", "alice/demo", "--url", "https://other.example"], {
      env: { FYRDEN_TOKEN: "", FYRDEN_URL: "" },
      routes: { [`GET ${REPO_PATH}`]: REPO },
    });
    expect(other.sent[0]?.url.origin).toBe("https://other.example");
    expect(other.sent[0]?.headers.get("Authorization")).toBeNull();
  });

  it("lists saved hosts without tokens and forgets one on logout", async () => {
    await cli(["auth", "login", "--url", ORIGIN, "--token-stdin"], {
      env: { FYRDEN_TOKEN: "" },
      stdin: TOKEN,
      routes: { "GET /api/user": WHOAMI },
    });
    const hosts = await cli(["auth", "hosts", "--json"]);
    expect(hosts.json()).toEqual({
      schemaVersion: 1,
      command: "auth hosts",
      data: { hosts: [{ host: ORIGIN, principal: "alice", current: true }] },
    });
    const out = await cli(["auth", "logout"], { env: { FYRDEN_URL: "" } });
    expect(out.code).toBe(0);
    expect(out.stdout).toContain("Logged out of https://forge.example. FYRDEN_TOKEN is still set");
    expect(await readConfig(configPath({ XDG_CONFIG_HOME: home }))).toEqual({
      version: 1,
      current: null,
      hosts: {},
    });
    const again = await cli(["auth", "logout"], { env: { FYRDEN_URL: "" } });
    expect(again.code).toBe(1);
  });
});

describe("requests", () => {
  it("refuses a redirect without following it or naming the token", async () => {
    const run = await cli(["repo", "view", "--json"], {
      routes: {
        [`GET ${REPO_PATH}`]: new Response(null, {
          status: 302,
          headers: { Location: "https://evil.example/steal" },
        }),
      },
    });
    expect(run.code).toBe(1);
    expect(run.sent).toHaveLength(1);
    expect(run.jsonError().error.code).toBe("redirect_refused");
    expect(run.jsonError().error.message).toMatch(/https:\/\/evil\.example/);
  });

  it("reports a refusal's status and retry time in the error envelope", async () => {
    const run = await cli(["repo", "list", "--json"], {
      routes: {
        "GET /api/user/repos": Response.json(
          { code: "rate_limited", detail: "slow down", retry_after: 30 },
          { status: 429 },
        ),
      },
    });
    expect(run.code).toBe(1);
    expect(run.stdout).toBe("");
    expect(run.jsonError()).toEqual({
      schemaVersion: 1,
      command: "repo list",
      error: { code: "rate_limited", message: "slow down", status: 429, retryAfter: 30 },
    });
  });

  it("answers a usage error with exit 2, as an envelope under --json", async () => {
    const run = await cli(["pr", "view", "seven", "--json"]);
    expect(run.code).toBe(2);
    expect(run.jsonError()).toEqual({
      schemaVersion: 1,
      command: "pr view",
      error: {
        code: "usage",
        message: expect.stringMatching(/the number must be a whole number/),
        status: null,
        retryAfter: null,
      },
    });
    const text = await cli(["pr", "view"]);
    expect(text.code).toBe(2);
    expect(text.stderr).toMatch(
      /^fyrden pr view: missing <number> \[usage\]\nusage: fyrden pr view <number>/,
    );
  });

  it("names the repository when there is no origin to infer it from", async () => {
    const run = await cli(["pr", "list"], { remotes: {} });
    expect(run.code).toBe(1);
    expect(run.stderr).toMatch(/no repository: pass -R owner\/name/);
  });

  it("prints help for a group and a command, and refuses an unknown command", async () => {
    expect((await cli(["ci", "--help"])).stdout).toMatch(/^usage: fyrden ci <command>/);
    expect((await cli(["ci", "logs", "-h"])).stdout).toMatch(
      /^usage: fyrden ci logs <run-id> <job-id>/,
    );
    expect((await cli(["auth", "help"])).stdout).toMatch(/gh api/);
    const none = await cli(["ci"]);
    expect(none.code).toBe(2);
    expect(none.stderr).toMatch(/^usage: fyrden ci/);
    const unknown = await cli(["ci", "launch"]);
    expect(unknown.code).toBe(2);
    expect(unknown.stderr).toMatch(/unknown command ci launch/);
  });
});

describe("fyrden repo", () => {
  it("lists repositories as a Markdown table with the next page's cursor", async () => {
    const run = await cli(["repo", "list", "--limit", "2"], {
      routes: { "GET /api/user/repos": { repos: [REPO], next_cursor: "c2" } },
    });
    expect(run.sent[0]?.url.searchParams.get("per_page")).toBe("2");
    expect(run.stdout).toBe(
      "| Repository | Visibility | Default branch | Description |\n|---|---|---|---|\n| alice/demo | private | main | A demo \\| repo |\n\nMore: pass `--cursor c2` for the next page.\n",
    );
  });

  it("views the repository the git origin names, and one named", async () => {
    const inferred = await cli(["repo", "view"], { routes: { [`GET ${REPO_PATH}`]: REPO } });
    expect(inferred.stdout).toMatch(/^# alice\/demo\n\nA demo \| repo\n\n- Id: rep_1\n/);
    const named = await cli(["repo", "view", "bob/other"], {
      routes: { "GET /api/repos/bob/other": { ...REPO, full_name: "bob/other" } },
    });
    expect(named.stdout).toMatch(/^# bob\/other/);
  });

  it("creates and forks repositories", async () => {
    const created = await cli(["repo", "create", "demo"], {
      routes: { "POST /api/user/repos": REPO },
    });
    expect(created.sent[0]?.body).toEqual({ name: "demo" });
    expect(created.sent[0]?.headers.get("Idempotency-Key")).toBeTruthy();
    expect(created.stdout).toBe("Created alice/demo.\n");
    const described = await cli(["repo", "create", "demo", "--description", "A demo"], {
      routes: { "POST /api/user/repos": REPO },
    });
    expect(described.sent[0]?.body).toEqual({ name: "demo", description: "A demo" });
    const forked = await cli(["repo", "fork", "-R", "bob/other", "--name", "mine"], {
      routes: { "POST /api/repos/bob/other/forks": { ...REPO, full_name: "alice/mine" } },
    });
    expect(forked.sent[0]?.body).toEqual({ name: "mine" });
    expect(forked.stdout).toBe("Forked bob/other to alice/mine.\n");
  });

  it("lists branches, tags and commits", async () => {
    const sha = "c".repeat(40);
    const branches = await cli(["repo", "branches"], {
      routes: {
        [`GET ${REPO_PATH}/branches`]: {
          branches: [{ name: "main", commit: { sha }, protected: true }],
          next_cursor: null,
        },
      },
    });
    expect(branches.stdout).toContain(`| main | ${sha} | yes |`);
    const tags = await cli(["repo", "tags", "--json"], {
      routes: {
        [`GET ${REPO_PATH}/tags`]: { tags: [{ name: "v1", commit: { sha } }], next_cursor: null },
      },
    });
    expect(tags.json().data.tags[0].name).toBe("v1");
    const author = { name: "Alice", email: "a@e", date: "2026-01-01T00:00:00Z" };
    const commits = await cli(["repo", "commits", "--ref", "feature", "--path", "src"], {
      routes: {
        [`GET ${REPO_PATH}/commits`]: {
          commits: [
            { sha, commit: { message: "Subject\n\nBody", author, committer: author }, parents: [] },
          ],
          next_cursor: null,
        },
      },
    });
    expect(commits.sent[0]?.url.searchParams.get("sha")).toBe("feature");
    expect(commits.sent[0]?.url.searchParams.get("path")).toBe("src");
    expect(commits.stdout).toContain(`| ${sha} | Alice | 2026-01-01T00:00:00Z | Subject |`);
  });
});

describe("fyrden pr", () => {
  const pull = `${REPO_PATH}/pulls/7`;

  it("lists pull requests by state, stripping escape sequences from titles", async () => {
    const run = await cli(["pr", "list", "--state", "all"], {
      routes: {
        [`GET ${REPO_PATH}/pulls`]: {
          pull_requests: [{ ...PULL, title: "\x1b[31mred\x1b[0m title", draft: true }],
          next_cursor: null,
        },
      },
    });
    expect(run.sent[0]?.url.searchParams.get("state")).toBe("all");
    expect(run.stdout).toContain("| 7 | red title | alice | feature | main | open (draft) |");
  });

  it("views a pull request with its readiness", async () => {
    const run = await cli(["pr", "view", "7"], {
      routes: { [`GET ${pull}`]: PULL, [`GET ${pull}/status`]: STATUS },
    });
    expect(run.stdout).toContain("# #7 Add a feature");
    expect(run.stdout).toContain("## Readiness");
    expect(run.stdout).toContain("- Reviews: ready: 1 of 1 approvals, 0 requesting changes");
    expect(run.stdout).toContain("| ci/test | passed |");
    expect(run.stdout).toContain("## Body\n\nBody text");
    const json = await cli(["pr", "view", "7", "--json"], {
      routes: { [`GET ${pull}`]: PULL, [`GET ${pull}/status`]: STATUS },
    });
    expect(json.json()).toEqual({
      schemaVersion: 1,
      command: "pr view",
      data: { pull: PULL, status: STATUS },
    });
  });

  it("opens a pull request into the default branch unless a base is given, body from a file", async () => {
    const run = await cli(
      ["pr", "create", "--title", "T", "--head", "feature", "--draft", "--body-file", "body.md"],
      {
        files: { "body.md": "From a file" },
        routes: { [`GET ${REPO_PATH}`]: REPO, [`POST ${REPO_PATH}/pulls`]: PULL },
      },
    );
    expect(run.sent[1]?.body).toEqual({
      title: "T",
      head: "feature",
      base: "main",
      body: "From a file",
      draft: true,
    });
    expect(run.stdout).toBe("Opened #7: Add a feature (feature into main).\n");
  });

  it("sends --head-repo as a name and refuses an owner/name before sending anything", async () => {
    const run = await cli(
      [
        "pr",
        "create",
        "--title",
        "T",
        "--head",
        "bob:topic",
        "--base",
        "main",
        "--head-repo",
        "fork",
      ],
      { routes: { [`POST ${REPO_PATH}/pulls`]: PULL } },
    );
    expect(run.sent[0]?.body).toMatchObject({ head: "bob:topic", head_repo: "fork" });
    const refused = await cli([
      "pr",
      "create",
      "--title",
      "T",
      "--head",
      "bob:topic",
      "--head-repo",
      "bob/fork",
    ]);
    expect(refused.code).toBe(2);
    expect(refused.stderr).toMatch(/--head-repo takes the repository's name only/);
    expect(refused.sent).toEqual([]);
  });

  it("edits a pull request at the version it expects", async () => {
    const run = await cli(
      ["pr", "edit", "7", "--ready", "--title", "New", "--expected-version", "3"],
      {
        routes: { [`PATCH ${pull}`]: { ...PULL, version: 4 } },
      },
    );
    expect(run.sent[0]?.body).toEqual({ title: "New", draft: false, expected_version: 3 });
    expect(run.stdout).toBe("Updated #7 (version 4).\n");
    const nothing = await cli(["pr", "edit", "7"]);
    expect(nothing.code).toBe(2);
  });

  it("merges at the expected head, looking the head up when none is given", async () => {
    const merged = {
      sha: "m".repeat(40),
      merged: true,
      message: "Pull Request successfully merged",
    };
    const given = await cli(
      ["pr", "merge", "7", "--method", "squash", "--expected-head-sha", "abc"],
      {
        routes: { [`PUT ${pull}/merge`]: merged },
      },
    );
    expect(given.sent).toHaveLength(1);
    expect(given.sent[0]?.body).toEqual({ sha: "abc", merge_method: "squash" });
    const looked = await cli(["pr", "merge", "7"], {
      routes: { [`GET ${pull}`]: PULL, [`PUT ${pull}/merge`]: merged },
    });
    expect(looked.sent[1]?.body).toEqual({ sha: PULL.head.sha });
    expect(looked.stdout).toContain(`Merged #7 at head ${PULL.head.sha}`);
  });

  it("shows readiness and conflicts", async () => {
    const status = await cli(["pr", "status", "7"], { routes: { [`GET ${pull}/status`]: STATUS } });
    expect(status.stdout).toContain("# #7 readiness");
    expect(status.stdout).toContain("- Mergeability: clean");
    const conflicts = await cli(["pr", "conflicts", "7"], {
      routes: {
        [`GET ${pull}/conflicts`]: {
          base_sha: "b",
          head_sha: "h",
          conflict_snapshot: "snap",
          files: [{ path: "a.ts", kind: "content", editable: true, content: "<<<<", conflicts: 2 }],
        },
      },
    });
    expect(conflicts.stdout).toContain("| a.ts | content | 2 | yes |");
    expect(conflicts.stdout).not.toContain("<<<<");
  });

  it("comments on the conversation and reviews at the current head", async () => {
    const comment = await cli(["pr", "comment", "7", "--body", "LGTM"], {
      routes: {
        [`POST ${REPO_PATH}/issues/7/comments`]: { id: 99, issue_number: 7, body: "LGTM" },
      },
    });
    expect(comment.sent[0]?.body).toEqual({ body: "LGTM" });
    expect(comment.stdout).toBe("Commented on #7 (comment 99).\n");
    const review = await cli(["pr", "review", "7", "--approve"], {
      routes: {
        [`GET ${pull}`]: PULL,
        [`POST ${pull}/reviews`]: { id: 5, state: "APPROVED", user: ACTOR },
      },
    });
    expect(review.sent[1]?.body).toEqual({ commit_id: PULL.head.sha, event: "APPROVE" });
    expect(review.stdout).toBe(`Reviewed #7 at ${PULL.head.sha}: APPROVED (review 5).\n`);
    const unclear = await cli(["pr", "review", "7", "--approve", "--comment", "--body", "x"]);
    expect(unclear.code).toBe(2);
    const bodiless = await cli(["pr", "review", "7", "--request-changes"]);
    expect(bodiless.code).toBe(2);
  });
});

describe("fyrden issue", () => {
  const issue = `${REPO_PATH}/issues/4`;

  it("lists issues without pull requests", async () => {
    const run = await cli(["issue", "list", "--label", "bug", "--state", "closed"], {
      routes: { [`GET ${REPO_PATH}/issues`]: { issues: [ISSUE], next_cursor: null } },
    });
    const query = run.sent[0]?.url.searchParams;
    expect([query?.get("type"), query?.get("labels"), query?.get("state")]).toEqual([
      "issues",
      "bug",
      "closed",
    ]);
    expect(run.stdout).toContain(
      "| 4 | Something broke | alice | open | - | 2023-11-14T22:13:20.000Z |",
    );
  });

  it("views, opens and edits issues, the edit at an expected version", async () => {
    const view = await cli(["issue", "view", "4"], { routes: { [`GET ${issue}`]: ISSUE } });
    expect(view.stdout).toMatch(/^# #4 Something broke\n/);
    const create = await cli(
      ["issue", "create", "--title", "T", "--label", "a", "--label", "b", "--body-file", "-"],
      { stdin: "piped body", routes: { [`POST ${REPO_PATH}/issues`]: ISSUE } },
    );
    expect(create.sent[0]?.body).toEqual({ title: "T", body: "piped body", labels: ["a", "b"] });
    const edit = await cli(["issue", "edit", "4", "--body", "new", "--expected-version", "5"], {
      routes: {
        [`PATCH ${issue}`]: Response.json(
          { code: "stale", detail: "the issue changed", current_version: 6 },
          { status: 409 },
        ),
      },
    });
    expect(edit.sent[0]?.body).toEqual({ body: "new", expected_version: 5 });
    expect(edit.code).toBe(1);
    expect(edit.stderr).toBe("fyrden issue edit: the issue changed [stale, HTTP 409]\n");
  });

  it("closes with a reason, reopens and comments", async () => {
    const close = await cli(["issue", "close", "4", "--reason", "not_planned"], {
      routes: { [`PATCH ${issue}`]: { ...ISSUE, state: "closed", state_reason: "not_planned" } },
    });
    expect(close.sent[0]?.body).toEqual({ state: "closed", state_reason: "not_planned" });
    expect(close.stdout).toBe("Closed #4 (version 5).\n");
    const reopen = await cli(["issue", "reopen", "4", "--expected-version", "6"], {
      routes: { [`PATCH ${issue}`]: ISSUE },
    });
    expect(reopen.sent[0]?.body).toEqual({ state: "open", expected_version: 6 });
    expect((await cli(["issue", "reopen", "4", "--reason", "completed"])).code).toBe(2);
    const comment = await cli(["issue", "comment", "4", "--body", "hi"], {
      routes: { [`POST ${issue}/comments`]: { id: 3, issue_number: 4, body: "hi" } },
    });
    expect(comment.stdout).toBe("Commented on #4 (comment 3).\n");
  });
});

describe("fyrden ci", () => {
  const run = `${REPO_PATH}/actions/runs/run_abc`;

  it("lists runs with filters", async () => {
    const list = await cli(["ci", "list", "--branch", "main", "--status", "failure"], {
      routes: { [`GET ${REPO_PATH}/actions/runs`]: { workflow_runs: [RUN], next_cursor: null } },
    });
    expect(list.sent[0]?.url.searchParams.get("branch")).toBe("main");
    expect(list.sent[0]?.url.searchParams.get("status")).toBe("failure");
    expect(list.stdout).toContain(
      "| run_abc | CI | Add a feature | feature | push | completed | failure |",
    );
    expect((await cli(["ci", "list", "--status", "broken"])).code).toBe(2);
  });

  it("views a run with its jobs", async () => {
    const view = await cli(["ci", "view", "run_abc"], {
      routes: {
        [`GET ${run}`]: { ...RUN, approval: null, errors: [], faults: [] },
        [`GET ${run}/jobs`]: { jobs: [JOB], next_cursor: null },
      },
    });
    expect(view.stdout).toContain("# CI: Add a feature");
    expect(view.stdout).toContain("## Jobs");
    expect(view.stdout).toContain("| 1 | test | completed | failure |");
  });

  it("cancels and re-runs at an attempt", async () => {
    const cancel = await cli(["ci", "cancel", "run_abc", "--attempt", "1"], {
      routes: { [`POST ${run}/cancel`]: {} },
    });
    expect(cancel.sent[0]?.body).toEqual({ attempt: 1 });
    expect(cancel.stdout).toBe("Cancelling run run_abc.\n");
    const rerun = await cli(["ci", "rerun", "run_abc"], {
      routes: { [`POST ${run}/rerun`]: { run_attempt: 2 } },
    });
    expect(rerun.stdout).toBe("Re-running run run_abc as attempt 2.\n");
  });

  it("reads a job's log page by page, joining split rows and stripping escapes", async () => {
    const pages: Record<string, unknown> = {
      "": {
        rows: [
          { i: 0, t: 1, c: "\x1b[32mok\x1b[0m" },
          { i: 1, t: 2, c: "part one ", o: 0, end: false },
        ],
        state: "complete",
        end: 3,
        next_cursor: "p2",
      },
      p2: {
        rows: [
          { i: 1, t: 2, c: "part two", o: 9, end: true },
          { i: 2, omitted: "row_too_large", bytes: 999 },
        ],
        state: "complete",
        end: 3,
        next_cursor: null,
      },
    };
    const logs = await cli(["ci", "logs", "run_abc", "1"], {
      routes: {
        [`GET ${run}/jobs/1/logs/rows`]: (sent) => pages[sent.url.searchParams.get("cursor") ?? ""],
      },
    });
    expect(logs.sent).toHaveLength(2);
    expect(logs.stdout).toBe(
      "# Run run_abc job 1 log (complete, 3 rows stored)\n\n```\nok\npart one part two\n[row 2 omitted: 999 bytes]\n```\n",
    );
    const tail = await cli(["ci", "logs", "run_abc", "1", "--tail", "5", "--json"], {
      routes: {
        [`GET ${run}/jobs/1/logs/rows`]: { rows: [], state: "streaming", end: 0, next_cursor: "s" },
      },
    });
    expect(tail.sent[0]?.url.searchParams.get("tail")).toBe("5");
    expect(tail.json().data).toEqual({
      state: "streaming",
      end: 0,
      next_cursor: "s",
      next_from: null,
      rows: [],
    });
    expect((await cli(["ci", "logs", "run_abc", "1", "--tail", "1", "--from", "2"])).code).toBe(2);
  });
});

describe("config, output and log edge cases", () => {
  it("keeps a logout that lands while a login waits on meta.whoami", async () => {
    const path = configPath({ XDG_CONFIG_HOME: home });
    await cli(["auth", "login", "--url", "https://a.example", "--token-stdin"], {
      env: { FYRDEN_TOKEN: "" },
      stdin: "token-a",
      routes: { "GET /api/user": WHOAMI },
    });
    await cli(["auth", "login", "--url", ORIGIN, "--token-stdin"], {
      env: { FYRDEN_TOKEN: "" },
      stdin: TOKEN,
      routes: {
        "GET /api/user": () => {
          writeFileSync(path, JSON.stringify({ version: 1, current: null, hosts: {} }));
          return WHOAMI;
        },
      },
    });
    expect(Object.keys((await readConfig(path)).hosts)).toEqual([ORIGIN]);
  });

  it("keeps the JSON envelope whole when the token is a JSON delimiter", async () => {
    const run = await cli(["repo", "view", "--json"], { env: { FYRDEN_TOKEN: '"' } });
    expect(run.code).toBe(1);
    expect(run.jsonError()).toMatchObject({ schemaVersion: 1, command: "repo view" });
  });

  it("reads --json as output mode only where it is a flag", async () => {
    const asTitle = await cli(["issue", "create", "--title", "--json"], {
      routes: { [`POST ${REPO_PATH}/issues`]: ISSUE },
    });
    expect(asTitle.sent[0]?.body).toEqual({ title: "--json" });
    expect(asTitle.stdout).toBe("Opened #4: Something broke.\n");
    const afterDashes = await cli(["repo", "view", "--", "--json"]);
    expect(afterDashes.code).toBe(2);
    expect(afterDashes.stderr).toMatch(/^fyrden repo view: --repo must be owner\/name/);
  });

  it("leaves a malformed FYRDEN_TOKEN out of commands that do not use it", async () => {
    const env = { FYRDEN_TOKEN: "bad value" };
    expect((await cli(["auth", "--help"], { env })).code).toBe(0);
    expect((await cli(["auth", "hosts"], { env })).code).toBe(0);
    const login = await cli(["auth", "login", "--url", ORIGIN, "--token-stdin"], {
      env,
      stdin: TOKEN,
      routes: { "GET /api/user": WHOAMI },
    });
    expect(login.code).toBe(0);
    const used = await cli(["repo", "view"], { env });
    expect(used.code).toBe(2);
    expect(used.stderr).toMatch(/FYRDEN_TOKEN is not a token/);
    expect(used.stderr).not.toContain("bad value");
  });

  it("refuses a symlinked config without touching its target", async () => {
    const target = join(home, "elsewhere.json");
    const saved = {
      version: 1,
      current: ORIGIN,
      hosts: { [ORIGIN]: { token: TOKEN, principal: null } },
    };
    await writeFile(target, JSON.stringify(saved));
    await mkdir(join(home, "fyrden"));
    await symlink(target, configPath({ XDG_CONFIG_HOME: home }));
    const out = await cli(["auth", "logout", "--json"]);
    expect(out.code).toBe(1);
    expect(out.jsonError().error.code).toBe("config_symlink");
    expect(JSON.parse(await readFile(target, "utf8"))).toEqual(saved);
  });

  it("pins ci view's jobs to the run's attempt, or the one asked for", async () => {
    const run = `${REPO_PATH}/actions/runs/run_abc`;
    const routes = {
      [`GET ${run}`]: { ...RUN, run_attempt: 2, approval: null, errors: [], faults: [] },
      [`GET ${run}/jobs`]: { jobs: [JOB], next_cursor: null },
    };
    const current = await cli(["ci", "view", "run_abc"], { routes });
    expect(current.sent[1]?.url.searchParams.get("attempt")).toBe("2");
    expect(current.stdout).toContain("## Jobs (attempt 2)");
    const older = await cli(["ci", "view", "run_abc", "--attempt", "1", "--json"], { routes });
    expect(older.sent[1]?.url.searchParams.get("attempt")).toBe("1");
    expect(older.json().data.jobsAttempt).toBe(1);
  });

  it("caps ci logs at --max-rows logical rows and says where to continue", async () => {
    const logs = await cli(["ci", "logs", "run_abc", "1", "--max-rows", "1", "--json"], {
      routes: {
        [`GET ${REPO_PATH}/actions/runs/run_abc/jobs/1/logs/rows`]: {
          rows: [
            { i: 0, t: 1, c: "a ", o: 0, end: false },
            { i: 0, t: 1, c: "b", o: 2, end: true },
            { i: 1, t: 2, c: "c" },
            { i: 2, t: 3, c: "d" },
          ],
          state: "complete",
          end: 3,
          next_cursor: null,
        },
      },
    });
    expect(logs.json().data).toMatchObject({ next_cursor: null, next_from: 1 });
    expect(logs.json().data.rows).toEqual([{ i: 0, t: 1, c: "a b" }]);
    const text = await cli(["ci", "logs", "run_abc", "1", "--max-rows", "1"], {
      routes: {
        [`GET ${REPO_PATH}/actions/runs/run_abc/jobs/1/logs/rows`]: {
          rows: [
            { i: 0, t: 1, c: "`\x1b[0m``" },
            { i: 1, t: 2, c: "c" },
          ],
          state: "complete",
          end: 2,
          next_cursor: null,
        },
      },
    });
    expect(text.stdout).toBe(
      "# Run run_abc job 1 log (complete, 2 rows stored)\n\n````\n```\n````\n\nStopped at --max-rows 1: continue with --from 1.\n",
    );
  });

  it("infers the repository through git's own URL rewrites", async () => {
    const dir = await tempConfigHome();
    try {
      const git = (...args: string[]) =>
        expect(spawnSync("git", ["-C", dir, ...args], { encoding: "utf8" }).status).toBe(0);
      git("init", "-q");
      git("remote", "add", "origin", "fyr:demo.git");
      git("config", "url.https://forge.example/alice/.insteadOf", "fyr:");
      expect(await nodeUserIo(dir).gitRemotes()).toEqual(
        new Map([["origin", "https://forge.example/alice/demo.git"]]),
      );
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("error format, redaction and log paging", () => {
  const rowsPath = `${REPO_PATH}/actions/runs/run_abc/jobs/1/logs/rows`;

  it("picks the error format from where --json is a flag, even when parsing fails", async () => {
    const asValue = await cli(["issue", "create", "--title", "--json", "--invalid"]);
    expect(asValue.code).toBe(2);
    expect(asValue.stderr).toMatch(/^fyrden issue create: unknown flag --invalid/);
    const asFlag = await cli(["issue", "create", "--title", "--", "--json", "--invalid"]);
    expect(asFlag.code).toBe(2);
    expect(asFlag.jsonError().error).toMatchObject({
      code: "usage",
      message: "unknown flag --invalid",
    });
  });

  it("redacts a token as JSON escapes it inside text", async () => {
    const token = String.raw`tok\en`;
    const run = await cli(["ci", "logs", "run_abc", "1"], {
      env: { FYRDEN_TOKEN: token },
      routes: {
        [`GET ${rowsPath}`]: {
          rows: [{ i: 0, t: 1, c: JSON.stringify({ token }) }],
          state: "complete",
          end: 1,
          next_cursor: null,
        },
      },
    });
    expect(run.stdout).toContain('{"token":"<redacted>"}');
    expect(run.stdout).not.toContain(String.raw`tok\\en`);
  });

  it("prints the cursor to follow a log that is still open", async () => {
    const run = await cli(["ci", "logs", "run_abc", "1", "--tail", "1"], {
      routes: {
        [`GET ${rowsPath}`]: {
          rows: [{ i: 9, t: 1, c: "last" }],
          state: "streaming",
          end: 10,
          next_cursor: "follow",
        },
      },
    });
    expect(run.stdout).toContain("More rows may follow: continue with --cursor follow.");
    const closed = await cli(["ci", "logs", "run_abc", "1"], {
      routes: {
        [`GET ${rowsPath}`]: {
          rows: [{ i: 0, t: 1, c: "only" }],
          state: "complete",
          end: 1,
          next_cursor: null,
        },
      },
    });
    expect(closed.stdout).not.toContain("--cursor");
  });

  it("reads a tail once, keeping its cursor to follow the log", async () => {
    const run = await cli(["ci", "logs", "run_abc", "1", "--tail", "1", "--json"], {
      routes: {
        [`GET ${rowsPath}`]: {
          rows: [{ i: 9, t: 1, c: "last" }],
          state: "streaming",
          end: 10,
          next_cursor: "follow",
        },
      },
    });
    expect(run.sent).toHaveLength(1);
    expect(run.json().data).toMatchObject({ next_cursor: "follow", next_from: null });
  });

  it("keeps the cursor when the cap drops no stored row, and finishes a row split across it", async () => {
    const exact = await cli(["ci", "logs", "run_abc", "1", "--max-rows", "2"], {
      routes: {
        [`GET ${rowsPath}`]: {
          rows: [
            { i: 0, t: 1, c: "a" },
            { i: 1, t: 1, c: "b" },
          ],
          state: "streaming",
          end: 2,
          next_cursor: "more",
        },
      },
    });
    expect(exact.sent).toHaveLength(1);
    expect(exact.stdout).toContain("Stopped at --max-rows: continue with --cursor more.");
    const pages: Record<string, unknown> = {
      "": {
        rows: [
          { i: 0, t: 1, c: "a" },
          { i: 1, t: 1, c: "b1 ", o: 0, end: false },
        ],
        state: "complete",
        end: 3,
        next_cursor: "p2",
      },
      p2: {
        rows: [
          { i: 1, t: 1, c: "b2", o: 3, end: true },
          { i: 2, t: 1, c: "c" },
        ],
        state: "complete",
        end: 3,
        next_cursor: null,
      },
    };
    const split = await cli(["ci", "logs", "run_abc", "1", "--max-rows", "2", "--json"], {
      routes: { [`GET ${rowsPath}`]: (sent) => pages[sent.url.searchParams.get("cursor") ?? ""] },
    });
    expect(split.sent).toHaveLength(2);
    expect(split.json().data).toMatchObject({ next_cursor: null, next_from: 2 });
    expect(split.json().data.rows).toEqual([
      { i: 0, t: 1, c: "a" },
      { i: 1, t: 1, c: "b1 b2" },
    ]);
  });

  it("stops after --max-pages pages with a cursor to resume from", async () => {
    let n = 0;
    const run = await cli(["ci", "logs", "run_abc", "1", "--max-pages", "2"], {
      routes: {
        [`GET ${rowsPath}`]: () => {
          const i = n++;
          return {
            rows: [{ i, t: 1, c: `row ${i}` }],
            state: "streaming",
            end: 99,
            next_cursor: `c${i + 1}`,
          };
        },
      },
    });
    expect(run.sent).toHaveLength(2);
    expect(run.stdout).toContain("Stopped at --max-pages: continue with --cursor c2.");
    const resumed = await cli(
      ["ci", "logs", "run_abc", "1", "--cursor", "c2", "--max-pages", "1"],
      {
        routes: {
          [`GET ${rowsPath}`]: { rows: [], state: "streaming", end: 99, next_cursor: "c2" },
        },
      },
    );
    expect(resumed.sent[0]?.url.searchParams.get("cursor")).toBe("c2");
  });
});

describe("split log rows", () => {
  const rowsPath = `${REPO_PATH}/actions/runs/run_abc/jobs/1/logs/rows`;
  const halves: Record<string, unknown> = {
    "": {
      rows: [{ i: 0, t: 1, c: `key=${TOKEN.slice(0, 8)}`, o: 0, end: false }],
      state: "complete",
      end: 1,
      next_cursor: "p2",
    },
    p2: {
      rows: [{ i: 0, t: 1, c: TOKEN.slice(8), o: 12, end: true }],
      state: "complete",
      end: 1,
      next_cursor: null,
    },
  };

  it("redacts a token split across a row's pieces in JSON as in Markdown", async () => {
    const routes = {
      [`GET ${rowsPath}`]: (sent: { url: URL }) =>
        halves[sent.url.searchParams.get("cursor") ?? ""],
    };
    const json = await cli(["ci", "logs", "run_abc", "1", "--json"], { routes });
    expect(json.json().data.rows).toEqual([{ i: 0, t: 1, c: "key=<redacted>" }]);
    const text = await cli(["ci", "logs", "run_abc", "1"], { routes });
    expect(text.stdout).toContain("key=<redacted>");
  });

  it("holds --max-pages mid-row and resumes at the piece's offset", async () => {
    const routes = {
      [`GET ${rowsPath}`]: (sent: { url: URL }) =>
        halves[sent.url.searchParams.get("cursor") ?? ""],
    };
    const first = await cli(["ci", "logs", "run_abc", "1", "--max-pages", "1", "--json"], {
      routes,
    });
    expect(first.sent).toHaveLength(1);
    expect(first.json().data).toMatchObject({ next_cursor: "p2", next_from: null });
    const resumed = await cli(["ci", "logs", "run_abc", "1", "--cursor", "p2"], { routes });
    expect(resumed.sent).toHaveLength(1);
    expect(resumed.stdout).toContain(`\`\`\`\n…${TOKEN.slice(8)}\n\`\`\``);
  });
});

describe("the fyrden binary", () => {
  it("runs a user command under Node's own type stripping, loading @fyrden/sdk", () => {
    const env: Record<string, string> = {
      PATH: process.env.PATH ?? "",
      XDG_CONFIG_HOME: "/nonexistent/fyrden-config",
    };
    const bin = resolve(import.meta.dirname, "../src/index.ts");
    const hosts = spawnSync(process.execPath, [bin, "auth", "hosts", "--json"], {
      encoding: "utf8",
      env,
    });
    expect(hosts.stderr).not.toMatch(/ERR_UNSUPPORTED|ERR_MODULE_NOT_FOUND|SyntaxError/);
    expect(hosts.status).toBe(0);
    expect(JSON.parse(hosts.stdout)).toEqual({
      schemaVersion: 1,
      command: "auth hosts",
      data: { hosts: [] },
    });
  });
});
