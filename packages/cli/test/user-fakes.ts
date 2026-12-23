import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { UserIo } from "../src/user/session.ts";

export const ORIGIN = "https://forge.example";
export const TOKEN = "fyt_secret-token-value_123";

export interface Sent {
  readonly method: string;
  readonly url: URL;
  readonly headers: Headers;
  readonly body: unknown;
  readonly redirect: RequestInit["redirect"];
}

/** A route's answer: a JSON body (200), or a full Response. */
export type Answer = Response | Readonly<Record<string, unknown>> | readonly unknown[];

/** `METHOD /api/path` (no query) to an answer; unmatched requests answer 404 `not_found`. */
export type Routes = Readonly<Record<string, Answer | ((sent: Sent) => unknown)>>;

export function fakeFetch(routes: Routes): { fetch: typeof fetch; sent: Sent[] } {
  const sent: Sent[] = [];
  const fetcher = async (input: string | URL | Request, init: RequestInit = {}) => {
    const url = new URL(input instanceof Request ? input.url : input);
    const request: Sent = {
      method: init.method ?? "GET",
      url,
      headers: new Headers(init.headers),
      body: typeof init.body === "string" ? JSON.parse(init.body) : undefined,
      redirect: init.redirect,
    };
    sent.push(request);
    const key = `${request.method} ${url.pathname}`;
    const route = Object.hasOwn(routes, key) ? routes[key] : undefined;
    if (route === undefined)
      return Response.json({ code: "not_found", detail: `no route ${key}` }, { status: 404 });
    const answer = typeof route === "function" ? route(request) : route;
    return answer instanceof Response ? answer : Response.json(answer);
  };
  return { fetch: fetcher as typeof fetch, sent };
}

export interface FakeIo extends UserIo {
  readonly stdout: string[];
  readonly stderr: string[];
}

export function fakeIo(options: {
  env?: Record<string, string | undefined>;
  fetch?: typeof fetch;
  stdin?: string;
  files?: Record<string, string>;
  remotes?: Record<string, string>;
}): FakeIo {
  const stdout: string[] = [];
  const stderr: string[] = [];
  return {
    env: options.env ?? {},
    fetch: options.fetch ?? fakeFetch({}).fetch,
    out: (text) => {
      stdout.push(text);
    },
    err: (text) => {
      stderr.push(text);
    },
    readStdin: async () => options.stdin ?? "",
    readFile: async (path) => {
      const text = options.files?.[path];
      if (text === undefined) throw new Error(`ENOENT: ${path}`);
      return text;
    },
    gitRemotes: async () => new Map(Object.entries(options.remotes ?? {})),
    stdout,
    stderr,
  };
}

export async function tempConfigHome(): Promise<string> {
  return mkdtemp(join(tmpdir(), "fyrden-cli-config-"));
}

export const ACTOR = { id: "usr_1", login: "alice", type: "user" as const };

export const REPO = {
  id: "rep_1",
  owner: "alice",
  name: "demo",
  full_name: "alice/demo",
  visibility: "private",
  description: "A demo | repo",
  default_branch: "main",
  fork: false,
  is_template: false,
  stargazers_count: 2,
  expires_at: null,
  parent_id: null,
  created_at: 1_700_000_000_000,
};

const REACTIONS = {
  total_count: 0,
  "+1": 0,
  "-1": 0,
  laugh: 0,
  confused: 0,
  heart: 0,
  hooray: 0,
  rocket: 0,
  eyes: 0,
};

export const PULL = {
  number: 7,
  state: "open",
  merged: false,
  head_repo_id: "rep_1",
  mergeable: true,
  mergeable_state: "clean",
  mergeable_reason: null,
  draft: false,
  maintainer_can_modify: false,
  locked: false,
  active_lock_reason: null,
  title: "Add a feature",
  body: "Body text",
  user: ACTOR,
  performed_via_agents: [],
  performed_via_agent_actors: [],
  head: { ref: "feature", sha: "h".repeat(40) },
  base: { ref: "main", sha: "b".repeat(40) },
  head_ref_deleted: false,
  created_at: 1_700_000_000_000,
  updated_at: 1_700_000_100_000,
  version: 3,
  closed_at: null,
  merged_at: null,
  merge_commit_sha: null,
  merged_by: null,
  labels: [{ id: 1, name: "bug", color: "f00", description: null, default: false, version: 1 }],
  assignee: null,
  assignees: [],
  milestone: null,
  reactions: REACTIONS,
};

export const STATUS = {
  number: 7,
  state: "open",
  draft: false,
  merged: false,
  base_ref: "main",
  base_sha: "b".repeat(40),
  head_ref: "feature",
  head_sha: "h".repeat(40),
  head_ref_deleted: false,
  mergeability: { status: "clean", reason: null, stale: false },
  conflicts: { status: "none", count: 0, snapshot: null },
  reviews: {
    approvals: 1,
    changes_requested: 0,
    commented: 0,
    allow_agent_approvals: false,
    required_approvals: 1,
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
    allowed_methods: ["merge", "squash"],
  },
  required_checks: {
    status: "ready",
    head_sha: "h".repeat(40),
    strict: false,
    blocking: false,
    stale: false,
    checks: [
      { context: "ci/test", integration_id: null, state: "passed", rulesets: [], deciding: [] },
    ],
  },
  failing_jobs: { status: "ready", truncated: false, jobs: [] },
};

export const ISSUE = {
  id: 11,
  number: 4,
  state: "open",
  state_reason: null,
  duplicate_of: null,
  title: "Something broke",
  body: "Steps",
  user: ACTOR,
  performed_via_agents: [],
  performed_via_agent_actors: [],
  locked: false,
  active_lock_reason: null,
  closed_by: null,
  created_at: 1_700_000_000_000,
  updated_at: 1_700_000_000_000,
  version: 5,
  closed_at: null,
  labels: [],
  assignee: null,
  assignees: [],
  milestone: null,
  reactions: REACTIONS,
};

export const RUN = {
  id: "run_abc",
  run_number: 12,
  name: "CI",
  display_title: "Add a feature",
  run_attempt: 1,
  head_sha: "h".repeat(40),
  head_branch: "feature",
  event: "push",
  path: ".fyrden/workflows/ci.yml",
  pull_request: null,
  fork: false,
  status: "completed",
  conclusion: "failure",
  actor: { id: "usr_1" },
  triggering_actor: { id: "usr_1" },
  created_at: 1_700_000_000_000,
  updated_at: 1_700_000_000_000,
  run_started_at: 1_700_000_000_000,
  completed_at: 1_700_000_060_000,
};

export const JOB = {
  id: 1,
  run_id: "run_abc",
  run_attempt: 1,
  name: "test",
  job_key: "test",
  status: "completed",
  conclusion: "failure",
  started_at: 1_700_000_000_000,
  completed_at: 1_700_000_060_000,
  check: { state: null, code: null },
  log_complete: true,
  error: null,
  steps: [],
};
