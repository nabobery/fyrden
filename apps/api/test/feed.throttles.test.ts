// Notification throttles: a recipient is notified of at most so many
// mentions an hour by one actor, and pushed at most so many hints an hour on
// its live sockets. A throttled entry still changes the feed (its item,
// sequence and cursors are as without the throttle); it only does not
// notify. P0 entries are never throttled, nor counted.

import { env } from "cloudflare:workers";
import type { FeedEntry, FeedPriority } from "@fyrden/domain";
import { uniqueId } from "@fyrden/testing";
import { describe, expect, it } from "vitest";
import { type Gate, OPEN_GATE } from "../src/do/user/inbox.js";
import { Live, type LiveSignal } from "../src/do/user/live.js";
import { NOTIFICATION_THROTTLES } from "../src/do/user/throttles.js";
import { entry, FROM_START, feedIn, inFeed, readOn } from "./helpers/feed.js";

type Storage = DurableObjectState["storage"];

const { windowMs, mentionsPerActor, pushesPerRecipient } = NOTIFICATION_THROTTLES;

const mention = (
  thread: number,
  actor: string,
  priority: FeedPriority = "P1",
  repoId = "rep_test",
): FeedEntry =>
  entry({
    kind: "mention",
    repoId,
    thread,
    version: 1,
    conversation: `conv-${thread}`,
    reasons: ["mentioned"],
    priority,
    actor,
    actorRoot: actor,
    actorTrust: priority === "P0" ? "write" : "read",
    eventKey: `${repoId}:${actor}:${thread}:${priority}`,
  });

const mentions = (from: number, count: number, actor: string, repoId?: string) =>
  Array.from({ length: count }, (_, i) => mention(from + i, actor, "P1", repoId));

const unreadThreads = (storage: Storage) =>
  storage.sql.exec<{ n: number }>("SELECT count(*) AS n FROM inbox_threads WHERE unread = 1").one()
    .n;

function throttled(storage: Storage) {
  let now = Date.now();
  const fed = feedIn(storage, () => now);
  const deliver = (entries: readonly FeedEntry[], gate: Gate = OPEN_GATE) =>
    storage.transactionSync(() => fed.feed.apply(entries, gate));
  return {
    ...fed,
    deliver,
    advance: (ms: number) => {
      now += ms;
    },
  };
}

describe("the mention throttle", () => {
  it(`notifies of ${mentionsPerActor} mentions an hour by one actor, and still shows the next`, async () => {
    await inFeed((storage) => {
      const { deliver, head, items } = throttled(storage);
      const applied = deliver(mentions(1, mentionsPerActor, "usr_a"));
      expect(applied).toMatchObject({ changed: mentionsPerActor, notified: mentionsPerActor });
      expect(applied.signals).toHaveLength(mentionsPerActor);
      expect(unreadThreads(storage)).toBe(mentionsPerActor);
      const next = mention(mentionsPerActor + 1, "usr_a");
      const muted = deliver([next]);
      expect(muted).toMatchObject({ changed: 1, notified: 0, signals: [] });
      expect(muted.throttled).toEqual([next]);
      expect(unreadThreads(storage)).toBe(mentionsPerActor);
      expect(head()).toBe(mentionsPerActor + 1);
      expect(items()).toHaveLength(mentionsPerActor + 1);
    });
  });

  it("counts each actor's mentions apart, a user's agents with it", async () => {
    await inFeed((storage) => {
      const { deliver } = throttled(storage);
      deliver(mentions(1, mentionsPerActor, "usr_a"));
      expect(deliver([mention(100, "usr_b")])).toMatchObject({ notified: 1, throttled: [] });
      const byAgent = entry({
        kind: "mention",
        thread: 101,
        version: 1,
        conversation: "conv-101",
        reasons: ["mentioned"],
        actor: "agt_a",
        actorRoot: "usr_a",
      });
      expect(deliver([byAgent])).toMatchObject({ notified: 0, signals: [] });
    });
  });

  it("counts only what notified: redeliveries, the recipient's own actions and held-back mentions are free", async () => {
    await inFeed((storage) => {
      const { deliver } = throttled(storage);
      for (let i = 0; i < 5; i++) deliver([mention(1, "usr_a")]);
      const own = {
        ...mention(2, "usr_a"),
        recipient: { ...mention(2, "usr_a").recipient, silent: true },
      };
      deliver([own]);
      // An ignored repository's mentions apply, but notify nothing: they are not counted.
      const ignored: Gate = { ignored: new Set(["rep_ignored"]), unsubscribed: new Set() };
      const quiet = deliver(mentions(20, mentionsPerActor + 5, "usr_a", "rep_ignored"), ignored);
      expect(quiet).toMatchObject({
        changed: mentionsPerActor + 5,
        notified: mentionsPerActor + 5,
      });
      expect(quiet.signals).toEqual([]);
      expect(unreadThreads(storage)).toBe(1);
      const rest = deliver(mentions(50, mentionsPerActor - 1, "usr_a"));
      expect(rest).toMatchObject({ notified: mentionsPerActor - 1, throttled: [] });
      expect(deliver([mention(99, "usr_a")]).throttled).toHaveLength(1);
    });
  });

  const companion = (m: FeedEntry): FeedEntry => ({
    ...m,
    recipient: { ...m.recipient, kind: "activity", reasons: ["mentioned"] },
  });

  it("throttles the activity a mention brings with it, counting the event once", async () => {
    await inFeed((storage) => {
      const { deliver } = throttled(storage);
      const first = mentions(1, mentionsPerActor, "usr_a");
      expect(deliver(first.flatMap((m) => [m, companion(m)]))).toMatchObject({
        notified: 2 * mentionsPerActor,
        throttled: [],
      });
      const over = mention(50, "usr_a");
      const muted = deliver([companion(over), over]);
      expect(muted).toMatchObject({ changed: 2, notified: 0, signals: [] });
      expect(muted.throttled).toHaveLength(2);
    });
  });

  it("leaves a mentioned participant's activity alone when its delivery holds no mention", async () => {
    await inFeed((storage) => {
      const { deliver } = throttled(storage);
      deliver(mentions(1, mentionsPerActor, "usr_a"));
      expect(deliver([companion(mention(51, "usr_a"))])).toMatchObject({
        notified: 1,
        throttled: [],
      });
    });
  });

  it("never throttles the activity of a writer's (P0) mention", async () => {
    await inFeed((storage) => {
      const { deliver } = throttled(storage);
      deliver(mentions(1, mentionsPerActor, "usr_a"));
      const urgent = mention(52, "usr_a", "P0");
      const activity = {
        ...companion(urgent),
        recipient: { ...companion(urgent).recipient, priority: "P1" as const },
      };
      expect(deliver([urgent, activity])).toMatchObject({ notified: 2, throttled: [] });
    });
  });

  it("never throttles a P0 mention, nor counts it", async () => {
    await inFeed((storage) => {
      const { deliver } = throttled(storage);
      const urgent = Array.from({ length: mentionsPerActor + 2 }, (_, i) =>
        mention(i + 1, "usr_a", "P0"),
      );
      expect(deliver(urgent)).toMatchObject({ notified: mentionsPerActor + 2, throttled: [] });
      expect(deliver(mentions(50, mentionsPerActor, "usr_a"))).toMatchObject({
        notified: mentionsPerActor,
        throttled: [],
      });
      expect(deliver([mention(99, "usr_a")])).toMatchObject({ notified: 0 });
      const after = deliver([mention(100, "usr_a", "P0")]);
      expect(after).toMatchObject({ notified: 1, throttled: [] });
      expect(after.signals).toMatchObject([{ urgent: true }]);
    });
  });

  it("notifies again once its window has passed", async () => {
    await inFeed((storage) => {
      const { deliver, advance } = throttled(storage);
      deliver(mentions(1, mentionsPerActor, "usr_a"));
      advance(windowMs - 1);
      expect(deliver([mention(50, "usr_a")])).toMatchObject({ notified: 0 });
      advance(1);
      expect(deliver(mentions(60, mentionsPerActor, "usr_a"))).toMatchObject({
        notified: mentionsPerActor,
        throttled: [],
      });
      expect(deliver([mention(99, "usr_a")])).toMatchObject({ notified: 0 });
    });
  });

  it("deletes ended windows a page at a time as it counts", async () => {
    await inFeed((storage) => {
      const { deliver, advance } = throttled(storage);
      const actors = NOTIFICATION_THROTTLES.prunePage + 3;
      for (let a = 0; a < actors; a++) deliver([mention(a + 1, `usr_${a}`)]);
      const windows = () =>
        storage.sql.exec<{ n: number }>("SELECT count(*) AS n FROM mention_throttles").one().n;
      expect(windows()).toBe(actors);
      advance(windowMs);
      deliver([mention(100, "usr_new")]);
      expect(windows()).toBe(actors - NOTIFICATION_THROTTLES.prunePage + 1);
    });
  });
});

describe("the push window", () => {
  const ordinary = (i: number): LiveSignal => ({
    repoId: `rep_${i}`,
    subject: "issue",
    conversation: `c${i}`,
    direct: false,
  });
  const urgent = (i: number): LiveSignal => ({ ...ordinary(i), urgent: true });
  const explicit = (i: number): LiveSignal => ({
    repoId: `rep_${i}`,
    subject: "issue",
    explicit: true,
  });

  it(`lets ${pushesPerRecipient} pushes an hour through, counting only marks that landed`, async () => {
    await inFeed((storage) => {
      const live = new Live(storage.sql);
      const now = Date.now();
      const many = Array.from({ length: pushesPerRecipient + 1 }, (_, i) => ordinary(i));
      expect(live.pushable(many, now)).toHaveLength(pushesPerRecipient);
      expect(live.pushable(many, now)).toHaveLength(pushesPerRecipient);
      for (const signal of many.slice(0, pushesPerRecipient - 1))
        live.mark([signal], undefined, now);
      expect(live.pushable(many, now)).toHaveLength(1);
      live.mark([ordinary(1)]);
      expect(live.pushable(many, now)).toHaveLength(1);
      live.mark([ordinary(1)], undefined, now);
      expect(live.pushable([ordinary(2)], now)).toEqual([]);
      expect(live.pushable([ordinary(2), urgent(3), explicit(4)], now)).toEqual([
        urgent(3),
        explicit(4),
      ]);
    });
  });

  it("never counts an urgent or explicit mark", async () => {
    await inFeed((storage) => {
      const live = new Live(storage.sql);
      const now = Date.now();
      for (let i = 0; i < pushesPerRecipient; i++)
        live.mark([urgent(i), explicit(i)], undefined, now);
      expect(live.pushable([ordinary(1)], now)).toEqual([ordinary(1)]);
    });
  });

  it("lets pushes through again once its window has passed, or the clock went back", async () => {
    await inFeed((storage) => {
      const live = new Live(storage.sql);
      const now = Date.now();
      for (let i = 0; i < pushesPerRecipient; i++) live.mark([ordinary(i)], undefined, now);
      expect(live.pushable([ordinary(1)], now + windowMs - 1)).toEqual([]);
      expect(live.pushable([ordinary(1)], now + windowMs)).toEqual([ordinary(1)]);
      expect(live.pushable([ordinary(1)], now - 1)).toEqual([ordinary(1)]);
      live.mark([ordinary(1)], undefined, now + windowMs);
      const counted = storage.sql
        .exec<{ push_window: number; push_sent: number }>(
          "SELECT push_window, push_sent FROM live_meta",
        )
        .one();
      expect(counted).toEqual({ push_window: now + windowMs, push_sent: 1 });
    });
  });
});

describe("a feed with throttled entries", () => {
  it("reads every change in order, a page at a time, as the inbox counts only what notified", async () => {
    const stub = env.USER.getByName(uniqueId("usr"));
    const total = mentionsPerActor + 3;
    await stub.applyFeed(mentions(1, total, "usr_a"));
    await stub.applyFeed([mention(total + 1, "usr_a", "P0")]);
    const seen: { number: number; seq: number }[] = [];
    let read = FROM_START;
    for (let pages = 0; pages < 10; pages++) {
      const page = await stub.listStreams(read, 4, {});
      if (page.expired) throw new Error("expired");
      seen.push(...page.items.map((i) => ({ number: i.number, seq: i.seq })));
      if (page.items.length === 0) break;
      read = await readOn(stub, page);
    }
    const all = Array.from({ length: total + 1 }, (_, i) => i + 1);
    expect(seen.map((s) => s.number)).toEqual(all);
    expect(seen.map((s) => s.seq)).toEqual(all);
    const unread = await stub.inboxPage(
      {
        unreadOnly: true,
        subjects: ["pull"],
        repoIds: null,
        since: null,
        before: null,
        after: null,
        limit: 100,
      },
      1_000,
    );
    expect(unread.threads).toHaveLength(mentionsPerActor + 1);
  });

  it("counts an actor's mentions for each recipient apart", async () => {
    const [first, second] = [uniqueId("usr"), uniqueId("usr")].map((id) => env.USER.getByName(id));
    if (!first || !second) throw new Error("two feeds");
    expect(await first.applyFeed(mentions(1, mentionsPerActor + 1, "usr_a"))).toMatchObject({
      notified: mentionsPerActor,
    });
    expect(await second.applyFeed(mentions(1, mentionsPerActor, "usr_a"))).toMatchObject({
      notified: mentionsPerActor,
    });
    expect(await first.applyFeed([mention(50, "usr_a")])).toMatchObject({ notified: 0 });
  });
});
