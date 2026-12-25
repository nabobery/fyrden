// A repository's visibility, set through `repos.visibility.set`: the
// repository object is its commit point, then the directory takes it. A
// public repository is read by any signed-in user through the public-read
// operations, git fetch, MCP and feeds (within their token's limits); made
// private, those refuse them at once, while the directory, and this
// isolate's 30-second directory cache, still say public.
import { evictDurableObject } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import type { DomainEvent } from "@fyrden/domain";
import { uniqueId } from "@fyrden/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RepoDO } from "../src/do/RepoDO.js";
import { deliverEffects, invocationBudget } from "../src/effects/dispatcher.js";
import { feedSink } from "../src/feed/sink.js";
import { applyEnvelope } from "../src/queues/events-consumer.js";
import { resolveRepo, syncDirectoryVisibility, visibilityHooks } from "../src/repos/directory.js";
import { api, json, user, type Who } from "./helpers/api.js";
import { recordingPublish } from "./helpers/effects.js";
import { basic, ORIGIN } from "./helpers/git-http.js";
import { callTool } from "./helpers/mcp.js";
import { principalWithToken } from "./helpers/principals.js";
import { admitted } from "./helpers/read-model.js";
import { inRepo } from "./helpers/repo-git.js";

let owner: Who;
let stranger: Who;
let repo: { id: string; name: string };
let path: string;

const stub = () => env.REPO.getByName(repo.id);
const setVisibility = (visibility: string, who: Who = owner, at = path) =>
  json<{ visibility?: string; code?: string }>(
    api("PUT", `${at}/visibility`, who.token, { visibility }),
  );
const directoryRow = () =>
  env.DIRECTORY.prepare("SELECT visibility, visibility_gen FROM repos WHERE id = ?")
    .bind(repo.id)
    .first<{ visibility: string; visibility_gen: number }>();

function lsRefs(who: Who) {
  return exports.default.fetch(`${ORIGIN}/${owner.handle}/${repo.name}.git/git-upload-pack`, {
    method: "POST",
    headers: {
      Authorization: basic(who.token),
      "Content-Type": "application/x-git-upload-pack-request",
      "Git-Protocol": "version=2",
    },
    body: "0014command=ls-refs\n0017object-format=sha1\n0001000csymrefs\n000bunborn\n0000",
  });
}

async function readResource(who: Who, uri: string): Promise<string> {
  const res = await exports.default.fetch(`${ORIGIN}/mcp`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${who.token}`,
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      "MCP-Protocol-Version": "2026-07-28",
      "Mcp-Method": "resources/read",
      "Mcp-Name": uri,
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "resources/read",
      params: {
        uri,
        _meta: {
          "io.modelcontextprotocol/protocolVersion": "2026-07-28",
          "io.modelcontextprotocol/clientInfo": { name: "fyrden-test", version: "0.0.0" },
          "io.modelcontextprotocol/clientCapabilities": {},
        },
      },
    }),
  });
  return res.text();
}

async function surfaces(who: Who) {
  const uri = `fyrden://repos/${owner.handle}/${repo.name}/files/a.txt`;
  const tool = await callTool(who.token, "get_repo", { owner: owner.handle, repo: repo.name });
  const resource = await readResource(who, uri);
  const feed = await json<{ items: unknown[] }>(api("GET", "/feed", who.token));
  return {
    repo: (await api("GET", path, who.token)).status,
    contents: (await api("GET", `${path}/contents/a.txt`, who.token)).status,
    branch: (await api("GET", `${path}/branches/main`, who.token)).status,
    collaborators: (await api("GET", `${path}/collaborators`, who.token)).status,
    git: (await lsRefs(who)).status,
    tool: tool.isError ? tool.text : tool.structured?.full_name,
    resource: resource.includes('"text":"a\\n"')
      ? "a.txt"
      : resource.includes("Resource not found")
        ? "not found"
        : resource,
    feed: feed.body.items.length,
  };
}

const READABLE = {
  repo: 200,
  contents: 200,
  branch: 200,
  collaborators: 404,
  git: 200,
  get tool() {
    return `${owner.handle}/${repo.name}`;
  },
  resource: "a.txt",
  feed: 1,
};
const REFUSED = {
  repo: 404,
  contents: 404,
  branch: 404,
  collaborators: 404,
  git: 404,
  get tool() {
    return expect.stringContaining("was found");
  },
  resource: "not found",
  feed: 0,
};

const participate = (who: Who) =>
  inRepo(stub(), (r: RepoDO) => {
    const sql = r.git.context.storage.sql;
    const { next_seq } = sql
      .exec<{ next_seq: number }>("SELECT next_seq FROM feed_participation WHERE number = 1")
      .one();
    sql.exec(
      `INSERT INTO feed_participants (number, principal, root, reason, joined_seq)
       VALUES (1, ?1, ?1, 'commenter', ?2)`,
      who.principalId,
      next_seq,
    );
    sql.exec(
      "UPDATE feed_participation SET participants = participants + 1, next_seq = ?1 WHERE number = 1",
      next_seq + 1,
    );
  });

const outbox = () =>
  inRepo(stub(), (r: RepoDO) =>
    r.git.context.storage.sql
      .exec<{ event: string }>("SELECT event FROM outbox ORDER BY source_seq")
      .toArray()
      .map((row) => JSON.parse(row.event) as DomainEvent),
  );

async function commentToFeeds() {
  const seen = (await outbox()).length;
  expect(
    (await api("POST", `${path}/issues/1/comments`, owner.token, { body: "Hello" })).status,
  ).toBe(201);
  const events = (await outbox()).slice(seen).filter((e) => e.feed);
  const { publish, sent } = recordingPublish();
  const now = Date.now();
  await applyEnvelope(
    env,
    { sourceId: repo.id, events },
    { sinks: [feedSink], publish, inline: { batched: 0 }, now: () => now },
  );
  for (let next = sent.shift(); next; next = sent.shift())
    await deliverEffects(
      { db: admitted(), env, sinks: [feedSink], now: () => now, publish },
      next.sink,
      next.ids,
      invocationBudget(now),
    );
}

beforeEach(async () => {
  owner = await user();
  stranger = await user();
  repo = (
    await json<{ id: string; name: string }>(
      api("POST", "/user/repos", owner.token, { name: uniqueId("r") }),
    )
  ).body;
  path = `/repos/${owner.handle}/${repo.name}`;
  expect(
    (
      await api("POST", `${path}/file-commits`, owner.token, {
        branch: "main",
        message: "add",
        changes: [{ path: "a.txt", content: "a\n" }],
      })
    ).status,
  ).toBe(201);
  expect((await api("POST", `${path}/issues`, owner.token, { title: "One" })).status).toBe(201);
});

afterEach(() => {
  delete visibilityHooks.afterObjectCommit;
  delete visibilityHooks.beforeObjectCommit;
  delete visibilityHooks.duringObjectCommit;
  delete visibilityHooks.beforeRollback;
  delete visibilityHooks.queued;
  vi.unstubAllGlobals();
});

const objectState = () => stub().visibilityState();

/** As a point-in-time restore of the object to when it was first public would leave it. */
async function restoreFromPublic(): Promise<void> {
  await inRepo(stub(), (r: RepoDO) =>
    r.git.context.storage.sql.exec(
      "UPDATE repo_meta SET visibility = 'public', visibility_gen = 2 WHERE id = 1",
    ),
  );
  await env.DIRECTORY.prepare(
    "UPDATE source_epochs SET epoch_gen = epoch_gen + 1 WHERE source_id = ?",
  )
    .bind(repo.id)
    .run();
  await evictDurableObject(stub());
}

describe("repos.visibility.set", () => {
  it("lets any signed-in user read a public repository, and no one without a role once private", async () => {
    expect(await surfaces(stranger)).toEqual(REFUSED);
    const made = await setVisibility("public");
    expect(made).toMatchObject({ status: 200, body: { visibility: "public" } });
    expect(await directoryRow()).toEqual({ visibility: "public", visibility_gen: 2 });
    await participate(stranger);
    await commentToFeeds();
    expect(await surfaces(stranger)).toEqual(READABLE);
    expect(
      (await api("POST", `${path}/issues`, stranger.token, { title: "Not mine to open" })).status,
    ).toBe(404);

    expect(await setVisibility("private")).toMatchObject({
      status: 200,
      body: { visibility: "private" },
    });
    expect(await directoryRow()).toEqual({ visibility: "private", visibility_gen: 3 });
    expect(await surfaces(stranger)).toEqual(REFUSED);
    expect(await surfaces(owner)).toEqual({ ...READABLE, collaborators: 200, feed: 0 });
  });

  it("keeps a role-less watcher's delivered feed items while private, shows them once public again, and none once deleted", async () => {
    expect((await setVisibility("public")).status).toBe(200);
    await participate(stranger);
    await commentToFeeds();
    expect(await surfaces(stranger)).toEqual(READABLE);

    expect((await setVisibility("private")).status).toBe(200);
    expect(await surfaces(stranger)).toEqual(REFUSED);
    expect((await setVisibility("public")).status).toBe(200);
    expect(await surfaces(stranger)).toEqual(READABLE);

    expect((await api("DELETE", path, owner.token)).status).toBe(200);
    const feed = await json<{ items: unknown[] }>(api("GET", "/feed", stranger.token));
    expect(feed.body.items).toEqual([]);
  });

  it("refuses a watch by a user with no role, and keeps a former collaborator's watched items while private, gone once deleted", async () => {
    expect((await setVisibility("public")).status).toBe(200);
    await inRepo(stub(), (r: RepoDO) => {
      r.watchAudiences = true;
    });
    const subscribe = () =>
      api("PUT", `${path}/subscription`, stranger.token, { subscribed: true });
    expect((await subscribe()).status).toBe(404);

    const collaborator = `${path}/collaborators/${stranger.handle}`;
    expect(
      (await api("PUT", collaborator, owner.token, { permission: "pull" })).status,
    ).toBeLessThan(300);
    expect((await subscribe()).status).toBe(200);
    await commentToFeeds();
    expect((await api("DELETE", collaborator, owner.token)).status).toBeLessThan(300);
    const read = async () =>
      (await json<{ items: unknown[] }>(api("GET", "/feed", stranger.token))).body.items.length;
    expect(await read()).toBe(1);

    expect((await setVisibility("private")).status).toBe(200);
    expect(await read()).toBe(0);
    expect((await setVisibility("public")).status).toBe(200);
    expect(await read()).toBe(1);

    expect((await api("DELETE", path, owner.token)).status).toBe(200);
    expect(await read()).toBe(0);
  });

  it("refuses a warm public repository at once when only its object has been made private", async () => {
    expect((await setVisibility("public")).status).toBe(200);
    await participate(stranger);
    await commentToFeeds();
    expect(await surfaces(stranger)).toEqual(READABLE);
    // The directory's write fails after the object committed: the directory, and this isolate's
    // cached entry, still say public.
    visibilityHooks.afterObjectCommit = async () => {
      throw new Error("the directory is unavailable");
    };
    const pending = await setVisibility("private");
    expect(pending).toMatchObject({ status: 503, body: { code: "visibility_sync_pending" } });
    expect(await directoryRow()).toEqual({ visibility: "public", visibility_gen: 2 });
    expect((await resolveRepo(env, owner.handle, repo.name))?.visibility).toBe("public");
    expect(await surfaces(stranger)).toEqual(REFUSED);

    // The request again repairs the directory, and runners search again.
    delete visibilityHooks.afterObjectCommit;
    const before = await tasksVersion(owner.principalId);
    expect(await setVisibility("private")).toMatchObject({
      status: 200,
      body: { visibility: "private" },
    });
    expect(await directoryRow()).toEqual({ visibility: "private", visibility_gen: 3 });
    expect(await tasksVersion(owner.principalId)).toBeGreaterThan(before);
    expect(await surfaces(stranger)).toEqual(REFUSED);
  });

  it("holds the directory back first when making a repository public, and puts it back when the object does not commit", async () => {
    visibilityHooks.beforeObjectCommit = async () => {
      expect(await directoryRow()).toEqual({ visibility: "public", visibility_gen: 1 });
      throw new Error("the repository object stopped");
    };
    expect((await setVisibility("public")).status).toBe(500);
    expect(await directoryRow()).toEqual({ visibility: "private", visibility_gen: 1 });
    expect(await surfaces(stranger)).toEqual(REFUSED);
  });

  it("runs overlapping changes one at a time, leaving the directory as the object has it", async () => {
    let release = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let entered = () => {};
    const holding = new Promise<void>((resolve) => {
      entered = resolve;
    });
    visibilityHooks.beforeObjectCommit = async () => {
      delete visibilityHooks.beforeObjectCommit;
      entered();
      await held;
    };
    let queued = 0;
    let secondQueued = () => {};
    const secondWaits = new Promise<void>((resolve) => {
      secondQueued = resolve;
    });
    visibilityHooks.queued = () => {
      if (++queued === 2) secondQueued();
    };
    const first = setVisibility("public");
    await holding;
    const second = setVisibility("private");
    await secondWaits;
    release();
    expect((await first).body).toMatchObject({ visibility: "public" });
    expect((await second).body).toMatchObject({ visibility: "private" });
    expect(await objectState()).toEqual({ visibility: "private", gen: 3 });
    expect(await directoryRow()).toEqual({ visibility: "private", visibility_gen: 3 });
  });

  it("keeps a repository made private so through a restore of its object from when it was public", async () => {
    expect((await setVisibility("public")).status).toBe(200);
    expect((await setVisibility("private")).status).toBe(200);
    await restoreFromPublic();
    expect((await api("GET", path, stranger.token)).status).toBe(404);
    expect(await objectState()).toEqual({ visibility: "private", gen: 4 });
    expect((await setVisibility("private")).status).toBe(200);
    expect(await directoryRow()).toEqual({ visibility: "private", visibility_gen: 4 });
  });

  it("keeps a repository made private through a restore even when the directory missed the change", async () => {
    expect((await setVisibility("public")).status).toBe(200);
    visibilityHooks.afterObjectCommit = async () => {
      throw new Error("the directory is unavailable");
    };
    expect((await setVisibility("private")).status).toBe(503);
    delete visibilityHooks.afterObjectCommit;
    expect(await directoryRow()).toEqual({ visibility: "public", visibility_gen: 2 });
    await restoreFromPublic();
    expect((await api("GET", path, stranger.token)).status).toBe(404);
    expect(await objectState()).toEqual({ visibility: "private", gen: 3 });
  });

  it("takes a public repository private on a restore, for an administrator to make public again", async () => {
    expect((await setVisibility("public")).status).toBe(200);
    await restoreFromPublic();
    expect((await api("GET", path, stranger.token)).status).toBe(404);
    expect(await objectState()).toEqual({ visibility: "private", gen: 3 });
    expect((await setVisibility("public")).status).toBe(200);
    expect((await api("GET", path, stranger.token)).status).toBe(200);
  });

  it("never lets a late copy replace a newer visibility in the directory", async () => {
    expect((await setVisibility("public")).status).toBe(200);
    expect((await setVisibility("private")).status).toBe(200);
    const epoch = await inRepo(stub(), (r: RepoDO) => r.events.epochGen());
    expect(
      await syncDirectoryVisibility(env, repo.id, { visibility: "public", gen: 1, epoch }),
    ).toBe(false);
    expect(await directoryRow()).toEqual({ visibility: "private", visibility_gen: 3 });
  });

  it("keeps the directory public through a late copy of an earlier change while the repository is made public", async () => {
    expect((await setVisibility("public")).status).toBe(200);
    expect((await setVisibility("private")).status).toBe(200);
    const earlier = await objectState();
    const epoch = await inRepo(stub(), (r: RepoDO) => r.events.epochGen());
    let during: Awaited<ReturnType<typeof directoryRow>> = null;
    visibilityHooks.beforeObjectCommit = async () => {
      if (earlier === "gone" || earlier === "not_ready") throw new Error("no visibility");
      await syncDirectoryVisibility(env, repo.id, { ...earlier, epoch });
      during = await directoryRow();
    };
    visibilityHooks.afterObjectCommit = async () => {
      throw new Error("the directory is unavailable");
    };
    expect((await setVisibility("public")).status).toBe(503);
    expect(await objectState()).toMatchObject({ visibility: "public" });
    expect(during).toMatchObject({ visibility: "public" });
    expect(await directoryRow()).toMatchObject({ visibility: "public" });
  });

  it.each([
    { lands: "before the directory is held back" },
    { lands: "after the directory is held back" },
  ])(
    "keeps the directory public as a repository restored private is made public, a copy from before the restore landing $lands",
    async ({ lands }) => {
      expect((await setVisibility("public")).status).toBe(200);
      // Made private, its copy to the directory not landed yet (it lands below).
      visibilityHooks.afterObjectCommit = async () => {
        throw new Error("the directory is slow");
      };
      expect((await setVisibility("private")).status).toBe(503);
      delete visibilityHooks.afterObjectCommit;
      const late = {
        visibility: "private" as const,
        gen: 3,
        epoch: await inRepo(stub(), (r: RepoDO) => r.events.epochGen()),
      };
      // Restored to before it was first public; it takes the directory's count.
      await inRepo(stub(), (r: RepoDO) =>
        r.git.context.storage.sql.exec(
          "UPDATE repo_meta SET visibility = 'private', visibility_gen = 1 WHERE id = 1",
        ),
      );
      await env.DIRECTORY.prepare(
        "UPDATE source_epochs SET epoch_gen = epoch_gen + 1 WHERE source_id = ?",
      )
        .bind(repo.id)
        .run();
      await evictDurableObject(stub());
      expect(await objectState()).toEqual({ visibility: "private", gen: 2 });

      const landed: boolean[] = [];
      const land = async () => {
        landed.push(await syncDirectoryVisibility(env, repo.id, late));
      };
      if (lands === "before the directory is held back") await land();
      else visibilityHooks.beforeObjectCommit = land;
      let atCommit: Awaited<ReturnType<typeof directoryRow>> = null;
      visibilityHooks.afterObjectCommit = async () => {
        atCommit = await directoryRow();
      };
      const made = await setVisibility("public");
      expect(atCommit).toMatchObject({ visibility: "public" });
      expect(made.status).toBe(200);
      expect(landed).toEqual([false]);
      expect(await objectState()).toMatchObject({ visibility: "public" });
      expect(await directoryRow()).toMatchObject({ visibility: "public" });
    },
  );

  it("puts the directory back when the object's commit of making it public fails", async () => {
    visibilityHooks.duringObjectCommit = () => {
      throw new Error("the transaction failed");
    };
    expect((await setVisibility("public")).status).toBe(500);
    expect(await objectState()).toEqual({ visibility: "private", gen: 1 });
    expect(await directoryRow()).toEqual({ visibility: "private", visibility_gen: 1 });
    expect(await surfaces(stranger)).toEqual(REFUSED);
  });

  it("asks for the change again when neither the commit nor putting the directory back took", async () => {
    visibilityHooks.duringObjectCommit = () => {
      throw new Error("the transaction failed");
    };
    visibilityHooks.beforeRollback = async () => {
      throw new Error("the directory is unavailable");
    };
    const pending = await setVisibility("public");
    expect(pending).toMatchObject({ status: 503, body: { code: "visibility_sync_pending" } });
    expect(await objectState()).toEqual({ visibility: "private", gen: 1 });
    delete visibilityHooks.duringObjectCommit;
    delete visibilityHooks.beforeRollback;
    expect((await setVisibility("private")).status).toBe(200);
    expect(await directoryRow()).toEqual({ visibility: "private", visibility_gen: 1 });
  });

  const restored = () =>
    env.DIRECTORY.prepare("UPDATE source_epochs SET epoch_gen = epoch_gen + 1 WHERE source_id = ?")
      .bind(repo.id)
      .run()
      .then(() => {});

  it("asks for the change again when a restore since keeps the directory from taking the object's copy", async () => {
    expect((await setVisibility("public")).status).toBe(200);
    visibilityHooks.afterObjectCommit = restored;
    const pending = await setVisibility("private");
    expect(pending).toMatchObject({ status: 503, body: { code: "visibility_sync_pending" } });
    expect(await objectState()).toEqual({ visibility: "private", gen: 3 });
    expect(await directoryRow()).toEqual({ visibility: "public", visibility_gen: 2 });
  });

  it("finishes a change whose copy the directory already holds", async () => {
    expect((await setVisibility("public")).status).toBe(200);
    const epoch = await inRepo(stub(), (r: RepoDO) => r.events.epochGen());
    visibilityHooks.afterObjectCommit = async () => {
      expect(
        await syncDirectoryVisibility(env, repo.id, { visibility: "private", gen: 3, epoch }),
      ).toBe(true);
    };
    expect(await setVisibility("private")).toMatchObject({
      status: 200,
      body: { visibility: "private" },
    });
    expect(await directoryRow()).toEqual({ visibility: "private", visibility_gen: 3 });
  });

  it("asks for the change again when a restore since keeps the directory from being put back", async () => {
    visibilityHooks.duringObjectCommit = () => {
      throw new Error("the transaction failed");
    };
    visibilityHooks.beforeRollback = restored;
    const pending = await setVisibility("public");
    expect(pending).toMatchObject({ status: 503, body: { code: "visibility_sync_pending" } });
    expect(await objectState()).toEqual({ visibility: "private", gen: 1 });
    expect(await directoryRow()).toEqual({ visibility: "public", visibility_gen: 1 });
  });

  it("answers the failed commit when the directory was already put back", async () => {
    const epoch = await inRepo(stub(), (r: RepoDO) => r.events.epochGen());
    visibilityHooks.duringObjectCommit = () => {
      throw new Error("the transaction failed");
    };
    visibilityHooks.beforeRollback = async () => {
      expect(
        await syncDirectoryVisibility(env, repo.id, { visibility: "private", gen: 1, epoch }),
      ).toBe(true);
    };
    expect((await setVisibility("public")).status).toBe(500);
    expect(await directoryRow()).toEqual({ visibility: "private", visibility_gen: 1 });
  });

  it("turns off a public repository's plain http webhooks when it is made private", async () => {
    vi.stubGlobal("fetch", async () => new Response("ok"));
    expect((await setVisibility("public")).status).toBe(200);
    const plain = await json<{ id: number; active: boolean }>(
      api("POST", `${path}/hooks`, owner.token, {
        config: { url: "http://93.184.216.34/hook" },
      }),
    );
    expect(plain.status).toBe(201);
    const secure = await json<{ id: number }>(
      api("POST", `${path}/hooks`, owner.token, {
        config: { url: "https://93.184.216.34/hook" },
      }),
    );
    expect((await setVisibility("private")).status).toBe(200);
    const hook = async (id: number) =>
      (await json<{ active: boolean }>(api("GET", `${path}/hooks/${id}`, owner.token))).body.active;
    expect(await hook(plain.body.id)).toBe(false);
    expect(await hook(secure.body.id)).toBe(true);
    const delivered = await stub().hookForDelivery(plain.body.id);
    expect(delivered).toMatchObject({ kind: "hook", active: false, private: true });
    const reactivated = await api("PATCH", `${path}/hooks/${plain.body.id}`, owner.token, {
      active: true,
    });
    expect(reactivated.status).toBe(422);
    expect(await hook(plain.body.id)).toBe(false);
    const again = await api("POST", `${path}/hooks`, owner.token, {
      config: { url: "http://93.184.216.34/other" },
    });
    expect(again.status).toBe(422);
  });

  it("is refused to agents and collaborators who do not administer it, and takes no internal", async () => {
    const agent = await principalWithToken("agent", "pat", { owner: owner.principalId });
    const asAgent = await api("PUT", `${path}/visibility`, agent.token, { visibility: "public" });
    expect(asAgent.status).toBe(403);
    expect((await setVisibility("public", stranger)).status).toBe(404);
    expect((await setVisibility("internal")).status).toBe(422);
    expect(await directoryRow()).toEqual({ visibility: "private", visibility_gen: 0 });
  });

  it("keeps a fork of a public repository private", async () => {
    expect((await setVisibility("public")).status).toBe(200);
    expect((await api("POST", `${path}/forks`, stranger.token, {})).status).toBe(404);
    const forked = await json<{ name: string; visibility: string }>(
      api("POST", `${path}/forks`, owner.token, { name: uniqueId("f") }),
    );
    expect(forked).toMatchObject({ status: 201, body: { visibility: "private" } });
    const refused = await json<{ code: string }>(
      api("PUT", `/repos/${owner.handle}/${forked.body.name}/visibility`, owner.token, {
        visibility: "public",
      }),
    );
    expect(refused).toMatchObject({ status: 409, body: { code: "fork_stays_private" } });
  });
});

const tasksVersion = async (accountId: string) =>
  (
    await env.DIRECTORY.prepare("SELECT tasks_version FROM ci_dispatch WHERE account_id = ?")
      .bind(accountId)
      .first<{ tasks_version: number }>()
  )?.tasks_version ?? 0;
