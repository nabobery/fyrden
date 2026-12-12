// Restore holds on a fork network: while any repository's hold stands, the
// collection and the deletion job do no work at all; placing a hold drops a
// collection in progress and lifts its fence; slices that were awaiting when
// it landed stop before they decide, fence or delete anything; lifting the
// last hold starts a new collection and runs the pending deletions.

import { env } from "cloudflare:workers";
import { newPackId } from "@fyrden/adapters-cloudflare/git";
import { createIdFactory, secureRandomBytes } from "@fyrden/domain";
import { uniqueId } from "@fyrden/testing";
import { beforeAll, describe, expect, inject, it } from "vitest";
import type { NetworkDO } from "../src/do/NetworkDO.js";
import {
  NETWORK_DEFAULTS,
  NETWORK_DELETE_JOB_ID,
  NETWORK_GC_JOB_ID,
  PAUSED_RECHECK_MS,
} from "../src/network/runtime.js";
import type { ViewPack } from "../src/network/types.js";
import { loadFixture } from "./helpers/fetch-repo.js";
import { DAY } from "./helpers/gc.js";
import { createRepo } from "./helpers/git-http.js";
import { advance, runJob, setPolicy } from "./helpers/maintenance.js";
import {
  advanceNetwork,
  fork,
  inNetwork,
  type Owner,
  runDetach,
  runNetworkJob,
} from "./helpers/network.js";
import { principalWithToken } from "./helpers/principals.js";
import { inRepo, signal } from "./helpers/repo-git.js";

const fx = inject("gcFixtures");
const CLOCK_AHEAD = 100 * 365 * DAY;

let owner: Owner;
beforeAll(async () => {
  owner = await principalWithToken("user", "git");
});

async function expectStored(networkId: string, packId: string, present: boolean) {
  for (const suffix of ["pack", "idx"]) {
    const key = `net/${networkId}/p/${packId}.${suffix}`;
    expect((await env.GIT.head(key)) !== null, key).toBe(present);
  }
}

/** P (three packs) and its fork F sharing them, every clock far ahead (only the test runs jobs). */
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
  return { p, f, networkId, shared };
}

/** Both members stop reading the shared packs; the network condemns all three. */
async function releasedByAll() {
  const net = await sharedNetwork();
  const { p, f, networkId } = net;
  const detached = await inNetwork(networkId, (n) => n.detach({ networkId, repoId: f.id }));
  if (!detached.ok) throw new Error(detached.error);
  expect(await runDetach(f.stub)).toBe("done");
  await runJob(f.stub, "retire-packs");
  await setPolicy(p.stub, { geometricFactor: 1000 });
  await runJob(p.stub, "repack");
  await runJob(p.stub, "retire-packs");
  await advance(p.stub, 31 * DAY);
  await runJob(p.stub, "retire-packs");
  const status = await inNetwork(networkId, (n) => n.status());
  for (const id of net.shared)
    expect(status.packs.find((x) => x.packId === id)).toMatchObject({ state: "condemned" });
  return net;
}

/** A pack only the network knows (no member's view holds it), shared and claimed by `claimants`. */
function sharePhantom(n: NetworkDO, writer: string, claimants: string[]): string {
  const packId = newPackId();
  const pack: ViewPack = {
    packId,
    networkId: n.registry.networkId() ?? "",
    r2Key: "",
    kind: "",
    origin: "own",
    bytes: 1,
    objectCount: null,
    unitId: null,
    createdAt: 0,
  };
  n.registry.share([pack], () => writer, claimants);
  return packId;
}

const hold = (networkId: string, repoId: string) =>
  inNetwork(networkId, (n) => {
    const answer = n.pauseGc({ networkId, repoId });
    if (!answer.ok) throw new Error(answer.error);
    return answer.status;
  });

const lift = (networkId: string, repoId: string) =>
  inNetwork(networkId, (n) => {
    const answer = n.resumeGc({ networkId, repoId });
    if (!answer.ok) throw new Error(answer.error);
    return answer.status;
  });

const jobRow = (networkId: string, jobId: string) =>
  inNetwork(networkId, (n) => ({
    now: n.context.now(),
    row: n.context.storage.sql
      .exec<{ state: string; next_run_at: number; claim: number; cursor: ArrayBuffer | null }>(
        "SELECT state, next_run_at, claim, cursor FROM jobs WHERE job_id = ?",
        jobId,
      )
      .toArray()[0],
  }));

const tracked = <T>(promise: Promise<T>) => {
  const state = { done: false, error: undefined as unknown };
  const settled = promise.then(
    () => {
      state.done = true;
    },
    (error) => {
      state.done = true;
      state.error = error;
    },
  );
  return { state, settled };
};

describe("restore holds on a fork network", () => {
  it("defer both jobs: an alarm asks no member, condemns, fences and deletes nothing", async () => {
    const { p, networkId, shared } = await releasedByAll();
    const phantom = await inNetwork(networkId, (n) => sharePhantom(n, p.id, []));
    await advanceNetwork(networkId, 31 * DAY);
    const asked: string[] = [];
    await inNetwork(networkId, (n) => {
      n.hooks = {
        onMarkMember: (_, repoId) => {
          asked.push(`mark ${repoId}`);
        },
        beforeAck: (repoId) => {
          asked.push(`ack ${repoId}`);
        },
        beforeDelete: (packId) => {
          asked.push(`delete ${packId}`);
        },
      };
    });
    const status = await hold(networkId, p.id);
    expect(status).toMatchObject({ paused: true, holdCount: 1, settled: true });
    await inNetwork(networkId, async (n) => {
      n.startGc();
      await n.alarm();
    });
    expect(asked).toEqual([]);
    const after = await inNetwork(networkId, (n) => n.status());
    expect(after.gc).toMatchObject({ epoch: 0, phase: "idle", fence: false });
    // The phantom nobody claims stays shared: no epoch decided anything.
    expect(after.packs.find((x) => x.packId === phantom)?.state).toBe("shared");
    for (const d of after.deletions) expect(d.deletingSince).toBeNull();
    for (const id of shared) await expectStored(networkId, id, true);
    for (const jobId of [NETWORK_GC_JOB_ID, NETWORK_DELETE_JOB_ID]) {
      const { now, row } = await jobRow(networkId, jobId);
      expect(row?.state).toBe("queued");
      expect(row?.next_run_at).toBeGreaterThanOrEqual(now + PAUSED_RECHECK_MS - 60_000);
    }

    // Lifted, the deletions run and the collection condemns the phantom.
    await lift(networkId, p.id);
    await inNetwork(networkId, (n) => {
      n.hooks = {};
    });
    expect(await runNetworkJob(networkId, "delete")).toBe("done");
    for (const id of shared) await expectStored(networkId, id, false);
    await runNetworkJob(networkId, "gc");
    const done = await inNetwork(networkId, (n) => n.status());
    expect(done.gc.epoch).toBe(1);
    expect(done.packs.find((x) => x.packId === phantom)?.state).toBe("condemned");
  });

  it("placed while a deletion past its fence waits to delete its bytes: they survive until the hold is lifted", async () => {
    const { networkId, shared } = await releasedByAll();
    // Deletions go in pack id order: the first is fenced, then waits here.
    const [first] = [...shared].sort() as [string];
    const entered = signal();
    const release = signal();
    const swept: string[] = [];
    let suspended = false;
    await inNetwork(networkId, (n) => {
      n.hooks = {
        beforeSweepDelete: (keys) => {
          swept.push(...keys);
        },
        whileDeleting: async (packId) => {
          if (suspended || packId !== first) return;
          suspended = true;
          entered.open();
          await release.wait();
        },
      };
    });
    await advanceNetwork(networkId, 31 * DAY);
    const deletion = tracked(runNetworkJob(networkId, "delete", { max: 1 }));
    await entered.wait();
    const holder = uniqueId("rep");
    const status = await hold(networkId, holder);
    expect(status.deletions).toMatchObject({ fenced: [first], fencedCount: 1 });
    release.open();
    await deletion.settled;
    expect(deletion.state.error).toBeUndefined();
    await expectStored(networkId, first, true);
    const held = await inNetwork(networkId, (n) => n.status());
    expect(held.packs.find((x) => x.packId === first)?.state).toBe("condemned");
    expect(held.deletions.find((d) => d.packId === first)?.deletingSince).not.toBeNull();

    await lift(networkId, holder);
    await inNetwork(networkId, (n) => n.alarm());
    await expectStored(networkId, first, false);
    for (const suffix of ["pack", "idx"])
      expect(swept).not.toContain(`net/${networkId}/p/${first}.${suffix}`);
    const lifted = await inNetwork(networkId, (n) => n.status());
    expect(lifted.packs.find((x) => x.packId === first)?.state).toBe("deleted");
    expect(lifted.deletions.find((d) => d.packId === first)).toBeUndefined();
  });

  it("placed during a mark, drops it and lifts its fence: a fork goes ahead, and the held slice decides nothing", async () => {
    const { p, f, networkId } = await sharedNetwork();
    const phantom = await inNetwork(networkId, (n) => sharePhantom(n, p.id, [p.id]));
    const entered = signal();
    const release = signal();
    await inNetwork(networkId, (n) => {
      n.policy = { ...NETWORK_DEFAULTS, fenceWaitMs: 0 };
      n.hooks = {
        onMarkMember: async (_, repoId) => {
          if (repoId !== p.id) return;
          entered.open();
          await release.wait();
        },
      };
    });
    const gc = tracked(runNetworkJob(networkId, "gc", { max: 1 }));
    await entered.wait();
    expect((await inNetwork(networkId, (n) => n.status())).gc).toMatchObject({
      phase: "mark",
      fence: true,
    });
    const status = await hold(networkId, p.id);
    expect(status.gc).toMatchObject({ epoch: 1, phase: "idle", fence: false });
    expect(status.jobs.gc?.state).toBe("queued");
    // No fence: a fork is created while the slice is still held (a fence would refuse it now).
    const { repo: g } = await fork(owner, f, owner);
    const snapshots: unknown[] = [];
    await inNetwork(networkId, (n) => {
      const metrics = n.context.metrics as { count: (...args: unknown[]) => void };
      const original = metrics.count;
      metrics.count = (...args: unknown[]) => {
        if ((args[1] as { method?: string } | undefined)?.method === "networkSnapshot")
          snapshots.push(args[1]);
        return original.apply(metrics, args);
      };
    });
    release.open();
    await gc.settled;
    expect(gc.state.error).toBeUndefined();
    expect(snapshots).toEqual([]);
    const after = await inNetwork(networkId, (n) => n.status());
    expect(after.gc).toMatchObject({ epoch: 1, phase: "idle", fence: false });
    expect(after.members.find((m) => m.repoId === g.id)?.state).toBe("active");
    expect(after.packs.find((x) => x.packId === phantom)).toMatchObject({
      state: "shared",
      claims: [p.id],
    });
    expect(after.deletions).toEqual([]);
  });

  it("placed while the last member is asked: the decision does not run, and no claim is released", async () => {
    const { p, f, networkId } = await sharedNetwork();
    const phantom = await inNetwork(networkId, (n) => sharePhantom(n, p.id, [p.id]));
    const entered = signal();
    const release = signal();
    await inNetwork(networkId, (n) => {
      n.hooks = {
        onMarkMember: async (_, repoId) => {
          if (repoId !== f.id) return;
          entered.open();
          await release.wait();
        },
      };
    });
    const gc = tracked(runNetworkJob(networkId, "gc", { max: 1 }));
    await entered.wait();
    await hold(networkId, uniqueId("rep"));
    release.open();
    await gc.settled;
    expect(gc.state.error).toBeUndefined();
    const after = await inNetwork(networkId, (n) => n.status());
    expect(after.gc).toMatchObject({ epoch: 1, phase: "idle", fence: false });
    expect(after.packs.find((x) => x.packId === phantom)).toMatchObject({
      state: "shared",
      claims: [p.id],
    });
    expect(after.deletions).toEqual([]);
  });

  it("placed as a deletion is about to fence: the fence stays down, and a claim still saves the pack", async () => {
    const { p, networkId, shared } = await releasedByAll();
    const entered = signal();
    const release = signal();
    await inNetwork(networkId, (n) => {
      n.hooks = {
        beforeDelete: async () => {
          entered.open();
          await release.wait();
        },
      };
    });
    await advanceNetwork(networkId, 31 * DAY);
    const deletion = tracked(runNetworkJob(networkId, "delete", { max: 1 }));
    await entered.wait();
    await hold(networkId, uniqueId("rep"));
    release.open();
    await deletion.settled;
    expect(deletion.state.error).toBeUndefined();
    const status = await inNetwork(networkId, (n) => n.status());
    expect(status.deletions.map((d) => d.packId).sort()).toEqual([...shared].sort());
    for (const d of status.deletions) expect(d.deletingSince).toBeNull();
    for (const id of shared) await expectStored(networkId, id, true);
    const [kept] = shared as [string];
    expect(
      await inNetwork(networkId, (n) => n.claim({ networkId, repoId: p.id, packIds: [kept] })),
    ).toMatchObject({ ok: true, gone: [] });
    expect(
      (await inNetwork(networkId, (n) => n.status())).packs.find((x) => x.packId === kept),
    ).toMatchObject({ state: "shared", claims: [p.id] });
  });

  it("placed as the sweep is about to delete: nothing is deleted", async () => {
    const { networkId } = await sharedNetwork();
    const orphan = `net/${networkId}/p/${newPackId()}.pack`;
    await env.GIT.put(orphan, new Uint8Array([1, 2, 3]));
    const entered = signal();
    const release = signal();
    await inNetwork(networkId, (n) => {
      n.hooks = {
        beforeSweepDelete: async (keys) => {
          if (!keys.includes(orphan)) return;
          entered.open();
          await release.wait();
        },
      };
    });
    const gc = tracked(runNetworkJob(networkId, "gc"));
    await entered.wait();
    await hold(networkId, uniqueId("rep"));
    release.open();
    await gc.settled;
    expect(gc.state.error).toBeUndefined();
    expect(await env.GIT.head(orphan)).not.toBeNull();
  });

  it("a member's view answered after a hold was placed and lifted records no claim", async () => {
    const { p, f, networkId, shared } = await sharedNetwork();
    const [dropped] = [...shared].sort() as [string];
    const entered = signal();
    const release = signal();
    await inNetwork(networkId, (n) => {
      n.hooks = {
        onMemberView: async (epoch, repoId) => {
          if (epoch !== 1 || repoId !== f.id) return;
          entered.open();
          await release.wait();
        },
      };
    });
    const stale = tracked(runNetworkJob(networkId, "gc", { max: 1 }));
    await entered.wait();
    // F stops holding `dropped`; the answer on its way still names it.
    await inRepo(f.stub, (r) => {
      r.git.context.storage.sql.exec(
        "UPDATE packs SET state = 'pending' WHERE pack_id = ?",
        dropped,
      );
    });
    const holder = uniqueId("rep");
    await hold(networkId, holder);
    await lift(networkId, holder);
    expect(await runNetworkJob(networkId, "gc")).toBe("scheduled");
    const fresh = await inNetwork(networkId, (n) => n.status());
    expect(fresh.gc).toMatchObject({ epoch: 2, phase: "idle" });
    expect(fresh.packs.find((x) => x.packId === dropped)?.claims).toEqual([p.id]);
    release.open();
    await stale.settled;
    expect(stale.state.error).toBeUndefined();
    const after = await inNetwork(networkId, (n) => n.status());
    expect(after.packs.find((x) => x.packId === dropped)?.claims).toEqual([p.id]);
    expect(after.gc).toMatchObject({ epoch: 2, phase: "idle", fence: false });
  });

  it("an acknowledgement answered while a hold stands is dropped, and its member asked again once lifted", async () => {
    const { networkId } = await releasedByAll();
    const asks: string[] = [];
    const entered = signal();
    const release = signal();
    await inNetwork(networkId, (n) => {
      n.hooks = {
        afterAck: async (repoId, [packId]) => {
          asks.push(`${packId} ${repoId}`);
          if (asks.length > 1) return;
          entered.open();
          await release.wait();
        },
      };
    });
    const deletion = tracked(runNetworkJob(networkId, "delete", { max: 1 }));
    await entered.wait();
    const holder = uniqueId("rep");
    await hold(networkId, holder);
    release.open();
    await deletion.settled;
    expect(deletion.state.error).toBeUndefined();
    const [first] = asks as [string];
    const [packId, repoId] = first.split(" ") as [string, string];
    const pending = async () =>
      (await inNetwork(networkId, (n) => n.registry.deletion(packId)))?.acksPending ?? [];
    expect(asks).toEqual([first]);
    expect(await pending()).toContain(repoId);
    const { now, row } = await jobRow(networkId, NETWORK_DELETE_JOB_ID);
    expect(row?.next_run_at).toBeGreaterThanOrEqual(now + PAUSED_RECHECK_MS - 60_000);

    await lift(networkId, holder);
    await runNetworkJob(networkId, "delete");
    expect(asks.filter((a) => a === first)).toHaveLength(2);
    expect(await pending()).not.toContain(repoId);
  });

  it("an acknowledgement answered after a hold was placed and lifted is dropped, and its member asked again", async () => {
    const { networkId } = await releasedByAll();
    const asks: string[] = [];
    const entered = signal();
    const release = signal();
    await inNetwork(networkId, (n) => {
      n.hooks = {
        afterAck: async (repoId, [packId]) => {
          asks.push(`${packId} ${repoId}`);
          if (asks.length > 1) return;
          entered.open();
          await release.wait();
        },
      };
    });
    const deletion = tracked(runNetworkJob(networkId, "delete", { max: 1 }));
    await entered.wait();
    const holder = uniqueId("rep");
    await hold(networkId, holder);
    await lift(networkId, holder);
    release.open();
    await deletion.settled;
    expect(deletion.state.error).toBeUndefined();
    await runNetworkJob(networkId, "delete");
    const [first] = asks as [string];
    const [packId, repoId] = first.split(" ") as [string, string];
    // Once dropped, once recorded.
    expect(asks.filter((a) => a === first)).toHaveLength(2);
    expect(
      (await inNetwork(networkId, (n) => n.registry.deletion(packId)))?.acksPending ?? [],
    ).not.toContain(repoId);
  });

  it("are counted per repository: the first lift keeps the network held, the last starts a new collection and the deletions", async () => {
    const { p, f, networkId } = await sharedNetwork();
    const condemned = await inNetwork(networkId, (n) => {
      const packId = sharePhantom(n, p.id, []);
      n.registry.condemn([packId], n.policy.retentionMs);
      return packId;
    });
    await runNetworkJob(networkId, "gc");
    const before = await jobRow(networkId, NETWORK_GC_JOB_ID);
    const first = await hold(networkId, p.id);
    const again = await hold(networkId, p.id);
    expect(again.holds).toEqual(first.holds);
    await hold(networkId, f.id);
    const one = await lift(networkId, p.id);
    expect(one).toMatchObject({ paused: true, holdCount: 1, holds: [{ repoId: f.id }] });
    expect((await jobRow(networkId, NETWORK_GC_JOB_ID)).row).toEqual(before.row);
    expect((await jobRow(networkId, NETWORK_DELETE_JOB_ID)).row).toBeUndefined();

    const last = await lift(networkId, f.id);
    expect(last).toMatchObject({ paused: false, holdCount: 0 });
    const gcJob = await jobRow(networkId, NETWORK_GC_JOB_ID);
    expect(gcJob.row).toMatchObject({ state: "queued", cursor: null });
    expect(gcJob.row?.next_run_at).toBeLessThanOrEqual(gcJob.now);
    const deleteJob = await jobRow(networkId, NETWORK_DELETE_JOB_ID);
    expect(deleteJob.row?.state).toBe("queued");
    expect(deleteJob.row?.next_run_at).toBeLessThanOrEqual(deleteJob.now);
    expect(last.deletions.pending).toEqual([condemned]);
    // Lifting again changes nothing.
    await lift(networkId, f.id);
    expect((await jobRow(networkId, NETWORK_GC_JOB_ID)).row).toEqual(gcJob.row);
    await runNetworkJob(networkId, "gc");
    expect((await inNetwork(networkId, (n) => n.status())).gc.epoch).toBe(2);
  });

  it("report the jobs as unsettled while an alarm runs a slice", async () => {
    const { p, networkId } = await sharedNetwork();
    const entered = signal();
    const release = signal();
    await inNetwork(networkId, (n) => {
      n.hooks = {
        onMarkMember: async () => {
          entered.open();
          await release.wait();
        },
      };
    });
    const alarm = tracked(
      inNetwork(networkId, async (n) => {
        n.startGc();
        await n.alarm();
      }),
    );
    await entered.wait();
    const during = await inNetwork(networkId, (n) => n.gcPauseStatus({ networkId, repoId: p.id }));
    expect(during).toMatchObject({ ok: true, status: { settled: false, member: "active" } });
    release.open();
    await alarm.settled;
    expect(alarm.state.error).toBeUndefined();
    const after = await inNetwork(networkId, (n) => n.gcPauseStatus({ networkId, repoId: p.id }));
    expect(after).toMatchObject({ ok: true, status: { settled: true } });
  });

  it("leave a network never forked unrecorded, and refuse another network's id", async () => {
    const networkId = createIdFactory(Date.now, secureRandomBytes)("net");
    const repoId = uniqueId("rep");
    const status = await hold(networkId, repoId);
    expect(status).toMatchObject({ networkId: null, member: null, paused: true });
    expect(await inNetwork(networkId, (n) => n.registry.networkId())).toBeUndefined();
    expect(
      await inNetwork(networkId, (n) => n.claim({ networkId, repoId, packIds: [newPackId()] })),
    ).toEqual({ ok: true, gone: [], seq: 0 });
    expect(await lift(networkId, repoId)).toMatchObject({ paused: false });
    expect((await jobRow(networkId, NETWORK_GC_JOB_ID)).row).toBeUndefined();

    const { networkId: other } = await sharedNetwork();
    expect(await inNetwork(other, (n) => n.pauseGc({ networkId, repoId }))).toMatchObject({
      ok: false,
      code: "not_found",
    });
    expect(
      await inNetwork(other, (n) => n.pauseGc({ networkId: "not-a-network", repoId })),
    ).toMatchObject({ ok: false, code: "not_found" });
  });
});
