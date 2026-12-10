import { join } from "node:path";
import { count } from "./lib/config.ts";
import type { Threshold } from "./lib/report.ts";
import { pushLoad, pushValues, runScenario, seedMain } from "./lib/scenario.ts";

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
  const report = await pushLoad(context, repo, settings.agents, settings.pushes);
  return { settings, values: pushValues(report), errors: report.errors };
});
