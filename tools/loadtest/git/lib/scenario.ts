import { appendFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import {
  gitHttpStatus,
  type PushLoadReport,
  runPushLoad,
  stopGit,
} from "../../../ci/src/push-load.ts";
import { tokenFor } from "../../api/tokens.js";
import { type Caller, redactTokens, type Target, target as targetFrom } from "./config.ts";
import { createRepo, createUser, deleteRepo, deleteUser, mintUserToken } from "./forge.ts";
import { type Git, type GitResult, gitFor } from "./git.ts";
import { evaluate, type Threshold } from "./report.ts";
import { forDisplay, summarize } from "./stats.ts";

export interface User extends Caller {
  readonly id: string;
  readonly handle: string;
}

export interface Context {
  readonly target: Target;
  /** git with the run's first token. */
  readonly git: Git;
  readonly scratch: string;
  /** git for client or agent `n`, with the run's tokens taken in turn. */
  gitAt(n: number): Promise<Git>;
  /** Creates a repository for this run (deleted afterwards unless FYRDEN_LOADTEST_KEEP=1). */
  repo(label: string): Promise<string>;
  /**
   * Creates a user with a token of its own, through the administrator API
   * with the run's tokens in turn (each must be an instance
   * administrator's). Deleted afterwards unless FYRDEN_LOADTEST_KEEP=1.
   */
  user(label: string): Promise<User>;
}

export interface Outcome {
  readonly settings: Readonly<Record<string, number>>;
  readonly values: Readonly<Record<string, number>>;
  /** The first few failures' messages, redacted. */
  readonly errors?: readonly string[];
}

/**
 * Runs one git scenario against FYRDEN_LOADTEST_ORIGIN and prints a JSON
 * report: its settings, what it measured, and each threshold's verdict. Exits
 * 1 when a threshold fails, 2 when the run itself could not finish. SIGINT
 * or SIGTERM ends the run's git processes, then deletes its repositories
 * (one still being created included), its users and its directory, before
 * exiting 130 or 143. A token minted for a user is appended to the file
 * FYRDEN_LOADTEST_MINTED_FILE names, when set, so the local launcher can
 * look for it in the Worker's output.
 */
export async function runScenario(
  name: string,
  thresholds: readonly Threshold[],
  body: (context: Context) => Promise<Outcome>,
): Promise<void> {
  const target = targetFrom(process.env);
  const keep = process.env.FYRDEN_LOADTEST_KEEP === "1";
  const mintedFile = process.env.FYRDEN_LOADTEST_MINTED_FILE;
  const secrets = new Set(target.tokens);
  const redact = (text: string) => redactTokens(text, secrets);
  const scratch = await mkdtemp(join(tmpdir(), `fyrden-loadtest-${name}-`));
  // push-load's own directory goes inside, so stopping removes it too.
  process.env.TMPDIR = scratch;
  const creating = new Set<Promise<unknown>>();
  const made: string[] = [];
  const users: string[] = [];
  let stopping = false;
  let cleaned: Promise<void> | undefined;
  const cleanUp = () => {
    stopping = true;
    cleaned ??= (async () => {
      await stopGit();
      await Promise.allSettled(creating);
      for (const fullName of keep ? [] : made) {
        const status = await deleteRepo(target, fullName).catch(() => 0);
        if (status < 200 || status >= 300) console.error(`could not delete ${fullName}: ${status}`);
      }
      await inBatches(keep ? 0 : users.length, target.tokens.length, async (i) => {
        const handle = users[i] as string;
        const admin = { origin: target.origin, token: tokenFor(target.tokens, i) };
        const status = await deleteUser(admin, handle).catch(() => 0);
        if (status < 200 || status >= 300) console.error(`could not delete ${handle}: ${status}`);
      });
      await rm(scratch, { recursive: true, force: true });
    })();
    return cleaned;
  };
  for (const signal of ["SIGINT", "SIGTERM"] as const)
    process.on(signal, () => {
      if (stopping) return;
      console.error(`${name}: ${signal}: cleaning up`);
      void cleanUp().finally(() => process.exit(signal === "SIGINT" ? 130 : 143));
    });
  const runId = `${Date.now().toString(36)}${crypto.randomUUID().slice(0, 6)}`;
  const tracked = <T>(work: Promise<T>): Promise<T> => {
    creating.add(work);
    return work;
  };
  let code = 0;
  try {
    const git = await gitFor(target, scratch);
    const gits = new Map<string, Promise<Git>>([[target.token, Promise.resolve(git)]]);
    let userCount = 0;
    const outcome = await body({
      target,
      git,
      scratch,
      gitAt(n) {
        const token = tokenFor(target.tokens, n);
        let cached = gits.get(token);
        if (!cached) {
          cached = gitFor(target, scratch, token);
          gits.set(token, cached);
        }
        return cached;
      },
      repo(label) {
        if (stopping) return Promise.reject(new Error("stopping"));
        return tracked(
          createRepo(target, `loadtest-${label}-${runId}`).then((fullName) => {
            made.push(fullName);
            return fullName;
          }),
        );
      },
      user(label) {
        if (stopping) return Promise.reject(new Error("stopping"));
        const n = userCount++;
        const handle = `lt-${runId}-${label}${n}`;
        const admin = { origin: target.origin, token: tokenFor(target.tokens, n) };
        return tracked(
          (async () => {
            const { id } = await createUser(admin, handle);
            users.push(handle);
            const token = await mintUserToken(admin, id);
            secrets.add(token);
            if (mintedFile) await appendFile(mintedFile, `${token}\n`, { mode: 0o600 });
            return { origin: target.origin, token, id, handle };
          })(),
        );
      },
    });
    const verdicts = evaluate(outcome.values, thresholds);
    const values = forDisplay(outcome.values);
    const shown = verdicts.map((v) => ({
      ...v,
      value: v.value === null ? null : (values[v.metric] ?? v.value),
    }));
    const report = JSON.stringify({ scenario: name, ...outcome, values, verdicts: shown }, null, 2);
    console.log(redact(report));
    if (verdicts.some((v) => !v.ok)) code = 1;
  } catch (error) {
    console.error(`${name}: ${redact((error as Error).message)}`);
    code = 2;
  }
  // A signal during the run ends the process from its own handler instead.
  if (stopping) return;
  await cleanUp();
  process.exit(code);
}

export async function seedMain(context: Context, fullName: string, dir: string): Promise<void> {
  const { git } = context;
  await git.must(["init", "-q", "-b", "main", dir], context.scratch);
  await writeFile(join(dir, "README.md"), `# ${fullName}\n`);
  await git.must(["add", "-A"], dir);
  await git.must(["commit", "-q", "-m", "first"], dir);
  await git.must(["push", "-q", "--", git.url(fullName), "main:main"], dir);
}

export interface Timed {
  readonly ms: number[];
  readonly failed: number;
  readonly failed429: number;
  readonly failed503: number;
  readonly errors: string[];
}

export async function timeAll(
  context: Context,
  count: number,
  argsFor: (i: number) => { args: readonly string[]; cwd: string },
): Promise<Timed> {
  const results: GitResult[] = await Promise.all(
    Array.from({ length: count }, async (_, i) => {
      const { args, cwd } = argsFor(i);
      return (await context.gitAt(i)).run(args, cwd);
    }),
  );
  return tally(results);
}

/** push-load's agents on `repo`, agent `i` pushing with the run's tokens in turn. */
export function pushLoad(
  context: Context,
  repo: string,
  agents: number,
  pushesPerAgent: number,
  onStart?: () => void,
): Promise<PushLoadReport> {
  return runPushLoad({
    origin: context.target.origin,
    token: context.target.token,
    tokens: context.target.tokens,
    repo,
    agents,
    pushesPerAgent,
    ...(onStart && { onStart }),
  });
}

export function pushValues(report: PushLoadReport): Record<string, number> {
  return {
    "push.count": report.pushes,
    "push.failed": report.failed,
    "push.failed_429": report.failed429,
    "push.failed_503": report.failed503,
    "push.failed_share": report.pushes === 0 ? 1 : report.failed / report.pushes,
    "push.p50_ms": report.latencyMs.p50,
    "push.p95_ms": report.latencyMs.p95,
    "push.max_ms": report.latencyMs.max,
    "push.per_second": report.pushesPerSecond,
    "push.seconds": report.seconds,
  };
}

export function tally(results: readonly GitResult[]): Timed {
  const failures = results.filter((r) => r.code !== 0);
  return {
    ms: results.map((r) => r.ms),
    failed: failures.length,
    failed429: failures.filter((r) => gitHttpStatus(r.stderr) === 429).length,
    failed503: failures.filter((r) => gitHttpStatus(r.stderr) === 503).length,
    errors: failures.slice(0, 3).map((r) => r.stderr.trim()),
  };
}

export function timedValues(prefix: string, timed: Timed): Record<string, number> {
  const s = summarize(timed.ms);
  return {
    [`${prefix}.count`]: s.count,
    [`${prefix}.p50_ms`]: s.p50,
    [`${prefix}.p95_ms`]: s.p95,
    [`${prefix}.max_ms`]: s.max,
    [`${prefix}.failed`]: timed.failed,
    [`${prefix}.failed_429`]: timed.failed429,
    [`${prefix}.failed_503`]: timed.failed503,
  };
}

/**
 * Background pushes: push-load rounds on `repo` while `busy()` says so (at
 * least one), each starting no sooner than `perMinute` allows for the
 * pushes of the one before. Each latency is the worst round's.
 */
export async function pushWhile(
  context: Context,
  repo: string,
  load: { readonly agents: number; readonly pushes: number; readonly perMinute: number },
  busy: () => boolean,
): Promise<{ values: Record<string, number>; errors: readonly string[] }> {
  const rounds: PushLoadReport[] = [];
  const roundMs = (60_000 * load.agents * load.pushes) / load.perMinute;
  for (;;) {
    const started = performance.now();
    rounds.push(await pushLoad(context, repo, load.agents, load.pushes));
    if (!busy()) break;
    await wait(Math.max(0, started + roundMs - performance.now()));
    if (!busy()) break;
  }
  const sum = (pick: (r: PushLoadReport) => number) => rounds.reduce((n, r) => n + pick(r), 0);
  const worst = (pick: (r: PushLoadReport) => number) => Math.max(...rounds.map(pick));
  const pushes = sum((r) => r.pushes);
  const failed = sum((r) => r.failed);
  return {
    values: {
      "push.rounds": rounds.length,
      "push.count": pushes,
      "push.failed": failed,
      "push.failed_429": sum((r) => r.failed429),
      "push.failed_503": sum((r) => r.failed503),
      "push.failed_share": pushes === 0 ? 1 : failed / pushes,
      "push.p50_ms": worst((r) => r.latencyMs.p50),
      "push.p95_ms": worst((r) => r.latencyMs.p95),
      "push.max_ms": worst((r) => r.latencyMs.max),
    },
    errors: rounds.flatMap((r) => r.errors).slice(0, 3),
  };
}

/** `make(0)` to `make(count - 1)`, at most `size` at a time, in order. */
export async function inBatches<T>(
  count: number,
  size: number,
  make: (i: number) => Promise<T>,
): Promise<T[]> {
  const made: T[] = [];
  for (let start = 0; start < count; start += size)
    made.push(
      ...(await Promise.all(
        Array.from({ length: Math.min(size, count - start) }, (_, i) => make(start + i)),
      )),
    );
  return made;
}

export async function ensureDir(path: string): Promise<string> {
  await mkdir(path, { recursive: true });
  return path;
}
