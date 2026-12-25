// A feed reader with no role reads a public repository's digest only while
// it stays public at the count it was let in at: made private between the
// feed's decision and the digest's read, the digest answers as for one the
// feed does not show, even where the repository's cached snapshot still
// gives the reader its old role (an invalidation lost).
import {
  createExecutionContext,
  runInDurableObject,
  waitOnExecutionContext,
} from "cloudflare:test";
import { env } from "cloudflare:workers";
import { uniqueId } from "@fyrden/testing";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/app.js";
import type { OrgDO } from "../src/do/OrgDO.js";
import type { RepoDO } from "../src/do/RepoDO.js";
import { DIGEST_POLICY } from "../src/do/repo/digests.js";
import { api, json, user, type Who } from "./helpers/api.js";
import { drain, PUSHED, pastSeal, startWindow, stubOf } from "./helpers/digests.js";
import { entry } from "./helpers/feed.js";
import { scopedToken } from "./helpers/principals.js";

const SECRET = "secret";

let admin: Who;
beforeAll(async () => {
  admin = await user(true);
});

afterEach(() => {
  vi.useRealTimers();
});

const ok = async (res: Promise<Response>) => {
  const answered = await res;
  expect(answered.status, await answered.clone().text()).toBeLessThan(300);
  return answered;
};

/** An organization `owner` administers, and a repository of it that `reader` reads and watches. */
async function orgRepo(owner: Who, reader: Who) {
  const login = uniqueId("org").slice(0, 39);
  const org = await json<{ id: string }>(
    api("POST", "/admin/organizations", admin.token, { login, admin: owner.handle }),
  );
  const made = await json<{ id: string; name: string }>(
    api("POST", `/orgs/${login}/repos`, owner.token, { name: uniqueId("r") }),
  );
  const path = `/repos/${login}/${made.body.name}`;
  await ok(
    api("PUT", `${path}/collaborators/${reader.handle}`, owner.token, { permission: "pull" }),
  );
  await runInDurableObject(stubOf(made.body.id), (instance: RepoDO, state) => {
    instance.watchAudiences = true;
    state.storage.transactionSync(() => {
      for (const id of PUSHED) instance.watching.set(id, id, "watching");
    });
  });
  await ok(api("PUT", `${path}/subscription`, reader.token, { subscribed: true }));
  return { orgId: org.body.id, repoId: made.body.id, path };
}

/** The reader's collaborator row dropped without the repository told (its invalidation lost). */
const quietlyDropped = (orgId: string, reader: Who) =>
  runInDurableObject(env.ORG.getByName(orgId), (_: OrgDO, state) => {
    state.storage.sql.exec("DELETE FROM collaborators WHERE principal_id = ?", reader.principalId);
    state.storage.sql.exec("UPDATE org_meta SET acl_version = acl_version + 1");
  });

/** A window holding issue `number`, which `actor` took part in, sealed: its window and generation. */
async function sealed(repoId: string, number: number, actor: string) {
  const window = startWindow();
  const epoch = await runInDurableObject(stubOf(repoId), (instance: RepoDO, state) => {
    state.storage.transactionSync(() => {
      state.storage.sql.exec(
        `INSERT INTO digest_credit (subject, epoch_gen, units, expires_at, wanted, pending,
           retry_at, refusals)
         VALUES ('issue', ?1, 10000, ?2, 0, NULL, 0, 0)
         ON CONFLICT (subject) DO UPDATE SET epoch_gen = ?1, units = 10000, expires_at = ?2,
           wanted = 0, pending = NULL`,
        instance.events.epochGen(),
        Date.now() + 3_600_000,
      );
      const subject = instance.threads.subjectOf(number);
      if (!subject) throw new Error(`no conversation ${number}`);
      instance.digests.record({
        subject: "issue",
        conversation: subject.conversation,
        number,
        at: window * DIGEST_POLICY.windowMs + 1_000,
        actorRoot: actor,
        floor: { revision: 1, principal: PUSHED.at(-1) ?? "" },
      });
      instance.git.jobs.ensure("digest_seal", "digest_seal");
    });
    return instance.events.epochGen();
  });
  pastSeal(window);
  await drain(repoId);
  return { window, epoch };
}

type Method = (...args: unknown[]) => unknown;

/** `env.REPO` whose stubs' methods `wrap` may replace (given the stub's own `method`). */
function rerouted(wrap: (key: string, method: Method) => Method | undefined) {
  return new Proxy(env.REPO, {
    get(repos, prop) {
      if (prop === "getByName")
        return (id: string) => {
          const stub = repos.getByName(id);
          return new Proxy(stub, {
            get(target, key) {
              if (key === "then") return undefined;
              const method: Method = (...args) =>
                (target as unknown as Record<string | symbol, Method>)[key]?.(...args);
              return (typeof key === "string" && wrap(key, method)) || method;
            },
          });
        };
      const value = Reflect.get(repos, prop);
      return typeof value === "function" ? value.bind(repos) : value;
    },
  });
}

/**
 * `env.REPO` whose first `feedView` (the feed's decision) answers only
 * after `flip` ran; `flipped` rethrows what `flip` threw (inside the
 * request it would only fail the repository's answer) and says it ran.
 */
function flippedAfterDecision(flip: () => Promise<void>) {
  let ran = false;
  let failed: { error: unknown } | undefined;
  const REPO = rerouted((key, method) =>
    key === "feedView" && !ran
      ? async (...args) => {
          const answer = await method(...args);
          ran = true;
          await flip().catch((error: unknown) => {
            failed = { error };
          });
          return answer;
        }
      : undefined,
  );
  return {
    REPO,
    flipped: () => {
      if (failed) throw failed.error;
      return ran;
    },
  };
}

async function call(url: string, token: string, overrides: Partial<Env> = {}) {
  const ctx = createExecutionContext();
  const res = await createApp().fetch(
    new Request(`https://fyrden.test/api${url}`, { headers: { Authorization: `Bearer ${token}` } }),
    { ...env, ...overrides } as Env,
    ctx,
  );
  const text = await res.text();
  await waitOnExecutionContext(ctx);
  return { status: res.status, text };
}

describe("a digest read only because its repository is public", () => {
  it("shows no title written after the repository was made private", async () => {
    const [owner, reader] = [await user(), await user()];
    const { orgId, repoId, path } = await orgRepo(owner, reader);
    const issue = await json<{ number: number }>(
      api("POST", `${path}/issues`, owner.token, { title: "shown" }),
    );
    const number = issue.body.number;
    await ok(api("PUT", `${path}/visibility`, owner.token, { visibility: "public" }));
    const { window, epoch } = await sealed(repoId, number, owner.principalId);
    await quietlyDropped(orgId, reader);
    // The repository's snapshot still gives the reader its role; its account does not.
    expect(await stubOf(repoId).roleOf(reader.principalId, "read")).toBe("read");
    const url = `/feed/digests/${repoId}/issue/${window}/${epoch}`;
    const token = await scopedToken(reader.principalId, []);
    const ownerToken = await scopedToken(owner.principalId, []);

    const shown = await call(url, token);
    expect([shown.status, shown.text.includes('"title":"shown"')]).toEqual([200, true]);

    const flip = flippedAfterDecision(async () => {
      await ok(api("PUT", `${path}/visibility`, ownerToken, { visibility: "private" }));
      await ok(api("PATCH", `${path}/issues/${number}`, ownerToken, { title: SECRET }));
    });
    const held = await call(url, token, { REPO: flip.REPO });
    expect(flip.flipped()).toBe(true);
    expect([held.status, held.text.includes(SECRET)]).toEqual([404, false]);
    expect(JSON.parse(held.text)).toMatchObject({ code: "feed_digest_not_found" });
  });
});

describe("a feed or inbox read only because its repository is public", () => {
  let owner: Who;
  let reader: Who;
  let repoId: string;
  let path: string;
  let conversation: string;
  const visibility = (to: "public" | "private") =>
    ok(api("PUT", `${path}/visibility`, owner.token, { visibility: to }));

  beforeEach(async () => {
    [owner, reader] = [await user(), await user()];
    // An organization's: the reader's denial is by its ACL, which it never had a role in.
    const login = uniqueId("org").slice(0, 39);
    await ok(api("POST", "/admin/organizations", admin.token, { login, admin: owner.handle }));
    const made = await json<{ id: string; name: string }>(
      api("POST", `/orgs/${login}/repos`, owner.token, { name: uniqueId("r") }),
    );
    repoId = made.body.id;
    path = `/repos/${login}/${made.body.name}`;
    await ok(api("POST", `${path}/issues`, owner.token, { title: "shown" }));
    conversation = await runInDurableObject(stubOf(repoId), (_: RepoDO, state) =>
      String(
        state.storage.sql
          .exec<{ c: string }>("SELECT conversation_id AS c FROM issues WHERE number = 1")
          .one().c,
      ),
    );
    await visibility("public");
    // Pull request threads, never checked for deletion, one with no member to read; told before
    // the ACL snapshot the repository decides with was pulled, as a feed's are once it is pulled
    // again.
    const pulledAt = await runInDurableObject(stubOf(repoId), (_: RepoDO, state) =>
      state.storage.sql
        .exec<{ at: number | null }>("SELECT max(pulled_at) AS at FROM acl_snapshot")
        .one(),
    );
    expect(pulledAt.at).not.toBeNull();
    const occurredAt = (pulledAt.at ?? 0) - 1;
    await env.USER.getByName(reader.principalId).applyFeed([
      entry({
        repoId,
        thread: 7,
        version: 1,
        member: null,
        principal: reader.principalId,
        occurredAt,
      }),
      entry({ repoId, thread: 8, version: 2, principal: reader.principalId, occurredAt }),
      entry({
        repoId,
        thread: 1,
        subject: "issue",
        version: 3,
        conversation,
        principal: reader.principalId,
        occurredAt,
      }),
    ]);
  });

  const answers = async (overrides: Partial<Env> = {}) => {
    const feed = await call("/feed", reader.token, overrides);
    const sync = await call("/feed/sync", reader.token, overrides);
    const inbox = await call("/notifications", reader.token, overrides);
    return {
      feed: [feed.status, (JSON.parse(feed.text) as { items: unknown[] }).items.length],
      sync: [sync.status, (JSON.parse(sync.text) as { items: unknown[] }).items.length],
      inbox: [
        inbox.status,
        (JSON.parse(inbox.text) as { notifications: unknown[] }).notifications.length,
      ],
    };
  };
  const NOTHING = { feed: [200, 0], sync: [200, 0], inbox: [200, 0] };

  it("shows it while the repository stays public", async () => {
    expect(await answers()).toEqual({ feed: [200, 3], sync: [200, 3], inbox: [200, 1] });
  });

  it("keeps it while the repository is private, and shows it again once public", async () => {
    await visibility("private");
    expect(await answers()).toEqual(NOTHING);
    await visibility("public");
    expect(await answers()).toEqual({ feed: [200, 3], sync: [200, 3], inbox: [200, 1] });
  });

  it.each([
    { made: "private", flip: (v: typeof visibility) => v("private").then(() => {}) },
    {
      made: "private and public again",
      flip: async (v: typeof visibility) => {
        await v("private");
        await v("public");
      },
    },
  ])("shows nothing of it once made $made after the feed decided it", async ({ flip }) => {
    for (const read of ["/feed", "/feed/sync", "/notifications"]) {
      const flipping = flippedAfterDecision(() => flip(visibility));
      const held = await call(read, reader.token, { REPO: flipping.REPO });
      expect(flipping.flipped()).toBe(true);
      const body = JSON.parse(held.text) as { items?: unknown[]; notifications?: unknown[] };
      expect([read, held.status, (body.items ?? body.notifications)?.length]).toEqual([
        read,
        200,
        0,
      ]);
      await visibility("public");
    }
  });

  it("shows nothing of it when the repository cannot say it stayed public", async () => {
    let rejected = 0;
    const REPO = rerouted((key) =>
      key === "visibilityState"
        ? async () => {
            rejected++;
            throw new Error("the repository object is unavailable");
          }
        : undefined,
    );
    expect(await answers({ REPO })).toEqual(NOTHING);
    expect(rejected).toBeGreaterThanOrEqual(3);
  });
});
