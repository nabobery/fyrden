import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { count } from "./lib/config.ts";
import { cancelRun } from "./lib/forge.ts";
import { pollUntilSeen, realClock } from "./lib/poll.ts";
import { Reads } from "./lib/reads.ts";
import type { Threshold } from "./lib/report.ts";
import { ensureDir, pushWhile, runScenario } from "./lib/scenario.ts";

/** GitHub's limit, which Fyrden keeps (`MAX_MATRIX_COMBINATIONS` in `packages/domain/src/ci/matrix.ts`). */
const MAX_MATRIX_JOBS = 256;
const JOBS_PAGE = 100;

const settings = {
  matrixJobs: count(process.env, "FYRDEN_LOADTEST_MATRIX_JOBS", 20),
  agents: count(process.env, "FYRDEN_LOADTEST_AGENTS", 2),
  pushes: count(process.env, "FYRDEN_LOADTEST_PUSHES", 2),
  pushRate: count(process.env, "FYRDEN_LOADTEST_PUSH_RATE", 20),
  pollRate: count(process.env, "FYRDEN_LOADTEST_POLL_RATE", 5),
  listReads: count(process.env, "FYRDEN_LOADTEST_LIST_READS", 10),
  deadlineS: count(process.env, "FYRDEN_LOADTEST_DEADLINE_S", 120),
};
if (settings.matrixJobs > MAX_MATRIX_JOBS)
  throw new Error(`FYRDEN_LOADTEST_MATRIX_JOBS must be at most ${MAX_MATRIX_JOBS}`);

const thresholds: readonly Threshold[] = [
  { metric: "jobs.missing", atMost: 0, source: "the matrix expands to one job a combination" },
  { metric: "run.errors", atMost: 0, source: "the workflow is valid" },
  { metric: "list.failed", atMost: 0, source: "every request must succeed; 429s count apart" },
  {
    metric: "push.failed_share",
    atMost: 0.01,
    source: "starting value to tune: a pack-count merge may ask a push to try again",
  },
  { metric: "run.listed_ms", below: 30_000, source: "starting value to tune" },
  { metric: "jobs.expanded_ms", below: 60_000, source: "starting value to tune" },
  { metric: "runs_list.p95_ms", below: 1000, source: "starting value to tune" },
  { metric: "jobs_list.p95_ms", below: 1000, source: "starting value to tune" },
];

/**
 * One job, `build`, whose matrix has one combination per job. Only pushes to
 * main start it, so the background pushes to other branches start nothing.
 */
function workflow(jobs: number): string {
  const values = Array.from({ length: jobs }, (_, i) => i + 1).join(", ");
  return [
    "name: matrix",
    "on:",
    "  push:",
    "    branches: [main]",
    "jobs:",
    "  build:",
    "    runs-on: ubuntu-latest",
    "    strategy:",
    "      matrix:",
    `        n: [${values}]`,
    "    steps:",
    "      - run: echo build",
    "",
  ].join("\n");
}

interface RunPage {
  readonly workflow_runs: readonly { id: string }[];
}
interface JobPage {
  readonly jobs: readonly { id: number }[];
  readonly next_cursor: string | null;
}

await runScenario("ci-matrix", thresholds, async (context) => {
  const { git, target } = context;
  const keep = process.env.FYRDEN_LOADTEST_KEEP === "1";
  const repo = await context.repo("matrix");
  const work = await ensureDir(join(context.scratch, "work"));
  await git.must(["init", "-q", "-b", "main", work], context.scratch);
  await mkdir(join(work, ".github/workflows"), { recursive: true });
  await writeFile(join(work, "README.md"), `# ${repo}\n`);
  await writeFile(join(work, ".github/workflows/matrix.yml"), workflow(settings.matrixJobs));
  await git.must(["add", "-A"], work);
  await git.must(["commit", "-q", "-m", "matrix workflow"], work);
  const sha = (await git.must(["rev-parse", "HEAD"], work)).stdout.trim();
  await git.must(["push", "-q", "--", git.url(repo), "main:main"], work);
  const pushedAt = performance.now();
  const deadline = pushedAt + settings.deadlineS * 1000;
  const poll = { perSecond: settings.pollRate, deadline, clock: realClock };

  const runsList = new Reads();
  const jobsList = new Reads();
  let runId: string | undefined;
  let jobs = 0;
  let measuring = true;
  const measure = async () => {
    const listed = await pollUntilSeen(
      ["run"],
      async () => {
        const page = await runsList.get<RunPage>(
          target,
          `/repos/${repo}/actions/runs?head_sha=${sha}&per_page=10`,
        );
        runId = page?.workflow_runs[0]?.id;
        return runId ? "seen" : "unseen";
      },
      poll,
    );
    const listJobs = async () => {
      let listedJobs = 0;
      let cursor: string | null = null;
      do {
        const query = new URLSearchParams({ per_page: String(JOBS_PAGE) });
        if (cursor) query.set("cursor", cursor);
        const page = await jobsList.get<JobPage>(
          target,
          `/repos/${repo}/actions/runs/${runId}/jobs?${query}`,
        );
        if (!page) return undefined;
        listedJobs += page.jobs.length;
        cursor = page.next_cursor;
      } while (cursor);
      jobs = Math.max(jobs, listedJobs);
      return listedJobs;
    };
    const expanded = await pollUntilSeen(
      ["jobs"],
      async () => (((await listJobs()) ?? 0) >= settings.matrixJobs ? "seen" : "unseen"),
      runId ? poll : { ...poll, deadline: 0 },
    );
    for (let n = 0; runId && n < settings.listReads; n++) {
      await wait(1000 / settings.pollRate);
      await runsList.get(target, `/repos/${repo}/actions/runs?per_page=30`);
      await listJobs();
    }
    measuring = false;
    return { listedAt: listed.seenAt.get("run"), expandedAt: expanded.seenAt.get("jobs") };
  };
  const [pushes, { listedAt, expandedAt }] = await Promise.all([
    pushWhile(
      context,
      repo,
      { agents: settings.agents, pushes: settings.pushes, perMinute: settings.pushRate },
      () => measuring,
    ),
    measure(),
  ]);

  const run = runId
    ? await runsList.get<{ errors: readonly { message: string }[] }>(
        target,
        `/repos/${repo}/actions/runs/${runId}`,
      )
    : undefined;
  if (runId && !keep) await cancelRun(target, repo, runId);
  return {
    settings,
    values: {
      ...(listedAt !== undefined && { "run.listed_ms": listedAt - pushedAt }),
      ...(expandedAt !== undefined && { "jobs.expanded_ms": expandedAt - pushedAt }),
      "jobs.listed": jobs,
      "jobs.missing": settings.matrixJobs - Math.min(jobs, settings.matrixJobs),
      ...(run && { "run.errors": run.errors.length }),
      ...runsList.values("runs_list"),
      ...jobsList.values("jobs_list"),
      "list.failed": runsList.failed + jobsList.failed,
      ...pushes.values,
    },
    errors: [
      ...(run?.errors.map((e) => e.message) ?? []),
      ...runsList.errors,
      ...jobsList.errors,
      ...pushes.errors,
    ].slice(0, 5),
  };
});
