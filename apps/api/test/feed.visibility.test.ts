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
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/app.js";
import type { OrgDO } from "../src/do/OrgDO.js";
import type { RepoDO } from "../src/do/RepoDO.js";
import { DIGEST_POLICY } from "../src/do/repo/digests.js";
import { api, json, user, type Who } from "./helpers/api.js";
import { drain, PUSHED, pastSeal, startWindow, stubOf } from "./helpers/digests.js";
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

/**
 * `env.REPO` whose first `feedView` (the feed's decision) answers only
 * after `flip` ran.
 */
function flippedAfterDecision(flip: () => Promise<void>) {
  let flipped = false;
  return new Proxy(env.REPO, {
    get(repos, prop) {
      if (prop === "getByName")
        return (id: string) => {
          const stub = repos.getByName(id);
          return new Proxy(stub, {
            get(target, key) {
              if (key === "then") return undefined;
              const method = (...args: unknown[]) =>
                (target as unknown as Record<string | symbol, (...a: unknown[]) => unknown>)[key]?.(
                  ...args,
                );
              if (key === "feedView" && !flipped)
                return async (...args: unknown[]) => {
                  const answer = await method(...args);
                  flipped = true;
                  await flip();
                  return answer;
                };
              return method;
            },
          });
        };
      const value = Reflect.get(repos, prop);
      return typeof value === "function" ? value.bind(repos) : value;
    },
  });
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

    const held = await call(url, token, {
      REPO: flippedAfterDecision(async () => {
        await ok(api("PUT", `${path}/visibility`, ownerToken, { visibility: "private" }));
        await ok(api("PATCH", `${path}/issues/${number}`, ownerToken, { title: SECRET }));
      }),
    });
    expect([held.status, held.text.includes(SECRET)]).toEqual([404, false]);
    expect(JSON.parse(held.text)).toMatchObject({ code: "feed_digest_not_found" });
  });
});
