import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gitHttpStatus, redactCredentials, stopGit } from "../../../ci/src/push-load.ts";
import { type Target, target as targetFrom } from "./config.ts";
import { createRepo, deleteRepo } from "./forge.ts";
import { type Git, type GitResult, gitFor } from "./git.ts";
import { evaluate, type Threshold } from "./report.ts";
import { forDisplay, summarize } from "./stats.ts";

export interface Context {
  readonly target: Target;
  readonly git: Git;
  readonly scratch: string;
  /** Creates a repository for this run (deleted afterwards unless FYRDEN_LOADTEST_KEEP=1). */
  repo(label: string): Promise<string>;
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
 * (one still being created included) and its directory, before exiting 130
 * or 143.
 */
export async function runScenario(
  name: string,
  thresholds: readonly Threshold[],
  body: (context: Context) => Promise<Outcome>,
): Promise<void> {
  const target = targetFrom(process.env);
  const keep = process.env.FYRDEN_LOADTEST_KEEP === "1";
  const scratch = await mkdtemp(join(tmpdir(), `fyrden-loadtest-${name}-`));
  // push-load's own directory goes inside, so stopping removes it too.
  process.env.TMPDIR = scratch;
  const creating = new Set<Promise<string>>();
  const made: string[] = [];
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
  let code = 0;
  try {
    const git = await gitFor(target, scratch);
    const outcome = await body({
      target,
      git,
      scratch,
      repo(label) {
        if (stopping) return Promise.reject(new Error("stopping"));
        const created = createRepo(target, `loadtest-${label}-${runId}`).then((fullName) => {
          made.push(fullName);
          return fullName;
        });
        creating.add(created);
        return created;
      },
    });
    const verdicts = evaluate(outcome.values, thresholds);
    const values = forDisplay(outcome.values);
    const shown = verdicts.map((v) => ({
      ...v,
      value: v.value === null ? null : (values[v.metric] ?? v.value),
    }));
    console.log(JSON.stringify({ scenario: name, ...outcome, values, verdicts: shown }, null, 2));
    if (verdicts.some((v) => !v.ok)) code = 1;
  } catch (error) {
    console.error(`${name}: ${redactCredentials((error as Error).message, target.token)}`);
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
    Array.from({ length: count }, (_, i) => {
      const { args, cwd } = argsFor(i);
      return context.git.run(args, cwd);
    }),
  );
  return tally(results);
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

export async function ensureDir(path: string): Promise<string> {
  await mkdir(path, { recursive: true });
  return path;
}
