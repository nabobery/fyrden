// A detach's write freeze (from its third round, when pushes keep moving
// the refs) lasts until a deadline fixed when it begins: renewed at each
// slice up to it, then released so pushes land, the round going on after a
// back-off; a detach whose freezes keep lapsing blocks as too busy.

import { LOCK_REF_COMMIT } from "@fyrden/adapters-cloudflare/git";
import { MissingObjectError, oidFromHex } from "@fyrden/git-core";
import { beforeAll, describe, expect, inject, it } from "vitest";
import type { RepoDO } from "../src/do/RepoDO.js";
import {
  DETACH_FREEZE_LAPSES,
  DETACH_FREEZE_MS,
  type DetachCursor,
} from "../src/network/detach.js";
import { driveDetach, liveObjects, moveRef, readDetachCursor } from "./helpers/detach.js";
import { loadFixture } from "./helpers/fetch-repo.js";
import { createRepo, type TestRepo } from "./helpers/git-http.js";
import { advance, setOffset, setPolicy } from "./helpers/maintenance.js";
import { fork, inNetwork, type Owner } from "./helpers/network.js";
import { principalWithToken } from "./helpers/principals.js";
import { inRepo } from "./helpers/repo-git.js";

const fx = inject("gcFixtures");
const main = fx.repo.refs.find((r) => r.name === "refs/heads/main")?.oid as string;

let owner: Owner;
beforeAll(async () => {
  owner = await principalWithToken("user", "git");
});

async function forked(): Promise<{ f: TestRepo; networkId: string }> {
  const p = await createRepo(owner.principalId);
  await loadFixture(p.stub, fx.repo, { allReachable: false });
  const { repo: f } = await fork(owner, p, owner);
  await setPolicy(f.stub);
  return { f, networkId: await inRepo(p.stub, ({ git }) => git.networkId()) };
}

/** A push of one ref (created at main, or deleted): whether it was taken. */
function push(repo: RepoDO, name: string): boolean {
  const current = repo.git.refStore.readRefsSync().refs.get(name);
  return repo.git.refStore.commitSync({
    addPacks: [],
    removePacks: [],
    refUpdates: [{ name, oldOid: current ?? null, newOid: current ? null : oidFromHex(main) }],
    expectedVersion: repo.git.refStore.state().version,
  }).ok;
}

/**
 * A busy repository: before the freeze, a push lands before every swap,
 * so the third round's swap begins one. In a frozen round one push is
 * tried (and must be refused); the first `stalls` freezes then take longer
 * than their deadline. After each lapse one push lands; with `staysBusy`,
 * one also lands before every later unfrozen swap.
 */
async function busy(f: TestRepo, stalls: number, staysBusy: boolean) {
  const seen = { refused: 0, freezes: 0, landedAfterLapse: 0 };
  await inRepo(f.stub, (repo: RepoDO) => {
    let frozen: string | undefined;
    let lapsesSeen = 0;
    repo.detachHooks = {
      onSlice: (cursor: DetachCursor) => {
        if (cursor.freeze) {
          if (frozen === cursor.freeze.token) return;
          frozen = cursor.freeze.token;
          seen.freezes++;
          if (push(repo, "refs/heads/during-freeze"))
            throw new Error("a push landed in the freeze");
          seen.refused++;
          if (seen.freezes <= stalls)
            setOffset(repo.git, repo.git.context.now() - Date.now() + DETACH_FREEZE_MS + 1);
          return;
        }
        const lapses = cursor.freezeLapses ?? 0;
        if (lapses > lapsesSeen) {
          lapsesSeen = lapses;
          if (!push(repo, "refs/heads/busy")) throw new Error("a push after the lapse was refused");
          seen.landedAfterLapse++;
        } else if (
          (lapses === 0 || staysBusy) &&
          cursor.phase === "swap" &&
          !push(repo, "refs/heads/busy")
        )
          throw new Error("an unfrozen push was refused");
      },
    };
  });
  return seen;
}

describe("detach freeze deadline", () => {
  it("releases the freeze at its deadline so pushes land, and swaps on a later, quiet try", async () => {
    const { f, networkId } = await forked();
    const seen = await busy(f, 1, false);
    const begun = await inNetwork(networkId, (n) => n.detach({ networkId, repoId: f.id }));
    if (!begun.ok) throw new Error(begun.error);
    expect(await driveDetach(f.stub)).toBe("done");
    // The push after the lapse lands before the next round reads the refs: that round swaps.
    expect(seen).toEqual({ freezes: 1, refused: 1, landedAfterLapse: 1 });
    expect(await f.stub.detachStatus()).toMatchObject({ state: "detached", freezeLapses: 1 });
    const live = await liveObjects(f);
    expect(live.networks).toEqual([begun.newNetworkId]);
  });

  it("blocks as too busy once its freezes keep lapsing, the freeze released; resumed when quiet it swaps", async () => {
    const { f, networkId } = await forked();
    const seen = await busy(f, Number.POSITIVE_INFINITY, true);
    const begun = await inNetwork(networkId, (n) => n.detach({ networkId, repoId: f.id }));
    if (!begun.ok) throw new Error(begun.error);
    expect(await driveDetach(f.stub)).toBe("failed");
    expect(seen).toEqual({
      freezes: DETACH_FREEZE_LAPSES,
      refused: DETACH_FREEZE_LAPSES,
      landedAfterLapse: DETACH_FREEZE_LAPSES - 1,
    });
    expect(await f.stub.detachStatus()).toMatchObject({
      state: "blocked",
      freezeLapses: DETACH_FREEZE_LAPSES,
      freezeUntil: null,
      blocked: { reason: "too_busy" },
    });
    expect((await readDetachCursor(f))?.freeze).toBeUndefined();
    // Pushes are taken while it is blocked.
    expect(await inRepo(f.stub, (repo: RepoDO) => push(repo, "refs/heads/after-block"))).toBe(true);

    await inRepo(f.stub, (repo: RepoDO) => {
      repo.detachHooks = {};
    });
    expect(await f.stub.resumeDetach()).toEqual({ ok: true, fromStart: false });
    expect(await driveDetach(f.stub)).toBe("done");
    const live = await liveObjects(f);
    expect(live.networks).toEqual([begun.newNetworkId]);
    await inRepo(f.stub, (repo: RepoDO) => moveRef(repo, "refs/heads/after-detach", null, main));
  });

  it("counts the freeze's deadline from when the swap took the commit lock, however long its cleanup takes", async () => {
    const { f, networkId } = await forked();
    const CLEANUP_MS = 20_000;
    const seen: { freezeUntil?: number | undefined; acquiredAt?: number } = {};
    await inRepo(f.stub, (repo: RepoDO) => {
      const { git } = repo;
      let slowCleanup = false;
      const bucket = git.bucket;
      (git as { bucket: R2Bucket }).bucket = new Proxy(bucket, {
        get: (target, key) => {
          if (key === "list" && slowCleanup) {
            slowCleanup = false;
            setOffset(git, git.context.now() - Date.now() + CLEANUP_MS);
          }
          const value = Reflect.get(target, key);
          return typeof value === "function" ? value.bind(target) : value;
        },
      });
      repo.detachHooks = {
        onSlice: (cursor: DetachCursor) => {
          if (cursor.freeze) {
            if (seen.freezeUntil === undefined) {
              seen.freezeUntil = cursor.freezeUntil;
              seen.acquiredAt = git.context.storage.sql
                .exec<{ acquired_at: number }>(
                  "SELECT acquired_at FROM locks WHERE name = ?",
                  LOCK_REF_COMMIT,
                )
                .one().acquired_at;
            }
            return;
          }
          if (cursor.phase !== "swap" || seen.freezeUntil !== undefined) return;
          if (!push(repo, "refs/heads/busy")) throw new Error("an unfrozen push was refused");
          slowCleanup = cursor.round >= 3;
        },
      };
    });
    const begun = await inNetwork(networkId, (n) => n.detach({ networkId, repoId: f.id }));
    if (!begun.ok) throw new Error(begun.error);
    expect(await driveDetach(f.stub)).toBe("done");
    expect(seen.acquiredAt).toBeDefined();
    const budget = (seen.freezeUntil ?? 0) - (seen.acquiredAt ?? 0);
    expect(budget).toBeLessThanOrEqual(DETACH_FREEZE_MS);
    expect(budget).toBeGreaterThan(DETACH_FREEZE_MS - CLEANUP_MS);
  });

  it("releases a held freeze when it blocks, before the freeze's deadline", async () => {
    const { f, networkId } = await forked();
    let frozen = 0;
    let deadline = 0;
    await inRepo(f.stub, (repo: RepoDO) => {
      repo.detachHooks = {
        onSlice: (cursor: DetachCursor) => {
          if (!cursor.freeze) {
            if (cursor.phase === "swap" && !push(repo, "refs/heads/busy"))
              throw new Error("an unfrozen push was refused");
            return;
          }
          frozen++;
          deadline = cursor.freezeUntil ?? 0;
          if (push(repo, "refs/heads/during-freeze"))
            throw new Error("a push landed in the freeze");
          throw new MissingObjectError([oidFromHex(main)]);
        },
      };
    });
    const begun = await inNetwork(networkId, (n) => n.detach({ networkId, repoId: f.id }));
    if (!begun.ok) throw new Error(begun.error);
    expect(await driveDetach(f.stub)).toBe("failed");
    expect(frozen).toBe(1);
    const status = await f.stub.detachStatus();
    expect(status).toMatchObject({ state: "blocked", blocked: { reason: "missing_object" } });
    expect(deadline).toBeGreaterThan(0);
    expect(await inRepo(f.stub, ({ git }) => git.context.now())).toBeLessThan(deadline);
    expect(await inRepo(f.stub, (repo: RepoDO) => push(repo, "refs/heads/after-block"))).toBe(true);
  });

  it("saves the deadline it gives an older version's freeze, so a failed slice's retry never extends it", async () => {
    const { f, networkId } = await forked();
    const storage = { failing: false };
    await inRepo(f.stub, (repo: RepoDO) => {
      const { git } = repo;
      const bucket = git.bucket;
      (git as { bucket: R2Bucket }).bucket = new Proxy(bucket, {
        get: (target, key) => {
          const value = Reflect.get(target, key);
          if (typeof value !== "function") return value;
          return storage.failing
            ? () => Promise.reject(new Error("storage unavailable"))
            : value.bind(target);
        },
      });
      repo.detachHooks = {
        onSlice: (cursor: DetachCursor) => {
          if (!cursor.freeze) {
            if (cursor.phase === "swap" && !push(repo, "refs/heads/busy"))
              throw new Error("an unfrozen push was refused");
            return;
          }
          if (storage.failing) return;
          // As a version before freeze deadlines saved it.
          delete (cursor as { freezeUntil?: number }).freezeUntil;
          git.context.storage.sql.exec(
            "UPDATE jobs SET cursor = ? WHERE job_id = 'detach'",
            new TextEncoder().encode(JSON.stringify(cursor)).buffer,
          );
          storage.failing = true;
        },
      };
    });
    const lockExpiry = () =>
      inRepo(
        f.stub,
        ({ git }) =>
          git.context.storage.sql
            .exec<{ expires_at: number }>(
              "SELECT expires_at FROM locks WHERE name = ?",
              LOCK_REF_COMMIT,
            )
            .one().expires_at,
      );
    const attempts = () => inRepo(f.stub, ({ git }) => git.jobs.get("detach")?.attempts ?? 0);
    const begun = await inNetwork(networkId, (n) => n.detach({ networkId, repoId: f.id }));
    if (!begun.ok) throw new Error(begun.error);
    for (let i = 0; i < 200 && !storage.failing; i++) await driveDetach(f.stub, 1);
    expect(storage.failing).toBe(true);
    expect(await attempts()).toBe(1);
    const deadline = (await readDetachCursor(f))?.freezeUntil;
    expect(deadline).toEqual(expect.any(Number));
    expect(await lockExpiry()).toBe(deadline);

    await advance(f.stub, DETACH_FREEZE_MS / 4);
    await driveDetach(f.stub, 1);
    expect(await attempts()).toBe(2);
    expect((await readDetachCursor(f))?.freezeUntil).toBe(deadline);
    expect(await lockExpiry()).toBeLessThanOrEqual(deadline as number);
  });
});
