import { join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { tokenFor } from "../api/tokens.js";
import { count } from "./lib/config.ts";
import { addReader, call, json, watch } from "./lib/forge.ts";
import { pollUntilSeen, realClock } from "./lib/poll.ts";
import { Reads } from "./lib/reads.ts";
import type { Threshold } from "./lib/report.ts";
import { inBatches, pushWhile, runScenario, seedMain, type User } from "./lib/scenario.ts";
import { summarize } from "./lib/stats.ts";

const SETUP_BATCH = 10;
const FEED_PAGE = 100;

const settings = {
  readers: count(process.env, "FYRDEN_LOADTEST_READERS", 3),
  feedWrites: count(process.env, "FYRDEN_LOADTEST_FEED_WRITES", 10),
  writeRate: count(process.env, "FYRDEN_LOADTEST_WRITE_RATE", 30),
  agents: count(process.env, "FYRDEN_LOADTEST_AGENTS", 2),
  pushes: count(process.env, "FYRDEN_LOADTEST_PUSHES", 2),
  pushRate: count(process.env, "FYRDEN_LOADTEST_PUSH_RATE", 20),
  pollRate: count(process.env, "FYRDEN_LOADTEST_POLL_RATE", 5),
  deadlineS: count(process.env, "FYRDEN_LOADTEST_DEADLINE_S", 120),
};

const thresholds: readonly Threshold[] = [
  {
    metric: "feed.unseen",
    atMost: 0,
    source: "every write reaches every reader watching the repository",
  },
  { metric: "write.failed", atMost: 0, source: "every request must succeed" },
  { metric: "read.failed", atMost: 0, source: "every request must succeed; 429s count apart" },
  {
    metric: "push.failed_share",
    atMost: 0.01,
    source: "starting value to tune: a pack-count merge may ask a push to try again",
  },
  { metric: "read.p95_ms", below: 1000, source: "starting value to tune" },
  { metric: "freshness.p95_ms", below: 60_000, source: "starting value to tune" },
];

/** One write a reader's feed should show: the member it adds (`issue/7`, `comment/12`). */
interface Write {
  readonly member: string;
  readonly at: number;
}

interface FeedPage {
  readonly items: readonly { repo: { full_name: string }; members: readonly string[] }[];
  readonly next_cursor: string;
  readonly delivery: "complete" | "degraded";
}

await runScenario("busy-feed", thresholds, async (context) => {
  const { target } = context;
  const repo = await context.repo("feed");
  await seedMain(context, repo, join(context.scratch, "seed"));
  const readers: User[] = await inBatches(settings.readers, SETUP_BATCH, async (i) => {
    const user = await context.user("r");
    await addReader(
      { origin: target.origin, token: tokenFor(target.tokens, i) },
      repo,
      user.handle,
    );
    await watch(user, repo);
    return user;
  });
  const reads = new Reads();
  const cursors = new Map<User, string>();
  for (const reader of readers) {
    const sync = await reads.get<{ head_cursor: string }>(reader, "/feed/sync");
    if (!sync) throw new Error(`a reader's feed sync failed: ${reads.errors.at(-1)}`);
    cursors.set(reader, sync.head_cursor);
  }

  const writes: Write[] = [];
  const writeMs: number[] = [];
  const writeErrors: string[] = [];
  let writeFailed = 0;
  let writing = true;
  const gapMs = 60_000 / settings.writeRate;
  const writeAll = async () => {
    let issue = 0;
    for (let n = 0; n < settings.feedWrites; n++) {
      if (n > 0) await wait(gapMs);
      const as = { origin: target.origin, token: tokenFor(target.tokens, n) };
      const commenting = n % 2 === 1 && issue > 0;
      const res = commenting
        ? await call(as, "POST", `/repos/${repo}/issues/${issue}/comments`, {
            body: `load comment ${n}`,
          })
        : await call(as, "POST", `/repos/${repo}/issues`, { title: `load issue ${n}` });
      if (res.status !== 201) {
        writeFailed++;
        if (writeErrors.length < 3) writeErrors.push(`write ${n}: HTTP ${res.status}`);
        continue;
      }
      writeMs.push(res.ms);
      const made = json<{ id: number; number?: number }>(res);
      if (!commenting) issue = made.number as number;
      writes.push({
        member: commenting ? `comment/${made.id}` : `issue/${issue}`,
        at: performance.now(),
      });
    }
    writing = false;
  };

  const firstSeen = new Map<User, Map<string, number>>(readers.map((r) => [r, new Map()]));
  let degraded = false;
  const writeSpanMs = (settings.feedWrites - 1) * gapMs;
  const [pushes, , polled] = await Promise.all([
    pushWhile(
      context,
      repo,
      { agents: settings.agents, pushes: settings.pushes, perMinute: settings.pushRate },
      () => writing,
    ),
    writeAll(),
    pollUntilSeen(
      readers,
      async (reader) => {
        const query = new URLSearchParams({
          since: cursors.get(reader) as string,
          limit: String(FEED_PAGE),
        });
        const page = await reads.get<FeedPage>(reader, `/feed?${query}`);
        if (!page) return "unseen";
        const at = performance.now();
        degraded ||= page.delivery === "degraded";
        cursors.set(reader, page.next_cursor);
        const seen = firstSeen.get(reader) as Map<string, number>;
        for (const item of page.items)
          if (item.repo.full_name === repo)
            for (const member of item.members) if (!seen.has(member)) seen.set(member, at);
        return !writing && writes.every((w) => seen.has(w.member)) ? "seen" : "unseen";
      },
      {
        perSecond: settings.pollRate,
        deadline: performance.now() + writeSpanMs + settings.deadlineS * 1000,
        clock: realClock,
      },
    ),
  ]);

  const lags: number[] = [];
  let unseen = 0;
  for (const seen of firstSeen.values())
    for (const write of writes) {
      const at = seen.get(write.member);
      if (at === undefined) unseen++;
      else lags.push(Math.max(0, at - write.at));
    }
  const fresh = summarize(lags);
  const written = summarize(writeMs);
  return {
    settings,
    values: {
      "write.count": writes.length + writeFailed,
      "write.failed": writeFailed,
      "write.p50_ms": written.p50,
      "write.p95_ms": written.p95,
      ...reads.values("read"),
      "feed.pairs": writes.length * readers.length,
      "feed.unseen": unseen,
      "feed.readers_done": readers.length - polled.unseen.length,
      "feed.degraded": degraded ? 1 : 0,
      ...(fresh.count > 0 && {
        "freshness.p50_ms": fresh.p50,
        "freshness.p95_ms": fresh.p95,
        "freshness.max_ms": fresh.max,
      }),
      "freshness.resolution_ms": (settings.readers * 1000) / settings.pollRate,
      ...pushes.values,
    },
    errors: [...writeErrors, ...reads.errors, ...pushes.errors].slice(0, 5),
  };
});
