// The start of a detach is one saved operation: retried after a lost
// request or a lost reply it converges to the same operation and network
// ids, and the repository counts as detaching until that operation is
// resolved, whatever state its job is in.

import { newUlid } from "@fyrden/adapters-cloudflare/git";
import { beforeAll, describe, expect, inject, it } from "vitest";
import { isDetaching } from "../src/network/view-cap.js";
import { loadFixture } from "./helpers/fetch-repo.js";
import { createRepo, type TestRepo } from "./helpers/git-http.js";
import { fork, inNetwork, type Owner, runDetach } from "./helpers/network.js";
import { principalWithToken } from "./helpers/principals.js";
import { inRepo, newNetworkId } from "./helpers/repo-git.js";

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
    const operation = { id: newUlid(), oldNetworkId: networkId };
    const target = newNetworkId();
    expect(await inRepo(f.stub, (r) => r.beginDetach(target, operation))).toEqual({ ok: true });
    const begun = await repoState(f);
    expect(begun).toMatchObject({ networkId: target, jobs: 1, detaching: true });

    expect(await inRepo(f.stub, (r) => r.beginDetach(target, operation))).toEqual({ ok: true });
    expect(await repoState(f)).toEqual(begun);

    const other = { id: newUlid(), oldNetworkId: networkId };
    expect(await inRepo(f.stub, (r) => r.beginDetach(newNetworkId(), other))).toMatchObject({
      ok: false,
      code: "detach_conflict",
    });
    // The same operation id with another target is another operation.
    expect(await inRepo(f.stub, (r) => r.beginDetach(newNetworkId(), operation))).toMatchObject({
      ok: false,
      code: "detach_conflict",
    });
    // A caller without an operation id (an older network object) is matched by its target.
    expect(await inRepo(f.stub, (r) => r.beginDetach(target))).toEqual({ ok: true });
    expect(await inRepo(f.stub, (r) => r.beginDetach(newNetworkId()))).toMatchObject({
      ok: false,
      code: "detach_conflict",
    });
    expect(await repoState(f)).toEqual(begun);
  });

  it("a repository leaving another network than the operation names refuses it", async () => {
    const { f } = await forked();
    const operation = { id: newUlid(), oldNetworkId: newNetworkId() };
    const before = await repoState(f);
    expect(await inRepo(f.stub, (r) => r.beginDetach(newNetworkId(), operation))).toMatchObject({
      ok: false,
    });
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

  it("a job that finished without swapping (a cursor it cannot read) leaves the detach unresolved", async () => {
    const { f, networkId } = await forked();
    const begun = await detach(networkId, f.id);
    if (!begun.ok) throw new Error(begun.error);
    await inRepo(f.stub, ({ git }) => {
      git.context.storage.sql.exec(
        "UPDATE jobs SET cursor = ? WHERE job_id = 'detach'",
        new TextEncoder().encode(JSON.stringify({ v: 99 })),
      );
    });
    expect(await runDetach(f.stub)).toBe("done");
    expect(await repoState(f)).toMatchObject({ job: "done", detaching: true });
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
});
