// The start of a detach is one saved operation: retried after a lost
// request or a lost reply it converges to the same operation and network
// ids, and the repository counts as detaching until that operation is
// resolved, whatever state its job is in.

import { newUlid } from "@fyrden/adapters-cloudflare/git";
import { beforeAll, describe, expect, inject, it } from "vitest";
import type { DetachOperation } from "../src/network/detach.js";
import { isDetaching } from "../src/network/view-cap.js";
import { loadFixture } from "./helpers/fetch-repo.js";
import { createRepo, type TestRepo } from "./helpers/git-http.js";
import { fork, inNetwork, type Owner, runDetach } from "./helpers/network.js";
import { principalWithToken } from "./helpers/principals.js";
import { inRepo, newNetworkId, signal } from "./helpers/repo-git.js";

const fx = inject("gcFixtures");

let owner: Owner;
beforeAll(async () => {
  owner = await principalWithToken("user", "git");
});

async function forked(): Promise<{ f: TestRepo; networkId: string }> {
  const p = await createRepo(owner.principalId);
  await loadFixture(p.stub, fx.repo, { allReachable: false });
  const { repo: f } = await fork(owner, p, owner);
  return { f, networkId: await inRepo(p.stub, ({ git }) => git.networkId()) };
}

const detach = (networkId: string, repoId: string) =>
  inNetwork(networkId, (n) => n.detach({ networkId, repoId }));

/** Fails the network's next call to `beginDetach`, before it is sent or after its answer came. */
const loseOnce = (networkId: string, at: "beforeBeginDetach" | "afterBeginDetach") =>
  inNetwork(networkId, (n) => {
    let lost = false;
    n.hooks = {
      [at]: () => {
        if (lost) return;
        lost = true;
        throw new Error(`lost ${at}`);
      },
    };
  });

/**
 * Takes the start the network is about to send, then loses it: its
 * request is still on its way (delivered by the test, later).
 */
async function sendLater(networkId: string, repoId: string) {
  const sent: { start?: DetachOperation & { newNetworkId: string } } = {};
  await inNetwork(networkId, (n) => {
    n.hooks = {
      beforeBeginDetach: () => {
        n.hooks = {};
        const intent = n.registry.detachIntent(repoId);
        if (!intent) throw new Error("no saved start");
        sent.start = { id: intent.operationId, ...intent };
        throw new Error("lost on the way");
      },
    };
  });
  await expect(detach(networkId, repoId)).rejects.toThrow(/lost on the way/);
  if (!sent.start) throw new Error("nothing sent");
  return sent.start;
}

/** A start whose call has reached the network object (`entered` opens once it joined any start under way). */
function joinedDetach(networkId: string, repoId: string) {
  const entered = signal();
  const answer = inNetwork(networkId, (n) => {
    const started = n.detach({ networkId, repoId });
    entered.open();
    return started;
  });
  return { entered, answer };
}

const tooLarge = (repo: TestRepo, large: boolean) =>
  inRepo(repo.stub, (r) => {
    r.detachLimits = large
      ? { packBytes: 0, objects: 0, commits: 0 }
      : { packBytes: 1 << 30, objects: 1 << 20, commits: 1 << 20 };
  });

const memberOf = (networkId: string, repoId: string) =>
  inNetwork(networkId, (n) => ({
    state: n.status().members.find((m) => m.repoId === repoId)?.state ?? null,
    intent: n.registry.detachIntent(repoId) ?? null,
  }));

const repoState = (repo: TestRepo) =>
  inRepo(repo.stub, ({ git }) => {
    const sql = git.context.storage.sql;
    const jobs = sql
      .exec<{ state: string; cursor: ArrayBuffer | null }>(
        "SELECT state, cursor FROM jobs WHERE kind = 'detach'",
      )
      .toArray();
    const cursor = jobs[0]?.cursor
      ? (JSON.parse(new TextDecoder().decode(jobs[0].cursor)) as {
          runId: string;
          oldNetworkId: string;
          newNetworkId: string;
        })
      : undefined;
    return {
      networkId: git.networkId(),
      jobs: jobs.length,
      job: jobs[0]?.state ?? null,
      runId: cursor?.runId ?? null,
      detaching: isDetaching(git),
    };
  });

describe("detach intent", () => {
  it("a start lost before it reached the repository is retried to the same operation and network ids", async () => {
    const { f, networkId } = await forked();
    await loseOnce(networkId, "beforeBeginDetach");

    await expect(detach(networkId, f.id)).rejects.toThrow(/lost beforeBeginDetach/);
    const saved = await memberOf(networkId, f.id);
    expect(saved.state).toBe("detaching");
    expect(saved.intent).toMatchObject({ operationId: expect.any(String) });
    expect(saved.intent?.newNetworkId).not.toBe(networkId);
    expect(await repoState(f)).toMatchObject({ networkId, jobs: 0, detaching: false });

    const retried = await detach(networkId, f.id);
    expect(retried).toEqual({
      ok: true,
      operationId: saved.intent?.operationId,
      newNetworkId: saved.intent?.newNetworkId,
    });
    expect(await memberOf(networkId, f.id)).toEqual(saved);
    expect(await repoState(f)).toMatchObject({
      networkId: saved.intent?.newNetworkId,
      jobs: 1,
      detaching: true,
    });

    expect(await runDetach(f.stub)).toBe("done");
    expect(await repoState(f)).toMatchObject({ detaching: false });
    expect((await memberOf(networkId, f.id)).state).toBe("detached");
  });

  it("a start whose answer was lost after the repository committed it is answered ok again, with no second job", async () => {
    const { f, networkId } = await forked();
    await loseOnce(networkId, "afterBeginDetach");

    await expect(detach(networkId, f.id)).rejects.toThrow(/lost afterBeginDetach/);
    const saved = await memberOf(networkId, f.id);
    expect(saved.state).toBe("detaching");
    const begun = await repoState(f);
    expect(begun).toMatchObject({
      networkId: saved.intent?.newNetworkId,
      jobs: 1,
      job: "queued",
      detaching: true,
    });

    const retried = await detach(networkId, f.id);
    expect(retried).toEqual({
      ok: true,
      operationId: saved.intent?.operationId,
      newNetworkId: saved.intent?.newNetworkId,
    });
    expect(await repoState(f)).toEqual(begun);

    expect(await runDetach(f.stub)).toBe("done");
    expect((await memberOf(networkId, f.id)).state).toBe("detached");
  });

  it("the repository answers ok for an operation it already has and refuses another while it is unresolved", async () => {
    const { f, networkId } = await forked();
    const operation = { id: newUlid(), oldNetworkId: networkId, seq: 1 };
    const target = newNetworkId();
    const start = (to: string, op: DetachOperation) =>
      inRepo(f.stub, (r) => r.beginDetachOperation(to, op));
    expect(await start(target, operation)).toEqual({ ok: true });
    const begun = await repoState(f);
    expect(begun).toMatchObject({ networkId: target, jobs: 1, detaching: true });

    expect(await start(target, operation)).toEqual({ ok: true });
    expect(await repoState(f)).toEqual(begun);

    const other = { id: newUlid(), oldNetworkId: networkId, seq: 2 };
    expect(await start(newNetworkId(), other)).toMatchObject({
      ok: false,
      code: "detach_conflict",
    });
    // The same operation id with another target is another operation.
    expect(await start(newNetworkId(), operation)).toMatchObject({
      ok: false,
      code: "detach_conflict",
    });
    expect(await repoState(f)).toEqual(begun);
  });

  it("an older network object's start, without an operation, is matched by its target and refused while another detach is unresolved", async () => {
    const { f, networkId } = await forked();
    const target = newNetworkId();
    const operation = { id: newUlid(), oldNetworkId: networkId, seq: 1 };
    expect(await inRepo(f.stub, (r) => r.beginDetachOperation(target, operation))).toEqual({
      ok: true,
    });
    const begun = await repoState(f);

    expect(await inRepo(f.stub, (r) => r.beginDetach(target))).toEqual({ ok: true });
    expect(await inRepo(f.stub, (r) => r.beginDetach(newNetworkId()))).toMatchObject({
      ok: false,
      code: "detach_conflict",
    });
    expect(await repoState(f)).toEqual(begun);
  });

  it("asks the repository with the operation, and a repository object without that method keeps the start saved for a retry", async () => {
    const { f, networkId } = await forked();
    // A repository object of an older build: it has only the start without an operation.
    const restore = await inRepo(f.stub, (r) => {
      const proto = Object.getPrototypeOf(r) as object;
      const method = Object.getOwnPropertyDescriptor(proto, "beginDetachOperation");
      if (!method) throw new Error("no beginDetachOperation");
      Reflect.deleteProperty(proto, "beginDetachOperation");
      return () =>
        inRepo(f.stub, () => Object.defineProperty(proto, "beginDetachOperation", method));
    });
    let failed: unknown;
    try {
      failed = await detach(networkId, f.id).then(
        (answer) => ({ answer }),
        (error: unknown) => ({ threw: String(error) }),
      );
    } finally {
      await restore();
    }
    expect(failed).toMatchObject({ threw: expect.any(String) });
    const saved = await memberOf(networkId, f.id);
    expect(saved.state).toBe("detaching");
    expect(saved.intent).not.toBeNull();
    expect(await repoState(f)).toMatchObject({ networkId, jobs: 0, detaching: false });

    expect(await detach(networkId, f.id)).toEqual({
      ok: true,
      operationId: saved.intent?.operationId,
      newNetworkId: saved.intent?.newNetworkId,
    });
    expect(await repoState(f)).toMatchObject({
      networkId: saved.intent?.newNetworkId,
      jobs: 1,
      detaching: true,
    });
  });

  it("a repository leaving another network than the operation names refuses it", async () => {
    const { f } = await forked();
    const operation = { id: newUlid(), oldNetworkId: newNetworkId(), seq: 1 };
    const before = await repoState(f);
    expect(
      await inRepo(f.stub, (r) => r.beginDetachOperation(newNetworkId(), operation)),
    ).toMatchObject({ ok: false });
    expect(await repoState(f)).toEqual(before);
  });

  it("stays detaching after its job failed, until the detach is resumed and resolved", async () => {
    const { f, networkId } = await forked();
    const begun = await detach(networkId, f.id);
    if (!begun.ok) throw new Error(begun.error);
    await inRepo(f.stub, ({ git }) => {
      git.context.storage.sql.exec("UPDATE jobs SET state = 'failed' WHERE job_id = 'detach'");
    });

    expect(await repoState(f)).toMatchObject({ job: "failed", detaching: true });
    const exported = await inRepo(f.stub, (r) =>
      r.exportForForkIn(begun.newNetworkId, `fork:${newUlid()}`, 60_000),
    );
    expect(exported).toMatchObject({ ok: false, code: "parent_detaching" });

    await inRepo(f.stub, ({ git }) => {
      git.context.storage.sql.exec("UPDATE jobs SET state = 'queued' WHERE job_id = 'detach'");
    });
    expect(await runDetach(f.stub)).toBe("done");
    expect(await repoState(f)).toMatchObject({ job: "done", detaching: false });
  });

  it("a job that stopped without swapping (a cursor it cannot read) leaves the detach unresolved", async () => {
    const { f, networkId } = await forked();
    const begun = await detach(networkId, f.id);
    if (!begun.ok) throw new Error(begun.error);
    await inRepo(f.stub, ({ git }) => {
      git.context.storage.sql.exec(
        "UPDATE jobs SET cursor = ? WHERE job_id = 'detach'",
        new TextEncoder().encode(JSON.stringify({ v: 99 })),
      );
    });
    expect(await runDetach(f.stub)).toBe("failed");
    expect(await repoState(f)).toMatchObject({ job: "failed", detaching: true });
  });

  it("a start the repository refused is undone with its intent, and the next start is a new operation", async () => {
    const { f, networkId } = await forked();
    await inRepo(f.stub, (r) => {
      r.detachLimits = { packBytes: 0, objects: 0, commits: 0 };
    });
    expect(await detach(networkId, f.id)).toMatchObject({ ok: false, code: "too_large" });
    expect(await memberOf(networkId, f.id)).toEqual({ state: "active", intent: null });

    await inRepo(f.stub, (r) => {
      r.detachLimits = { packBytes: 1 << 30, objects: 1 << 20, commits: 1 << 20 };
    });
    const begun = await detach(networkId, f.id);
    expect(begun.ok).toBe(true);
    expect((await memberOf(networkId, f.id)).intent).toMatchObject({
      operationId: begun.ok ? begun.operationId : "",
    });
  });

  it("a deleted member takes its detach intent with it", async () => {
    const { f, networkId } = await forked();
    await loseOnce(networkId, "beforeBeginDetach");
    await expect(detach(networkId, f.id)).rejects.toThrow(/lost/);
    expect((await memberOf(networkId, f.id)).intent).not.toBeNull();
    await inNetwork(networkId, (n) => n.removeMember({ networkId, repoId: f.id }));
    expect(await memberOf(networkId, f.id)).toEqual({ state: null, intent: null });
  });

  it("a detached member is no longer detaching and keeps no intent", async () => {
    const { f, networkId } = await forked();
    const begun = await detach(networkId, f.id);
    expect(begun.ok).toBe(true);
    expect(await runDetach(f.stub)).toBe("done");
    expect(await memberOf(networkId, f.id)).toEqual({ state: "detached", intent: null });
    expect(await detach(networkId, f.id)).toMatchObject({ ok: false, code: "bad_state" });
  });

  it("concurrent starts of one repository share one delivery and one answer", async () => {
    const { f, networkId } = await forked();
    const paused = signal();
    const release = signal();
    const deliveries: string[] = [];
    await inNetwork(networkId, (n) => {
      n.hooks = {
        beforeBeginDetach: async () => {
          paused.open();
          await release.wait();
        },
        afterBeginDetach: (repoId) => {
          deliveries.push(repoId);
        },
      };
    });
    const first = detach(networkId, f.id);
    await paused.wait();
    const second = joinedDetach(networkId, f.id);
    await second.entered.wait();
    release.open();
    const [a, b] = await Promise.all([first, second.answer]);
    expect(a.ok).toBe(true);
    expect(b).toEqual(a);
    expect(deliveries).toEqual([f.id]);
    expect(await repoState(f)).toMatchObject({ jobs: 1, detaching: true });
  });

  it("a refusal shared by concurrent starts is undone once, and the repository stays where it was", async () => {
    const { f, networkId } = await forked();
    await tooLarge(f, true);
    const paused = signal();
    const release = signal();
    const deliveries: string[] = [];
    await inNetwork(networkId, (n) => {
      n.hooks = {
        beforeBeginDetach: async () => {
          paused.open();
          await release.wait();
        },
        afterBeginDetach: (repoId) => {
          deliveries.push(repoId);
        },
      };
    });
    const before = await repoState(f);
    const first = detach(networkId, f.id);
    await paused.wait();
    const second = joinedDetach(networkId, f.id);
    await second.entered.wait();
    release.open();
    const [a, b] = await Promise.all([first, second.answer]);
    expect(a).toMatchObject({ ok: false, code: "too_large" });
    expect(b).toEqual(a);
    expect(deliveries).toEqual([f.id]);
    expect(await memberOf(networkId, f.id)).toEqual({ state: "active", intent: null });
    expect(await repoState(f)).toEqual(before);
  });

  it("a start delivered after the network undid its operation is refused and starts nothing", async () => {
    const { f, networkId } = await forked();
    const late = await sendLater(networkId, f.id);
    await tooLarge(f, true);
    expect(await detach(networkId, f.id)).toMatchObject({ ok: false, code: "too_large" });
    expect(await memberOf(networkId, f.id)).toEqual({ state: "active", intent: null });

    await tooLarge(f, false);
    const before = await repoState(f);
    expect(
      await inRepo(f.stub, (r) => r.beginDetachOperation(late.newNetworkId, late)),
    ).toMatchObject({ ok: false, code: "detach_stale" });
    expect(await repoState(f)).toEqual(before);
    expect(before).toMatchObject({ networkId, jobs: 0, detaching: false });

    const next = await detach(networkId, f.id);
    expect(next.ok).toBe(true);
    if (next.ok) expect(next.operationId).not.toBe(late.id);
  });

  it("a start delivered before a retry is refused keeps the network's intent: the retry is answered ok", async () => {
    const { f, networkId } = await forked();
    const late = await sendLater(networkId, f.id);
    expect(await inRepo(f.stub, (r) => r.beginDetachOperation(late.newNetworkId, late))).toEqual({
      ok: true,
    });
    await tooLarge(f, true);
    const saved = await memberOf(networkId, f.id);
    expect(await detach(networkId, f.id)).toEqual({
      ok: true,
      operationId: late.id,
      newNetworkId: late.newNetworkId,
    });
    expect(await memberOf(networkId, f.id)).toEqual(saved);
    expect(await repoState(f)).toMatchObject({ networkId: late.newNetworkId, detaching: true });
  });
});
