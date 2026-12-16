import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { uniqueId } from "@fyrden/testing";
import { describe, expect, it, vi } from "vitest";
import { MemoryCeiling } from "../../src/git/isolate-memory.js";
import {
  createDoMemoryBudget,
  type DoMemoryBudgetOptions,
  isolateMemory,
  MemoryWaitTimeoutError,
} from "../../src/git/memory-budget.js";

const originalDeref = WeakRef.prototype.deref;

function isolate(total: number) {
  const clock = { now: 1_000 };
  const ceiling = new MemoryCeiling(total, () => clock.now);
  let last = 0;
  return {
    clock,
    ceiling,
    object: (bytes = total, options: DoMemoryBudgetOptions = {}, objectId = `object-${last++}`) =>
      createDoMemoryBudget(bytes, { ...options, isolate: { ceiling, objectId } }),
  };
}

describe("memory ceiling of an isolate", () => {
  it("makes the second object wait, then go on once the first releases", async () => {
    const { ceiling, object } = isolate(100);
    const [a, b] = [object(), object()];
    const held = await a.reserve(70);
    let granted = false;
    const second = b.reserve(60).then((reservation) => {
      granted = true;
      return reservation;
    });
    expect(b.stats()).toMatchObject({ reservedBytes: 0, waiting: 1 });
    expect(b.tryReserve(60)).toBeUndefined();
    expect(granted).toBe(false);
    expect(ceiling.reservedBytes).toBe(70);
    held.release();
    expect((await second).bytes).toBe(60);
    expect(ceiling.reservedBytes).toBe(60);
    expect(a.tryReserve(41)).toBeUndefined();
  });

  it("takes from the object's own budget and the ceiling together, or neither", () => {
    const { ceiling, object } = isolate(100);
    const [a, b] = [object(60), object(60)];
    expect(a.tryReserve(50)).toBeDefined();
    expect(a.tryReserve(20)).toBeUndefined();
    expect(b.tryReserve(55)).toBeUndefined();
    expect([a, b].map((budget) => budget.stats().reservedBytes)).toEqual([50, 0]);
    expect(ceiling.reservedBytes).toBe(50);
    const rest = b.tryReserve(50);
    expect(ceiling.reservedBytes).toBe(100);
    rest?.release();
    rest?.release();
    expect(ceiling.reservedBytes).toBe(50);
  });

  it("ends a wait for another object's bytes at its limit or signal, leaving no place held", async () => {
    const { object } = isolate(100);
    const [a, b, c] = [object(), object(100, { maxWaitMs: 20 }), object()];
    await a.reserve(70);
    await expect(b.reserve(60)).rejects.toThrow(MemoryWaitTimeoutError);
    expect(await b.reserveWithin(60, 5)).toBeUndefined();
    const controller = new AbortController();
    const reason = new Error("request ended");
    const pending = c.reserve(60, controller.signal);
    controller.abort(reason);
    await expect(pending).rejects.toBe(reason);
    expect((await b.reserve(10)).bytes).toBe(10);
  });

  it("serves waiting objects in arrival order, whichever asks again first", async () => {
    const { object } = isolate(100);
    const [a, b, c] = [object(), object(), object()];
    const held = await a.reserve(90);
    const order: string[] = [];
    const large = b.reserve(80).then((r) => {
      order.push("large");
      return r;
    });
    const small = c.reserve(5).then((r) => {
      order.push("small");
      return r;
    });
    expect(c.stats().waiting).toBe(1);
    held.release();
    await Promise.all([large, small]);
    expect(order).toEqual(["large", "small"]);
  });

  it("serves all of an object's waiters that fit at once", async () => {
    const { object } = isolate(100);
    const [a, b] = [object(), object()];
    const held = await a.reserve(90);
    const first = b.reserve(30);
    const second = b.reserve(30);
    held.release();
    await first;
    expect(b.stats()).toMatchObject({ reservedBytes: 60, waiting: 0 });
    await second;
  });

  it("lets a small tryReserve take free bytes while another object waits for many", async () => {
    const { object } = isolate(100);
    const [a, b, jobs] = [object(), object(), object(16)];
    const held = await a.reserve(80);
    const large = b.reserve(60);
    expect(b.stats().waiting).toBe(1);
    const slice = jobs.tryReserve(16);
    expect(slice?.bytes).toBe(16);
    slice?.release();
    held.release();
    await large;
  });

  it("lets started work go ahead of another object's operation that holds nothing yet", async () => {
    const { object } = isolate(100);
    const [a, b] = [object(), object()];
    const started = await a.begin(60, { consumer: "fetch_plan" });
    const starting = b.begin(60, { consumer: "push_index" });
    expect(b.stats().waiting).toBe(1);
    await started.reserve(60);
    const past = await started.reserve(30);
    expect(past.bytes).toBe(30);
    started.release();
    past.release();
    (await starting).release();
  });

  it("lets an object that holds bytes reserve more past another object's waiter", async () => {
    const { object } = isolate(72);
    const [a, b] = [object(), object()];
    const held = await b.reserve(60);
    const waiting = a.reserve(20);
    const more = b.reserve(4);
    expect(b.stats()).toMatchObject({ reservedBytes: 64, waiting: 0 });
    expect(a.stats().waiting).toBe(1);
    held.release();
    expect((await waiting).bytes).toBe(20);
    (await more).release();
  });

  it("fails a waiter at its limit while another object goes on reserving, keeping no place for it", async () => {
    const { object } = isolate(72);
    const [busy, b, c] = [object(), object(72, { maxWaitMs: 20 }), object()];
    const held = await busy.reserve(60);
    const failed = expect(b.reserve(20)).rejects.toThrow(MemoryWaitTimeoutError);
    (await busy.reserve(8)).release();
    (await busy.reserve(8)).release();
    expect(b.stats().waiting).toBe(1);
    await failed;
    expect((await c.reserve(12)).bytes).toBe(12);
    held.release();
  });

  it("ends the wait of two objects on each other when the first reaches its limit", async () => {
    const { object } = isolate(72);
    const [a, b] = [object(72, { maxWaitMs: 20 }), object()];
    const held = await a.reserve(30);
    await b.reserve(30);
    const first = a.reserve(20);
    const second = b.reserve(20);
    await expect(first).rejects.toThrow(MemoryWaitTimeoutError);
    expect(b.stats()).toMatchObject({ reservedBytes: 30, waiting: 1 });
    held.release();
    expect((await second).bytes).toBe(20);
  });

  it("keeps a start of an object that holds bytes behind another object's waiter", async () => {
    const { object } = isolate(72);
    const [a, b] = [object(), object()];
    const held = await b.reserve(60);
    const waiting = a.reserve(20);
    const starting = b.begin(4, { consumer: "fetch_plan" });
    expect(b.stats()).toMatchObject({ reservedBytes: 60, waiting: 1 });
    held.release();
    expect((await waiting).bytes).toBe(20);
    (await starting).release();
  });

  it("takes back the bytes of a reset object once it is constructed again", () => {
    const { ceiling, object } = isolate(100);
    const before = object(100, {}, "repo");
    const lost = before.tryReserve(90);
    const other = object();
    expect(other.tryReserve(50)).toBeUndefined();
    const after = object(100, {}, "repo");
    expect(ceiling.reservedBytes).toBe(0);
    expect(other.tryReserve(50)?.bytes).toBe(50);
    expect(after.tryReserve(50)?.bytes).toBe(50);
    lost?.release();
    expect(ceiling.reservedBytes).toBe(100);
  });

  it("takes back the bytes of an object whose memory is gone", () => {
    const collected = new Set<WeakRef<object>>();
    const refs: WeakRef<object>[] = [];
    const deref = vi.spyOn(WeakRef.prototype, "deref").mockImplementation(function (
      this: WeakRef<object>,
    ) {
      if (!refs.includes(this)) refs.push(this);
      return collected.has(this) ? undefined : originalDeref.call(this);
    });
    try {
      const { ceiling, object } = isolate(100);
      object().tryReserve(90);
      expect(ceiling.reservedBytes).toBe(90);
      const other = object();
      expect(other.tryReserve(50)).toBeUndefined();
      collected.add(refs[0] as WeakRef<object>);
      expect(other.tryReserve(50)?.bytes).toBe(50);
      expect(ceiling.reservedBytes).toBe(50);
    } finally {
      deref.mockRestore();
    }
  });

  it("passes a dead waiter once its own wait limit is over", async () => {
    const { clock, object } = isolate(100);
    const [a, dead, live] = [object(), object(), object()];
    const held = await a.reserve(50);
    const timersLostToReset = vi.spyOn(globalThis, "setTimeout").mockReturnValue(0 as never);
    void dead.reserve(100);
    timersLostToReset.mockRestore();
    const wait = live.reserve(10);
    expect(live.stats().waiting).toBe(1);
    clock.now += 60_000;
    expect((await wait).bytes).toBe(10);
    held.release();
  });

  it("asks objects to give up what they keep only for speed before it refuses", async () => {
    const { object } = isolate(100);
    const kept: { release(): void }[] = [];
    const shed = vi.fn(() => {
      for (const reservation of kept.splice(0)) reservation.release();
    });
    const idle = object(50, { shed });
    const busy = object();
    for (let i = 0; i < 2; i++) {
      const reservation = idle.tryReserve(20);
      if (reservation) kept.push(reservation);
    }
    expect(busy.tryReserve(60)?.bytes).toBe(60);
    expect(shed).not.toHaveBeenCalled();
    expect((await busy.reserve(40)).bytes).toBe(40);
    expect(shed).toHaveBeenCalledTimes(1);
    expect(idle.stats().reservedBytes).toBe(0);
  });

  it("keeps what is kept for speed when giving it up would not make the room", () => {
    const { object } = isolate(100);
    const shed = vi.fn();
    object(50, { shed }).tryReserve(20);
    object().tryReserve(50);
    expect(object().tryReserve(60)).toBeUndefined();
    expect(shed).not.toHaveBeenCalled();
  });

  it("leaves an object's waiters to that object when it gives bytes up", async () => {
    const { object } = isolate(100);
    const shed = vi.fn();
    const waiting = object(50, { shed });
    const held = await waiting.reserve(40);
    const queued = waiting.reserve(30);
    expect(object().tryReserve(70)).toBeUndefined();
    expect(shed).not.toHaveBeenCalled();
    held.release();
    await queued;
  });

  it("refuses a budget larger than the ceiling, and leaves one that does not join alone", () => {
    const { ceiling, object } = isolate(100);
    expect(() => object(101)).toThrow(RangeError);
    expect(createDoMemoryBudget(500).tryReserve(500)?.bytes).toBe(500);
    expect(ceiling.reservedBytes).toBe(0);
  });

  it("holds across two real objects, each going on in its own context", async () => {
    const [a, b] = [0, 1].map(() => env.GIT_STORE_PROBE.getByName(uniqueId("isolate")));
    if (!a || !b) throw new Error("no objects");
    const { object } = isolate(100);
    const [first, second] = [object(), object()];
    const held = await runInDurableObject(a, () => first.reserve(70));
    const granted = runInDurableObject(b, async (_, state) => {
      const { bytes } = await second.reserve(60);
      await state.storage.put("granted", bytes);
      return state.storage.get("granted");
    });
    const waiting = () => runInDurableObject(b, () => second.stats().waiting);
    for (let trips = 0; (await waiting()) === 0 && trips < 100; trips++);
    expect(await waiting()).toBe(1);
    await runInDurableObject(a, () => held.release());
    expect(await granted).toBe(60);
  });

  it("gives the isolate's ceiling the size of the operation pool", () => {
    expect(isolateMemory.totalBytes).toBe(72 * 1024 * 1024);
  });
});
