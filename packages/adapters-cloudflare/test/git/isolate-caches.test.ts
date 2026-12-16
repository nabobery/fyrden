import { evictDurableObject, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { BLOCK_SIZE } from "@fyrden/git-core";
import { uniqueId } from "@fyrden/testing";
import { describe, expect, it, vi } from "vitest";
import { isolateBlockCache } from "../../src/cache/clock-block-cache.js";
import { newPackId } from "../../src/git/keys.js";
import { DO_MEMORY, MemoryWaitTimeoutError } from "../../src/git/memory-budget.js";
import {
  type HeldPackIndex,
  PackIndexAllowance,
  PackIndexCache,
} from "../../src/git/pack-index-cache.js";

const KiB = 1024;
const fanout = async () => new Uint32Array(256);

function isolate(maxBytes: number, maxWaitMs?: number) {
  const clock = { now: 1_000 };
  const allowance = new PackIndexAllowance(maxBytes, maxWaitMs, () => clock.now);
  let last = 0;
  return {
    clock,
    allowance,
    cache: (objectId = `object-${last++}`) => new PackIndexCache({ allowance, objectId }),
  };
}

describe("pack index caches of one isolate", () => {
  it("stay within one allowance, the least recently used index of any object going first", async () => {
    const { allowance, cache } = isolate(4 * KiB);
    const [a, b] = [cache(), cache()];
    await a.load("a1", KiB, fanout);
    await b.load("b1", KiB, fanout);
    await a.load("a2", KiB, fanout);
    await b.load("b2", KiB, fanout);
    expect(allowance.bytes).toBe(4 * KiB);
    a.get("a1");
    await a.load("a3", KiB, fanout);
    expect(b.get("b1")).toBeUndefined();
    expect([a.get("a1"), a.get("a2"), b.get("b2")]).not.toContain(undefined);
    await b.load("b3", KiB, fanout);
    expect(a.get("a3")).toBeUndefined();
    expect(allowance.bytes).toBe(4 * KiB);
    expect(a.bytes + b.bytes).toBe(4 * KiB);
  });

  it("keep each object's packs apart when one leaves its repository", async () => {
    const { cache } = isolate(4 * KiB);
    const [a, b] = [cache(), cache()];
    await a.load("shared", KiB, fanout);
    await b.load("shared", KiB, fanout);
    a.retain(new Set());
    expect(a.get("shared")).toBeUndefined();
    expect(b.get("shared")).toBeDefined();
  });

  it("make a load wait for another object's loads, which it then starts itself", async () => {
    const { allowance, cache } = isolate(4 * KiB);
    const [a, b] = [cache(), cache()];
    const loads = Array.from({ length: 4 }, () => Promise.withResolvers<HeldPackIndex>());
    const held = loads.map((load, i) => a.load(`a${i}`, KiB, () => load.promise));
    let started = false;
    const waiting = b.load("b", KiB, () => {
      started = true;
      return fanout();
    });
    expect(started).toBe(false);
    loads[0]?.resolve(new Uint32Array(256));
    await held[0];
    expect(started).toBe(false);
    await waiting;
    expect(started).toBe(true);
    expect(allowance.bytes).toBe(4 * KiB);
    expect(b.bytes).toBe(KiB);
  });

  it("end a wait for another object's loads at the limit", async () => {
    const { clock, cache } = isolate(4 * KiB, 100);
    const [a, b] = [cache(), cache()];
    for (let i = 0; i < 4; i++) void a.load(`a${i}`, KiB, () => new Promise(() => {}));
    const wait = b.load("b", KiB, fanout);
    clock.now += 100;
    await expect(wait).rejects.toThrow(MemoryWaitTimeoutError);
    expect(b.count).toBe(0);
  });

  it("measure that limit by the clock, however early or late the timer runs", async () => {
    const { clock, cache } = isolate(4 * KiB, 100);
    const [a, b] = [cache(), cache()];
    for (let i = 0; i < 4; i++) void a.load(`a${i}`, KiB, () => new Promise(() => {}));
    const retries: (() => void)[] = [];
    const timers = vi.spyOn(globalThis, "setTimeout").mockImplementation(((retry: () => void) => {
      retries.push(retry);
      return 0;
    }) as never);
    try {
      const rejected = vi.fn();
      const wait = b.load("b", KiB, fanout).catch(rejected);
      const runTimer = async () => {
        retries.shift()?.();
        for (let turns = 0; turns < 5; turns++) await Promise.resolve();
      };
      clock.now += 99;
      for (let early = 0; early < 3; early++) await runTimer();
      expect(rejected).not.toHaveBeenCalled();
      clock.now += 10_000;
      await runTimer();
      expect(rejected).toHaveBeenCalledExactlyOnceWith(expect.any(MemoryWaitTimeoutError));
      await wait;
    } finally {
      timers.mockRestore();
    }
  });

  it("stop counting a reset object's indexes and loads once it is constructed again", async () => {
    const { allowance, cache } = isolate(4 * KiB);
    const before = cache("repo");
    await before.load("held", KiB, fanout);
    void before.load("lost", KiB, () => new Promise(() => {}));
    expect(allowance.bytes).toBe(2 * KiB);
    const after = cache("repo");
    expect(allowance.bytes).toBe(0);
    expect(after.get("held")).toBeUndefined();
  });
});

describe("pack block cache of the isolate", () => {
  const block = (fill: number, length = BLOCK_SIZE) => new Uint8Array(length).fill(fill);

  it("holds 16 MiB for every object together, across an object's eviction", async () => {
    const objects = [0, 1, 2].map(() => env.GIT_STORE_PROBE.getByName(uniqueId("blocks")));
    const pack = newPackId(Date.now());
    const each = Math.ceil(DO_MEMORY.blockCacheBytes / BLOCK_SIZE / 2);
    for (const stub of objects) {
      const bytes = await runInDurableObject(stub, async (_, state) => {
        const scope = state.id.toString();
        for (let i = 0; i < each; i++) await isolateBlockCache.put(scope, pack, i, block(1));
        return isolateBlockCache.bytes;
      });
      expect(bytes).toBeLessThanOrEqual(DO_MEMORY.blockCacheBytes);
      await evictDurableObject(stub);
    }
    expect(isolateBlockCache.bytes).toBeGreaterThan(DO_MEMORY.blockCacheBytes - BLOCK_SIZE);
  });

  it("never answers one network's read with another's block, even for one pack id", async () => {
    const pack = newPackId(Date.now());
    const scopes = [uniqueId("net"), uniqueId("net")] as const;
    await isolateBlockCache.put(scopes[0], pack, 0, block(7, 10));
    expect(await isolateBlockCache.get(scopes[1], pack, 0)).toBeUndefined();
    await isolateBlockCache.put(scopes[1], pack, 0, block(9, 10));
    expect(await isolateBlockCache.get(scopes[0], pack, 0)).toEqual(block(7, 10));
    expect(await isolateBlockCache.get(scopes[1], pack, 0)).toEqual(block(9, 10));
  });
});
