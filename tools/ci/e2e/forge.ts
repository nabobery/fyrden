// What the pull request end-to-end tests share: fyrden-api under `wrangler
// dev` (its own state in a temporary directory, the cron run on request).
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { mentionsToken } from "@fyrden/domain";
import {
  createDpopKey,
  type DpopKey,
  exchangeToken,
  FyrdenClient,
  FyrdenError,
  type InputOf,
  type OutputOf,
} from "@fyrden/sdk";
import { uniqueId } from "@fyrden/testing";
import { expect } from "vitest";
import { gitHttpRemote } from "../src/git-remote.ts";
import { auxiliaryApiConfig } from "./auxiliary-api-config.js";
import { startWranglerDev, type WranglerDev } from "./wrangler-dev.js";

const root = resolve(import.meta.dirname, "../../..");
const apiDir = join(root, "apps/api");
const apiConfig = join(apiDir, "wrangler.jsonc");
const wranglerBin = join(
  dirname(createRequire(import.meta.url).resolve("wrangler/package.json")),
  "bin",
  "wrangler.js",
);

/** The cron that delivers effects (feed entries among them) the queue consumer left (wrangler.jsonc). */
export const EFFECTS_CRON = "2-59/5 * * * *";

const DEADLINE_MS = 30_000;
const MCP_PROTOCOL = "2026-07-28";

const RANDOM_HEX = 12;

/**
 * A fresh handle: an alphanumeric `prefix` and 12 random hex digits, short enough for a prefix
 * of up to 23 characters to leave room for the `-bot` that agents' handles add.
 */
export function uniqueHandle(prefix: string): string {
  return uniqueId(prefix)
    .replaceAll("-", "")
    .slice(0, prefix.length + RANDOM_HEX);
}

export interface Run {
  code: number | null;
  stdout: string;
  stderr: string;
}

function run(
  command: string,
  args: readonly string[],
  options: { cwd: string; env?: Record<string, string> },
): Promise<Run> {
  return new Promise((done, fail) => {
    const child = spawn(command, args, {
      cwd: options.cwd,
      env: { ...process.env, ...options.env },
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d: Buffer) => {
      stdout += d;
    });
    child.stderr.on("data", (d: Buffer) => {
      stderr += d;
    });
    child.on("error", fail);
    child.on("close", (code) => done({ code, stdout, stderr }));
    child.stdin.end();
  });
}

export interface Account {
  readonly id: string;
  readonly handle: string;
  /** Its personal access token: REST, MCP and git. Never printed. */
  readonly token: string;
  readonly api: FyrdenClient;
}

export interface Forge {
  readonly origin: string;
  readonly port: number;
  /** A directory of the test's own, removed by `stop`. */
  readonly scratch: string;
  readonly admin: Account;
  /** A new user, made by the administrator, with a token of its full rights. */
  user(handle: string): Promise<Account>;
  /** A REST client with a token (DPoP-bound when `dpop` is given). */
  client(token: string, dpop?: DpopKey): FyrdenClient;
  /** Runs the Worker's cron once, as the platform would on `schedule`. */
  cron(schedule: string): Promise<void>;
  /** What the servers printed so far: the Workers' logs and wrangler's access log. */
  output(): string;
  /** Stops the server; fails if its output (the Worker's logs, the access log) shows a token. */
  stop(): Promise<void>;
}

/**
 * Starts fyrden-api under `wrangler dev` with fresh local state, its
 * secrets made for this run, and its cron run only when the test asks.
 * `primary`, a test Worker's config, serves the port in front of the API
 * (which it must forward to) when a test needs calls no public route makes.
 * `vars` sets fyrden-api's variables (deployment switches), in a copy of
 * its configuration: `--var` reaching only the first Worker of several is unverified.
 */
export async function startForge(
  name: string,
  options: {
    readonly primary?: string;
    readonly vars?: Readonly<Record<string, string>>;
    /** fyrden-api's rate limit bindings raised or lowered by name, in a copy of its configuration. */
    readonly rateLimits?: Readonly<Record<string, number>>;
    /** The address `wrangler dev` listens on, `127.0.0.1` by default. */
    readonly listen?: string;
  } = {},
): Promise<Forge> {
  const scratch = await mkdtemp(join(tmpdir(), `fyrden-e2e-${name}-`));
  const persist = join(scratch, "state");
  const bootstrapSecret = `e2e-${crypto.randomUUID()}`;
  const envFile = join(scratch, "test.env");
  let output = "";
  let server: WranglerDev | undefined;
  const stop = async () => {
    try {
      await server?.stop();
      expect(output.split("\n").filter(mentionsToken)).toEqual([]);
    } finally {
      // Its state and the env file (a signing seed, the bootstrap secret) go in any case.
      await rm(scratch, { recursive: true, force: true });
    }
  };
  // The env file, the config copy and the migrations too: a failure removes what they left.
  try {
    await mkdir(join(scratch, "home"), { recursive: true });
    await writeFile(
      envFile,
      [
        `BOOTSTRAP_SECRET=${bootstrapSecret}`,
        `SIGNING_KEY=${randomBytes(32).toString("base64")}`,
        `WEBHOOKS_KEY=${randomBytes(32).toString("base64")}`,
        `CI_SECRETS_KEY=${randomBytes(32).toString("base64")}`,
        `EMAIL_KEY=${randomBytes(32).toString("base64url")}`,
        "",
      ].join("\n"),
    );
    for (const db of ["DIRECTORY", "ORG_READ"]) {
      const migrate = await run(
        process.execPath,
        [wranglerBin, "d1", "migrations", "apply", db, "--local", "--persist-to", persist],
        { cwd: apiDir, env: { NO_COLOR: "1", WRANGLER_SEND_METRICS: "false" } },
      );
      expect(migrate.code, migrate.stdout + migrate.stderr).toBe(0);
    }
    const devConfig =
      options.primary || options.vars || options.rateLimits
        ? await auxiliaryApiConfig(apiConfig, join(scratch, "api"), envFile, {
            ...(options.vars && { vars: options.vars }),
            ...(options.rateLimits && { rateLimits: options.rateLimits }),
          })
        : apiConfig;
    server = await startWranglerDev({
      args: [
        ...(options.primary ? ["-c", options.primary] : []),
        "-c",
        devConfig,
        "--persist-to",
        persist,
        "--env-file",
        envFile,
        "--test-scheduled",
      ],
      cwd: apiDir,
      ...(options.listen && { ip: options.listen }),
      onOutput: (text) => {
        output += text;
      },
    });
    const origin = `http://127.0.0.1:${server.port}`;
    const client = (token: string, dpop?: DpopKey) =>
      new FyrdenClient({
        baseUrl: `${origin}/api`,
        token,
        ...(dpop && { dpop }),
        fetch: (input, init) => fetch(input, { ...init, signal: AbortSignal.timeout(DEADLINE_MS) }),
      });
    const handle = uniqueHandle(name.replaceAll(/[^a-z0-9]/g, ""));
    const boot = await fetch(`${origin}/v0/admin/bootstrap`, {
      signal: AbortSignal.timeout(DEADLINE_MS),
      method: "POST",
      headers: { "X-Fyrden-Bootstrap-Secret": bootstrapSecret, "Content-Type": "application/json" },
      body: JSON.stringify({ handle }),
    });
    expect(boot.status).toBe(201);
    const adminToken = ((await boot.json()) as { token: string }).token;
    const adminApi = client(adminToken);
    const me = await adminApi.call("meta.whoami", {});
    const admin: Account = { id: me.id, handle, token: adminToken, api: adminApi };
    return {
      origin,
      port: server.port,
      scratch,
      admin,
      client,
      async user(userHandle) {
        const made = await adminApi.call("admin.users.create", { handle: userHandle });
        const pat = await adminApi.call("admin.tokens.create", {
          user_id: made.id,
          type: "pat",
          scopes: [],
          expires_in_days: 1,
        });
        return { id: made.id, handle: userHandle, token: pat.token, api: client(pat.token) };
      },
      async cron(schedule) {
        const res = await fetch(`${origin}/__scheduled?cron=${encodeURIComponent(schedule)}`, {
          signal: AbortSignal.timeout(DEADLINE_MS),
        });
        expect(res.status).toBe(200);
      },
      output: () => output,
      stop,
    };
  } catch (error) {
    await stop().catch(() => undefined);
    throw error;
  }
}

/** Runs one statement through the run-seam test Worker's DIRECTORY binding. Requires that primary. */
export async function queryDirectory(
  forge: Forge,
  sql: string,
  params: readonly (string | number | null)[] = [],
): Promise<{ results: Record<string, unknown>[]; changes: number }> {
  const response = await fetch(`${forge.origin}/__runs/d1`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ sql, params }),
    signal: AbortSignal.timeout(DEADLINE_MS),
  });
  expect(response.status, "run-seam directory query status").toBe(200);
  return (await response.json()) as { results: Record<string, unknown>[]; changes: number };
}

/** A run as its run object stores it in the forge's local state. */
export interface StoredRun {
  readonly runId: string;
  readonly repoId: string;
  readonly sha: string;
  readonly ref: string;
  readonly event: string;
  readonly path: string;
  readonly createdAt: number;
  /** The `github` context the run's jobs get. */
  readonly github: Record<string, unknown> & { readonly event: Record<string, unknown> };
  /** The `inputs` context (typed dispatch inputs). */
  readonly inputs: Record<string, unknown>;
}

/**
 * What `read` answers for each run object's SQLite database in the forge's
 * local state (undefined left out). A run object still applying its schema
 * has no tables yet and is left out too, so a caller asks again.
 */
async function readRunObjects<T>(
  forge: Forge,
  read: (db: DatabaseSync) => T | undefined,
): Promise<T[]> {
  const dir = join(forge.scratch, "state", "v3", "do", "fyrden-api-RunDO");
  const files = await readdir(dir).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return [];
    throw error;
  });
  const out: T[] = [];
  for (const file of files.filter((f) => f.endsWith(".sqlite"))) {
    // Waits out the server's write lock rather than skipping a run being written.
    const db = new DatabaseSync(join(dir, file), { readOnly: true, timeout: 10_000 });
    try {
      const value = read(db);
      if (value !== undefined) out.push(value);
    } catch (error) {
      if (!/no such table: runs/.test(String(error))) throw error;
    } finally {
      db.close();
    }
  }
  return out;
}

/**
 * The runs of repository `repoId` in the forge's local state, oldest first,
 * each read from its run object's SQLite database: no operation lists a
 * repository's runs, so a run a trigger started is found here. A run object
 * whose run is not written yet is left out, so a caller asks again.
 */
export async function storedRuns(forge: Forge, repoId: string): Promise<StoredRun[]> {
  const runs = await readRunObjects(forge, (db): StoredRun | undefined => {
    const row = db
      .prepare(
        `SELECT run_id, repo_id, sha, ref, event, workflow_path, created_at, contexts
         FROM runs WHERE repo_id = ?`,
      )
      .get(repoId) as
      | {
          run_id: string;
          repo_id: string;
          sha: string;
          ref: string;
          event: string;
          workflow_path: string;
          created_at: number;
          contexts: string;
        }
      | undefined;
    if (!row) return undefined;
    const contexts = JSON.parse(row.contexts) as Pick<StoredRun, "github" | "inputs">;
    return {
      runId: row.run_id,
      repoId: row.repo_id,
      sha: row.sha,
      ref: row.ref,
      event: row.event,
      path: row.workflow_path,
      createdAt: row.created_at,
      github: contexts.github,
      inputs: contexts.inputs,
    };
  });
  return runs.sort((a, b) => a.createdAt - b.createdAt || a.runId.localeCompare(b.runId));
}

/**
 * Where a run stands inside its run object, which the operations do not
 * show as stored (a run waiting for approval reads as completed there):
 * its current attempt's status, that attempt's jobs, and its approval.
 */
export interface StoredRunState {
  readonly attempt: { readonly attempt: number; readonly status: string };
  /** The current attempt's jobs, by job id; none before the attempt is admitted. */
  readonly jobs: readonly { readonly job: string; readonly status: string }[];
  readonly approval: { readonly state: string; readonly decided_by: string | null } | null;
}

/** Run `runId`'s state as its run object stores it; undefined until the run is written. */
export async function storedRunState(
  forge: Forge,
  runId: string,
): Promise<StoredRunState | undefined> {
  const [state] = await readRunObjects(forge, (db): StoredRunState | undefined => {
    const run = db.prepare("SELECT run_id, attempt FROM runs").get() as
      | { run_id: string; attempt: number }
      | undefined;
    if (run?.run_id !== runId) return undefined;
    const attempt = db
      .prepare("SELECT attempt, status FROM run_attempts WHERE attempt = ?")
      .get(run.attempt) as { attempt: number; status: string };
    const jobs = db
      .prepare("SELECT job_key AS job, status FROM run_instances WHERE attempt = ? ORDER BY job_id")
      .all(run.attempt) as { job: string; status: string }[];
    const approval = db.prepare("SELECT state, decided_by FROM run_approval").get() as
      | { state: string; decided_by: string | null }
      | undefined;
    return {
      attempt: { ...attempt },
      jobs: jobs.map((j) => ({ ...j })),
      approval: approval ? { ...approval } : null,
    };
  });
  return state;
}

/**
 * Asks `probe` again until it returns something other than undefined, at
 * most `timeoutMs` in all: for what the server does in the background
 * (an alarm, a queue consumer). Fails naming `what` when it never does.
 */
export async function eventually<T>(
  what: string,
  probe: () => Promise<T | undefined>,
  { timeoutMs = 60_000, intervalMs = 250 } = {},
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await probe();
    if (value !== undefined) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    // biome-ignore lint/style/noRestrictedGlobals: the server's background work under wrangler dev (an alarm, a queue consumer) gives a test outside it no signal to wait on, so it is asked again.
    await new Promise((r) => setTimeout(r, intervalMs));
  }
}

/**
 * The refusal a REST call ended with: its status, problem code and detail,
 * and where to start over for an expired cursor. Fails if it succeeded.
 */
export async function refusal(
  call: Promise<unknown>,
): Promise<{ status: number; code: string; detail: string; resync?: string }> {
  try {
    await call;
  } catch (error) {
    if (error instanceof FyrdenError) {
      const { status, code, detail, resync } = error;
      return { status, code, detail, ...(resync !== undefined && { resync }) };
    }
    throw error;
  }
  throw new Error("the request was expected to be refused, and succeeded");
}

/** An MCP client of the server: each call a stateless request, with a DPoP proof when bound. */
export function mcpClient(origin: string, token: string, dpop?: DpopKey) {
  const url = `${origin}/mcp`;
  async function rpc<T>(method: string, params: Record<string, unknown>): Promise<T> {
    const res = await fetch(url, {
      signal: AbortSignal.timeout(DEADLINE_MS),
      method: "POST",
      headers: {
        ...(dpop
          ? { Authorization: `DPoP ${token}`, DPoP: await dpop.proof("POST", url, token) }
          : { Authorization: `Bearer ${token}` }),
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        "MCP-Protocol-Version": MCP_PROTOCOL,
        "Mcp-Method": method,
        ...(typeof params.name === "string" && { "Mcp-Name": params.name }),
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method,
        params: {
          ...params,
          _meta: {
            "io.modelcontextprotocol/protocolVersion": MCP_PROTOCOL,
            "io.modelcontextprotocol/clientInfo": { name: "fyrden-e2e", version: "0.0.0" },
            "io.modelcontextprotocol/clientCapabilities": {},
          },
        },
      }),
    });
    const text = await res.text();
    expect(res.status, text).toBe(200);
    // This helper reads the first SSE event. The verified transport also permits
    // notifications before the response:
    // https://modelcontextprotocol.io/specification/2026-07-28/basic/transports/streamable-http.
    const json = text.startsWith("{")
      ? text
      : (text
          .split("\n")
          .find((l) => l.startsWith("data: "))
          ?.slice(6) ?? "");
    const message = JSON.parse(json) as { result?: T; error?: unknown };
    if (!message.result) throw new Error(`MCP error: ${json}`);
    return message.result;
  }
  return {
    /** A tool's structured answer; an `isError` answer throws with its text. */
    async tool<T = Record<string, unknown>>(name: string, args: Record<string, unknown>) {
      const result = await rpc<{
        isError?: boolean;
        structuredContent?: T;
        content: { text: string }[];
      }>("tools/call", { name, arguments: args });
      if (result.isError) throw new Error(`${name}: ${result.content[0]?.text}`);
      return result.structuredContent ?? (JSON.parse(result.content[0]?.text ?? "{}") as T);
    },
  };
}

/**
 * An agent of `owner` acting for it under a grant of `scopes`: its own
 * token exchanged (RFC 8693) for DPoP-bound ones, for REST and for MCP.
 */
export async function delegatedAgent(
  forge: Forge,
  owner: Account,
  agentHandle: string,
  scopes: InputOf<"grants.create">["scopes"],
) {
  await owner.api.call("agents.create", { handle: agentHandle });
  const own = await owner.api.call("agents.tokens.create", { agent: agentHandle });
  const grant = await owner.api.call("grants.create", { agent: agentHandle, scopes });
  const key = await createDpopKey();
  const exchange = (resource: string) =>
    exchangeToken(
      forge.origin,
      { subjectToken: own.token, grantId: grant.id, resource },
      { dpop: key, signal: AbortSignal.timeout(DEADLINE_MS) },
    );
  const forApi = await exchange(`${forge.origin}/api`);
  const forMcp = await exchange(`${forge.origin}/mcp`);
  expect(forApi.token_type).toBe("DPoP");
  return {
    handle: agentHandle,
    api: forge.client(forApi.access_token, key),
    mcp: mcpClient(forge.origin, forMcp.access_token, key),
  };
}

/** Stock git as one account, with no user or system config, never prompting; each commit a day later. */
export class Git {
  #clock = 1_767_225_600;

  constructor(
    private readonly forge: Forge,
    private readonly account: Account,
  ) {}

  url(owner: string, repo: string): string {
    return gitHttpRemote(
      `http://x-access-token:${this.account.token}@127.0.0.1:${this.forge.port}/${owner}/${repo}.git`,
    );
  }

  /** git's result; a failure's message without the token of a remote's URL. */
  async try(args: readonly string[], cwd = this.forge.scratch): Promise<Run> {
    const date = `${this.#clock} +0000`;
    const result = await run("git", args, {
      cwd,
      env: {
        HOME: join(this.forge.scratch, "home"),
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_GLOBAL: join(this.forge.scratch, "home/.gitconfig"),
        GIT_TERMINAL_PROMPT: "0",
        GIT_AUTHOR_NAME: this.account.handle,
        GIT_AUTHOR_EMAIL: `${this.account.handle}@fyrden.invalid`,
        GIT_COMMITTER_NAME: this.account.handle,
        GIT_COMMITTER_EMAIL: `${this.account.handle}@fyrden.invalid`,
        GIT_AUTHOR_DATE: date,
        GIT_COMMITTER_DATE: date,
      },
    });
    const redact = (text: string) => text.replace(/\/\/[^/@\s]*@/g, "//***@");
    return {
      code: result.code,
      stdout: result.stdout,
      stderr: redact(`git ${args.join(" ")}\n${result.stderr}`),
    };
  }

  /** git that must succeed: its output, trimmed. */
  async ok(args: readonly string[], cwd = this.forge.scratch): Promise<string> {
    const result = await this.try(args, cwd);
    expect(result.code, result.stderr).toBe(0);
    return result.stdout.trim();
  }

  /** A clone of `owner/repo` in a new directory named `dir`, its remote `origin`. */
  async clone(owner: string, repo: string, dir: string): Promise<string> {
    const work = join(this.forge.scratch, dir);
    await this.ok(["clone", "-q", "--", this.url(owner, repo), work]);
    return work;
  }

  /** Writes `files` and commits them: the new commit's id. */
  async commit(cwd: string, files: Record<string, string>, message: string): Promise<string> {
    this.#clock += 86_400;
    for (const [path, content] of Object.entries(files)) {
      await mkdir(dirname(join(cwd, path)), { recursive: true });
      await writeFile(join(cwd, path), content);
    }
    await this.ok(["add", "-A"], cwd);
    await this.ok(["commit", "-q", "-m", message], cwd);
    return this.ok(["rev-parse", "HEAD"], cwd);
  }

  async remoteRefs(owner: string, repo: string, ...patterns: string[]) {
    const out: Record<string, string> = {};
    for (const line of (
      await this.ok(["ls-remote", "--", this.url(owner, repo), ...patterns])
    ).split("\n")) {
      if (!line) continue;
      const [oid, ref] = line.split("\t") as [string, string];
      out[ref] = oid;
    }
    return out;
  }
}

/** A repository of `owner` with one commit on main, pushed with stock git; its working copy. */
export async function seededRepo(
  forge: Forge,
  owner: Account,
  git: Git,
  name: string,
  files: Record<string, string>,
): Promise<string> {
  await owner.api.call("repos.create", { name });
  const work = join(forge.scratch, `${owner.handle}-${name}`);
  await git.ok(["init", "-q", "-b", "main", work]);
  await git.ok(["remote", "add", "--", "origin", git.url(owner.handle, name)], work);
  await git.commit(work, files, "first");
  await git.ok(["push", "-q", "origin", "main"], work);
  return work;
}

export type FeedItem = OutputOf<"feed.list">["items"][number];

/**
 * Every change of a feed after `since`, page after page until the server
 * says to wait (each page checked to name an item at most once), and the
 * cursor to read on from.
 */
export async function readFeed(
  api: FyrdenClient,
  since: string,
): Promise<{ items: FeedItem[]; cursor: string }> {
  const items: FeedItem[] = [];
  let cursor = since;
  for (;;) {
    const page = await api.call("feed.list", { since: cursor, limit: 100 });
    const keys = page.items.map((i) => i.item_key);
    expect(new Set(keys).size, "an item twice in one page").toBe(keys.length);
    items.push(...page.items);
    cursor = page.next_cursor;
    if (page.poll_after_ms > 0) return { items, cursor };
  }
}

/**
 * Follows a feed as a client should: from a cursor, page after page until
 * the server says to wait, keeping the latest copy of each item by its key.
 */
export class FeedFollower {
  readonly items = new Map<string, FeedItem>();

  constructor(
    private readonly api: FyrdenClient,
    private cursor: string,
  ) {}

  /** Reads what changed since the last read; no page names an item twice. */
  async poll(): Promise<void> {
    const read = await readFeed(this.api, this.cursor);
    for (const item of read.items) this.items.set(item.item_key, item);
    this.cursor = read.cursor;
  }

  find(number: number, kind: FeedItem["kind"]): FeedItem | undefined {
    return [...this.items.values()].find(
      (i) => i.thread_key === `pull/${number}` && i.kind === kind,
    );
  }

  /**
   * Polls until the item of pull request `number` of `kind` is in `state`
   * (and matches `extra`), running the effects cron between reads as the
   * platform's schedule would for entries the queue consumer left.
   */
  async until(
    forge: Forge,
    number: number,
    kind: FeedItem["kind"],
    state: FeedItem["state"],
    extra: (item: FeedItem) => boolean = () => true,
  ): Promise<FeedItem> {
    return eventually(`a ${state} ${kind} item for #${number} in the feed`, async () => {
      await this.poll();
      const item = this.find(number, kind);
      if (item?.state === state && extra(item)) return item;
      await forge.cron(EFFECTS_CRON);
      return undefined;
    });
  }
}
