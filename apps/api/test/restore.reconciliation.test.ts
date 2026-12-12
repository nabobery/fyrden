// A restored repository's pack view verified against its fork networks and
// the bucket: before its reclaim job has run nothing verifies; after it,
// claims are back and pending deletions gone; packs the network deleted or
// is deleting, and bytes missing from the bucket, are reported per pack.

import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { packObjectKey } from "@fyrden/adapters-cloudflare/git";
import { beforeAll, describe, expect, inject, it } from "vitest";
import type { RepoDO } from "../src/do/RepoDO.js";
import { allocateEpoch } from "../src/events/epochs.js";
import {
  NETWORK_RECLAIM_JOB,
  networkReclaimHandler,
  type ReclaimNetwork,
  reclaimAfterRestore,
} from "../src/network/reclaim.js";
import type { Reconciliation } from "../src/network/restore-check.js";
import { api, json, user, type Who } from "./helpers/api.js";
import { loadFixture } from "./helpers/fetch-repo.js";
import { DAY } from "./helpers/gc.js";
import { createRepo, type TestRepo } from "./helpers/git-http.js";
import { setPolicy } from "./helpers/maintenance.js";
import { advanceNetwork, fork, inNetwork, type Owner, testLog } from "./helpers/network.js";
import { principalWithToken } from "./helpers/principals.js";
import { inRepo } from "./helpers/repo-git.js";

const fx = inject("gcFixtures");
const CLOCK_AHEAD = 100 * 365 * DAY;

let owner: Owner;
let admin: Who;
beforeAll(async () => {
  owner = await principalWithToken("user", "git");
  admin = await user(true);
});

/** P (three packs) and its fork F, which borrows all three. */
async function sharedNetwork() {
  const p = await createRepo(owner.principalId);
  const shared: string[] = await loadFixture(
    p.stub,
    { ...fx.repo, packs: fx.packs },
    { allReachable: false },
  );
  const { repo: f } = await fork(owner, p, owner);
  const networkId = await inRepo(p.stub, ({ git }) => git.networkId());
  await setPolicy(p.stub);
  await setPolicy(f.stub);
  await advanceNetwork(networkId, CLOCK_AHEAD);
  return { p, f, networkId, shared: [...shared].sort() };
}

/** As a restore runbook leaves `repo`: the next generation taken by a new instance. Answers it. */
async function takeRestoreGeneration(repo: TestRepo): Promise<number> {
  const epoch = await allocateEpoch(env.DIRECTORY, repo.id);
  await runInDurableObject(env.REPO.getByName(repo.id), (_: RepoDO, state) => state.abort()).catch(
    () => {},
  );
  await env.REPO.getByName(repo.id).checkEpoch();
  return epoch;
}

const runReclaim = (
  repo: TestRepo,
  network: (id: string) => ReclaimNetwork = (id) => env.NETWORK.getByName(id),
) =>
  inRepo(env.REPO.getByName(repo.id), async (r: RepoDO) => {
    const handler = networkReclaimHandler({
      git: r.git,
      network,
      repoId: () => repo.id,
      log: () => testLog,
    });
    return (await r.git.jobs.runJob(NETWORK_RECLAIM_JOB, handler, r.git.memory, 0)).state;
  });

const reconcile = (
  repo: TestRepo,
  expectedEpoch: number,
  input: { after?: string; limit?: number } = {},
) =>
  env.REPO.getByName(repo.id).restoreReconciliation({
    expectedEpoch,
    limit: 100,
    ...input,
  }) as Promise<Reconciliation>;

const problemsOf = (page: Reconciliation) =>
  Object.fromEntries(page.packs.map((p) => [p.packId, p.problems]));

describe("restore reconciliation", () => {
  it("reports deletion without reading an erased object's storage", async () => {
    const repo = await createRepo(owner.principalId);
    await env.DIRECTORY.prepare("UPDATE repos SET state = 'deleting' WHERE id = ?")
      .bind(repo.id)
      .run();
    expect(await repo.stub.eraseForDeletion()).toBe("erased");
    const path = `/admin/repos/${repo.id}/restore/reconciliation?expected_epoch=1`;
    expect(await json(api("GET", path, admin.token))).toMatchObject({
      status: 200,
      body: {
        verified: false,
        unverified: ["repository_deleted"],
        epoch_gen: 0,
        reclaim: null,
        next: null,
        packs: [],
        networks: [],
      },
    });
  });

  it("rechecks the directory if deletion begins during the repository call", async () => {
    const { f } = await sharedNetwork();
    const epoch = await takeRestoreGeneration(f);
    expect(await runReclaim(f)).toBe("done");
    expect((await reconcile(f, epoch)).verified).toBe(true);
    await inRepo(env.REPO.getByName(f.id), (repo) => {
      const check = repo.checkEpoch.bind(repo);
      repo.checkEpoch = async () => {
        await check();
        await env.DIRECTORY.prepare("UPDATE repos SET state = 'deleting' WHERE id = ?")
          .bind(f.id)
          .run();
      };
    });
    const path = `/admin/repos/${f.id}/restore/reconciliation?expected_epoch=${epoch}`;
    expect(await json(api("GET", path, admin.token))).toMatchObject({
      status: 200,
      body: { verified: false, unverified: ["repository_deleted"] },
    });
  });

  it("verifies a restored fork only once its reclaim job has run", async () => {
    const { f, networkId, shared } = await sharedNetwork();
    const never = await reconcile(f, 1);
    expect(never).toMatchObject({ reclaim: null, verified: false, next: null });
    expect(never.unverified).toContain("reclaim_unfinished");
    expect(never.packs.every((p) => p.ok)).toBe(true);

    const epoch = await takeRestoreGeneration(f);
    const queued = await reconcile(f, epoch);
    expect(queued.reclaim).toMatchObject({ state: "queued", failures: 0, epochGen: epoch });
    expect(queued).toMatchObject({ epochGen: epoch, verified: false });
    expect(queued.unverified).toEqual(["reclaim_unfinished"]);

    expect(await runReclaim(f)).toBe("done");
    const page = await reconcile(f, epoch);
    expect(page.reclaim?.state).toBe("done");
    expect(page.networks).toEqual([
      { networkId, available: true, recorded: true, member: "active", paused: false },
    ]);
    expect(page.packs.map((p) => p.packId)).toEqual(shared);
    for (const pack of page.packs)
      expect(pack).toMatchObject({ networkId, origin: "borrowed", ok: true, problems: [] });
    expect(page).toMatchObject({ verified: true, unverified: [] });
  });

  it("an earlier restore's finished reclaim does not verify a later generation", async () => {
    const { f } = await sharedNetwork();
    const first = await takeRestoreGeneration(f);
    expect(await runReclaim(f)).toBe("done");
    expect((await reconcile(f, first)).verified).toBe(true);
    // The next restore's advance, which this object (and its finished reclaim) has not taken.
    const second = await allocateEpoch(env.DIRECTORY, f.id);
    const page = await reconcile(f, second);
    expect(page).toMatchObject({
      epochGen: first,
      reclaim: { state: "done", epochGen: first },
      verified: false,
    });
    expect(page.unverified).toEqual(["epoch_mismatch", "reclaim_unfinished"]);
  });

  it("never verifies a restored repository that was deleted, whose generation take queues no reclaim", async () => {
    const { f } = await sharedNetwork();
    const first = await takeRestoreGeneration(f);
    expect(await runReclaim(f)).toBe("done");
    expect((await reconcile(f, first)).verified).toBe(true);
    // Deleted since: the next restore's object (the bookmark holds the finished reclaim)
    // takes the generation into its deletion.
    await env.DIRECTORY.prepare("UPDATE repos SET state = 'deleting' WHERE id = ?")
      .bind(f.id)
      .run();
    const second = await takeRestoreGeneration(f);
    const page = await reconcile(f, second);
    expect(page).toMatchObject({
      epochGen: second,
      reclaim: { state: "done", epochGen: first },
      verified: false,
    });
    expect(page.unverified).toEqual(["repository_deleted", "reclaim_unfinished"]);
  });

  it("never verifies a repository the directory marks deleting before its object is frozen", async () => {
    const { f } = await sharedNetwork();
    const epoch = await takeRestoreGeneration(f);
    expect(await runReclaim(f)).toBe("done");
    const path = `/admin/repos/${f.id}/restore/reconciliation?expected_epoch=${epoch}`;
    const page = () =>
      json<{ verified: boolean; unverified: string[]; packs: { ok: boolean }[] }>(
        api("GET", path, admin.token),
      );
    expect((await page()).body).toMatchObject({ verified: true, unverified: [] });
    // The deletion's first step, before its prepare step freezes the object.
    await env.DIRECTORY.prepare("UPDATE repos SET state = 'deleting' WHERE id = ?")
      .bind(f.id)
      .run();
    expect(await inRepo(env.REPO.getByName(f.id), (r: RepoDO) => r.events.isDeleted())).toBe(false);
    const after = await page();
    expect(after.body.packs.every((p) => p.ok)).toBe(true);
    expect(after.body).toMatchObject({ verified: false, unverified: ["repository_deleted"] });
  });

  it("counts a reclaim's failures while it retries, and none once it is done", async () => {
    const { f } = await sharedNetwork();
    const epoch = await takeRestoreGeneration(f);
    let refused = false;
    const flaky = (id: string): ReclaimNetwork => ({
      claim: async (input) => {
        if (!refused) {
          refused = true;
          throw new Error("unreachable");
        }
        return env.NETWORK.getByName(id).claim(input);
      },
    });
    expect(await runReclaim(f, flaky)).toBe("queued");
    expect((await reconcile(f, epoch)).reclaim).toMatchObject({ state: "queued", failures: 1 });
    expect(await runReclaim(f, flaky)).toBe("done");
    const page = await reconcile(f, epoch);
    expect(page.reclaim).toMatchObject({ state: "done", failures: 0 });
    expect(page.verified).toBe(true);
  });

  it("a deletion pending at the restore is reported, and gone once the reclaim has claimed the pack", async () => {
    const { p, f, networkId, shared } = await sharedNetwork();
    const [packId] = shared as [string];
    // Claims given up after the restore point: the pack is condemned, its deletion pending.
    for (const repoId of [p.id, f.id])
      await inNetwork(networkId, (n) =>
        n.releaseClaims({ networkId, repoId, releases: [{ packId, upTo: 0 }] }),
      );
    const epoch = await takeRestoreGeneration(f);
    const before = await reconcile(f, epoch);
    expect(problemsOf(before)[packId]).toEqual(["deletion_pending", "not_claimed"]);
    expect(before.verified).toBe(false);

    expect(await runReclaim(f)).toBe("done");
    const after = await reconcile(f, epoch);
    expect(problemsOf(after)[packId]).toEqual([]);
    expect(after.verified).toBe(true);
    expect((await inNetwork(networkId, (n) => n.status())).deletions).toEqual([]);
  });

  it("reports packs the network deleted or is deleting, and bytes missing from the bucket", async () => {
    const { p, f, networkId, shared } = await sharedNetwork();
    const [deleted, fenced, noIdx] = shared as [string, string, string];
    for (const packId of [deleted, fenced])
      for (const repoId of [p.id, f.id])
        await inNetwork(networkId, (n) =>
          n.releaseClaims({ networkId, repoId, releases: [{ packId, upTo: 0 }] }),
        );
    await inNetwork(networkId, (n) => {
      n.registry.fence(deleted);
      n.registry.markDeleted(deleted);
      n.registry.fence(fenced);
    });
    await env.GIT.delete([
      packObjectKey(networkId, deleted, "pack"),
      packObjectKey(networkId, deleted, "idx"),
      packObjectKey(networkId, noIdx, "idx"),
    ]);
    const epoch = await takeRestoreGeneration(f);
    expect(await runReclaim(f)).toBe("done");
    const page = await reconcile(f, epoch);
    expect(problemsOf(page)).toEqual({
      [deleted]: ["pack_missing", "idx_missing", "network_deleted"],
      [fenced]: ["deletion_fenced", "not_claimed"],
      [noIdx]: ["idx_missing"],
    });
    expect(page).toMatchObject({ verified: false, unverified: ["pack_problems"] });
  });

  it("pages through the view with `after` and `next`", async () => {
    const { f, shared } = await sharedNetwork();
    const epoch = await takeRestoreGeneration(f);
    expect(await runReclaim(f)).toBe("done");
    const seen: string[] = [];
    let after: string | undefined;
    for (let i = 0; i < 10; i++) {
      const page = await reconcile(f, epoch, {
        limit: 1,
        ...(after === undefined ? {} : { after }),
      });
      expect(page.packs.length).toBe(1);
      expect(page.verified).toBe(true);
      seen.push(...page.packs.map((p) => p.packId));
      if (page.next === null) break;
      after = page.next;
    }
    expect(seen).toEqual(shared);
  });

  it("verifies a repository never forked: its own packs need no network", async () => {
    const r = await createRepo(owner.principalId);
    const packs = await loadFixture(r.stub, fx.repo);
    // As taking a restore generation queues it (this test repository has no identity to
    // adopt one, so it runs at the generation it started with).
    const epochGen = await inRepo(r.stub, (repo: RepoDO) => {
      const at = repo.events.epochGen();
      repo.git.context.storage.transactionSync(() => reclaimAfterRestore(repo.git, at));
      return at;
    });
    expect(await runReclaim(r)).toBe("done");
    const page = await reconcile(r, epochGen);
    expect(page.networks).toMatchObject([{ available: true, recorded: false, member: null }]);
    expect(page.packs.map((p) => p.packId)).toEqual([...packs].sort());
    for (const pack of page.packs) expect(pack).toMatchObject({ origin: "own", ok: true });
    expect(page.verified).toBe(true);
  });
});
