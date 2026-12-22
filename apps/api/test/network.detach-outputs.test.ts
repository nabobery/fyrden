// A detach's finished outputs wait for its swap as `indexing` packs: their
// lease is renewed while the detach runs, so neither retire job reclaims
// them however long it takes; outputs reclaimed while it was blocked are
// rebuilt when it resumes.

import { beforeAll, describe, expect, inject, it } from "vitest";
import type { RepoDO } from "../src/do/RepoDO.js";
import { driveDetach, liveObjects, readDetachCursor } from "./helpers/detach.js";
import { loadFixture } from "./helpers/fetch-repo.js";
import { HOUR } from "./helpers/gc.js";
import { createRepo, type TestRepo } from "./helpers/git-http.js";
import { advance, packStates, runJob, setOffset, setPolicy } from "./helpers/maintenance.js";
import { fork, inNetwork, type Owner } from "./helpers/network.js";
import { principalWithToken } from "./helpers/principals.js";
import { inRepo } from "./helpers/repo-git.js";

const fx = inject("gcFixtures");

let owner: Owner;
beforeAll(async () => {
  owner = await principalWithToken("user", "git");
});

async function forked(sliceObjects: number): Promise<{ f: TestRepo; networkId: string }> {
  const p = await createRepo(owner.principalId);
  await loadFixture(p.stub, fx.repo, { allReachable: false });
  const { repo: f } = await fork(owner, p, owner);
  await setPolicy(f.stub, { sliceObjects });
  return { f, networkId: await inRepo(p.stub, ({ git }) => git.networkId()) };
}

async function startDetach(f: TestRepo, networkId: string) {
  const begun = await inNetwork(networkId, (n) => n.detach({ networkId, repoId: f.id }));
  if (!begun.ok) throw new Error(begun.error);
  return begun;
}

const stateOf = async (f: TestRepo, packId: string) =>
  (await packStates(f.stub)).find((p) => p.pack_id === packId)?.state ?? "gone";

describe("detach outputs", () => {
  it("keeps its outputs through a detach longer than a day, the retire job running between slices", async () => {
    const { f, networkId } = await forked(1);
    const STEP = 90 * 60 * 1000;
    let advanced = 0;
    await inRepo(f.stub, (repo: RepoDO) => {
      repo.detachHooks = {
        onSlice: (cursor) => {
          // Each slice after the write starts 90 minutes after the last (a lease lasts 2 hours):
          // the alarm runs no other slice in that invocation.
          if (cursor.outputs.length === 0 || cursor.phase === "notify" || advanced >= 20) return;
          advanced++;
          setOffset(repo.git, repo.git.context.now() - Date.now() + STEP);
        },
      };
    });
    const begun = await startDetach(f, networkId);
    let state = "queued";
    let first: string | undefined;
    for (let i = 0; i < 500 && (state === "queued" || state === "running"); i++) {
      state = await driveDetach(f.stub, 1);
      if (state === "unfinished") state = "queued";
      const cursor = await readDetachCursor(f);
      first ??= cursor?.outputs[0];
      await runJob(f.stub, "retire-packs");
      if (first && cursor && cursor.phase !== "notify")
        expect(await stateOf(f, first)).toBe("indexing");
    }
    expect(state).toBe("done");
    expect(first).toBeDefined();
    expect(await stateOf(f, first ?? "")).toBe("live");
    expect(advanced * STEP).toBeGreaterThan(24 * HOUR);
    const live = await liveObjects(f);
    expect(live.networks).toEqual([begun.newNetworkId]);
    for (const o of fx.withoutSide) expect(live.objects).toContain(o);
  });

  it("rebuilds outputs reclaimed while it was blocked, when it resumes", async () => {
    const { f, networkId } = await forked(2);
    let failing = true;
    await inRepo(f.stub, (repo: RepoDO) => {
      repo.detachHooks = {
        onSlice: (cursor) => {
          if (failing && cursor.phase === "verify" && (cursor.check ?? 0) > 0)
            throw new Error("storage unavailable");
        },
      };
    });
    const begun = await startDetach(f, networkId);
    expect(await driveDetach(f.stub)).toBe("failed");
    const blocked = await readDetachCursor(f);
    expect(blocked?.blocked?.reason).toBe("retries_exhausted");
    const [output] = blocked?.outputs ?? [];
    if (!output) throw new Error("no output before the block");

    // Blocked past the lease and the stale-output age: the retire job reclaims the output.
    await advance(f.stub, 25 * HOUR);
    await runJob(f.stub, "retire-packs");
    expect(await stateOf(f, output)).not.toBe("indexing");

    failing = false;
    expect(await f.stub.resumeDetach()).toEqual({ ok: true, fromStart: false });
    expect(await driveDetach(f.stub)).toBe("done");
    const status = await f.stub.detachStatus();
    expect(status).toMatchObject({ state: "detached" });
    expect(status?.round).toBeGreaterThan(blocked?.round ?? 0);
    const live = await liveObjects(f);
    expect(live.networks).toEqual([begun.newNetworkId]);
    for (const o of fx.withoutSide) expect(live.objects).toContain(o);
  });
});
