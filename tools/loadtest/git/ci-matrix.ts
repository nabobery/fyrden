import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { count } from "./lib/config.ts";
import { cancelRun } from "./lib/forge.ts";
import { completeJobCount, firstRunId, listsRun, runErrors } from "./lib/listings.ts";
import { MatrixRun } from "./lib/matrix-run.ts";
import { allPages } from "./lib/pager.ts";
import { pollUntilSeen, realClock } from "./lib/poll.ts";
import { Reads } from "./lib/reads.ts";
import type { Threshold } from "./lib/report.ts";
import { pushWhile, runScenario, seedMain, settleBoth } from "./lib/scenario.ts";

/**
 * Fyrden's limit (`MAX_MATRIX_COMBINATIONS` in `packages/domain/src/ci/matrix.ts`), the same as
 * GitHub's ([limits](https://docs.github.com/en/actions/reference/limits#existing-system-limits), verified).
 */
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
  {
    metric: "jobs.listed",
    atMost: settings.matrixJobs,
    source: "the matrix expands to one job a combination, and no more (unique ids)",
  },
  { metric: "run.errors", atMost: 0, source: "the workflow is valid" },
  { metric: "list.failed", atMost: 0, source: "every request must succeed; 429s count apart" },
  {
    metric: "push.failed_share",
    atMost: 0.01,
    source: "starting value to tune: a pack-count merge may ask a push to try again",
  },
  { metric: "push.during_measure", atLeast: 1, source: "the pushes overlap what is measured" },
  {
    metric: "run.cancel_failed",
    atMost: 0,
    source: "the run is cancelled before its repository is deleted",
  },
  {
    metric: "runs_list.repeats_ok",
    atLeast: settings.listReads,
    source: "every follow-up must list the run (a 429 leaves it unverified)",
  },
  {
    metric: "jobs_list.repeats_ok",
    atLeast: settings.listReads,
    source: "every follow-up must list every job once (a 429 leaves it unverified)",
  },
  { metric: "run.listed_ms", below: 30_000, source: "starting value to tune" },
  { metric: "jobs.expanded_ms", below: 60_000, source: "starting value to tune" },
  { metric: "runs_list.p95_ms", below: 1000, source: "starting value to tune" },
  { metric: "jobs_list.p95_ms", below: 1000, source: "starting value to tune" },
];

// Use a unique runner label so the load test never dispatches work to a registered runner.
function workflow(jobs: number, label: string): string {
  const values = Array.from({ length: jobs }, (_, i) => i + 1).join(", ");
  return [
    "name: matrix",
    "on:",
    "  push:",
    "    branches: [main]",
    "jobs:",
    "  build:",
    `    runs-on: [self-hosted, ${label}]`,
    "    strategy:",
    "      matrix:",
    `        n: [${values}]`,
    "    steps:",
    "      - run: echo build",
    "",
  ].join("\n");
}

interface JobPage {
  readonly next_cursor: string | null;
}

await runScenario("ci-matrix", thresholds, async (context) => {
  const { git, target } = context;
  const repo = await context.repo("matrix");
  const work = join(context.scratch, "work");
  await seedMain(context, repo, work);
  await mkdir(join(work, ".github/workflows"), { recursive: true });
  await writeFile(
    join(work, ".github/workflows/matrix.yml"),
    workflow(settings.matrixJobs, `fyrden-loadtest-${crypto.randomUUID().slice(0, 8)}`),
  );
  await git.must(["add", "-A"], work);
  await git.must(["commit", "-q", "-m", "matrix workflow"], work);
  const sha = (await git.must(["rev-parse", "HEAD"], work)).stdout.trim();

  const runsList = new Reads();
  const jobsList = new Reads();
  const runGet = new Reads();
  const matrixRun = new MatrixRun({
    cancel: (id) => cancelRun(target, repo, id),
    beforeCleanup: (work) => context.beforeCleanup(work),
    keep: process.env.FYRDEN_LOADTEST_KEEP === "1",
  });
  const listJobs = async (id: string): Promise<number | undefined> => {
    const path = `/repos/${repo}/actions/runs/${id}/jobs`;
    let pages: unknown[] | undefined;
    try {
      pages = await allPages((cursor) => {
        const query = new URLSearchParams({ per_page: String(JOBS_PAGE) });
        if (cursor) query.set("cursor", cursor);
        return jobsList.get<JobPage>(target, `${path}?${query}`);
      });
    } catch (error) {
      jobsList.fail(`GET ${path}: ${(error as Error).message}`);
      return undefined;
    }
    if (!pages) return undefined;
    const listed = completeJobCount(pages, settings.matrixJobs);
    if (listed === undefined)
      jobsList.fail(`GET ${path}: invalid jobs page, duplicate or excess jobs, or no last page`);
    return listed;
  };

  let mostJobsWhileExpanding = 0;
  const jobsOnceExpanded: number[] = [];
  let runsRepeated = 0;
  let jobsRepeated = 0;
  let measuring = true;
  const pushes = pushWhile(
    context,
    repo,
    { agents: settings.agents, pushes: settings.pushes, perMinute: settings.pushRate },
    () => measuring,
  );
  const measure = () =>
    pushes
      .during(async () => {
        await git.must(["push", "-q", "--", git.url(repo), "main:main"], work);
        const pushedAt = performance.now();
        const poll = {
          perSecond: settings.pollRate,
          deadline: pushedAt + settings.deadlineS * 1000,
          clock: realClock,
        };
        const listed = await pollUntilSeen(
          ["run"],
          async () => {
            const page = await runsList.get<unknown>(
              target,
              `/repos/${repo}/actions/runs?head_sha=${sha}&per_page=10`,
            );
            const id = firstRunId(page);
            if (id === undefined) return "unseen";
            matrixRun.learn(id);
            return "seen";
          },
          poll,
        );
        const id = matrixRun.id;
        const expanded = await pollUntilSeen(
          ["jobs"],
          async () => {
            const jobs = id === undefined ? undefined : await listJobs(id);
            if (jobs === undefined) return "unseen";
            if (jobs !== settings.matrixJobs) {
              mostJobsWhileExpanding = Math.max(mostJobsWhileExpanding, jobs);
              return "unseen";
            }
            jobsOnceExpanded.push(jobs);
            return "seen";
          },
          id === undefined ? { ...poll, deadline: 0 } : poll,
        );
        let errors: string[] | undefined;
        if (id !== undefined) {
          for (let n = 0; n < settings.listReads; n++) {
            await wait(1000 / settings.pollRate);
            const runs = await runsList.get<unknown>(
              target,
              `/repos/${repo}/actions/runs?per_page=30`,
            );
            if (runs !== undefined && listsRun(runs, id)) runsRepeated++;
            const jobs = await listJobs(id);
            if (jobs !== undefined) jobsOnceExpanded.push(jobs);
            if (jobs === settings.matrixJobs) jobsRepeated++;
          }
          const path = `/repos/${repo}/actions/runs/${id}`;
          const detail = await runGet.get<unknown>(target, path);
          errors = runErrors(detail, id);
          if (detail !== undefined && errors === undefined)
            runGet.fail(`GET ${path}: wrong run or invalid workflow errors`);
        }
        return {
          pushedAt,
          listedAt: listed.seenAt.get("run"),
          expandedAt: expanded.seenAt.get("jobs"),
          errors,
        };
      })
      .finally(() => {
        measuring = false;
      });
  const [pushed, { result: measured, pushedDuring }] = await settleBoth(pushes.report, measure());
  const cancelFailure = await matrixRun.cancelled();
  const jobs = jobsOnceExpanded.length > 0 ? Math.min(...jobsOnceExpanded) : mostJobsWhileExpanding;
  return {
    settings,
    values: {
      ...(measured.listedAt !== undefined && {
        "run.listed_ms": measured.listedAt - measured.pushedAt,
      }),
      ...(measured.expandedAt !== undefined && {
        "jobs.expanded_ms": measured.expandedAt - measured.pushedAt,
      }),
      "jobs.listed": jobs,
      "jobs.missing": Math.max(0, settings.matrixJobs - jobs),
      ...(measured.errors && { "run.errors": measured.errors.length }),
      "run.cancel_failed": cancelFailure === undefined ? 0 : 1,
      ...runsList.values("runs_list"),
      ...jobsList.values("jobs_list"),
      ...runGet.values("run_get"),
      "runs_list.repeats_ok": runsRepeated,
      "jobs_list.repeats_ok": jobsRepeated,
      "list.failed": runsList.failed + jobsList.failed,
      ...pushed.values,
      "push.during_measure": pushedDuring,
    },
    errors: [
      ...(cancelFailure === undefined ? [] : [cancelFailure]),
      ...(measured.errors ?? []),
      ...runsList.errors,
      ...jobsList.errors,
      ...runGet.errors,
      ...pushed.errors,
    ].slice(0, 5),
  };
});
