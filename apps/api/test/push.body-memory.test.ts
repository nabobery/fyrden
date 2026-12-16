import { describe, expect, it } from "vitest";
import { PushBodyMemory } from "../src/git/push/body-memory.js";
import { PUSH_BODY_IDLE_MS, PUSH_BODY_MEMORY_BYTES } from "../src/git/push/tuning.js";

const MiB = 1024 * 1024;

function memory(cap: number) {
  const clock = { now: 1_000_000 };
  return { clock, memory: new PushBodyMemory(cap, () => clock.now) };
}

describe("the memory buffered push bodies hold", () => {
  it("has a cap that fits four pushes of one full part each, with room to spare", () => {
    expect(PUSH_BODY_MEMORY_BYTES).toBe(24 * MiB);
    expect(PUSH_BODY_MEMORY_BYTES).toBeGreaterThan(4 * 5 * MiB);
  });

  it("is counted over all bodies, and refuses what would pass the cap", () => {
    const { memory: m } = memory(100);
    const [a, b] = [m.open(), m.open()];
    expect(a.take(60)).toBe(true);
    expect(b.take(40)).toBe(true);
    expect(m.heldBytes).toBe(100);
    expect(b.take(1)).toBe(false);
    expect(m.heldBytes).toBe(100);
    a.release(10);
    expect(b.take(10)).toBe(true);
    a.close();
    expect(m.heldBytes).toBe(50);
    b.close();
    expect(m.heldBytes).toBe(0);
  });

  it("is released once, however often a body is closed", () => {
    const { memory: m } = memory(100);
    const [a, b] = [m.open(), m.open()];
    a.take(30);
    b.take(30);
    a.close();
    a.close();
    expect(m.heldBytes).toBe(30);
  });

  it("is taken back from a body silent for the idle time, only when another needs the room", () => {
    const { memory: m, clock } = memory(100);
    const dead = m.open();
    dead.take(80);
    clock.now += PUSH_BODY_IDLE_MS;
    const other = m.open();
    expect(other.take(20)).toBe(true);
    expect(m.heldBytes).toBe(100);
    expect(other.take(20)).toBe(true);
    expect(m.heldBytes).toBe(40);
    dead.release(80);
    dead.close();
    expect(m.heldBytes).toBe(40);
  });

  it("is never taken back from a slow body that still arrives", () => {
    const { memory: m, clock } = memory(100);
    const slow = m.open();
    const other = m.open();
    for (let i = 0; i < 80; i++) {
      expect(slow.take(1)).toBe(true);
      clock.now += PUSH_BODY_IDLE_MS - 1;
      expect(other.take(100)).toBe(false);
    }
    expect(m.heldBytes).toBe(80);
  });

  it("is never taken back from a body whose bytes arrive without needing more room", () => {
    const { memory: m, clock } = memory(100);
    const slow = m.open();
    slow.take(80);
    for (let i = 0; i < 5; i++) {
      clock.now += PUSH_BODY_IDLE_MS - 1;
      slow.progress();
      expect(m.open().take(50)).toBe(false);
    }
  });

  it("counts a part being stored as progress once it settles", () => {
    const { memory: m, clock } = memory(100);
    const body = m.open();
    body.take(90);
    clock.now += PUSH_BODY_IDLE_MS - 1;
    body.release(10);
    clock.now += PUSH_BODY_IDLE_MS - 1;
    expect(m.open().take(50)).toBe(false);
    expect(m.heldBytes).toBe(80);
  });

  it("is let go when taken back, and the body refused for good, whatever room there is", () => {
    const { memory: m, clock } = memory(100);
    const body = m.open();
    body.take(50);
    const stored = [new Uint8Array(50)];
    body.blocks = stored;
    clock.now += PUSH_BODY_IDLE_MS;
    const other = m.open();
    expect(other.take(60)).toBe(true);
    expect(body.blocks).toEqual([]);
    expect(stored).toHaveLength(1);
    expect(m.heldBytes).toBe(60);
    other.close();
    expect(body.progress()).toBe(false);
    expect(body.take(1)).toBe(false);
    expect(m.heldBytes).toBe(0);
  });

  it("is not released again by a body it was taken back from", () => {
    const { memory: m, clock } = memory(100);
    const body = m.open();
    body.take(50);
    clock.now += PUSH_BODY_IDLE_MS;
    const other = m.open();
    other.take(60);
    body.release(20);
    expect(m.heldBytes).toBe(60);
    body.close();
    body.close();
    expect(m.heldBytes).toBe(60);
    other.close();
    expect(m.heldBytes).toBe(0);
  });

  it("is taken back from no more silent bodies than the room needs", () => {
    const { memory: m, clock } = memory(100);
    const [a, b] = [m.open(), m.open()];
    a.take(50);
    b.take(50);
    clock.now += PUSH_BODY_IDLE_MS;
    expect(m.open().take(50)).toBe(true);
    expect([a.progress(), b.progress()]).toEqual([false, true]);
    expect(m.heldBytes).toBe(100);
  });
});
