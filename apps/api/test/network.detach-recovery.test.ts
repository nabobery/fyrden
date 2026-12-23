// A detach the repository accepted only goes forward: before its swap, one
// that cannot go on is blocked (its job failed, its intent unresolved, its
// cursor kept with the reason) and an operator resumes it; failures with
// progress between them never add up; after the swap its notification is
// tried again without a limit.

import { env } from "cloudflare:workers";
import {
  DETACH_FREEZE_HOLDER,
  LOCK_REF_COMMIT,
  scratchPrefix,
} from "@fyrden/adapters-cloudflare/git";
import type { PackId } from "@fyrden/git-core";
import { beforeAll, describe, expect, inject, it } from "vitest";
import type { RepoDO } from "../src/do/RepoDO.js";
import { eraseRepository } from "../src/do/repo/erase.js";
import type { MaintenancePolicy } from "../src/git/maintenance/policy.js";
import { putScratch } from "../src/git/maintenance/storage.js";
import {
  DETACH_FREEZE_MS,
  type DetachCursor,
  type DetachNotifyStep,
} from "../src/network/detach.js";
import { isDetaching } from "../src/network/view-cap.js";
import {
  driveDetach,
  liveObjects,
  moveRef,
  networkMember,
  readDetachCursor,
} from "./helpers/detach.js";
import { loadFixture, storeFixture } from "./helpers/fetch-repo.js";
import { minus } from "./helpers/gc.js";
import { createRepo, type TestRepo } from "./helpers/git-http.js";
import { setPolicy } from "./helpers/maintenance.js";
import { fork, inNetwork, type Owner } from "./helpers/network.js";
import { principalWithToken } from "./helpers/principals.js";
import { inRepo } from "./helpers/repo-git.js";

const fx = inject("gcFixtures");
const SIDE = "refs/heads/side";
const main = fx.repo.refs.find((r) => r.name === "refs/heads/main")?.oid as string;
/** Objects only `side` reaches. */
const sideOnly = minus(minus([...fx.all], fx.withoutSide), fx.afterForce);

let owner: Owner;
beforeAll(async () => {
  owner = await principalWithToken("user", "git");
});

/** A fork of the whole fixture, or (not `stored`) of one without `side` nor its last commit. */
async function forked({
  stored = true,
  policy = {},
}: {
  stored?: boolean;
  policy?: Partial<MaintenancePolicy>;
} = {}): Promise<{ f: TestRepo; networkId: string }> {
  const p = await createRepo(owner.principalId);
  await loadFixture(
    p.stub,
    stored
      ? fx.repo
      : {
          ...fx.repo,
          packs: [fx.withoutSideCommitPack],
          refs: fx.repo.refs.filter((ref) => ref.name !== SIDE),
        },
    { allReachable: false },
  );
  const { repo: f } = await fork(owner, p, owner);
  await setPolicy(f.stub, policy);
  return { f, networkId: await inRepo(p.stub, ({ git }) => git.networkId()) };
}

async function startDetach(f: TestRepo, networkId: string) {
  const begun = await inNetwork(networkId, (n) => n.detach({ networkId, repoId: f.id }));
  if (!begun.ok) throw new Error(begun.error);
  return begun;
}

const hooks = (f: TestRepo, set: (repo: RepoDO) => RepoDO["detachHooks"]) =>
  inRepo(f.stub, (repo: RepoDO) => {
    repo.detachHooks = set(repo);
  });

const setCursor = (f: TestRepo, cursor: Uint8Array | null) =>
  inRepo(f.stub, ({ git }) => {
    git.context.storage.sql.exec(
      "UPDATE jobs SET cursor = ? WHERE job_id = 'detach'",
      cursor ? cursor.slice().buffer : null,
    );
  });

const fenceRows = (f: TestRepo) =>
  inRepo(f.stub, ({ git }) =>
    git.context.storage.sql.exec("SELECT network_id, seq FROM detach_fence").toArray(),
  );

const detaching = (f: TestRepo) => inRepo(f.stub, ({ git }) => isDetaching(git));

async function expectDetached(f: TestRepo, oldNetworkId: string, newNetworkId: string) {
  expect(await f.stub.detachStatus()).toMatchObject({ state: "detached", blocked: null });
  expect(await detaching(f)).toBe(false);
  const live = await liveObjects(f);
  expect(live.networks).toEqual([newNetworkId]);
  for (const o of fx.withoutSide) expect(live.objects).toContain(o);
  expect(await networkMember(oldNetworkId, f.id)).toBe("detached");
  expect(await networkMember(newNetworkId, f.id)).toBe("active");
  const row = await env.DIRECTORY.prepare("SELECT network_id FROM repos WHERE id = ?")
    .bind(f.id)
    .first<{ network_id: string }>();
  expect(row?.network_id).toBe(newNetworkId);
}

describe("detach recovery", () => {
  it("a cursor of another version blocks, kept byte for byte with the intent and fence, never done", async () => {
    const { f, networkId } = await forked();
    const begun = await startDetach(f, networkId);
    const fence = await fenceRows(f);
    expect(fence).toHaveLength(1);
    const foreign = new TextEncoder().encode(JSON.stringify({ v: 2, phase: "swap", next: [1] }));
    await setCursor(f, foreign);

    expect(await driveDetach(f.stub)).toBe("failed");
    const status = await f.stub.detachStatus();
    expect(status).toMatchObject({
      state: "blocked",
      operationId: begun.operationId,
      oldNetworkId: networkId,
      newNetworkId: begun.newNetworkId,
      blocked: { reason: "unreadable_cursor" },
    });
    expect(Buffer.from(status?.cursor ?? [])).toEqual(Buffer.from(foreign));
    expect(await detaching(f)).toBe(true);
    expect(await fenceRows(f)).toEqual(fence);
    expect(await networkMember(networkId, f.id)).toBe("detaching");

    // Kept for the version that wrote it, unless asked to start again.
    expect(await f.stub.resumeDetach()).toMatchObject({ ok: false, code: "unreadable_cursor" });
    expect(Buffer.from((await f.stub.detachStatus())?.cursor ?? [])).toEqual(Buffer.from(foreign));
    expect(await f.stub.resumeDetach({ fromStart: true })).toEqual({ ok: true, fromStart: true });
    expect(await driveDetach(f.stub)).toBe("done");
    await expectDetached(f, networkId, begun.newNetworkId);
  });

  it("a cursor of this version missing its fields blocks as unreadable, kept until started again", async () => {
    const { f, networkId } = await forked();
    const begun = await startDetach(f, networkId);
    const malformed = new TextEncoder().encode(JSON.stringify({ v: 1, phase: "mark" }));
    await setCursor(f, malformed);
    expect(await driveDetach(f.stub)).toBe("failed");
    const status = await f.stub.detachStatus();
    expect(status).toMatchObject({ state: "blocked", blocked: { reason: "unreadable_cursor" } });
    expect(Buffer.from(status?.cursor ?? [])).toEqual(Buffer.from(malformed));
    expect(await f.stub.resumeDetach()).toMatchObject({ ok: false, code: "unreadable_cursor" });
    expect(await f.stub.resumeDetach({ fromStart: true })).toEqual({ ok: true, fromStart: true });
    expect(await driveDetach(f.stub)).toBe("done");
    await expectDetached(f, networkId, begun.newNetworkId);
  });

  it("a job queued again without its cursor blocks, and resumes from its saved networks", async () => {
    const { f, networkId } = await forked();
    const begun = await startDetach(f, networkId);
    await setCursor(f, null);
    expect(await driveDetach(f.stub)).toBe("failed");
    expect(await f.stub.detachStatus()).toMatchObject({
      state: "blocked",
      cursor: null,
      blocked: { reason: "unreadable_cursor" },
    });
    expect(await detaching(f)).toBe(true);
    expect(await f.stub.resumeDetach()).toEqual({ ok: true, fromStart: true });
    expect(await driveDetach(f.stub)).toBe("done");
    await expectDetached(f, networkId, begun.newNetworkId);
  });

  it("a resolved detach whose job is queued again without a cursor stays resolved", async () => {
    const { f, networkId } = await forked();
    const begun = await startDetach(f, networkId);
    expect(await driveDetach(f.stub)).toBe("done");
    await inRepo(f.stub, ({ git }) => git.jobs.ensure("detach", "detach"));
    expect(await driveDetach(f.stub)).toBe("done");
    await expectDetached(f, networkId, begun.newNetworkId);
  });

  it("eleven scattered failures with progress between them do not fail the detach", async () => {
    const { f, networkId } = await forked({ policy: { sliceObjects: 1 } });
    let slices = 0;
    let thrown = 0;
    await hooks(f, () => ({
      onSlice: () => {
        slices++;
        if (slices % 2 === 0 && thrown < 11) {
          thrown++;
          throw new Error("a transient outage");
        }
      },
    }));
    const begun = await startDetach(f, networkId);
    expect(await driveDetach(f.stub, 2_000)).toBe("done");
    expect(thrown).toBe(11);
    await expectDetached(f, networkId, begun.newNetworkId);
  });

  it("failures in a row block it with the freeze released; resuming keeps its cursor", async () => {
    const { f, networkId } = await forked({ policy: { sliceObjects: 2 } });
    let failing = true;
    const resumedAt: DetachCursor[] = [];
    await hooks(f, () => ({
      onSlice: (cursor) => {
        if (!failing) resumedAt.push(cursor);
        else if (cursor.phase === "verify" && (cursor.check ?? 0) > 0)
          throw new Error("storage unavailable");
      },
    }));
    const begun = await startDetach(f, networkId);
    expect(await driveDetach(f.stub)).toBe("failed");
    const status = await f.stub.detachStatus();
    expect(status).toMatchObject({
      state: "blocked",
      phase: "verify",
      blocked: { reason: "retries_exhausted", phase: "verify", error: "storage unavailable" },
      job: { state: "failed" },
    });
    expect(await detaching(f)).toBe(true);
    const blocked = await readDetachCursor(f);
    expect(blocked?.freeze).toBeUndefined();
    // Writes go on while it is blocked.
    await inRepo(f.stub, (repo: RepoDO) =>
      moveRef(repo, "refs/heads/while-blocked", null, fx.repo.refs[0]?.oid ?? ""),
    );
    // Not resumable twice, nor while it runs.
    failing = false;
    expect(await f.stub.resumeDetach()).toEqual({ ok: true, fromStart: false });
    expect(await f.stub.resumeDetach()).toMatchObject({ ok: false, code: "not_blocked" });
    expect(await driveDetach(f.stub)).toBe("done");
    const { blocked: _, ...rest } = blocked as DetachCursor;
    expect(resumedAt[0]).toEqual(rest);
    await expectDetached(f, networkId, begun.newNetworkId);
  });

  it("an object no pack holds blocks at once with its reason, and resumes once it is pushed", async () => {
    const { f, networkId } = await forked({ stored: false });
    await inRepo(f.stub, (repo: RepoDO) => moveRef(repo, SIDE, null, fx.side));
    let slices = 0;
    await hooks(f, () => ({
      onSlice: () => {
        slices++;
      },
    }));
    const begun = await startDetach(f, networkId);
    expect(await driveDetach(f.stub)).toBe("failed");
    expect(slices).toBe(1);
    const status = await f.stub.detachStatus();
    expect(status).toMatchObject({
      state: "blocked",
      blocked: { reason: "missing_object", phase: "mark" },
      job: { attempts: 0 },
    });
    expect(status?.blocked?.error).toContain(fx.side);
    expect(await detaching(f)).toBe(true);

    // Mended: the missing commit pushed (to the new network).
    await inRepo(f.stub, async (repo: RepoDO) => {
      expect(repo.git.networkId()).toBe(begun.newNetworkId);
      await storeFixture(
        repo.git,
        { ...fx.repo, packs: [fx.sideCommitPack], commits: [], refs: [] },
        { allReachable: false },
      );
    });
    expect(await f.stub.resumeDetach()).toEqual({ ok: true, fromStart: false });
    expect(await driveDetach(f.stub)).toBe("done");
    await expectDetached(f, networkId, begun.newNetworkId);
    const live = await liveObjects(f);
    for (const o of sideOnly) expect(live.objects).toContain(o);
  });

  it("a ref naming an object while the repository has no pack blocks at once", async () => {
    const p = await createRepo(owner.principalId);
    const { repo: f } = await fork(owner, p, owner);
    await setPolicy(f.stub);
    const networkId = await inRepo(p.stub, ({ git }) => git.networkId());
    await inRepo(f.stub, (repo: RepoDO) => moveRef(repo, SIDE, null, fx.side));
    await startDetach(f, networkId);
    expect(await driveDetach(f.stub, 20)).toBe("failed");
    const status = await f.stub.detachStatus();
    expect(status).toMatchObject({ state: "blocked", blocked: { reason: "missing_object" } });
    expect(status?.blocked?.error).toContain(fx.side);

    // Also from a saved round whose source pack was retired since.
    const saved = (await readDetachCursor(f)) as DetachCursor;
    const stale: DetachCursor = {
      ...saved,
      blocked: undefined,
      round: 1,
      rootsRound: 1,
      version: 0,
      sources: [{ id: "retired-pack" as PackId, count: 1, old: true }],
    };
    await inRepo(f.stub, ({ git }) => {
      git.jobs.restart("detach", "detach", {
        cursor: new TextEncoder().encode(JSON.stringify(stale)),
      });
    });
    expect(await driveDetach(f.stub, 20)).toBe("failed");
    expect(await f.stub.detachStatus()).toMatchObject({ blocked: { reason: "missing_object" } });
  });

  for (const when of ["from its first write slice", "part-way through its output"] as const)
    it(`a round whose rewrite is over a budget ${when} blocks at once as too_large, its output discarded, and resumes`, async () => {
      const { f, networkId } = await forked({ policy: { sliceObjects: 1 } });
      const budget = await inRepo(f.stub, (repo: RepoDO) => repo.maintenance.maxRewriteSourceBytes);
      const setBudget = (bytes: number) => (repo: RepoDO) => {
        repo.maintenance = { ...repo.maintenance, maxRewriteSourceBytes: bytes };
      };
      let counting = true;
      let lowered = when === "from its first write slice";
      let output: PackId | undefined;
      let refusedSlices = 0;
      await hooks(f, (repo) => ({
        onSlice: (cursor) => {
          if (!counting || cursor.phase !== "write") return;
          if (lowered) refusedSlices++;
          else if (cursor.rewrite) {
            output = cursor.rewrite.packId;
            setBudget(1)(repo);
            lowered = true;
          }
        },
      }));
      if (lowered) await inRepo(f.stub, setBudget(1));
      const begun = await startDetach(f, networkId);
      expect(await driveDetach(f.stub)).toBe("failed");
      counting = false;
      expect(lowered).toBe(true);
      expect(refusedSlices).toBe(1);
      const status = await f.stub.detachStatus();
      expect(status).toMatchObject({
        state: "blocked",
        blocked: { reason: "too_large", phase: "write" },
        job: { state: "failed", attempts: 0 },
      });
      expect(status?.blocked?.error).toMatch(
        /^rewrite_refused: the rewrite needs \d+ source pack bytes, over the limit of 1$/,
      );
      expect(status?.job?.lastError).toMatch(/^detach blocked \(too_large\): rewrite_refused: /);
      const blocked = await readDetachCursor(f);
      expect(blocked?.freeze).toBeUndefined();
      expect(blocked?.rewrite).toBeUndefined();
      const pending = await inRepo(
        f.stub,
        ({ git }) =>
          git.context.storage.sql
            .exec<{ n: number }>("SELECT count(*) AS n FROM packs WHERE state = 'pending'")
            .one().n,
      );
      expect(pending).toBe(0);
      if (when === "part-way through its output") {
        const id = output as PackId;
        const left = await inRepo(f.stub, ({ git }) => ({
          state: git.registry.get(id)?.state ?? "gone",
          leased: git.leases.leased([id]).size,
        }));
        expect(["discarded", "gone"]).toContain(left.state);
        expect(left.leased).toBe(0);
      }

      await inRepo(f.stub, setBudget(budget));
      expect(await f.stub.resumeDetach()).toEqual({ ok: true, fromStart: false });
      expect(await driveDetach(f.stub)).toBe("done");
      await expectDetached(f, networkId, begun.newNetworkId);
    });

  const steps: DetachNotifyStep[] = ["register_root", "complete_detach", "directory"];
  for (const step of steps)
    for (const when of ["before", "after"] as const)
      it(`after the swap, ${step} failing ${when} it took effect is tried again until it is done`, async () => {
        const { f, networkId } = await forked();
        let failures = 0;
        await hooks(f, () => ({
          onNotify: (at, moment) => {
            if (at === step && moment === when && failures < 12) {
              failures++;
              throw new Error(`${step} unavailable`);
            }
          },
        }));
        const begun = await startDetach(f, networkId);
        // More failures than a job's attempts: the job never fails.
        expect(await driveDetach(f.stub)).toBe("done");
        expect(failures).toBe(12);
        await expectDetached(f, networkId, begun.newNetworkId);
      });

  it("a failure right after the swap transaction never blocks or swaps again", async () => {
    const { f, networkId } = await forked();
    let failures = 0;
    const phases: string[] = [];
    await hooks(f, () => ({
      onSlice: (cursor) => {
        phases.push(cursor.phase);
      },
      afterSwap: () => {
        if (failures++ < 12) throw new Error("cleanup failed");
      },
    }));
    const begun = await startDetach(f, networkId);
    expect(await driveDetach(f.stub)).toBe("done");
    expect(failures).toBe(1);
    expect(phases.filter((p) => p === "swap")).toHaveLength(1);
    await expectDetached(f, networkId, begun.newNetworkId);
  });

  it("slices lost with their lease until attempts run out block it before the swap", async () => {
    const { f, networkId } = await forked();
    const begun = await startDetach(f, networkId);
    await loseLease(f, 9);
    expect(await driveDetach(f.stub)).toBe("failed");
    expect(await f.stub.detachStatus()).toMatchObject({
      state: "blocked",
      phase: "mark",
      blocked: { reason: "retries_exhausted", phase: "mark" },
    });
    expect(await detaching(f)).toBe(true);
    expect(await f.stub.resumeDetach()).toEqual({ ok: true, fromStart: false });
    expect(await driveDetach(f.stub)).toBe("done");
    await expectDetached(f, networkId, begun.newNetworkId);
  });

  it("after the swap, slices lost with their lease until attempts run out queue it again", async () => {
    const { f, networkId } = await forked();
    let failing = true;
    await hooks(f, () => ({
      onNotify: () => {
        if (failing) throw new Error("directory unavailable");
      },
    }));
    const begun = await startDetach(f, networkId);
    expect(await driveDetach(f.stub, 40)).toBe("unfinished");
    expect((await readDetachCursor(f))?.phase).toBe("notify");
    await loseLease(f, 9);
    failing = false;
    expect(await driveDetach(f.stub)).toBe("done");
    await expectDetached(f, networkId, begun.newNetworkId);
  });

  it("starting again from the start keeps a cursor past the swap", async () => {
    const { f, networkId } = await forked();
    let failing = true;
    await hooks(f, () => ({
      onNotify: () => {
        if (failing) throw new Error("directory unavailable");
      },
    }));
    const begun = await startDetach(f, networkId);
    expect(await driveDetach(f.stub, 40)).toBe("unfinished");
    // A job an older version failed.
    await inRepo(f.stub, ({ git }) => {
      git.context.storage.sql.exec("UPDATE jobs SET state = 'failed' WHERE job_id = 'detach'");
    });
    failing = false;
    expect(await f.stub.resumeDetach({ fromStart: true })).toEqual({ ok: true, fromStart: false });
    expect((await readDetachCursor(f))?.phase).toBe("notify");
    expect(await driveDetach(f.stub)).toBe("done");
    await expectDetached(f, networkId, begun.newNetworkId);
  });
});

const encoded = (value: unknown) => new TextEncoder().encode(JSON.stringify(value));

const scratchKeys = (f: TestRepo, prefix: string) =>
  inRepo(f.stub, async ({ git }) => (await git.bucket.list({ prefix })).objects.map((o) => o.key));

const freezeHeld = (f: TestRepo) =>
  inRepo(
    f.stub,
    ({ git }) =>
      git.context.storage.sql
        .exec(
          "SELECT 1 AS one FROM locks WHERE name = ? AND holder = ? AND expires_at > ?",
          LOCK_REF_COMMIT,
          DETACH_FREEZE_HOLDER,
          git.context.now(),
        )
        .toArray().length > 0,
  );

describe("detach recovery cleanup", () => {
  it("starting again over a cursor of another version deletes the scratch of the run it named", async () => {
    const { f, networkId } = await forked();
    const begun = await startDetach(f, networkId);
    const runId = (await readDetachCursor(f))?.runId as string;
    const prefix = await inRepo(f.stub, async ({ git }) => {
      const run = { runId, networkId: git.networkId() };
      await putScratch(git, run, "checkpoint", new Uint8Array([1, 2, 3]), { calls: 0 });
      return scratchPrefix(run.networkId, runId);
    });
    expect(await scratchKeys(f, prefix)).toHaveLength(1);
    await setCursor(f, encoded({ v: 2, runId, phase: "write" }));
    expect(await driveDetach(f.stub)).toBe("failed");

    expect(await f.stub.resumeDetach({ fromStart: true })).toEqual({ ok: true, fromStart: true });
    expect(await driveDetach(f.stub)).toBe("done");
    await expectDetached(f, networkId, begun.newNetworkId);
    expect(await scratchKeys(f, prefix)).toEqual([]);
  });

  it("a cursor of another version blocks with the detach's write freeze released", async () => {
    const { f, networkId } = await forked();
    await startDetach(f, networkId);
    await inRepo(f.stub, ({ git }) => {
      if (!git.locks.tryAcquire(LOCK_REF_COMMIT, DETACH_FREEZE_HOLDER, 10 * 60_000))
        throw new Error("the freeze was not taken");
    });
    await setCursor(f, encoded({ v: 2, phase: "swap" }));
    expect(await driveDetach(f.stub)).toBe("failed");
    expect(await f.stub.detachStatus()).toMatchObject({
      state: "blocked",
      blocked: { reason: "unreadable_cursor" },
    });
    expect(await freezeHeld(f)).toBe(false);
    await inRepo(f.stub, (repo: RepoDO) => moveRef(repo, "refs/heads/after-block", null, main));
  });

  it("a block whose freeze release fails is not saved, and blocks with the freeze released once it succeeds", async () => {
    const { f, networkId } = await forked();
    await startDetach(f, networkId);
    await setPolicy(f.stub, { maxRewriteObjects: 0 });
    await inRepo(f.stub, ({ git }) => {
      const freeze = git.locks.tryAcquire(LOCK_REF_COMMIT, DETACH_FREEZE_HOLDER, DETACH_FREEZE_MS);
      if (!freeze) throw new Error("the freeze was not taken");
      const cursor = JSON.parse(
        new TextDecoder().decode(git.jobs.get("detach")?.cursor ?? new Uint8Array()),
      ) as DetachCursor;
      const frozen = { ...cursor, freeze, freezeUntil: git.context.now() + DETACH_FREEZE_MS };
      git.context.storage.sql.exec(
        "UPDATE jobs SET cursor = ? WHERE job_id = 'detach'",
        encoded(frozen).buffer,
      );
      git.context.storage.sql.exec(
        `CREATE TRIGGER fail_lock_release BEFORE DELETE ON locks
         BEGIN SELECT RAISE(ABORT, 'lock release failed'); END`,
      );
    });
    let failedRelease = false;
    for (let i = 0; i < 50 && !failedRelease; i++)
      failedRelease = await inRepo(f.stub, async (repo: RepoDO) => {
        await repo.alarm();
        return /lock release failed/.test(repo.git.jobs.get("detach")?.lastError ?? "");
      });
    expect(failedRelease).toBe(true);
    expect((await readDetachCursor(f))?.blocked).toBeUndefined();
    expect(await freezeHeld(f)).toBe(true);

    await inRepo(f.stub, ({ git }) => {
      git.context.storage.sql.exec("DROP TRIGGER fail_lock_release");
    });
    expect(await driveDetach(f.stub)).toBe("failed");
    expect(await f.stub.detachStatus()).toMatchObject({
      state: "blocked",
      blocked: { reason: "too_large" },
    });
    expect(await freezeHeld(f)).toBe(false);
  });

  it("a swap whose fresh lock release fails on the last attempt blocks with that lock released", async () => {
    const { f, networkId } = await forked();
    let stopped = false;
    await hooks(f, () => ({
      onSlice: (cursor) => {
        if (!stopped && cursor.phase === "swap") {
          stopped = true;
          throw new Error("stopped before the swap");
        }
      },
    }));
    await startDetach(f, networkId);
    for (let i = 0; i < 100 && !stopped; i++) await inRepo(f.stub, (repo: RepoDO) => repo.alarm());
    expect(stopped).toBe(true);
    const atSwap = await readDetachCursor(f);
    expect(atSwap?.phase).toBe("swap");
    expect(atSwap?.freeze).toBeUndefined();
    // Past its round restarts, so the last attempt reaches the swap; the moved ref sends it to
    // another round, and its lock release fails until the block is saved.
    await inRepo(f.stub, (repo: RepoDO) => {
      moveRef(repo, "refs/heads/before-swap", null, main);
      const sql = repo.git.context.storage.sql;
      sql.exec(
        "UPDATE jobs SET attempts = 9, cursor = ? WHERE job_id = 'detach'",
        encoded({ ...atSwap, restarts: 2 }).buffer,
      );
      sql.exec(
        `CREATE TRIGGER fail_lock_release BEFORE DELETE ON locks
         WHEN NOT EXISTS (SELECT 1 FROM jobs WHERE job_id = 'detach'
                          AND instr(CAST(cursor AS TEXT), '"blocked"') > 0)
         BEGIN SELECT RAISE(ABORT, 'lock release failed'); END`,
      );
    });
    expect(await driveDetach(f.stub)).toBe("failed");
    expect(await f.stub.detachStatus()).toMatchObject({
      state: "blocked",
      blocked: {
        reason: "retries_exhausted",
        phase: "swap",
        error: expect.stringContaining("lock release failed"),
      },
    });
    expect(await freezeHeld(f)).toBe(false);
  });
});

describe("detach recovery without its cursor", () => {
  const takeFreeze = (f: TestRepo) =>
    inRepo(f.stub, ({ git }) => {
      if (!git.locks.tryAcquire(LOCK_REF_COMMIT, DETACH_FREEZE_HOLDER, 10 * 60_000))
        throw new Error("the freeze was not taken");
    });

  const failLockRelease = (f: TestRepo, failing: boolean) =>
    inRepo(f.stub, ({ git }) => {
      git.context.storage.sql.exec(
        failing
          ? `CREATE TRIGGER fail_lock_release BEFORE DELETE ON locks
             BEGIN SELECT RAISE(ABORT, 'lock release failed'); END`
          : "DROP TRIGGER fail_lock_release",
      );
    });

  const jobState = (f: TestRepo) =>
    inRepo(f.stub, ({ git }) => git.jobs.get("detach")?.state ?? "missing");

  type Loss = "deleted" | "not JSON";
  const loseCursor = (f: TestRepo, loss: Loss) =>
    loss === "deleted"
      ? inRepo(f.stub, ({ git }) => {
          git.context.storage.sql.exec("DELETE FROM jobs WHERE job_id = 'detach'");
        })
      : setCursor(f, new Uint8Array([0xff, 0xfe, 0x7b, 0x00]));

  /** A detach stopped with a rewrite checkpoint (pack bytes pending) written under its run. */
  async function checkpointed() {
    const { f, networkId } = await forked({ policy: { sliceObjects: 1 } });
    let stopped = false;
    await hooks(f, () => ({
      onSlice: (cursor) => {
        if (!stopped && cursor.phase === "write" && (cursor.rewrite?.seq ?? 0) > 0) {
          stopped = true;
          throw new Error("stopped at a rewrite checkpoint");
        }
      },
    }));
    const begun = await startDetach(f, networkId);
    for (let i = 0; i < 50 && !stopped; i++) await inRepo(f.stub, (repo: RepoDO) => repo.alarm());
    expect(stopped).toBe(true);
    const cursor = (await readDetachCursor(f)) as DetachCursor;
    const prefix = scratchPrefix(begun.newNetworkId, cursor.runId);
    const output = cursor.rewrite?.packId.toLowerCase();
    expect(await scratchKeys(f, prefix)).toContainEqual(expect.stringContaining(`rw-${output}-`));
    return { f, networkId, begun, prefix };
  }

  for (const loss of ["deleted", "not JSON"] as const) {
    it(`a cursor ${loss} after a rewrite checkpoint: the detach started again deletes that run's scratch`, async () => {
      const { f, networkId, begun, prefix } = await checkpointed();
      await loseCursor(f, loss);
      if (loss === "not JSON") expect(await driveDetach(f.stub)).toBe("failed");
      expect(await f.stub.detachStatus()).toMatchObject({ state: "blocked" });
      expect(await f.stub.resumeDetach({ fromStart: true })).toEqual({
        ok: true,
        fromStart: true,
      });
      expect(await driveDetach(f.stub)).toBe("done");
      await expectDetached(f, networkId, begun.newNetworkId);
      expect(await scratchKeys(f, prefix)).toEqual([]);
    });

    it(`a cursor ${loss} after a rewrite checkpoint: erasing the repository deletes that run's scratch`, async () => {
      const { f, prefix } = await checkpointed();
      await loseCursor(f, loss);
      const outcome = await inRepo(f.stub, async ({ git }) => {
        let outcome = await eraseRepository(git, env, f.id, undefined);
        for (let k = 0; k < 5 && outcome === "partial"; k++)
          outcome = await eraseRepository(git, env, f.id, undefined);
        return outcome;
      });
      expect(outcome).toBe("erased");
      expect(await scratchKeys(f, prefix)).toEqual([]);
    });

    it(`a cursor ${loss} after the swap: starting again only notifies, never swapping again`, async () => {
      const { f, networkId } = await forked();
      let failing = true;
      let swaps = 0;
      let notified = 0;
      const phases: string[] = [];
      await hooks(f, () => ({
        onSlice: (cursor) => {
          phases.push(cursor.phase);
        },
        afterSwap: () => {
          swaps++;
        },
        onNotify: (step, when) => {
          if (failing) throw new Error("directory unavailable");
          if (step === "directory" && when === "after") notified++;
        },
      }));
      const begun = await startDetach(f, networkId);
      expect(await driveDetach(f.stub, 40)).toBe("unfinished");
      expect(swaps).toBe(1);
      const swappedAt = (await f.stub.detachStatus())?.swappedAt;
      expect(swappedAt).toEqual(expect.any(Number));
      const { runId } = (await readDetachCursor(f)) as DetachCursor;
      const prefix = scratchPrefix(begun.newNetworkId, runId);
      await inRepo(f.stub, async ({ git }) => {
        const run = { runId, networkId: git.networkId() };
        await putScratch(git, run, "left", new Uint8Array([1]), { calls: 0 });
      });
      await loseCursor(f, loss);
      if (loss === "not JSON") expect(await driveDetach(f.stub)).toBe("failed");
      expect(await f.stub.detachStatus()).toMatchObject({ state: "blocked", swappedAt });
      expect(await f.stub.resumeDetach({ fromStart: true })).toEqual({
        ok: true,
        fromStart: false,
      });
      phases.length = 0;
      expect(await driveDetach(f.stub, 5)).toBe("unfinished");
      expect(await f.stub.detachStatus()).toMatchObject({ state: "detaching", phase: "notify" });
      failing = false;
      expect(await driveDetach(f.stub)).toBe("done");
      expect(swaps).toBe(1);
      expect(notified).toBe(1);
      expect(new Set(phases)).toEqual(new Set(["notify"]));
      await expectDetached(f, networkId, begun.newNetworkId);
      expect(await scratchKeys(f, prefix)).toEqual([]);
    });
  }

  it("a detach begun before its intent recorded the run id records it from its cursor", async () => {
    const { f, networkId } = await forked();
    await startDetach(f, networkId);
    const intentRunId = () =>
      inRepo(
        f.stub,
        ({ git }) =>
          git.context.storage.sql
            .exec<{ run_id: string | null }>("SELECT run_id FROM detach_intent")
            .one().run_id,
      );
    const { runId } = (await readDetachCursor(f)) as DetachCursor;
    expect(await intentRunId()).toBe(runId);
    await inRepo(f.stub, ({ git }) => {
      git.context.storage.sql.exec("UPDATE detach_intent SET run_id = NULL");
    });
    await inRepo(f.stub, (repo: RepoDO) => repo.alarm());
    expect(await intentRunId()).toBe(runId);
  });

  it("a detach begun before its intent recorded the run id records it when its attempts run out", async () => {
    const { f, prefix } = await checkpointed();
    const { runId } = (await readDetachCursor(f)) as DetachCursor;
    await inRepo(f.stub, ({ git }) => {
      git.context.storage.sql.exec("UPDATE detach_intent SET run_id = NULL");
    });
    await loseLease(f, 9);
    expect(await driveDetach(f.stub)).toBe("failed");
    expect(await f.stub.detachStatus()).toMatchObject({
      state: "blocked",
      blocked: { reason: "retries_exhausted" },
    });
    expect(
      await inRepo(
        f.stub,
        ({ git }) =>
          git.context.storage.sql
            .exec<{ run_id: string | null }>("SELECT run_id FROM detach_intent")
            .one().run_id,
      ),
    ).toBe(runId);
    await loseCursor(f, "deleted");
    const outcome = await inRepo(f.stub, async ({ git }) => {
      let outcome = await eraseRepository(git, env, f.id, undefined);
      for (let k = 0; k < 5 && outcome === "partial"; k++)
        outcome = await eraseRepository(git, env, f.id, undefined);
      return outcome;
    });
    expect(outcome).toBe("erased");
    expect(await scratchKeys(f, prefix)).toEqual([]);
  });

  it("a cursor whose run id is no run id blocks as unreadable and starts again from the start", async () => {
    const { f, networkId } = await forked();
    const begun = await startDetach(f, networkId);
    const saved = (await readDetachCursor(f)) as DetachCursor;
    await setCursor(f, encoded({ ...saved, runId: "invalid" }));
    expect(await driveDetach(f.stub)).toBe("failed");
    expect(await f.stub.detachStatus()).toMatchObject({
      state: "blocked",
      blocked: { reason: "unreadable_cursor" },
    });
    expect(await f.stub.resumeDetach({ fromStart: true })).toEqual({ ok: true, fromStart: true });
    expect((await readDetachCursor(f))?.runId).toBe(saved.runId);
    expect(await driveDetach(f.stub)).toBe("done");
    await expectDetached(f, networkId, begun.newNetworkId);
  });

  it("slices lost with their lease until attempts run out, over a cursor of another version, release the freeze", async () => {
    const { f, networkId } = await forked();
    await startDetach(f, networkId);
    await takeFreeze(f);
    await setCursor(f, encoded({ v: 2, phase: "swap" }));
    await loseLease(f, 9);
    expect(await driveDetach(f.stub)).toBe("failed");
    expect(await f.stub.detachStatus()).toMatchObject({
      state: "blocked",
      blocked: { reason: "unreadable_cursor" },
    });
    expect(await freezeHeld(f)).toBe(false);
  });

  it("a freeze release failing on the last attempt over a cursor of another version is tried again", async () => {
    const { f, networkId } = await forked();
    await startDetach(f, networkId);
    await takeFreeze(f);
    await setCursor(f, encoded({ v: 2, phase: "swap" }));
    await failLockRelease(f, true);
    await inRepo(f.stub, ({ git }) => {
      git.context.storage.sql.exec("UPDATE jobs SET attempts = 9 WHERE job_id = 'detach'");
    });
    expect(await driveDetach(f.stub, 3)).toBe("unfinished");
    expect(await jobState(f)).toBe("queued");
    expect(await freezeHeld(f)).toBe(true);
    await failLockRelease(f, false);
    expect(await driveDetach(f.stub)).toBe("failed");
    expect(await f.stub.detachStatus()).toMatchObject({
      state: "blocked",
      blocked: { reason: "unreadable_cursor" },
    });
    expect(await freezeHeld(f)).toBe(false);
  });

  it("a block whose freeze release fails on the last attempt is tried again", async () => {
    const { f, networkId } = await forked();
    await startDetach(f, networkId);
    await setPolicy(f.stub, { maxRewriteObjects: 0 });
    await inRepo(f.stub, ({ git }) => {
      const freeze = git.locks.tryAcquire(LOCK_REF_COMMIT, DETACH_FREEZE_HOLDER, DETACH_FREEZE_MS);
      if (!freeze) throw new Error("the freeze was not taken");
      const cursor = JSON.parse(
        new TextDecoder().decode(git.jobs.get("detach")?.cursor ?? new Uint8Array()),
      ) as DetachCursor;
      const frozen = { ...cursor, freeze, freezeUntil: git.context.now() + DETACH_FREEZE_MS };
      git.context.storage.sql.exec(
        "UPDATE jobs SET cursor = ?, attempts = 9 WHERE job_id = 'detach'",
        encoded(frozen).buffer,
      );
    });
    await failLockRelease(f, true);
    expect(await driveDetach(f.stub, 3)).toBe("unfinished");
    expect(await jobState(f)).toBe("queued");
    expect((await readDetachCursor(f))?.blocked).toBeUndefined();
    expect(await freezeHeld(f)).toBe(true);
    await failLockRelease(f, false);
    expect(await driveDetach(f.stub)).toBe("failed");
    expect(await f.stub.detachStatus()).toMatchObject({
      state: "blocked",
      blocked: { reason: "too_large" },
    });
    expect(await freezeHeld(f)).toBe(false);
  });
});

/** The detach job as left by an object reset mid-slice, `attempts` failed attempts in a row before. */
const loseLease = (f: TestRepo, attempts: number) =>
  inRepo(f.stub, ({ git }) => {
    git.context.storage.sql.exec(
      "UPDATE jobs SET state = 'running', attempts = ?, lease_expires_at = ? WHERE job_id = 'detach'",
      attempts,
      git.context.now() - 1,
    );
  });
