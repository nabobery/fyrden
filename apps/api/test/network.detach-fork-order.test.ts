// No fork is created across the start of a detach. Race orders are put in
// place with the network object's fork hooks; states the earlier guards
// prevent are written by hand to reach the later ones.

import { env } from "cloudflare:workers";
import { uniqueId } from "@fyrden/testing";
import { beforeAll, describe, expect, inject, it } from "vitest";
import {
  NETWORK_DEFAULTS,
  NETWORK_DELETE_JOB_ID,
  NETWORK_GC_JOB_ID,
} from "../src/network/runtime.js";
import { loadFixture } from "./helpers/fetch-repo.js";
import { createRepo, type TestRepo } from "./helpers/git-http.js";
import {
  advanceNetwork,
  fork,
  inNetwork,
  type Owner,
  runDetach,
  runNetworkJob,
} from "./helpers/network.js";
import { principalWithToken } from "./helpers/principals.js";
import { inRepo, newNetworkId, signal } from "./helpers/repo-git.js";

const fx = inject("gcFixtures");
const PAST_JOIN = NETWORK_DEFAULTS.joiningTtlMs + 1;
const DAY = 24 * 60 * 60 * 1000;

let owner: Owner;
beforeAll(async () => {
  owner = await principalWithToken("user", "git");
});

async function parent(): Promise<{ p: TestRepo; networkId: string }> {
  const p = await createRepo(owner.principalId);
  await loadFixture(p.stub, fx.repo, { allReachable: false });
  return { p, networkId: await inRepo(p.stub, ({ git }) => git.networkId()) };
}

const tracked = <T>(promise: Promise<T>) => {
  const state = { done: false, value: undefined as T | undefined, error: undefined as unknown };
  const settled = promise.then(
    (value) => {
      state.done = true;
      state.value = value;
    },
    (error) => {
      state.done = true;
      state.error = error;
    },
  );
  return { state, settled };
};

/**
 * Pauses fork creation in the network object at `stage`: before the parent
 * exports, or after it exported and before the network records the packs.
 * `paused` opens there, with the fork's id; `release` lets it go on.
 */
async function pauseFork(networkId: string, stage: "beforeForkExport" | "beforeForkShare") {
  const paused = signal();
  const release = signal();
  const forks: string[] = [];
  await inNetwork(networkId, (n) => {
    n.hooks = {
      [stage]: async (forkRepoId: string) => {
        forks.push(forkRepoId);
        paused.open();
        await release.wait();
      },
    };
  });
  return { paused, release, forkId: () => forks[0] as string };
}

const detach = (networkId: string, repoId: string) =>
  inNetwork(networkId, (n) => n.detach({ networkId, repoId }));

async function traces(networkId: string, p: TestRepo, forkId: string) {
  const status = await inNetwork(networkId, (n) => n.status());
  const leases = await inRepo(
    p.stub,
    ({ git }) =>
      git.context.storage.sql
        .exec<{ n: number }>("SELECT count(*) AS n FROM leases WHERE holder = ?", `fork:${forkId}`)
        .one().n,
  );
  const row = await env.DIRECTORY.prepare("SELECT id FROM repos WHERE id = ?").bind(forkId).first();
  return {
    member: status.members.find((m) => m.repoId === forkId)?.state ?? null,
    claims: status.packs.filter((pack) => pack.claims.includes(forkId)).length,
    leases,
    published: row !== null,
  };
}

const nothingLeft = { member: null, claims: 0, leases: 0, published: false };

describe("detach and fork creation", () => {
  it("a detach while a fork of the repository is joining is refused as busy; the fork then completes and the detach goes ahead", async () => {
    const { p, networkId } = await parent();
    const { paused, release } = await pauseFork(networkId, "beforeForkShare");
    const forked = tracked(fork(owner, p, owner));
    await Promise.race([paused.wait(), forked.settled]);
    expect(forked.state.done).toBe(false);

    const refused = await detach(networkId, p.id);
    expect(refused).toMatchObject({ ok: false, code: "network_busy" });
    const during = await inNetwork(networkId, (n) => n.status());
    expect(during.members.find((m) => m.repoId === p.id)?.state).toBe("active");
    expect(await inRepo(p.stub, ({ git }) => git.networkId())).toBe(networkId);

    release.open();
    await forked.settled;
    expect(forked.state.error).toBeUndefined();
    const forkId = forked.state.value?.repo.id as string;
    const after = await inNetwork(networkId, (n) => n.status());
    expect(after.members.find((m) => m.repoId === forkId)?.state).toBe("active");
    for (const pack of after.packs) expect(pack.claims).toContain(forkId);

    const detached = await detach(networkId, p.id);
    expect(detached.ok).toBe(true);
    expect(await runDetach(p.stub)).toBe("done");
  });

  it("a joining fork of another member does not hold a detach up", async () => {
    const { p, networkId } = await parent();
    const { repo: f } = await fork(owner, p, owner);
    const { paused, release } = await pauseFork(networkId, "beforeForkShare");
    const grandchild = tracked(fork(owner, f, owner));
    await Promise.race([paused.wait(), grandchild.settled]);
    expect(grandchild.state.done).toBe(false);

    const detached = await detach(networkId, p.id);
    expect(detached.ok).toBe(true);

    release.open();
    await grandchild.settled;
    expect(grandchild.state.error).toBeUndefined();
  });

  it("a fork whose join expired in an idle network is reaped, with its claims, and the detach goes ahead", async () => {
    const { p, networkId } = await parent();
    const crashed = uniqueId("rep");
    // A fork that joined, exported and recorded its claims, then stopped (nothing aborted it).
    const begun = await inNetwork(networkId, (n) =>
      n.beginFork({ networkId, parentRepoId: p.id, forkRepoId: crashed }),
    );
    expect(begun.ok).toBe(true);
    const before = await inNetwork(networkId, (n) => n.status());
    expect(before.members.find((m) => m.repoId === crashed)?.state).toBe("joining");
    expect(before.packs.some((pack) => pack.claims.includes(crashed))).toBe(true);

    expect(await detach(networkId, p.id)).toMatchObject({ ok: false, code: "network_busy" });

    await advanceNetwork(networkId, PAST_JOIN);
    const detached = await detach(networkId, p.id);
    expect(detached.ok).toBe(true);
    const after = await inNetwork(networkId, (n) => n.status());
    expect(after.members.map((m) => [m.repoId, m.state])).toEqual([[p.id, "detaching"]]);
    for (const pack of after.packs) expect(pack.claims).not.toContain(crashed);
  });

  it("starting a fork schedules a collection for when its join expires, which reaps a fork that never finished", async () => {
    const { p, networkId } = await parent();
    const crashed = uniqueId("rep");
    const begun = await inNetwork(networkId, (n) =>
      n.beginFork({ networkId, parentRepoId: p.id, forkRepoId: crashed }),
    );
    expect(begun.ok).toBe(true);
    const scheduled = await inNetwork(networkId, (n) => ({
      state: n.jobs.get(NETWORK_GC_JOB_ID)?.state,
      at: n.context.storage.sql
        .exec<{ at: number }>(
          "SELECT next_run_at AS at FROM jobs WHERE job_id = ?",
          NETWORK_GC_JOB_ID,
        )
        .toArray()[0]?.at,
      expires: (n.registry.member(crashed)?.joinedAt ?? 0) + n.policy.joiningTtlMs,
    }));
    expect(scheduled.state).toBe("queued");
    expect(scheduled.at).toBe(scheduled.expires);

    await advanceNetwork(networkId, PAST_JOIN);
    await runNetworkJob(networkId, "gc");
    const after = await inNetwork(networkId, (n) => n.status());
    expect(after.members.some((m) => m.repoId === crashed)).toBe(false);
    expect(await detach(networkId, p.id)).toMatchObject({ ok: true });
  });

  it("a fork reaped by the collection while its parent exports claims nothing and releases the parent's lease", async () => {
    const { p, networkId } = await parent();
    const { paused, release, forkId } = await pauseFork(networkId, "beforeForkShare");
    const forked = tracked(fork(owner, p, owner));
    await Promise.race([paused.wait(), forked.settled]);
    expect(forked.state.done).toBe(false);
    expect((await traces(networkId, p, forkId())).leases).toBe(1);

    await advanceNetwork(networkId, PAST_JOIN);
    await runNetworkJob(networkId, "gc");
    expect((await inNetwork(networkId, (n) => n.status())).members.map((m) => m.repoId)).toEqual([
      p.id,
    ]);

    release.open();
    await forked.settled;
    expect(String(forked.state.error)).toMatch(/network_busy/);
    expect(await traces(networkId, p, forkId())).toEqual(nothingLeft);
  });

  it("a fork whose parent began to detach while it exported (its join expired) claims nothing; the detach carries on", async () => {
    const { p, networkId } = await parent();
    const { paused, release, forkId } = await pauseFork(networkId, "beforeForkShare");
    const forked = tracked(fork(owner, p, owner));
    await Promise.race([paused.wait(), forked.settled]);
    expect(forked.state.done).toBe(false);

    await advanceNetwork(networkId, PAST_JOIN);
    const detached = await detach(networkId, p.id);
    expect(detached.ok).toBe(true);

    release.open();
    await forked.settled;
    expect(String(forked.state.error)).toMatch(/network_busy/);
    expect(await traces(networkId, p, forkId())).toEqual(nothingLeft);
    expect(await runDetach(p.stub)).toBe("done");
  });

  it("a parent no longer active when the export comes back: the fork claims nothing", async () => {
    const { p, networkId } = await parent();
    const { paused, release, forkId } = await pauseFork(networkId, "beforeForkShare");
    const forked = tracked(fork(owner, p, owner));
    await Promise.race([paused.wait(), forked.settled]);
    expect(forked.state.done).toBe(false);
    // Put in by hand: the guards before this one keep it from happening.
    await inNetwork(networkId, (n) => n.registry.setMemberState(p.id, ["active"], "detaching"));

    release.open();
    await forked.settled;
    expect(String(forked.state.error)).toMatch(/network_busy/);
    expect(await traces(networkId, p, forkId())).toEqual(nothingLeft);
  });

  it("an export carrying a pack of another network: the fork claims nothing, installs nothing, and the lease is released", async () => {
    const { p, networkId } = await parent();
    const other = await createRepo(owner.principalId);
    await loadFixture(other.stub, fx.repo, { allReachable: false });
    const otherNetwork = await inRepo(other.stub, ({ git }) => git.networkId());
    expect(otherNetwork).not.toBe(networkId);
    // Put in by hand: a live pack of another network in the parent's view, as a
    // push after a detach began would leave it.
    const row = await inRepo(other.stub, ({ git }) =>
      git.context.storage.sql
        .exec<Record<string, SqlStorageValue>>("SELECT * FROM packs WHERE state = 'live'")
        .one(),
    );
    await inRepo(p.stub, ({ git }) => {
      const columns = Object.keys(row);
      git.context.storage.sql.exec(
        `INSERT INTO packs (${columns.join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`,
        ...columns.map((c) => (c === "origin" ? "borrowed" : row[c])),
      );
    });
    const { paused, release, forkId } = await pauseFork(networkId, "beforeForkShare");
    const forked = tracked(fork(owner, p, owner));
    await Promise.race([paused.wait(), forked.settled]);
    release.open();
    await forked.settled;
    expect(String(forked.state.error)).toMatch(/network_busy/);
    expect(await traces(networkId, p, forkId())).toEqual(nothingLeft);
    expect((await inNetwork(networkId, (n) => n.status())).packs).toEqual([]);
  });

  it("a fork whose parent began to detach before the export claims nothing, and the parent's lease is released", async () => {
    const { p, networkId } = await parent();
    const { paused, release, forkId } = await pauseFork(networkId, "beforeForkExport");
    const forked = tracked(fork(owner, p, owner));
    await Promise.race([paused.wait(), forked.settled]);
    expect(forked.state.done).toBe(false);
    await advanceNetwork(networkId, PAST_JOIN);
    expect((await detach(networkId, p.id)).ok).toBe(true);

    release.open();
    await forked.settled;
    expect(String(forked.state.error)).toMatch(/network_busy/);
    expect(await traces(networkId, p, forkId())).toEqual(nothingLeft);
  });

  it("asks the parent for the export every deployed version of the repository object serves", async () => {
    const { p, networkId } = await parent();
    const asked = await inNetwork(networkId, async (n) => {
      const held = n as unknown as { env: Env };
      const real = held.env;
      const names: string[] = [];
      const stubs = new Proxy(real.REPO, {
        get(target, prop) {
          if (prop !== "getByName") {
            const value = Reflect.get(target, prop);
            return typeof value === "function" ? value.bind(target) : value;
          }
          return (name: string) =>
            new Proxy(target.getByName(name), {
              get(stub, method) {
                if (typeof method === "string" && method.startsWith("exportForFork"))
                  names.push(method);
                return Reflect.get(stub, method);
              },
            });
        },
      });
      held.env = new Proxy(real, {
        get: (target, prop) => (prop === "REPO" ? stubs : Reflect.get(target, prop)),
      });
      try {
        const begun = await n.beginFork({
          networkId,
          parentRepoId: p.id,
          forkRepoId: uniqueId("rep"),
        });
        expect(begun.ok).toBe(true);
      } finally {
        held.env = real;
      }
      return names;
    });
    expect(asked).toEqual(["exportForFork"]);
  });

  it("the parent refuses to export for a fork while it is detaching, or for another network", async () => {
    const { p, networkId } = await parent();
    const leases = () =>
      inRepo(
        p.stub,
        ({ git }) =>
          git.context.storage.sql.exec<{ n: number }>("SELECT count(*) AS n FROM leases").one().n,
      );
    expect(await p.stub.exportForForkIn(newNetworkId(), "fork:x", 60_000)).toMatchObject({
      ok: false,
      code: "parent_detaching",
    });
    expect(await leases()).toBe(0);

    const exported = await p.stub.exportForForkIn(networkId, "fork:y", 60_000);
    expect(exported.ok).toBe(true);
    if (exported.ok && exported.export.leaseId)
      await p.stub.releaseFetchLease(exported.export.leaseId);

    expect((await detach(networkId, p.id)).ok).toBe(true);
    const moved = await inRepo(p.stub, ({ git }) => git.networkId());
    for (const id of [networkId, moved])
      expect(await p.stub.exportForForkIn(id, "fork:z", 60_000)).toMatchObject({
        ok: false,
        code: "parent_detaching",
      });
    expect(await leases()).toBe(0);
  });

  it("starting a fork while a collection runs queues it again for when the join expires", async () => {
    const { p, networkId } = await parent();
    // A collection in its sweep (no fence), as a slice holds it.
    await inNetwork(networkId, (n) => {
      n.jobs.ensure("network_gc", NETWORK_GC_JOB_ID, { runAt: n.context.now() + DAY });
      n.context.storage.sql.exec(
        "UPDATE jobs SET state = 'running' WHERE job_id = ?",
        NETWORK_GC_JOB_ID,
      );
    });
    const crashed = uniqueId("rep");
    expect(
      (
        await inNetwork(networkId, (n) =>
          n.beginFork({ networkId, parentRepoId: p.id, forkRepoId: crashed }),
        )
      ).ok,
    ).toBe(true);
    const job = await inNetwork(networkId, (n) => ({
      at: n.context.storage.sql
        .exec<{ at: number }>(
          "SELECT next_run_at AS at FROM jobs WHERE job_id = ?",
          NETWORK_GC_JOB_ID,
        )
        .one().at,
      expires: (n.registry.member(crashed)?.joinedAt ?? 0) + n.policy.joiningTtlMs,
    }));
    expect(job.at).toBe(job.expires);
  });

  it("a fork whose only claim outlived its parent: reaping it schedules the pack's deletion", async () => {
    const { p, networkId } = await parent();
    const crashed = uniqueId("rep");
    expect(
      (
        await inNetwork(networkId, (n) =>
          n.beginFork({ networkId, parentRepoId: p.id, forkRepoId: crashed }),
        )
      ).ok,
    ).toBe(true);
    await inNetwork(networkId, (n) => {
      n.removeMember({ networkId, repoId: p.id });
      n.context.storage.sql.exec("DELETE FROM jobs WHERE job_id = ?", NETWORK_DELETE_JOB_ID);
    });
    await advanceNetwork(networkId, PAST_JOIN);
    await runNetworkJob(networkId, "gc");
    const after = await inNetwork(networkId, (n) => ({
      members: n.status().members,
      condemned: n.status().packs.filter((pack) => pack.state === "condemned").length,
      deletion: n.jobs.get(NETWORK_DELETE_JOB_ID)?.state,
    }));
    expect(after.members).toEqual([]);
    expect(after.condemned).toBeGreaterThan(0);
    expect(after.deletion).toBe("queued");
  });

  it("a fork reaped during its graph copy records no claim on its compacted pack", async () => {
    const p = await createRepo(owner.principalId);
    await loadFixture(p.stub, { ...fx.repo, packs: fx.packs }, { allReachable: false });
    const { repo: f1 } = await fork(owner, p, owner);
    const networkId = await inRepo(p.stub, ({ git }) => git.networkId());
    let reaped: string | undefined;
    // Small caps make the fork of F1 compact its base packs after the graph copy.
    const forked = fork(owner, f1, owner, {
      viewCap: 4,
      ownCap: 2,
      hooks: {
        afterCopyStep: async (_step, forkId) => {
          if (reaped) return;
          reaped = forkId;
          await advanceNetwork(networkId, PAST_JOIN);
          await runNetworkJob(networkId, "gc");
        },
      },
    });
    await expect(forked).rejects.toThrow(/no longer joining/);
    const status = await inNetwork(networkId, (n) => n.status());
    expect(status.members.some((m) => m.repoId === reaped)).toBe(false);
    expect(status.packs.filter((pack) => pack.claims.includes(reaped as string))).toEqual([]);
  });

  it("a collection that ends with only a fork still joining stays due for when that join expires", async () => {
    const { p, networkId } = await parent();
    const crashed = uniqueId("rep");
    // Put in by hand during the mark: a fork joins and its parent leaves, so the
    // collection ends with the joining fork as the only member.
    await inNetwork(networkId, (n) => {
      n.registry.ensure(networkId);
      n.registry.addMember(p.id, null, "active");
      n.hooks = {
        onMarkMember: () => {
          if (n.registry.member(crashed)) return;
          n.registry.addMember(crashed, p.id, "joining");
          n.registry.removeMember(p.id);
        },
      };
    });
    expect(await runNetworkJob(networkId, "gc")).toBe("scheduled");
    const job = await inNetwork(networkId, (n) => ({
      at: n.context.storage.sql
        .exec<{ at: number }>(
          "SELECT next_run_at AS at FROM jobs WHERE job_id = ?",
          NETWORK_GC_JOB_ID,
        )
        .one().at,
      expires: (n.registry.member(crashed)?.joinedAt ?? 0) + n.policy.joiningTtlMs,
    }));
    expect(job.at).toBe(job.expires);
    await advanceNetwork(networkId, PAST_JOIN);
    await runNetworkJob(networkId, "gc");
    expect((await inNetwork(networkId, (n) => n.status())).members).toEqual([]);
  });
});
