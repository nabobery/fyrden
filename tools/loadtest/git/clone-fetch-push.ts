import { join } from "node:path";
import { runPushLoad } from "../../ci/src/push-load.ts";
import { count } from "./lib/config.ts";
import type { Threshold } from "./lib/report.ts";
import { runScenario, seedMain, tally, timeAll, timedValues } from "./lib/scenario.ts";

const settings = {
  clients: count(process.env, "FYRDEN_LOADTEST_CLIENTS", 2),
  fetches: count(process.env, "FYRDEN_LOADTEST_FETCHES", 2),
  agents: count(process.env, "FYRDEN_LOADTEST_AGENTS", 2),
  pushes: count(process.env, "FYRDEN_LOADTEST_PUSHES", 2),
};

const thresholds: readonly Threshold[] = [
  { metric: "clone.failed", atMost: 0, source: "every request must succeed" },
  { metric: "fetch.failed", atMost: 0, source: "every request must succeed" },
  { metric: "push.failed", atMost: 0, source: "every request must succeed" },
  { metric: "clone.p95_ms", below: 5000, source: "starting value to tune" },
  { metric: "fetch.p95_ms", below: 3000, source: "starting value to tune" },
  { metric: "push.p95_ms", below: 5000, source: "starting value to tune" },
];

await runScenario("clone-fetch-push", thresholds, async (context) => {
  const { git } = context;
  const repo = await context.repo("cfp");
  await seedMain(context, repo, join(context.scratch, "seed"));
  const clientDir = (i: number) => join(context.scratch, `client-${i}`);
  const clones = await timeAll(context, settings.clients, (i) => ({
    args: ["clone", "-q", "--no-checkout", "--", git.url(repo), clientDir(i)],
    cwd: context.scratch,
  }));
  if (clones.failed > 0) throw new Error(`clone failed: ${clones.errors[0]}`);
  const { promise: pushesStarted, resolve: startFetches } = Promise.withResolvers<void>();
  const [pushes, fetchRuns] = await Promise.all([
    runPushLoad({
      origin: context.target.origin,
      token: context.target.token,
      repo,
      agents: settings.agents,
      pushesPerAgent: settings.pushes,
      onStart: startFetches,
    }),
    Promise.all(
      Array.from({ length: settings.clients }, async (_, i) => {
        await pushesStarted;
        const runs = [];
        for (let n = 0; n < settings.fetches; n++)
          runs.push(await git.run(["fetch", "-q", "origin"], clientDir(i)));
        return runs;
      }),
    ),
  ]);
  const fetches = tally(fetchRuns.flat());
  return {
    settings,
    values: {
      ...timedValues("clone", clones),
      ...timedValues("fetch", fetches),
      "push.count": pushes.pushes,
      "push.failed": pushes.failed,
      "push.failed_429": pushes.failed429,
      "push.failed_503": pushes.failed503,
      "push.p50_ms": pushes.latencyMs.p50,
      "push.p95_ms": pushes.latencyMs.p95,
      "push.max_ms": pushes.latencyMs.max,
      "push.per_second": pushes.pushesPerSecond,
    },
    errors: [...clones.errors, ...fetches.errors, ...pushes.errors],
  };
});
