import { appendFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  gitHttpStatus,
  type PushLoadOptions,
  type PushLoadReport,
  runPushLoad,
  stopGit,
} from "../../../ci/src/push-load.ts";
import { tokenFor } from "../../api/tokens.js";
import {
  type Caller,
  redactedMessage,
  redactTokens,
  type Target,
  target as targetFrom,
} from "./config.ts";
import { createRepo, createUser, deleteRepo, deleteUser, mintUserToken } from "./forge.ts";
import { type Git, type GitResult, gitFor } from "./git.ts";
import { type Clock, realClock } from "./poll.ts";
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
   * with the setup token or the run's tokens in turn. Deleted afterwards
   * unless FYRDEN_LOADTEST_KEEP=1.
   */
  user(label: string): Promise<User>;
  /**
   * Work to finish before the run's repositories and users are deleted, at
   * the end or on a signal, in the order registered. One that throws fails
   * the run as a failed delete does.
   */
  beforeCleanup(work: () => Promise<unknown>): void;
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
 * 1 when a threshold fails, 2 when the run itself could not finish or, every
 * threshold met, its `beforeCleanup` work failed or a repository or user it
 * made could not be deleted. SIGINT, SIGTERM or SIGHUP ends the run's git
 * processes, then does its `beforeCleanup` work and deletes its repositories
 * (one still being created included), its users and its directory, before
 * exiting 130, 143 or 129. A token minted for a user is
 * appended to the file FYRDEN_LOADTEST_MINTED_FILE names, when set, so the
 * local launcher can look for it in the Worker's output.
 */
export async function runScenario(
  name: string,
  thresholds: readonly Threshold[],
  body: (context: Context) => Promise<Outcome>,
): Promise<void> {
  const target = targetFrom(process.env);
  const keep = process.env.FYRDEN_LOADTEST_KEEP === "1";
  const mintedFile = process.env.FYRDEN_LOADTEST_MINTED_FILE;
  const adminToken = process.env.FYRDEN_LOADTEST_ADMIN_TOKEN;
  const admins = adminToken ? [adminToken] : target.tokens;
  const adminFor = (n: number) => ({ origin: target.origin, token: tokenFor(admins, n) });
  const secrets = new Set([...target.tokens, ...admins]);
  const redact = (text: string) => redactTokens(text, secrets);
  const scratch = await mkdtemp(join(tmpdir(), `fyrden-loadtest-${name}-`));
  // push-load's own directory goes inside, so stopping removes it too.
  process.env.TMPDIR = scratch;
  const creating = new Set<Promise<unknown>>();
  const made: string[] = [];
  const users: string[] = [];
  const beforeCleanup: (() => Promise<unknown>)[] = [];
  let stopping = false;
  let cleanedUp: Promise<boolean> | undefined;
  const cleanUp = () => {
    stopping = true;
    cleanedUp ??= (async () => {
      let clean = true;
      const check = (what: string, status: number) => {
        if (status >= 200 && status < 300) return;
        clean = false;
        console.error(`could not delete ${what}: ${status}`);
      };
      try {
        await stopGit();
        await Promise.allSettled(creating);
        for (const work of beforeCleanup)
          await work().catch((error: unknown) => {
            clean = false;
            console.error(`${name}: before cleaning up: ${redactedMessage(error, secrets)}`);
          });
        for (const fullName of keep ? [] : made)
          check(fullName, await deleteRepo(target, fullName).catch(() => 0));
        await inBatches(keep ? 0 : users.length, admins.length, async (i) => {
          const handle = users[i] as string;
          check(handle, await deleteUser(adminFor(i), handle).catch(() => 0));
        });
        await rm(scratch, { recursive: true, force: true });
      } catch (error) {
        clean = false;
        console.error(`${name}: cleaning up: ${redactedMessage(error, secrets)}`);
      }
      return clean;
    })();
    return cleanedUp;
  };
  for (const [signal, exitCode] of Object.entries(SIGNAL_EXIT_CODES))
    process.on(signal, () => {
      if (stopping) return;
      console.error(`${name}: ${signal}: cleaning up`);
      void cleanUp().finally(() => process.exit(exitCode));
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
      beforeCleanup(work) {
        beforeCleanup.push(work);
      },
      user(label) {
        if (stopping) return Promise.reject(new Error("stopping"));
        const n = userCount++;
        const handle = `lt-${runId}-${label}${n}`;
        const admin = adminFor(n);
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
    console.error(`${name}: ${redactedMessage(error, secrets)}`);
    code = 2;
  }
  // A signal during the run ends the process from its own handler instead.
  if (stopping) return;
  const clean = await cleanUp();
  process.exit(code === 0 && !clean ? 2 : code);
}

const SIGNAL_EXIT_CODES = { SIGINT: 130, SIGTERM: 143, SIGHUP: 129 } as const;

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

type PushHooks = Pick<PushLoadOptions, "onStart" | "onPush">;

/** push-load's agents on `repo`, agent `i` pushing with the run's tokens in turn. */
export function pushLoad(
  context: Context,
  repo: string,
  agents: number,
  pushesPerAgent: number,
  hooks: PushHooks = {},
): Promise<PushLoadReport> {
  return runPushLoad({
    origin: context.target.origin,
    token: context.target.token,
    tokens: context.target.tokens,
    repo,
    agents,
    pushesPerAgent,
    ...hooks,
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

/** Wait for both operations before cleanup, even when either fails. */
export async function settleBoth<A, B>(first: Promise<A>, second: Promise<B>): Promise<[A, B]> {
  const [a, b] = await Promise.allSettled([first, second]);
  if (a.status === "rejected") throw a.reason;
  if (b.status === "rejected") throw b.reason;
  return [a.value, b.value];
}

export interface PushRounds {
  /**
   * Runs `work` once the first round's timed pushes start, giving its result
   * and how many timed pushes finished from its start until it settled.
   */
  during<T>(work: () => Promise<T>): Promise<{ result: T; pushedDuring: number }>;
  /** Each latency is the worst round's. */
  readonly report: Promise<{ values: Record<string, number>; errors: readonly string[] }>;
}

/**
 * Rounds of `round` while `busy()` says so (at least one), each starting no
 * sooner than `roundMs` after the one before started.
 */
export function pushRounds(
  round: (hooks: Required<PushHooks>) => Promise<PushLoadReport>,
  roundMs: number,
  busy: () => boolean,
  clock: Clock,
): PushRounds {
  const { promise: started, resolve: start, reject: neverStarted } = Promise.withResolvers<void>();
  started.catch(() => {});
  let finished = 0;
  const hooks = {
    onStart: () => start(),
    onPush: () => {
      finished++;
    },
  };
  const report = (async () => {
    const rounds: PushLoadReport[] = [];
    for (;;) {
      const startedAt = clock.now();
      rounds.push(await round(hooks));
      if (!busy()) break;
      await clock.wait(Math.max(0, startedAt + roundMs - clock.now()));
      if (!busy()) break;
    }
    return roundValues(rounds);
  })();
  report.then(
    () => neverStarted(new Error("the background pushes ended before any started")),
    neverStarted,
  );
  const during = async <T>(work: () => Promise<T>) => {
    await started;
    const before = finished;
    const result = await work();
    return { result, pushedDuring: finished - before };
  };
  return { during, report };
}

/** Background pushes on `repo`: push-load rounds paced to `perMinute` pushes (see `pushRounds`). */
export function pushWhile(
  context: Context,
  repo: string,
  load: { readonly agents: number; readonly pushes: number; readonly perMinute: number },
  busy: () => boolean,
): PushRounds {
  return pushRounds(
    (hooks) => pushLoad(context, repo, load.agents, load.pushes, hooks),
    (60_000 * load.agents * load.pushes) / load.perMinute,
    busy,
    realClock,
  );
}

function roundValues(rounds: readonly PushLoadReport[]): {
  values: Record<string, number>;
  errors: readonly string[];
} {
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

/**
 * `make(0)` to `make(count - 1)`, at most `size` at a time, in order. When a
 * call fails, the rest of its batch settles first, then the batch's first
 * error is thrown and no later batch starts.
 */
export async function inBatches<T>(
  count: number,
  size: number,
  make: (i: number) => Promise<T>,
): Promise<T[]> {
  const made: T[] = [];
  for (let start = 0; start < count; start += size) {
    const batch = await Promise.allSettled(
      Array.from({ length: Math.min(size, count - start) }, (_, i) => make(start + i)),
    );
    for (const result of batch) {
      if (result.status === "rejected") throw result.reason;
      made.push(result.value);
    }
  }
  return made;
}

export async function ensureDir(path: string): Promise<string> {
  await mkdir(path, { recursive: true });
  return path;
}
