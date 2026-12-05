import { join } from "node:path";
import { runPushLoad } from "../../ci/src/push-load.ts";
import { count } from "./lib/config.ts";
import type { Threshold } from "./lib/report.ts";
import { runScenario, seedMain } from "./lib/scenario.ts";

const settings = {
  agents: count(process.env, "FYRDEN_LOADTEST_AGENTS", 4),
  pushes: count(process.env, "FYRDEN_LOADTEST_PUSHES", 3),
};

const thresholds: readonly Threshold[] = [
  {
    metric: "push.failed_share",
    atMost: 0.01,
    source: "starting value to tune: a pack-count merge may ask a push to try again",
  },
  { metric: "push.p95_ms", below: 10_000, source: "starting value to tune" },
];

await runScenario("push-burst", thresholds, async (context) => {
  const repo = await context.repo("burst");
  await seedMain(context, repo, join(context.scratch, "seed"));
  const report = await runPushLoad({
    origin: context.target.origin,
    token: context.target.token,
    repo,
    agents: settings.agents,
    pushesPerAgent: settings.pushes,
  });
  return {
    settings,
    values: {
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
    },
    errors: report.errors,
  };
});
