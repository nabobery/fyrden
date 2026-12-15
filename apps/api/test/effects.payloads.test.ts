// A deploy can leave effects pending whose payloads an earlier build wrote in
// another shape. Each claimed payload is checked against its sink's schema
// before anything reads it: one that does not match fails at once, kept for a
// repair, and the effects claimed with it are still delivered.
import { env } from "cloudflare:workers";
import { createLogger } from "@fyrden/adapters-cloudflare/obs";
import type { DomainEvent, FeedBlock, FeedEntry, FeedRecipient } from "@fyrden/domain";
import { uniqueId } from "@fyrden/testing";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { DIGEST_EVENT } from "../src/do/repo/digests.js";
import { PURGE_REPOS } from "../src/do/user/feed.js";
import { deliverEffects, invocationBudget } from "../src/effects/dispatcher.js";
import {
  EFFECT_POLICY,
  type Effect,
  type EffectPolicy,
  type EffectSink,
  MESSAGE_CALLS,
} from "../src/effects/journal.js";
import { EFFECT_SINKS } from "../src/effects/sinks.js";
import { feedSink } from "../src/feed/sink.js";
import { referenceSink } from "../src/references/sink.js";
import { webhookSink } from "../src/webhooks/sink.js";
import { recordingPublish } from "./helpers/effects.js";
import { admitted } from "./helpers/read-model.js";
import { logs } from "./setup/log-capture.js";

const T0 = 1_760_000_000_000;

async function journal(sink: string, payloads: readonly unknown[]): Promise<string[]> {
  const ids = payloads.map(() => uniqueId("effect"));
  await admitted().batch(
    payloads.map((payload, i) =>
      admitted()
        .prepare(
          `INSERT INTO effects (effect_id, sink, target, payload, next_attempt_at, created_at,
             recover_at) VALUES (?, ?, 'feed', ?, 0, 0, 0)`,
        )
        .bind(ids[i], sink, JSON.stringify(payload)),
    ),
  );
  return ids;
}

const rowOf = (id: string | undefined) =>
  admitted()
    .prepare(
      "SELECT state, attempts, lease_token, last_error, payload FROM effects WHERE effect_id = ?",
    )
    .bind(id)
    .first<Record<string, unknown>>();

const recipient = (
  principal: string,
  priority: FeedRecipient["priority"] = "P1",
): FeedRecipient => ({
  principal,
  kind: "activity",
  reasons: ["commenter"],
  priority,
  state: "open",
  silent: false,
});
const about = { repoId: "rep_1", eventKey: "rep_1:1:1", occurredAt: T0, actor: null, epochGen: 1 };
const block: FeedBlock = {
  threadKey: "issue/1",
  subject: { kind: "issue", number: 1, title: "T", version: 1 },
  action: "comment",
  actorRoot: null,
  actorTrust: "write",
  member: null,
  excerpt: null,
  audience: [recipient("usr_a")],
};
const entry = { ...about, feed: block };

function recordingFeeds() {
  const applied: FeedEntry[] = [];
  const USER = {
    getByName: () => ({
      applyFeed: async (entries: FeedEntry[]) => {
        applied.push(...entries);
        return { changed: 1, notified: 0 };
      },
    }),
  };
  return { on: { ...env, USER } as unknown as Env, applied };
}

describe("an effect whose payload does not match its sink's schema", () => {
  it("fails once, naming the mismatch, and the effect claimed with it is delivered", async () => {
    const old = { ...about, recipients: ["usr_secret"] };
    const [bad, good] = await journal("feed", [old, entry]);
    const { on, applied } = recordingFeeds();
    const { publish, sent } = recordingPublish();
    const points: string[] = [];
    const delivered = await deliverEffects(
      {
        db: admitted(),
        env: on,
        sinks: [feedSink],
        now: () => T0,
        publish,
        log: createLogger({ op: "effects.consume" }),
        metrics: { count: (name, dims) => points.push(`${name} ${Object.values(dims)}`) },
      },
      "feed",
      [bad as string, good as string],
      invocationBudget(T0),
    );

    expect(delivered).toBe(1);
    expect(applied).toHaveLength(1);
    expect(await rowOf(good)).toMatchObject({ state: "done", attempts: 1 });
    expect(await rowOf(bad)).toEqual({
      state: "failed",
      attempts: 1,
      lease_token: null,
      last_error: "payload does not match feed: feed",
      payload: JSON.stringify(old),
    });
    expect(sent).toEqual([]);
    expect(points).toContain("effects.failed feed");
    expect(logs.entries()).toContainEqual(
      expect.objectContaining({
        msg: "an effect was ended",
        effectIds: [bad],
        reason: "payload does not match feed: feed",
      }),
    );
    expect(JSON.stringify(logs.entries())).not.toContain("usr_secret");
  });

  it("is checked for being an object, and not read otherwise", async () => {
    const ids = await journal("feed", [null, [], "text"]);
    const { publish, sent } = recordingPublish();
    const deps = { db: admitted(), env, sinks: [feedSink], now: () => T0, publish };
    expect(await deliverEffects(deps, "feed", ids, invocationBudget(T0))).toBe(0);
    for (const id of ids)
      expect(await rowOf(id)).toMatchObject({
        state: "failed",
        last_error: "payload does not match feed",
      });
    expect(sent).toEqual([]);
  });

  const sink: EffectSink<{ calls: number; note?: string | undefined }> = {
    name: "test_hook",
    payloadSchema: z.object({ calls: z.number(), note: z.string().optional() }),
    plan: () => [],
    deliver: async () => {},
    calls: ({ payload }) => payload.calls,
  };
  const policy: EffectPolicy = {
    ...EFFECT_POLICY,
    invocation: { ...EFFECT_POLICY.invocation, calls: MESSAGE_CALLS + 3 * 8 },
  };
  const priced = { db: admitted(), env, sinks: [sink as EffectSink], now: () => T0, policy };

  it("spends the invocation's effects and bytes, and a call a reason", async () => {
    const payloads = [{}, { calls: "x" }, { calls: 1, note: 2 }];
    const bad = await journal("test_hook", payloads);
    const { publish, sent } = recordingPublish();
    const budget = invocationBudget(T0, policy);
    expect(await deliverEffects({ ...priced, publish }, "test_hook", bad, budget)).toBe(0);
    expect(sent).toEqual([]);
    expect((await rowOf(bad[2]))?.last_error).toBe("payload does not match test_hook: note");
    const { invocation } = policy;
    expect(budget).toMatchObject({
      calls: invocation.calls - MESSAGE_CALLS - 2,
      effects: invocation.effects - 3,
      bytes: invocation.bytes - payloads.reduce((n, p) => n + JSON.stringify(p).length, 0),
      started: true,
    });
  });

  it("leaves the valid one behind it the invocation's first delivery, whatever its cost", async () => {
    const { publish, sent } = recordingPublish();
    const [old = "", dear = "", next = ""] = await journal("test_hook", [
      {},
      { calls: 1_000 },
      { calls: 1 },
    ]);
    expect(
      await deliverEffects(
        { ...priced, publish },
        "test_hook",
        [old, dear, next],
        invocationBudget(T0, policy),
      ),
    ).toBe(1);
    expect(await rowOf(old)).toMatchObject({ state: "failed" });
    expect(await rowOf(dear)).toMatchObject({ state: "done" });
    expect(await rowOf(next)).toMatchObject({ state: "pending", attempts: 0, lease_token: null });
    expect(sent).toEqual([{ sink: "test_hook", ids: [next] }]);
  });
});

describe("a payload with keys its schema does not name", () => {
  it("is delivered, and handed on whole", async () => {
    const newer = {
      ...entry,
      later: 1,
      feed: { ...block, later: 2, audience: [{ ...recipient("usr_a"), later: 3 }] },
    };
    const ids = await journal("feed", [newer]);
    const { on, applied } = recordingFeeds();
    const { publish } = recordingPublish();
    const deps = { db: admitted(), env: on, sinks: [feedSink], now: () => T0, publish };
    expect(await deliverEffects(deps, "feed", ids, invocationBudget(T0))).toBe(1);
    expect(applied).toMatchObject([{ later: 1, feed: { later: 2 }, recipient: { later: 3 } }]);
  });

  it("reaches a sink that delivers one at a time as it was stored", async () => {
    const received: Effect[] = [];
    const sink: EffectSink = {
      name: "test_hook",
      payloadSchema: z.object({ named: z.number() }),
      plan: () => [],
      deliver: async (effect) => {
        received.push(effect);
      },
    };
    const ids = await journal("test_hook", [{ named: 1, unnamed: 2 }]);
    const { publish } = recordingPublish();
    const deps = { db: admitted(), env, sinks: [sink], now: () => T0, publish };
    expect(await deliverEffects(deps, "test_hook", ids, invocationBudget(T0))).toBe(1);
    expect(received.map((effect) => effect.payload)).toEqual([{ named: 1, unnamed: 2 }]);
  });
});

const base: DomainEvent = {
  id: { sourceId: "rep_1", epochGen: 1, sourceSeq: 1 },
  type: "issue_comment.created",
  at: T0,
  actor: "usr_a",
  actChain: ["usr_b"],
  ownerGen: 0,
  entity: null,
  data: null,
  stored: false,
};
const page = { n: 1, count: 37, bytes: 5_000 };
const routed = {
  ...base,
  webhooks: {
    hooks: [{ id: 1, v: 1 }],
    repo: { name: "r", ownerId: "usr_a", private: true },
  },
} satisfies DomainEvent;
const hash = "a".repeat(40);

const PLANNED: Record<string, [DomainEvent, string[]]> = {
  "an event's entries, pages, watchers and settlements": [
    {
      ...base,
      feed: {
        ...block,
        subject: { ...block.subject, conversation: "c_1" },
        audience: [
          { ...recipient("usr_a"), email: { category: "direct", reason: "mention" } },
          recipient("usr_b", "P0"),
        ],
        watchers: [recipient("usr_c", "P2")],
        pages: [page],
        deadline: T0 + 1,
      },
      data: { resolutions: [block] },
    },
    ["feed:feed", "feed:page:1", "feed:watch", "feed:res:1"],
  ],
  "an event by no one": [{ ...base, actor: null, feed: block }, ["feed:feed"]],
  "a digest": [
    {
      ...base,
      type: DIGEST_EVENT,
      actor: null,
      data: {
        digest: {
          key: "rep_1:digest:1",
          window: 1,
          epochGen: 1,
          ownerGen: 0,
          subjects: ["issue", "pull"],
          pages: [page],
          deadline: T0 + 1,
        },
      },
    },
    ["feed:digest:1"],
  ],
  "a revocation": [
    {
      ...base,
      type: "access.revoked",
      data: {
        principals: ["usr_a"],
        repos: Array.from({ length: PURGE_REPOS + 1 }, (_, i) => `rep_${i}`),
        acl_version: 0,
      },
    },
    ["feed:purge:0:r0", "feed:purge:0:r1"],
  ],
  "a revocation of no repository": [
    {
      ...base,
      type: "access.revoked",
      data: { principals: ["usr_a"], repos: [], acl_version: 0 },
    },
    ["feed:purge:0:r0"],
  ],
  "a webhook's push": [
    {
      ...routed,
      type: "refs.updated",
      data: { via: "push", refs: [{ ref: "refs/heads/main", old: null, new: hash }] },
    },
    ["webhooks:hooks"],
  ],
  "a webhook's ping": [
    { ...routed, type: "webhook.ping", actor: null, data: { hook_id: 1 } },
    ["webhooks:hooks"],
  ],
  "a webhook's capture": [
    {
      ...routed,
      type: "webhook.ping",
      data: {
        webhook: {
          v: 1,
          tree: { sender: { $user: "usr_a" }, body: { $blob: hash, bytes: 2_000 } },
          blobBytes: 2_000,
        },
      },
    },
    ["webhooks:hooks"],
  ],
  "a webhook's event whose data is gone": [
    { ...routed, type: "refs.updated", stored: true },
    ["webhooks:hooks"],
  ],
  "a reference": [
    {
      ...base,
      type: "reference.sync",
      data: {
        source_number: 1,
        source_comment: 0,
        source_kind: "issue",
        repos: [{ repo_id: "rep_2", numbers: [1, 2] }],
      },
    },
    ["references:rep_2"],
  ],
  "a deleted issue's references": [
    {
      ...base,
      type: "reference.sync",
      data: {
        source_number: 1,
        source_comment: 0,
        source_kind: "pull",
        forget: true,
        repos: [{ repo_id: "rep_2", numbers: [] }],
      },
    },
    ["references:rep_2"],
  ],
  "a close": [
    {
      ...base,
      type: "reference.close",
      data: { source_number: 1, token_id: "tok_1", targets: [{ repo_id: "rep_2", number: 3 }] },
    },
    ["references:rep_2#3"],
  ],
};

describe("a sink's payload schema", () => {
  it.each(Object.entries(PLANNED))("takes what its planner writes: %s", (_, [event, targets]) => {
    const planned = EFFECT_SINKS.flatMap((sink) =>
      sink.plan(event).map((effect) => ({ sink, ...effect })),
    );
    expect(planned.map(({ sink, target }) => `${sink.name}:${target}`)).toEqual(targets);
    for (const { sink, payload } of planned) {
      const stored = JSON.parse(JSON.stringify(payload));
      expect(sink.payloadSchema.safeParse(stored).error).toBeUndefined();
      expect(sink.payloadSchema.safeParse({}).success).toBe(false);
    }
  });

  it("takes a purge of more repositories than one now names, as an earlier planner wrote", () => {
    const purge = {
      accountId: "org_1",
      principals: ["usr_a"],
      repos: Array.from({ length: PURGE_REPOS * 3 }, (_, i) => `rep_${i}`),
      until: T0,
      epochGen: 1,
      aclVersion: 7,
    };
    expect(feedSink.payloadSchema.safeParse({ purge }).error).toBeUndefined();
  });

  const digest = {
    key: "k",
    window: 1,
    epochGen: 1,
    ownerGen: 1,
    subjects: ["issue"],
    deadline: 1,
  };
  const hooks = {
    repoId: "rep_1",
    eventKey: "rep_1:1:1",
    event: "push",
    action: null,
    private: true,
    hooks: [{ id: 1 }],
  };
  it.each<[EffectSink, string, unknown]>([
    [feedSink, "feed.audience.0.principal", { ...about, feed: { ...block, audience: [{}] } }],
    [
      feedSink,
      "page.count",
      { ...about, ownerGen: 1, deadline: 1, feed: block, page: { n: 1, bytes: 1 } },
    ],
    [feedSink, "digest.key", { ...about, page, digest: { ...digest, key: 1 } }],
    [feedSink, "purge.repos", { purge: { accountId: "org_1", principals: [], until: 1 } }],
    [webhookSink, "hooks", { ...hooks, hooks: undefined, body: {} }],
    [webhookSink, "body", hooks],
    [
      webhookSink,
      "capture.tree",
      { ...hooks, occurredAt: 1, epochGen: 1, ownerGen: 1, capture: { v: 1 } },
    ],
    [referenceSink, "kind", { repoId: "rep_1" }],
    [
      referenceSink,
      "numbers",
      {
        kind: "sync",
        repoId: "rep_2",
        sourceRepo: "rep_1",
        sourceNumber: 1,
        sourceComment: 0,
        sourceKind: "issue",
        epochGen: 1,
        sourceSeq: 1,
      },
    ],
  ])("names where a payload differs: $1", async (sink, path, payload) => {
    const [id = ""] = await journal(sink.name, [payload]);
    const { publish } = recordingPublish();
    const deps = { db: admitted(), env, sinks: [sink], now: () => T0, publish };
    expect(await deliverEffects(deps, sink.name, [id], invocationBudget(T0))).toBe(0);
    expect(await rowOf(id)).toMatchObject({
      state: "failed",
      attempts: 1,
      last_error: `payload does not match ${sink.name}: ${path}`,
    });
  });
});
