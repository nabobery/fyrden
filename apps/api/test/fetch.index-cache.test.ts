import { createClockBlockCache } from "@fyrden/adapters-cloudflare";
import {
  PackIndexCache,
  packObjectKey,
  type RepoGitStorage,
} from "@fyrden/adapters-cloudflare/git";
import { oidFromHex, type PackId, PackIdx, parseFetchArgs } from "@fyrden/git-core";
import { uniqueId } from "@fyrden/testing";
import { beforeAll, describe, expect, inject, it } from "vitest";
import { planFetchInRepo } from "../src/git/fetch/plan.js";
import { idxBytesAtMost, liveView } from "../src/git/pack-view.js";
import { countingBucket, loadFixture, storeFixture } from "./helpers/fetch-repo.js";
import { createRepo } from "./helpers/git-http.js";
import { principalWithToken } from "./helpers/principals.js";
import { inRepo } from "./helpers/repo-git.js";

const fixture = inject("fetchFixtures").single;
let owner: { principalId: string; token: string };
beforeAll(async () => {
  owner = await principalWithToken("user", "git");
});
const args = () =>
  parseFetchArgs(
    [
      ...[...new Set(fixture.refs.map((r) => r.oid))].map((oid) => `want ${oid}`),
      "ofs-delta",
      "no-progress",
      "done",
    ].map((line) => new TextEncoder().encode(line)),
  );

async function setup() {
  const repo = await createRepo(owner.principalId);
  const packIds = await loadFixture(repo.stub, fixture);
  const packId = packIds[0];
  if (!packId) throw new Error("missing fixture pack");
  return { repo, packId };
}

async function plan(git: RepoGitStorage, repoId: string) {
  const reply = await planFetchInRepo(
    { git, memoryBlocks: createClockBlockCache(), ownedAsGranted: () => true },
    {
      repoId,
      args: args(),
      plan: "paid",
      holder: uniqueId("fetch"),
    },
  );
  if (!reply.ok) throw new Error(reply.message);
  if (reply.lease) git.leases.release(reply.lease.leaseId);
  expect(reply.pack).toBe("as-is");
  return reply;
}

async function index(git: RepoGitStorage, packId: PackId) {
  const object = await git.bucket.get(packObjectKey(git.networkId(), packId, "idx"));
  if (!object) throw new Error("missing fixture index");
  return PackIdx.parse(new Uint8Array(await object.arrayBuffer()));
}

function setCache(git: RepoGitStorage, cache: PackIndexCache) {
  (git as { packIndexes: PackIndexCache }).packIndexes = cache;
}

describe("fetch planning's small immutable indexes", () => {
  it("reuses the parsed whole index across plans with no warm R2 GET", async () => {
    const { repo, packId } = await setup();
    await inRepo(repo.stub, async ({ git }) => {
      const before = git.memory.stats().reservedBytes;
      const row = git.registry.get(packId);
      if (!row || row.bytes === null) throw new Error("missing pack row");
      const bound = idxBytesAtMost(row.objectCount, row.bytes);
      expect(bound).toBeDefined();
      const bucket = git.bucket;
      const counted = countingBucket(bucket);
      (git as { bucket: R2Bucket }).bucket = counted.bucket;
      const begin = git.memory.begin;
      const reservations: number[] = [];
      git.memory.begin = async (bytes, options) => {
        const operation = await begin(bytes, options);
        const reserve = operation.reserve;
        const tryReserve = operation.tryReserveWithinShare;
        operation.reserve = (bytes, signal) => {
          reservations.push(bytes);
          return reserve(bytes, signal);
        };
        operation.tryReserveWithinShare = (bytes) => {
          reservations.push(bytes);
          return tryReserve(bytes);
        };
        return operation;
      };
      try {
        const first = await plan(git, repo.id);
        const cached = git.packIndexes.get(packId);
        expect(cached).toBeInstanceOf(PackIdx);
        expect(counted.calls).toEqual(["get"]);
        const again = await plan(git, repo.id);
        expect([first.calls.r2, again.calls.r2]).toEqual([1, 0]);
        expect(counted.calls).toEqual(["get"]);
        expect(again.parts).toEqual(first.parts);
        expect(git.packIndexes.get(packId)).toBe(cached);
        expect(reservations.filter((bytes) => bytes === bound)).toHaveLength(2);
        expect(git.memory.stats().reservedBytes).toBe(before);
      } finally {
        git.memory.begin = begin;
        (git as { bucket: R2Bucket }).bucket = bucket;
      }
    });
  });

  it("shares whole indexes already loaded by another repository reader", async () => {
    const { repo, packId } = await setup();
    await inRepo(repo.stub, async ({ git }) => {
      const view = liveView(git);
      expect(
        await view.packs[0]?.idx.lookup(oidFromHex(fixture.objects[0] as string)),
      ).not.toBeNull();
      const held = git.packIndexes.get(packId);
      expect(held).toBeInstanceOf(PackIdx);
      expect((await plan(git, repo.id)).calls.r2).toBe(0);
      expect(git.packIndexes.get(packId)).toBe(held);
    });
  });

  it("rejects a cached full index beyond the recorded size bound", async () => {
    const { repo, packId } = await setup();
    await inRepo(repo.stub, async ({ git }) => {
      await plan(git, repo.id);
      expect(git.packIndexes.get(packId)).toBeInstanceOf(PackIdx);
      git.context.storage.sql.exec("UPDATE packs SET object_count = 0 WHERE pack_id = ?", packId);
      const before = git.memory.stats().reservedBytes;
      await expect(plan(git, repo.id)).rejects.toThrow("exceeds its recorded size bound");
      expect(git.memory.stats().reservedBytes).toBe(before);
    });
  });

  it("loads the full index when the shared cache holds only a fanout", async () => {
    const { repo, packId } = await setup();
    await inRepo(repo.stub, async ({ git }) => {
      const held = await index(git, packId);
      await git.packIndexes.load(packId, held.fanout.byteLength, async () => held.fanout);
      const reply = await plan(git, repo.id);
      expect(reply.calls.r2).toBe(1);
      expect(git.packIndexes.get(packId)).toBe(held.fanout);
    });
  });

  it("keeps full indexes beyond the cache cap charged to each operation", async () => {
    const { repo } = await setup();
    await inRepo(repo.stub, async ({ git }) => {
      const cache = new PackIndexCache(4096);
      setCache(git, cache);
      const before = git.memory.stats().reservedBytes;
      const first = await plan(git, repo.id);
      const again = await plan(git, repo.id);
      expect([first.calls.r2, again.calls.r2]).toEqual([1, 1]);
      expect(again.parts).toEqual(first.parts);
      expect(cache.count).toBe(0);
      expect(cache.bytes).toBe(0);
      expect(git.memory.stats().reservedBytes).toBe(before);
    });
  });

  it("does not use a size-unknown index as an unreserved whole-cache hit", async () => {
    const { repo, packId } = await setup();
    await inRepo(repo.stub, async ({ git }) => {
      const held = await index(git, packId);
      await git.packIndexes.load(packId, held.byteLength, async () => held);
      git.context.storage.sql.exec(
        "UPDATE packs SET object_count = NULL WHERE pack_id = ?",
        packId,
      );
      const before = git.memory.stats().reservedBytes;
      const first = await plan(git, repo.id);
      const again = await plan(git, repo.id);
      expect([first.calls.r2, again.calls.r2]).toEqual([1, 1]);
      expect(again.parts).toEqual(first.parts);
      expect(git.memory.stats().reservedBytes).toBe(before);
    });
  });

  it("reloads an evicted index instead of keeping a view outside the bounded cache", async () => {
    const { repo, packId } = await setup();
    await inRepo(repo.stub, async ({ git }) => {
      const held = await index(git, packId);
      const cache = new PackIndexCache(4 * held.byteLength);
      setCache(git, cache);
      const first = await plan(git, repo.id);
      for (let i = 0; i < 4; i++)
        await cache.load(uniqueId("other-pack"), held.byteLength, async () => held);
      expect(cache.get(packId)).toBeUndefined();
      const again = await plan(git, repo.id);
      expect([first.calls.r2, again.calls.r2]).toEqual([1, 1]);
      expect(again.parts).toEqual(first.parts);
      expect(cache.bytes).toBeLessThanOrEqual(cache.maxBytes);
    });
  });

  it("drops retired packs and reads the replacement pack's index", async () => {
    const { repo, packId } = await setup();
    await inRepo(repo.stub, async ({ git }) => {
      await plan(git, repo.id);
      expect(git.packIndexes.get(packId)).toBeInstanceOf(PackIdx);
      const replacement = await storeFixture(git, { ...fixture, refs: [] });
      const result = git.refStore.commitSync({
        addPacks: [],
        removePacks: [packId],
        refUpdates: [],
        expectedVersion: git.refStore.readRefsSync().version,
      });
      expect(result.ok).toBe(true);
      const next = await plan(git, repo.id);
      expect(next.calls.r2).toBe(1);
      expect(git.packIndexes.get(packId)).toBeUndefined();
      expect(git.packIndexes.get(replacement[0] as string)).toBeInstanceOf(PackIdx);
      expect(next.parts.filter((part) => part.kind === "stored").map((part) => part.key)).toEqual(
        replacement.map((id) => git.registry.get(id)?.r2Key),
      );
    });
  });
});
