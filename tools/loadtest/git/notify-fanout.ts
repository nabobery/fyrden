import { tokenFor } from "../api/tokens.js";
import { count } from "./lib/config.ts";
import { addReader, call, watch } from "./lib/forge.ts";
import { pollUntilSeen, realClock } from "./lib/poll.ts";
import { Reads } from "./lib/reads.ts";
import type { Threshold } from "./lib/report.ts";
import { inBatches, runScenario, type User } from "./lib/scenario.ts";
import { summarize } from "./lib/stats.ts";

/** Watchers an event tells at once; the rest hear once a window, in digests (`watching.put`). */
const TOLD_AT_ONCE = 100;
const SETUP_BATCH = 10;

const settings = {
  watchers: count(process.env, "FYRDEN_LOADTEST_WATCHERS", 5),
  pollRate: count(process.env, "FYRDEN_LOADTEST_POLL_RATE", 5),
  deadlineS: count(process.env, "FYRDEN_LOADTEST_DEADLINE_S", 120),
};
if (settings.watchers > TOLD_AT_ONCE)
  throw new Error(`FYRDEN_LOADTEST_WATCHERS must be at most ${TOLD_AT_ONCE}`);

const thresholds: readonly Threshold[] = [
  {
    metric: "notify.unseen",
    atMost: 0,
    source: "an event tells its first 100 watchers at once (watching.put), so every one",
  },
  { metric: "issue.failed", atMost: 0, source: "every request must succeed" },
  { metric: "poll.failed", atMost: 0, source: "every request must succeed; 429s count apart" },
  { metric: "notify.p95_ms", below: 60_000, source: "starting value to tune" },
  { metric: "poll.p95_ms", below: 1000, source: "starting value to tune" },
];

interface Threads {
  readonly notifications: readonly { subject: { title: string } }[];
  readonly delivery: "complete" | "degraded";
}

await runScenario("notify-fanout", thresholds, async (context) => {
  const { target } = context;
  const repo = await context.repo("fanout");
  const watchers: User[] = await inBatches(settings.watchers, SETUP_BATCH, async (i) => {
    const user = await context.user("w");
    await addReader(
      { origin: target.origin, token: tokenFor(target.tokens, i) },
      repo,
      user.handle,
    );
    await watch(user, repo);
    return user;
  });

  const title = `fan-out ${crypto.randomUUID()}`;
  const issue = await call(target, "POST", `/repos/${repo}/issues`, { title });
  const openedAt = performance.now();
  if (issue.status !== 201) {
    return {
      settings,
      values: { "issue.failed": 1 },
      errors: [`opening the issue: HTTP ${issue.status}`],
    };
  }
  const polls = new Reads();
  let degraded = false;
  const polled = await pollUntilSeen(
    watchers,
    async (watcher) => {
      const threads = await polls.get<Threads>(watcher, `/repos/${repo}/notifications`);
      if (!threads) return "unseen";
      degraded ||= threads.delivery === "degraded";
      return threads.notifications.some((t) => t.subject.title === title) ? "seen" : "unseen";
    },
    {
      perSecond: settings.pollRate,
      deadline: openedAt + settings.deadlineS * 1000,
      clock: realClock,
    },
  );
  const notified = summarize([...polled.seenAt.values()].map((at) => at - openedAt));
  return {
    settings,
    values: {
      "issue.failed": 0,
      "issue.ms": issue.ms,
      "notify.seen": polled.seenAt.size,
      "notify.unseen": polled.unseen.length,
      ...(notified.count > 0 && {
        "notify.p50_ms": notified.p50,
        "notify.p95_ms": notified.p95,
        "notify.max_ms": notified.max,
      }),
      "notify.resolution_ms": (settings.watchers * 1000) / settings.pollRate,
      "notify.degraded": degraded ? 1 : 0,
      ...polls.values("poll"),
    },
    errors: polls.errors,
  };
});
