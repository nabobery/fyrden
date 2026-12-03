// Ref commits while a detach holds its write freeze: a pull request opened,
// or reopened onto a moved branch, is refused as busy (retryable); the
// commit lock held by anyone else (a push, a compaction) refuses nothing.
import { env } from "cloudflare:workers";
import {
  DETACH_FREEZE_HOLDER,
  LOCK_REF_COMMIT,
  type LockHandle,
} from "@fyrden/adapters-cloudflare/git";
import { oidFromHex } from "@fyrden/git-core";
import { uniqueId } from "@fyrden/testing";
import { beforeEach, describe, expect, inject, it } from "vitest";
import { api, json, user, type Who } from "./helpers/api.js";
import { scopedToken } from "./helpers/principals.js";
import { type PushTarget, postPush } from "./helpers/push.js";
import { pushBody, ZERO } from "./helpers/push-fixtures.js";
import { inRepo } from "./helpers/repo-git.js";

const fx = inject("pushFixtures");

type Pull = { number: number; state: string; head: { sha: string }; code?: string };

let owner: Who;
let repo: { id: string; name: string };
let path: string;

const stub = () => env.REPO.getByName(repo.id);

async function push(commands: { old: string; new: string; ref: string }[], pack: string) {
  const target: PushTarget = {
    repo: { id: repo.id, name: repo.name, stub: stub() },
    owner: {
      principalId: owner.principalId,
      token: await scopedToken(owner.principalId, [], "git"),
    },
    path: `/${owner.handle}/${repo.name}.git`,
  };
  return postPush(target, pushBody(commands, { pack }));
}

const open = () =>
  json<Pull>(
    api("POST", `${path}/pulls`, owner.token, { title: "Change", head: "feature", base: "main" }),
  );
const patch = (number: number, body: Record<string, unknown>) =>
  json<Pull>(api("PATCH", `${path}/pulls/${number}`, owner.token, body));

const hold = (holder: string) =>
  inRepo(stub(), (r) => {
    const handle = r.git.locks.tryAcquire(LOCK_REF_COMMIT, holder, 60_000);
    if (!handle) throw new Error("the commit lock is taken");
    return handle;
  });
const release = (handle: LockHandle) => inRepo(stub(), (r) => r.git.locks.release(handle));
const version = () => inRepo(stub(), (r) => r.git.refStore.state().version);

beforeEach(async () => {
  owner = await user();
  repo = (
    await json<{ id: string; name: string }>(
      api("POST", "/user/repos", owner.token, { name: uniqueId("r") }),
    )
  ).body;
  path = `/repos/${owner.handle}/${repo.name}`;
  const first = await push(
    [
      { old: ZERO, new: fx.c1, ref: "refs/heads/main" },
      { old: ZERO, new: fx.c2, ref: "refs/heads/feature" },
    ],
    fx.packC2,
  );
  expect(first.report).toContain("ok refs/heads/feature\n");
});

describe("the ref commit under a detach's write freeze", () => {
  const request = (expectedVersion: number) => ({
    addPacks: [],
    removePacks: [],
    refUpdates: [{ name: "refs/heads/other", oldOid: null, newOid: oidFromHex(fx.c1) }],
    expectedVersion,
  });

  it("is refused as frozen while the freeze is held, and goes through once it lapses", async () => {
    await hold(DETACH_FREEZE_HOLDER);
    const at = await version();
    expect(await inRepo(stub(), (r) => r.git.refStore.commitSync(request(at)))).toEqual({
      ok: false,
      reason: "frozen",
    });
    expect(await version()).toBe(at);

    await inRepo(stub(), (r) => {
      r.git.context.storage.sql.exec(
        "UPDATE locks SET expires_at = 0 WHERE name = ?",
        "ref-commit",
      );
    });
    expect(await inRepo(stub(), (r) => r.git.refStore.commitSync(request(at)))).toMatchObject({
      ok: true,
    });
  });

  it("is not refused while another holder has the commit lock", async () => {
    await hold("push:someone");
    const at = await version();
    expect(await inRepo(stub(), (r) => r.git.refStore.commitSync(request(at)))).toMatchObject({
      ok: true,
    });
  });
});

describe("opening a pull request under a detach's write freeze", () => {
  it("is refused as busy, writing nothing, and opens once the freeze ends", async () => {
    const freeze = await hold(DETACH_FREEZE_HOLDER);
    const at = await version();
    const refused = await open();
    expect(refused.status).toBe(409);
    expect(refused.body.code).toBe("busy");
    expect(await version()).toBe(at);
    const listed = await json<{ pull_requests: Pull[] }>(api("GET", `${path}/pulls`, owner.token));
    expect(listed.body.pull_requests).toEqual([]);

    await release(freeze);
    const opened = await open();
    expect(opened.status).toBe(201);
    expect(opened.body.number).toBe(1);
  });

  it("opens while a push holds the commit lock", async () => {
    await hold("push:someone");
    const opened = await open();
    expect(opened.status).toBe(201);
    expect(opened.body).toMatchObject({ number: 1, state: "open", head: { sha: fx.c2 } });
  });
});

describe("reopening a pull request under a detach's write freeze", () => {
  beforeEach(async () => {
    expect((await open()).status).toBe(201);
    expect((await patch(1, { state: "closed" })).body.state).toBe("closed");
    // The branch moves while it is closed: reopening moves its ref, a ref commit.
    const moved = await push(
      [{ old: fx.c2, new: fx.c3, ref: "refs/heads/feature" }],
      fx.packC3ThinOnC2,
    );
    expect(moved.report).toContain("ok refs/heads/feature\n");
  });

  it("is refused as busy, not as lost access, and reopens once the freeze ends", async () => {
    const freeze = await hold(DETACH_FREEZE_HOLDER);
    const refused = await patch(1, { state: "open" });
    expect(refused.status).toBe(409);
    expect(refused.body.code).toBe("busy");
    expect((await json<Pull>(api("GET", `${path}/pulls/1`, owner.token))).body.state).toBe(
      "closed",
    );

    await release(freeze);
    const reopened = await patch(1, { state: "open" });
    expect(reopened.body).toMatchObject({ state: "open", head: { sha: fx.c3 } });
  });

  it("is told apart from a version conflict where it is decided", async () => {
    await hold(DETACH_FREEZE_HOLDER);
    const changed = await inRepo(stub(), (r) => {
      const pull = r.pulls.get(1);
      if (!pull) throw new Error("no pull request");
      return r.pulls.change(
        1,
        { state: "open" },
        {
          actor: { principal: owner.principalId, via: "api" },
          root: pull.authorRoot,
          role: "admin",
        },
      );
    });
    expect(changed).toEqual({ ok: false, code: "frozen" });
  });

  it("reopens while a push holds the commit lock", async () => {
    await hold("push:someone");
    const reopened = await patch(1, { state: "open" });
    expect(reopened.body).toMatchObject({ state: "open", head: { sha: fx.c3 } });
  });
});

describe("publishing a revision from another repository under a detach's write freeze", () => {
  it("waits as busy instead of failing the import", async () => {
    expect((await open()).status).toBe(201);
    await hold(DETACH_FREEZE_HOLDER);
    const thrown = await inRepo(stub(), (r) => {
      r.git.context.storage.sql.exec(
        "UPDATE pull_requests SET head_repo_id = 'elsewhere', head_ref_version = 1 WHERE number = 1",
      );
      const pull = r.pulls.get(1);
      if (!pull) throw new Error("no pull request");
      try {
        r.pulls.publishRevision(
          1,
          {
            headRepoId: "elsewhere",
            generation: pull.generation,
            refVersion: 2,
            sha: fx.c1,
            pusher: null,
            pusherGrant: null,
          },
          () => {},
        );
        return "published";
      } catch (error) {
        return (error as Error).name;
      }
    });
    expect(thrown).toBe("ImportBusy");
  });
});
