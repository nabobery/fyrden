// Which CI jobs a pull request needs, from the paths it changed and the files
// each package's coverage task reads, as Turbo resolves them:
//   node tools/ci/src/select-ci.ts <base> <head>
// Writes the selection to $GITHUB_OUTPUT. The gated jobs in ci.yml run only
// when it selects them, and the required checks accept a skipped job only
// when it was left out here. Anything it cannot place selects everything.
import { execFileSync } from "node:child_process";
import { appendFileSync } from "node:fs";
import { posix } from "node:path";
import { changedEntries } from "./select-mutation.ts";

export interface CiSelection {
  readonly api: boolean;
  readonly coveragePackages: readonly string[];
  readonly e2e: boolean;
  readonly contract: boolean;
  readonly interop: boolean;
  readonly shuffleApi: boolean;
  readonly shuffleAdapters: boolean;
  /**
   * Three more shuffled seeds (six, not three) of each selected suite, so an
   * order-dependent test has more file orders in which to fail.
   */
  readonly shuffleExtraSeeds: boolean;
  readonly reason: string;
}

/** Resolved file inputs of a package's coverage task and its task dependencies. */
export interface PackageReads {
  readonly name: string;
  /**
   * Repository paths: the coverage task's own inputs (its package's files and
   * any it names elsewhere) and the inputs of every task it depends on (its
   * own and its dependencies' transit nodes, which leave out test files).
   */
  readonly reads: readonly string[];
}

export interface SelectionInput {
  readonly event: string;
  readonly paths: readonly string[];
  readonly deletedPaths?: readonly string[];
  /** The added and removed lines of the diff under `apps/api/src/do/`. */
  readonly durableObjectLines?: readonly string[];
  readonly workspace: readonly PackageReads[];
}

const API = "@fyrden/api";
const WEB = "@fyrden/web";
const ADAPTERS = "@fyrden/adapters-cloudflare";
const CI_TOOLS = "@fyrden/ci-tools";

/** Pages outside every package that one package's tests check. */
const GENERATED_PAGES: ReadonlyMap<string, string> = new Map([
  ["docs/ci/compatibility.md", CI_TOOLS],
]);
const REVIEW_POLICY = /^\.coderabbit\.yaml$|^\.coderabbit\/.+\.md$/;

/**
 * Root prose and the README's images have no executable consumers in apps/,
 * packages/ or tools/; a package whose turbo.json names one (the web build
 * bundles the social preview) still runs for it. Generated pages and review
 * policy are selected before this allowlist.
 */
const STATIC_ONLY: readonly RegExp[] = [
  /^docs\/.+\.md$/,
  /^docs\/assets\/[^/]+\.(png|gif|webp|mp4|svg)$/,
  /^(README|CONTRIBUTING|SECURITY|CODE_OF_CONDUCT|AGENTS|CLAUDE|REVIEW)\.md$/,
];

/** Inside a workspace package: placed by the files the coverage tasks read. */
const PACKAGE_SOURCE = /^(?:apps|packages)\/[^/]+\/|^tools\/(?:ci|demo)\//;

/**
 * Paths whose consumers the task inputs do not show, so everything runs:
 * dependency and tool configuration, the root Turbo config, the shared test
 * helpers and binaries (every suite's setup and shuffle script use them), CI
 * itself, and the API's migrations and Worker config (the CLI's tests and
 * the integration tiers read them directly).
 */
const RUN_EVERYTHING: readonly RegExp[] = [
  /(^|\/)package\.json$/,
  /^pnpm-(lock|workspace)\.yaml$/,
  /^turbo\.json$/,
  /^tsconfig[^/]*\.json$/,
  /^biome\.json$/,
  /^\.nvmrc$/,
  /^\.github\//,
  /^packages\/testing\/(src|bin)\//,
  /^apps\/api\/migrations\//,
  /^apps\/api\/wrangler\.jsonc$/,
];

/**
 * Code whose effects outlive one test (alarms, the outbox, queues, cron and
 * maintenance jobs, concurrency slots) and the workerd test setup and shared
 * helpers: a change here can make one file's tests depend on another file
 * running first. Other paths that select every job leave the extra seeds to the
 * nightly workflow's whole passes, unless the selector cannot place them.
 */
const ORDER_SENSITIVE: readonly RegExp[] = [
  /^apps\/api\/src\/(effects|queues|cron)\//,
  /^apps\/api\/src\/git\/(maintenance|import)\//,
  /^packages\/adapters-cloudflare\/src\/git\//,
  /^apps\/api\/src\/do\/base\/outbox\.ts$/,
  /^apps\/api\/src\/do\/user\/alarm-budget\.ts$/,
  /^apps\/api\/src\/do\/(ConcurrencyDO|repo\/concurrency|schema\/concurrency)\.ts$/,
  /^packages\/domain\/src\/ci\/concurrency\.ts$/,
  /^apps\/api\/test\/setup\//,
  /^apps\/api\/vitest[^/]*\.config\.ts$/,
  /^packages\/testing\/(src|bin)\//,
];
/** A Durable Object change that touches its alarm or outbox, wherever the class lives. */
const ORDER_SENSITIVE_LINE = /alarm|outbox/i;

function everything(
  workspace: readonly PackageReads[],
  reason: string,
  shuffleExtraSeeds = true,
): CiSelection {
  return {
    api: true,
    coveragePackages: workspace.map(({ name }) => name).filter((name) => name !== API),
    e2e: true,
    contract: true,
    interop: true,
    shuffleApi: true,
    shuffleAdapters: true,
    shuffleExtraSeeds,
    reason,
  };
}

function readersIndex(workspace: readonly PackageReads[]): Map<string, Set<string>> {
  const index = new Map<string, Set<string>>();
  for (const { name, reads } of workspace) {
    for (const path of reads) {
      let readers = index.get(path);
      if (!readers) {
        readers = new Set();
        index.set(path, readers);
      }
      readers.add(name);
    }
  }
  return index;
}

export function selectCi({
  event,
  paths,
  deletedPaths,
  durableObjectLines,
  workspace,
}: SelectionInput): CiSelection {
  // The nightly workflow runs whole passes against main.
  if (event !== "pull_request") return everything(workspace, `${event}: every job`, false);
  const deleted = new Set(deletedPaths ?? []);
  const allPaths = [...new Set([...paths, ...deleted])];
  if (allPaths.length === 0) return everything(workspace, "no changed paths: every job");
  const orderSensitive =
    allPaths.some((path) => ORDER_SENSITIVE.some((pattern) => pattern.test(path))) ||
    (durableObjectLines ?? []).some((line) => ORDER_SENSITIVE_LINE.test(line));
  const isGlobal = (path: string) => RUN_EVERYTHING.some((pattern) => pattern.test(path));
  const global = allPaths.find(isGlobal);

  const names = new Set(workspace.map(({ name }) => name));
  const index = readersIndex(workspace);
  const affected = new Set<string>();
  // Every path is placed even when a global one selects every job, so an
  // unplaceable path still selects the extra shuffle seeds.
  for (const path of allPaths) {
    if (isGlobal(path)) continue;
    const page = REVIEW_POLICY.test(path) ? "@fyrden/testing" : GENERATED_PAGES.get(path);
    if (page) {
      if (!names.has(page))
        throw new Error(`${path} names a package not in the workspace: ${page}`);
      affected.add(page);
      continue;
    }
    if (STATIC_ONLY.some((pattern) => pattern.test(path))) {
      // A deleted or renamed doc is absent from HEAD's task inputs; fail closed.
      if (deleted.has(path)) return everything(workspace, `${path} was deleted: every job`);
      // A package whose turbo.json explicitly names a doc file still runs for it.
      const readers = index.get(path);
      if (readers) {
        for (const name of readers) affected.add(name);
      }
      continue;
    }
    if (!PACKAGE_SOURCE.test(path))
      return everything(workspace, `${path} is outside any package: every job`);
    // A missing reader can mean a deletion or an unmodeled consumer; fail closed.
    const readers = index.get(path);
    if (!readers) return everything(workspace, `${path} is read by no coverage task: every job`);
    for (const name of readers) affected.add(name);
  }

  if (global) return everything(workspace, `${global} changed: every job`, orderSensitive);

  const api = affected.has(API);
  // The end-to-end, contract and interop suites live in ci-tools and run the
  // API (and the web Worker) under wrangler dev.
  const integration = api || affected.has(CI_TOOLS);
  const sorted = [...affected].sort();
  return {
    api,
    coveragePackages: sorted.filter((name) => name !== API),
    e2e: integration || affected.has(WEB),
    contract: integration,
    interop: integration,
    shuffleApi: api,
    shuffleAdapters: affected.has(ADAPTERS),
    shuffleExtraSeeds: api && orderSensitive,
    reason:
      sorted.length === 0
        ? "documentation only: static checks alone"
        : `affected: ${sorted.join(", ")}`,
  };
}

interface DryRunTask {
  readonly taskId: string;
  readonly task: string;
  readonly package: string;
  readonly directory: string;
  readonly command: string;
  readonly inputs: Readonly<Record<string, unknown>>;
  readonly dependencies: readonly string[];
}

/** Turbo's dry run lists a package that lacks the task's script with this command (measured 2026-12-16, turbo 2.11.13). */
const NO_SCRIPT = "<NONEXISTENT>";

function dryRunTask(task: unknown): DryRunTask {
  const t = (task ?? {}) as Partial<Record<keyof DryRunTask, unknown>>;
  const valid =
    typeof t.taskId === "string" &&
    typeof t.task === "string" &&
    typeof t.package === "string" &&
    typeof t.directory === "string" &&
    typeof t.command === "string" &&
    typeof t.inputs === "object" &&
    t.inputs !== null &&
    Array.isArray(t.dependencies) &&
    t.dependencies.every((id) => typeof id === "string");
  if (!valid) throw new Error(`Turbo dry run: a task of another shape: ${JSON.stringify(task)}`);
  return t as DryRunTask;
}

function repositoryPath(directory: string, input: string): string {
  const path = posix.normalize(posix.join(directory, input));
  if (path.startsWith("../") || path === ".." || posix.isAbsolute(path))
    throw new Error(`Turbo dry run: an input outside the repository: ${directory}/${input}`);
  return path;
}

/**
 * Every package with a coverage task in a dry run of `TURBO_DRY_RUN`, with the
 * files its task's hash covers: the task's inputs and those of every task it
 * depends on, transitively. Checked: a dependency the run does not list is an
 * error, not a smaller set, and so is a package whose tests have no coverage
 * script, since CI runs that script alone.
 */
export function workspaceReads(dryRun: unknown): PackageReads[] {
  const tasks = (dryRun as { tasks?: unknown } | null)?.tasks;
  if (!Array.isArray(tasks)) throw new Error("Turbo dry run: no tasks list");
  const byId = new Map<string, DryRunTask>();
  for (const task of tasks.map(dryRunTask)) byId.set(task.taskId, task);
  const inputsOf = (task: DryRunTask) =>
    Object.keys(task.inputs).map((input) => repositoryPath(task.directory, input));

  const packages: PackageReads[] = [];
  for (const root of byId.values()) {
    if (root.task !== "test:coverage") continue;
    if (root.command === NO_SCRIPT) {
      const test = byId.get(`${root.package}#test`);
      if (!test) throw new Error(`Turbo dry run: unlisted ${root.package}#test`);
      if (test.command !== NO_SCRIPT)
        throw new Error(
          `${root.package} has a test script and no test:coverage script, so CI would never run its tests`,
        );
    }
    const reads = new Set(inputsOf(root));
    const seen = new Set<string>([root.taskId]);
    const queue = [...root.dependencies];
    for (let id = queue.shift(); id !== undefined; id = queue.shift()) {
      if (seen.has(id)) continue;
      seen.add(id);
      const dependency = byId.get(id);
      if (!dependency) throw new Error(`Turbo dry run: ${root.taskId} depends on unlisted ${id}`);
      for (const path of inputsOf(dependency)) reads.add(path);
      queue.push(...dependency.dependencies);
    }
    packages.push({ name: root.package, reads: [...reads].sort() });
  }
  if (packages.length === 0) throw new Error("Turbo dry run: no coverage task");
  return packages.sort((a, b) => a.name.localeCompare(b.name));
}

export const TURBO_DRY_RUN = ["turbo", "run", "test", "test:coverage", "--dry=json"];

function turboDryRun(): unknown {
  const out = execFileSync("pnpm", TURBO_DRY_RUN, {
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
  return JSON.parse(out) as unknown;
}

/** The added and removed lines between two revisions under one directory. */
export function changedLines(
  base: string,
  head: string,
  directory: string,
  cwd = process.cwd(),
): string[] {
  const diff = execFileSync(
    "git",
    ["diff", "-U0", "--no-color", "--no-ext-diff", "--end-of-options", base, head, "--", directory],
    { cwd, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 },
  );
  // File headers (`--- a/…`, `+++ b/…`) come before each file's first hunk;
  // inside a hunk every `+` or `-` line is content, `-- outbox` included.
  const lines: string[] = [];
  let inHunk = false;
  for (const line of diff.split("\n")) {
    if (line.startsWith("diff --git ")) inHunk = false;
    else if (line.startsWith("@@")) inHunk = true;
    else if (inHunk && /^[+-]/.test(line)) lines.push(line);
  }
  return lines;
}

const API_SHUFFLE_SHARDS = [1, 2, 3, 4];
const SHUFFLE_PASSES = [1, 2, 3];
const EXTRA_SHUFFLE_PASSES = [1, 2, 3, 4, 5, 6];

/**
 * One `name=value` line an output, for $GITHUB_OUTPUT: literal booleans a
 * job's `if` can compare, the packages as compact JSON, and the shuffle
 * seeds and shards as matrix vectors.
 */
export function outputLines(selection: CiSelection): string[] {
  const packages = selection.coveragePackages;
  const shards = selection.shuffleApi ? API_SHUFFLE_SHARDS : [1];
  const passes = selection.shuffleExtraSeeds ? EXTRA_SHUFFLE_PASSES : SHUFFLE_PASSES;
  return [
    `api=${selection.api}`,
    `e2e=${selection.e2e}`,
    `contract=${selection.contract}`,
    `interop=${selection.interop}`,
    `shuffle-api=${selection.shuffleApi}`,
    `shuffle-adapters=${selection.shuffleAdapters}`,
    `shuffle-shards=${JSON.stringify(shards)}`,
    `shuffle-passes=${JSON.stringify(passes)}`,
    `has-packages=${packages.length > 0}`,
    `coverage-packages=${JSON.stringify(packages)}`,
  ];
}

if (import.meta.main) {
  // Outside a pull request (or with no event named) every job runs: no diff,
  // only Turbo's list of the workspace's packages.
  const event = process.env.GITHUB_EVENT_NAME ?? "unknown";
  const [base, head] = process.argv.slice(2);
  if (event === "pull_request" && (!base || !head)) {
    console.error("usage: select-ci.ts <base> <head>");
    process.exit(2);
  }
  const workspace = workspaceReads(turboDryRun());
  const entries = event === "pull_request" && base && head ? changedEntries(base, head) : [];
  const paths = entries.map(({ path }) => path);
  const deletedPaths = entries.filter(({ deleted }) => deleted).map(({ path }) => path);
  const durableObjectLines =
    event === "pull_request" && base && head ? changedLines(base, head, "apps/api/src/do") : [];
  const selection = selectCi({ event, paths, deletedPaths, durableObjectLines, workspace });
  const report = JSON.stringify(selection, null, 2);
  console.log(report);
  const lines = outputLines(selection);
  const summary = process.env.GITHUB_STEP_SUMMARY;
  if (summary) {
    const rows = lines.map((line) => {
      const [name, ...value] = line.split("=");
      return `| \`${name}\` | \`${value.join("=")}\` |`;
    });
    appendFileSync(
      summary,
      [
        "### CI selection",
        "",
        `${selection.reason}`,
        "",
        "| Output | Value |",
        "| --- | --- |",
        ...rows,
        "",
        "```json",
        report,
        "```",
        "",
      ].join("\n"),
    );
  }
  const output = process.env.GITHUB_OUTPUT;
  if (output) appendFileSync(output, `${lines.join("\n")}\n`);
}
