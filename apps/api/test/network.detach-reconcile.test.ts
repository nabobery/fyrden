// A detach under way meets the repository's other lifecycles: its deletion
// wins (nothing is resumed or told afterwards), a transfer leaves it as it
// is (it is keyed by the repository, not its owner), a restore begins its
// round again once the packs are claimed again, and a cursor an older
// version saved is continued.

import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { DETACH_FREEZE_HOLDER, LOCK_REF_COMMIT } from "@fyrden/adapters-cloudflare/git";
import { uniqueId } from "@fyrden/testing";
import { beforeAll, describe, expect, inject, it } from "vitest";
import type { RepoDO } from "../src/do/RepoDO.js";
import { allocateEpoch } from "../src/events/epochs.js";
import { DETACH_FREEZE_MS, type DetachCursor } from "../src/network/detach.js";
import { NETWORK_RECLAIM_JOB } from "../src/network/reclaim.js";
import { advanceDeletion, markDeletions } from "../src/repos/deletion.js";
import { api, json, user, type Who } from "./helpers/api.js";
import { driveDetach, liveObjects, networkMember, readDetachCursor } from "./helpers/detach.js";
import { loadFixture } from "./helpers/fetch-repo.js";
import { createRepo, type TestRepo } from "./helpers/git-http.js";
import { setPolicy } from "./helpers/maintenance.js";
import { fork, inNetwork } from "./helpers/network.js";
import { inRepo } from "./helpers/repo-git.js";

const fx = inject("gcFixtures");

let admin: Who;
beforeAll(async () => {
  admin = await user(true);
});

async function forked(owner: Who): Promise<{ f: TestRepo; networkId: string }> {
  const p = await createRepo(owner.principalId);
  await loadFixture(p.stub, fx.repo, { allReachable: false });
  const { repo: f } = await fork(owner, p, owner);
  await setPolicy(f.stub, { sliceObjects: 2 });
  return { f, networkId: await inRepo(p.stub, ({ git }) => git.networkId()) };
}

async function startDetach(f: TestRepo, networkId: string) {
  const begun = await inNetwork(networkId, (n) => n.detach({ networkId, repoId: f.id }));
  if (!begun.ok) throw new Error(begun.error);
  return begun;
}

/** Fails every verify slice past the first while `failing.on`: the detach blocks there. */
async function failVerify(f: TestRepo) {
  const failing = { on: true };
  await inRepo(f.stub, (repo: RepoDO) => {
    repo.detachHooks = {
      onSlice: (cursor) => {
        if (failing.on && cursor.phase === "verify" && (cursor.check ?? 0) > 0)
          throw new Error("storage unavailable");
      },
    };
  });
  return failing;
}

async function blocked(owner: Who) {
  const { f, networkId } = await forked(owner);
  const failing = await failVerify(f);
  const begun = await startDetach(f, networkId);
  expect(await driveDetach(f.stub)).toBe("failed");
  expect(await f.stub.detachStatus()).toMatchObject({ state: "blocked" });
  return { f, networkId, begun, failing };
}

const directoryRow = (repoId: string) =>
  env.DIRECTORY.prepare("SELECT network_id, owner_id FROM repos WHERE id = ?")
    .bind(repoId)
    .first<{ network_id: string; owner_id: string }>();

/** As a restore runbook leaves `repo`: the next generation taken by a new instance. */
async function takeRestoreGeneration(repo: TestRepo): Promise<TestRepo> {
  await allocateEpoch(env.DIRECTORY, repo.id);
  await runInDurableObject(env.REPO.getByName(repo.id), (_: RepoDO, state) => state.abort()).catch(
    () => {},
  );
  const stub = env.REPO.getByName(repo.id);
  await stub.checkEpoch();
  return { ...repo, stub };
}

describe("detach reconciliation", () => {
  it("a blocked detach gives way to its repository's deletion: never resumed, no network told", async () => {
    const owner = await user();
    const { f, networkId, begun } = await blocked(owner);
    await markDeletions(env, [{ id: f.id, ownerHandle: owner.handle, name: f.name }], {
      actorId: owner.principalId,
    });
    // The deletion's first step freezes the repository and stops its jobs.
    await f.stub.prepareDeletion(owner.principalId, 1_000);
    expect(await f.stub.resumeDetach()).toMatchObject({ ok: false, code: "repo_deleted" });
    expect(await advanceDeletion(env, f.id)).toBe("deleted");
    expect(await networkMember(networkId, f.id)).toBeNull();
    expect(await networkMember(begun.newNetworkId, f.id)).toBeNull();
    // The erased object refuses all other work, a resume included.
    expect(await f.stub.resumeDetach()).toMatchObject({ ok: false, code: "repo_deleted" });
  });

  it("a detach between its swap and its notification stops at its repository's deletion", async () => {
    const owner = await user();
    const { f, networkId } = await forked(owner);
    let swapped = false;
    await inRepo(f.stub, (repo: RepoDO) => {
      repo.detachHooks = {
        afterSwap: () => {
          swapped = true;
        },
        onNotify: () => {
          throw new Error("the network is unreachable");
        },
      };
    });
    const begun = await startDetach(f, networkId);
    for (let i = 0; i < 200 && !swapped; i++) await driveDetach(f.stub, 1);
    expect(swapped).toBe(true);
    expect((await readDetachCursor(f))?.phase).toBe("notify");
    await markDeletions(env, [{ id: f.id, ownerHandle: owner.handle, name: f.name }], {
      actorId: owner.principalId,
    });
    await inRepo(f.stub, (repo: RepoDO) => {
      repo.detachHooks = {};
    });
    expect(await advanceDeletion(env, f.id)).toBe("deleted");
    expect(await networkMember(networkId, f.id)).toBeNull();
    expect(await networkMember(begun.newNetworkId, f.id)).toBeNull();

    // A notification sent before the deletion, delivered after it.
    await inNetwork(begun.newNetworkId, (n) =>
      n.registerRoot({ networkId: begun.newNetworkId, repoId: f.id }),
    );
    expect(await networkMember(begun.newNetworkId, f.id)).toBeNull();
  });

  it("a transfer leaves a blocked detach as it is: resumed after it, the detach completes", async () => {
    const owner = await user();
    const { f, networkId, begun, failing } = await blocked(owner);
    const login = uniqueId("org").slice(0, 39);
    const org = await api("POST", "/admin/organizations", admin.token, {
      login,
      admin: owner.handle,
    });
    expect(org.status).toBe(201);
    const moved = await json<{ state: string }>(
      api("POST", `/repos/${owner.handle}/${f.name}/transfer`, owner.token, { new_owner: login }),
    );
    expect(moved.body.state).toBe("transferred");
    expect(await f.stub.detachStatus()).toMatchObject({ state: "blocked" });

    failing.on = false;
    expect(await f.stub.resumeDetach()).toEqual({ ok: true, fromStart: false });
    expect(await driveDetach(f.stub)).toBe("done");
    const row = await directoryRow(f.id);
    expect(row?.network_id).toBe(begun.newNetworkId);
    expect(row?.owner_id).not.toBe(owner.principalId);
    expect(await networkMember(networkId, f.id)).toBe("detached");
  });

  it("a restore begins the detach's round again once the packs are claimed again, blocked or not", async () => {
    const owner = await user();
    const { f: original, networkId, begun } = await blocked(owner);
    const before = await readDetachCursor(original);
    const f = await takeRestoreGeneration(original);
    await setPolicy(f.stub, { sliceObjects: 2 });
    const restored = await readDetachCursor(f);
    expect(restored).toMatchObject({ phase: before?.phase, round: before?.round, outputs: [] });
    expect(restored?.blocked).toBeUndefined();
    expect(restored?.rootsRound).toBeUndefined();
    expect(await f.stub.detachStatus()).toMatchObject({ state: "detaching" });

    const seen: { reclaim: string | undefined; cursor: string }[] = [];
    await inRepo(f.stub, (repo: RepoDO) => {
      repo.detachHooks = {
        onSlice: (cursor) => {
          seen.push({
            reclaim: repo.git.jobs.get(NETWORK_RECLAIM_JOB)?.state,
            cursor: JSON.stringify(cursor),
          });
        },
      };
    });
    expect(await driveDetach(f.stub)).toBe("done");
    const waiting = seen.filter((s) => s.reclaim === "queued" || s.reclaim === "running");
    expect(waiting.length).toBeGreaterThan(0);
    // Slices before the reclaim finished changed nothing.
    for (const slice of seen.filter((s) => s.reclaim === "queued" || s.reclaim === "running"))
      expect(slice.cursor).toBe(JSON.stringify(restored));
    expect((await f.stub.detachStatus())?.round).toBeGreaterThan(before?.round ?? 0);
    const live = await liveObjects(f);
    expect(live.networks).toEqual([begun.newNetworkId]);
    expect(await networkMember(networkId, f.id)).toBe("detached");
  });

  it("continues a cursor an older version saved, its freeze bounded by a deadline from now", async () => {
    const owner = await user();
    const { f, networkId } = await forked(owner);
    const begun = await startDetach(f, networkId);
    // As the previous release left it: a 10-minute freeze, none of this version's fields.
    const deadline = await inRepo(f.stub, ({ git }) => {
      const freeze = git.locks.tryAcquire(LOCK_REF_COMMIT, DETACH_FREEZE_HOLDER, 10 * 60_000);
      if (!freeze) throw new Error("the commit lock is held");
      const cursor = JSON.parse(
        new TextDecoder().decode(git.jobs.get("detach")?.cursor ?? new Uint8Array()),
      ) as DetachCursor;
      git.context.storage.sql.exec(
        "UPDATE jobs SET cursor = ? WHERE job_id = 'detach'",
        new TextEncoder().encode(JSON.stringify({ ...cursor, freeze })).buffer,
      );
      // Allowing for the clock moving on with real time before the slice runs.
      return git.context.now() + DETACH_FREEZE_MS + 60_000;
    });
    const cursors: DetachCursor[] = [];
    await inRepo(f.stub, (repo: RepoDO) => {
      repo.detachHooks = {
        onSlice: (cursor) => {
          cursors.push(cursor);
        },
      };
    });
    expect(await driveDetach(f.stub)).toBe("done");
    // The second slice began with what the first saved: the freeze renewed only up to a deadline.
    const after = cursors[1];
    expect(after?.freezeUntil).toBeLessThanOrEqual(deadline);
    expect(after?.freeze?.expiresAt).toBeLessThanOrEqual(after?.freezeUntil ?? 0);
    expect((await liveObjects(f)).networks).toEqual([begun.newNetworkId]);
  });

  it("an older version's failed detach counts as blocked and resumes from its cursor", async () => {
    const owner = await user();
    const { f, networkId } = await forked(owner);
    const begun = await startDetach(f, networkId);
    await inRepo(f.stub, ({ git }) => {
      git.context.storage.sql.exec(
        "UPDATE jobs SET state = 'failed', last_error = 'an old failure' WHERE job_id = 'detach'",
      );
    });
    expect(await f.stub.detachStatus()).toMatchObject({
      state: "blocked",
      blocked: { reason: "stopped", error: "an old failure" },
    });
    expect(await f.stub.resumeDetach()).toEqual({ ok: true, fromStart: false });
    expect(await driveDetach(f.stub)).toBe("done");
    expect((await liveObjects(f)).networks).toEqual([begun.newNetworkId]);
  });
});
