// Push load: N agents each push small commits to their own branch of one
// repository, all at once, with stock git. Reports pushes per second,
// latency percentiles and failures, so push throughput under agent
// workloads is a measured number (locally, or against a deployment):
//   node tools/ci/src/push-load.ts <git-base-url> - <owner>/<repo> [agents] [pushes]
// <git-base-url> is the Worker's origin (git URLs are <origin>/<owner>/<repo>.git).
// The `-` stands for the token, read from FYRDEN_LOADTEST_TOKEN, else the first of
// FYRDEN_LOADTEST_TOKENS, so it is never in the process's arguments. Needs git 2.32 or later.
// The repository must exist and have a `main` branch; the token must push to it.
import { type ChildProcess, spawn } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { debuglog } from "node:util";
import { loadRepoUrl } from "./git-remote.ts";

export interface PushLoadOptions {
  readonly origin: string;
  readonly token: string;
  /** Agent `i` pushes with `tokens[i % tokens.length]`; only `token` when absent. */
  readonly tokens?: readonly string[];
  readonly repo: string;
  readonly agents: number;
  readonly pushesPerAgent: number;
  /** The run's branches are `<prefix>/agent-<n>`; by default unique to the run. */
  readonly prefix?: string;
  /** Called once, every agent's clone made, as the timed pushes start. */
  readonly onStart?: () => void;
  /** Called as each timed push finishes, whatever its outcome. */
  readonly onPush?: () => void;
}

export interface PushLoadReport {
  readonly agents: number;
  readonly pushes: number;
  readonly failed: number;
  /** Failed pushes git reports as HTTP 429 (a rate limit) or 503. */
  readonly failed429: number;
  readonly failed503: number;
  /** Unrounded; `roundedReport` rounds them for display. */
  readonly seconds: number;
  readonly pushesPerSecond: number;
  readonly latencyMs: { readonly p50: number; readonly p95: number; readonly max: number };
  readonly errors: readonly string[];
}

interface Run {
  readonly code: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

export function basicCredentials(token: string): string {
  return Buffer.from(`x-access-token:${token}`).toString("base64");
}

/** The `Authorization` header value git sends: Basic `x-access-token:<token>`. */
export function basicAuthorization(token: string): string {
  return `Basic ${basicCredentials(token)}`;
}

/** `text` without the token in any form git or curl could print it. */
export function redactCredentials(text: string, token: string): string {
  return text.split(token).join("<token>").split(basicCredentials(token)).join("<credentials>");
}

/** The proxy variables git (curl) reads; the Authorization header must reach no proxy. */
const PROXY = /^(?:https?_proxy|all_proxy|no_proxy)$/i;
const INHERITED_GIT_CONFIG = /^GIT_CONFIG_(?:COUNT|KEY_\d+|VALUE_\d+|PARAMETERS)$/;
const TRACE = /^GIT_TRACE|^GIT_CURL_VERBOSE$/;
const LOADTEST_TOKEN = /^FYRDEN_LOADTEST_(?:ADMIN_TOKEN|TOKENS?)$/;

/**
 * git's environment for a run: no system or user configuration, every trace
 * off (a trace can write the Authorization header to a file), and the token
 * as an `http.extraHeader` from `GIT_CONFIG_*` variables, so it is in no
 * process's arguments and no repository's config. Redirects are not
 * followed and no proxy is used, so the header goes to no other host.
 */
export function gitCredentialEnv(
  base: NodeJS.ProcessEnv,
  home: string,
  token: string,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(base))
    if (
      !INHERITED_GIT_CONFIG.test(name) &&
      !TRACE.test(name) &&
      !PROXY.test(name) &&
      !LOADTEST_TOKEN.test(name)
    )
      env[name] = value;
  return {
    ...env,
    HOME: home,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: join(home, ".gitconfig"),
    GIT_TERMINAL_PROMPT: "0",
    GIT_TRACE2: "0",
    GIT_TRACE2_EVENT: "0",
    GIT_TRACE2_PERF: "0",
    GIT_AUTHOR_NAME: "Push Load",
    GIT_AUTHOR_EMAIL: "load@fyrden.invalid",
    GIT_COMMITTER_NAME: "Push Load",
    GIT_COMMITTER_EMAIL: "load@fyrden.invalid",
    GIT_CONFIG_COUNT: "3",
    GIT_CONFIG_KEY_0: "http.extraHeader",
    GIT_CONFIG_VALUE_0: `Authorization: ${basicAuthorization(token)}`,
    GIT_CONFIG_KEY_1: "http.followRedirects",
    GIT_CONFIG_VALUE_1: "false",
    GIT_CONFIG_KEY_2: "http.proxy",
    GIT_CONFIG_VALUE_2: "",
  };
}

/**
 * The status in git's own `fatal:` or `error:` line ending `The requested
 * URL returned error: <status>`. The server's `remote:` lines never count.
 */
export function gitHttpStatus(stderr: string): number | undefined {
  const match = /^(?:fatal|error): .*The requested URL returned error: ([0-9]{3})\b/m.exec(stderr);
  return match ? Number(match[1]) : undefined;
}

/** Throws unless `git --version` printed 2.32 or later (GIT_CONFIG_COUNT and GIT_CONFIG_GLOBAL). */
export function checkGitVersion(versionOutput: string): void {
  const match = /^git version ([0-9]+)\.([0-9]+)/.exec(versionOutput);
  const [major, minor] = match ? [Number(match[1]), Number(match[2])] : [0, 0];
  if (major < 2 || (major === 2 && minor < 32))
    throw new Error(
      "push load needs git 2.32 or later: older git ignores GIT_CONFIG_GLOBAL or GIT_CONFIG_COUNT",
    );
}

export async function requireGitVersion(env: NodeJS.ProcessEnv, cwd: string): Promise<void> {
  checkGitVersion((await runGit(["--version"], cwd, env)).stdout);
}

/** The report with whole-millisecond latencies and two-decimal rates, for output. */
export function roundedReport(report: PushLoadReport): PushLoadReport {
  const hundredths = (n: number) => Math.round(n * 100) / 100;
  return {
    ...report,
    seconds: hundredths(report.seconds),
    pushesPerSecond: hundredths(report.pushesPerSecond),
    latencyMs: {
      p50: Math.round(report.latencyMs.p50),
      p95: Math.round(report.latencyMs.p95),
      max: Math.round(report.latencyMs.max),
    },
  };
}

/**
 * The CLI's token, for an argument of `-` only: FYRDEN_LOADTEST_TOKEN, else
 * the first of FYRDEN_LOADTEST_TOKENS (commas or whitespace between them).
 * Undefined for ambiguous sources or any other argument, so a token is never taken from the
 * process's arguments, where other users of the machine can read it.
 */
export function cliToken(arg: string | undefined, env: NodeJS.ProcessEnv): string | undefined {
  if (arg !== "-" || (env.FYRDEN_LOADTEST_TOKEN && env.FYRDEN_LOADTEST_TOKENS)) return undefined;
  return (
    env.FYRDEN_LOADTEST_TOKEN ||
    env.FYRDEN_LOADTEST_TOKENS?.split(/[\s,]+/).find((t) => t !== "") ||
    undefined
  );
}

/**
 * Node debug output that can print a credential, from NODE_DEBUG as Node read
 * it at start. Measured on Node 26.15.0: `net` printed a request's
 * Authorization header and `child_process` a spawned process's environment.
 * `http`, `https`, `http2` and `tls` are refused as a precaution (unverified).
 */
const CREDENTIAL_DEBUG_SECTIONS = ["http", "https", "http2", "net", "tls", "child_process"];

export function credentialDebugOn(): boolean {
  return CREDENTIAL_DEBUG_SECTIONS.some((section) => debuglog(section).enabled);
}

export const CREDENTIAL_DEBUG_REFUSAL =
  "NODE_DEBUG turns on Node debug output that can print a credential (a request's headers or a spawned process's environment): unset it";

/** Running git processes, each the leader of its own process group. */
const gitChildren = new Set<ChildProcess>();
let gitStopped = false;

function signalGroup(child: ChildProcess, signal: NodeJS.Signals): void {
  try {
    if (child.pid) process.kill(-child.pid, signal);
  } catch {}
}

/**
 * Ends every running git process group (SIGTERM, then SIGKILL after
 * `graceMs`) and waits for each to exit; no git starts afterwards.
 */
export async function stopGit(graceMs = 5_000): Promise<void> {
  gitStopped = true;
  const children = [...gitChildren];
  const closed = Promise.all(
    children.map(
      (c) => new Promise((done) => (gitChildren.has(c) ? c.once("close", done) : done(0))),
    ),
  );
  const within = (ms: number) =>
    Promise.race([closed, new Promise((done) => setTimeout(done, ms).unref())]);
  for (const child of children) signalGroup(child, "SIGTERM");
  await within(graceMs);
  for (const child of gitChildren) signalGroup(child, "SIGKILL");
  await within(1_000);
}

/**
 * Runs git in a process group of its own, so `stopGit` ends its helpers too.
 * Refuses while `credentialDebugOn()`: git's environment carries the token.
 */
export function runGit(
  args: readonly string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
  input?: string,
): Promise<Run> {
  return new Promise((done, fail) => {
    if (gitStopped) {
      fail(new Error(`git ${args[0]}: stopping`));
      return;
    }
    if (credentialDebugOn()) {
      fail(new Error(CREDENTIAL_DEBUG_REFUSAL));
      return;
    }
    const child = spawn("git", args, { cwd, env, detached: true });
    gitChildren.add(child);
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d: Buffer) => {
      stdout += d;
    });
    child.stderr.on("data", (d: Buffer) => {
      stderr += d;
    });
    // A spawn failure's own error names the arguments: never passed on.
    child.on("error", (error: NodeJS.ErrnoException) => {
      gitChildren.delete(child);
      fail(new Error(`git ${args[0]} could not start: ${error.code ?? "error"}`));
    });
    child.on("close", (code) => {
      gitChildren.delete(child);
      done({ code, stdout, stderr });
    });
    // git can exit before reading all of `input` (EPIPE); `close` still reports its exit.
    child.stdin.on("error", () => {});
    child.stdin.end(input);
  });
}

/** The `q` quantile of sorted `values` (nearest rank). */
function quantile(sorted: readonly number[], q: number): number {
  if (sorted.length === 0) return 0;
  return sorted[Math.min(sorted.length - 1, Math.ceil(q * sorted.length) - 1)] as number;
}

/** Runs the load and reports it; no token appears in what it returns. */
export async function runPushLoad(options: PushLoadOptions): Promise<PushLoadReport> {
  const url = loadRepoUrl(options.origin, options.repo);
  const scratch = await mkdtemp(join(tmpdir(), "fyrden-push-load-"));
  const home = join(scratch, "home");
  const tokens = options.tokens?.length ? options.tokens : [options.token];
  const envs = tokens.map((token) => gitCredentialEnv(process.env, home, token));
  const envOf = (agent: number) => envs[agent % envs.length] as NodeJS.ProcessEnv;
  const redact = (text: string) =>
    tokens.reduce((redacted, token) => redactCredentials(redacted, token), text);
  try {
    const env = envOf(0);
    await requireGitVersion(env, scratch);
    const init = await runGit(["init", "-q", home], scratch, env);
    if (init.code !== 0) throw new Error(`git init failed: ${redact(init.stderr).trim()}`);
    const latencies: number[] = [];
    const errors: string[] = [];
    let failed = 0;
    let failed429 = 0;
    let failed503 = 0;
    const prefix =
      options.prefix ?? `load/${Date.now().toString(36)}-${crypto.randomUUID().slice(0, 8)}`;
    const must = async (args: readonly string[], cwd: string, agent: number) => {
      const result = await runGit(args, cwd, envOf(agent));
      if (result.code !== 0)
        throw new Error(`git ${args[0]} failed: ${redact(result.stderr).trim()}`);
    };
    // Each agent its own clone and branch, made before the clock starts. Every task is awaited
    // (failed or not) before the scratch directory goes.
    const prepared = await Promise.allSettled(
      Array.from({ length: options.agents }, async (_, i) => {
        const work = join(scratch, `agent-${i}`);
        await must(["clone", "-q", "--branch", "main", "--", url, work], scratch, i);
        const branch = `${prefix}/agent-${i}`;
        await must(["checkout", "-q", "-b", branch], work, i);
        return { work, branch };
      }),
    );
    const refused = prepared.find((p) => p.status === "rejected");
    if (refused) throw (refused as PromiseRejectedResult).reason;
    const agents = prepared.map(
      (p) => (p as PromiseFulfilledResult<{ work: string; branch: string }>).value,
    );
    options.onStart?.();
    const started = performance.now();
    const ran = await Promise.allSettled(
      agents.map(async ({ work, branch }, i) => {
        for (let n = 0; n < options.pushesPerAgent; n++) {
          await writeFile(join(work, `agent-${i}.txt`), `push ${n}\n`);
          await must(["add", "-A"], work, i);
          await must(["commit", "-q", "-m", `agent ${i} push ${n}`], work, i);
          const at = performance.now();
          const pushed = await runGit(
            ["push", "-q", "--", "origin", `HEAD:refs/heads/${branch}`],
            work,
            envOf(i),
          );
          latencies.push(performance.now() - at);
          options.onPush?.();
          if (pushed.code !== 0) {
            failed++;
            const status = gitHttpStatus(pushed.stderr);
            if (status === 429) failed429++;
            if (status === 503) failed503++;
            if (errors.length < 5) errors.push(redact(pushed.stderr).trim());
          }
        }
      }),
    );
    const broken = ran.find((r) => r.status === "rejected");
    if (broken) throw (broken as PromiseRejectedResult).reason;
    const seconds = (performance.now() - started) / 1000;
    const sorted = [...latencies].sort((a, b) => a - b);
    const pushes = latencies.length;
    return {
      agents: options.agents,
      pushes,
      failed,
      failed429,
      failed503,
      seconds,
      pushesPerSecond: (pushes - failed) / seconds,
      latencyMs: {
        p50: quantile(sorted, 0.5),
        p95: quantile(sorted, 0.95),
        max: sorted.at(-1) ?? 0,
      },
      errors,
    };
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [origin, tokenArg, repo, agents = "8", pushes = "5"] = process.argv.slice(2);
  const token = cliToken(tokenArg, process.env);
  for (const signal of ["SIGINT", "SIGTERM"] as const)
    process.on(signal, () => {
      void stopGit().finally(() => process.exit(signal === "SIGINT" ? 130 : 143));
    });
  const count = (text: string) => (/^[1-9][0-9]{0,4}$/.test(text) ? Number(text) : Number.NaN);
  if (!origin || !token || !repo || Number.isNaN(count(agents)) || Number.isNaN(count(pushes))) {
    console.error(
      "usage: push-load.ts <git-base-url> - <owner>/<repo> [agents] [pushes]\n" +
        "set either FYRDEN_LOADTEST_TOKEN or FYRDEN_LOADTEST_TOKENS (first token only)",
    );
    process.exit(2);
  }
  const report = await runPushLoad({
    origin,
    token,
    repo,
    agents: count(agents),
    pushesPerAgent: count(pushes),
  }).catch((error: Error) => {
    console.error(redactCredentials(error.message, token));
    process.exit(2);
  });
  console.log(JSON.stringify(roundedReport(report), null, 2));
  process.exit(report.failed > 0 ? 1 : 0);
}
