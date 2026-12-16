import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { DO_MEMORY, isolateMemory, isolatePackIndexes } from "@fyrden/adapters-cloudflare/git";
import { uniqueId } from "@fyrden/testing";
import { describe, expect, it, vi } from "vitest";
import { inRepo, newRepo } from "./helpers/repo-git.js";

const POOL = DO_MEMORY.operationPoolBytes;
const MiB = 1024 * 1024;

describe("Durable Objects of one isolate", () => {
  it("never reserve more than the ceiling between two repositories: the second waits, then goes on", async () => {
    const [first, second] = [await newRepo(), await newRepo()];
    const held = await inRepo(first.stub, (repo) => repo.git.memory.reserve(POOL - 10 * MiB));
    const granted = inRepo(second.stub, async (repo) => {
      const reservation = await repo.git.memory.reserve(20 * MiB);
      const networkId = repo.git.networkId();
      const listed = await repo.git.bucket.list({ prefix: `net/${networkId}/` });
      const reserved = isolateMemory.reservedBytes;
      reservation.release();
      return { networkId, objects: listed.objects.length, reserved };
    });
    const stats = () => inRepo(second.stub, (repo) => repo.git.memory.stats());
    for (let trips = 0; (await stats()).waiting === 0 && trips < 100; trips++);
    expect(await stats()).toMatchObject({ reservedBytes: 0, waiting: 1 });
    const third = await newRepo();
    expect(
      await inRepo(third.stub, (repo) => {
        const slice = repo.git.memory.tryReserve(MiB);
        slice?.release();
        return slice?.bytes;
      }),
    ).toBe(MiB);
    await inRepo(first.stub, () => held.release());
    expect(await granted).toEqual({ networkId: second.networkId, objects: 0, reserved: 20 * MiB });
    expect(isolateMemory.reservedBytes).toBe(0);
  });

  it("get a reset repository's bytes back once it runs again", async () => {
    const [lost, other] = [await newRepo(), await newRepo()];
    await inRepo(lost.stub, (repo) => repo.git.memory.reserve(POOL));
    expect(await inRepo(other.stub, (repo) => repo.git.memory.tryReserve(MiB))).toBeUndefined();
    await runInDurableObject(lost.stub, (_, state) => state.abort("reset")).catch(() => {});
    // The old stub keeps failing after its object was reset (measured 2026-12-16, workerd 1.20261101.1).
    const again = env.REPO.get(lost.stub.id);
    expect(await inRepo(again, (repo) => repo.git.memory.stats().reservedBytes)).toBe(0);
    expect(isolateMemory.reservedBytes).toBe(0);
  });

  it("keep their pack indexes within one allowance", async () => {
    const repos = [await newRepo(), await newRepo()];
    const before = isolatePackIndexes.bytes;
    for (const { stub } of repos)
      await inRepo(stub, ({ git }) =>
        git.packIndexes.load("pack", 1024, async () => new Uint32Array(256)),
      );
    expect(isolatePackIndexes.bytes - before).toBe(2 * 1024);
  });

  it("all join the ceiling, whatever their class", async () => {
    const join = vi.spyOn(isolateMemory, "join");
    try {
      for (const namespace of [env.REPO, env.NETWORK, env.RUN, env.ORG, env.CONCURRENCY]) {
        const stub = (namespace as DurableObjectNamespace).getByName(uniqueId("joins"));
        await runInDurableObject(stub, () => {});
        expect(join).toHaveBeenLastCalledWith(stub.id.toString(), expect.anything());
      }
      expect(join).toHaveBeenCalledTimes(5);
    } finally {
      join.mockRestore();
    }
  });
});
