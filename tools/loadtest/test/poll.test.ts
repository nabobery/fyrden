import { describe, expect, it } from "vitest";
import { type Clock, type Look, pollUntilSeen } from "../git/lib/poll.ts";

/** A clock that moves only when the code under test waits. */
function fakeClock(): Clock & { waited: number[] } {
  let now = 0;
  const waited: number[] = [];
  return {
    waited,
    now: () => now,
    wait: async (ms) => {
      waited.push(ms);
      now += ms;
    },
  };
}

describe("pollUntilSeen", () => {
  it("asks each key until it is seen, and records when", async () => {
    const clock = fakeClock();
    const asked: string[] = [];
    const seenOnAsk = new Map([
      ["a", 1],
      ["b", 3],
    ]);
    const polled = await pollUntilSeen(
      ["a", "b"],
      async (key): Promise<Look> => {
        asked.push(key);
        const left = (seenOnAsk.get(key) as number) - 1;
        seenOnAsk.set(key, left);
        return left === 0 ? "seen" : "unseen";
      },
      { perSecond: 10, deadline: 60_000, clock },
    );
    expect(asked).toEqual(["a", "b", "b", "b"]);
    expect(polled.unseen).toEqual([]);
    expect(polled.asks).toBe(4);
    expect(polled.failed).toBe(0);
    expect(polled.seenAt.get("a")).toBeLessThanOrEqual(100);
    expect(polled.seenAt.get("b")).toBe(300);
  });

  it("never asks faster than the rate allows, over all keys", async () => {
    const clock = fakeClock();
    const at: number[] = [];
    await pollUntilSeen(
      ["a", "b", "c"],
      async () => {
        at.push(clock.now());
        return "unseen";
      },
      { perSecond: 4, deadline: 3_000, clock },
    );
    expect(at.length).toBe(12);
    for (let i = 1; i < at.length; i++)
      expect((at[i] as number) - (at[i - 1] as number)).toBeGreaterThanOrEqual(250);
  });

  it("stops at the deadline and reports what was never seen", async () => {
    const clock = fakeClock();
    const polled = await pollUntilSeen(
      ["a", "b"],
      async (key): Promise<Look> => (key === "a" ? "seen" : "unseen"),
      { perSecond: 2, deadline: 5_000, clock },
    );
    expect(polled.unseen).toEqual(["b"]);
    expect([...polled.seenAt.keys()]).toEqual(["a"]);
    expect(clock.now()).toBeGreaterThanOrEqual(5_000);
    expect(clock.now()).toBeLessThan(5_500);
  });

  it("counts a failed or thrown ask, and asks that key again", async () => {
    const clock = fakeClock();
    const answers: (Look | Error)[] = ["failed", new Error("socket hang up"), "seen"];
    const polled = await pollUntilSeen(
      ["a"],
      async () => {
        const next = answers.shift() as Look | Error;
        if (next instanceof Error) throw next;
        return next;
      },
      { perSecond: 1, deadline: 60_000, clock },
    );
    expect(polled).toMatchObject({ asks: 3, failed: 2, unseen: [] });
  });

  it("waits for an ask still answering instead of asking that key again", async () => {
    const clock = fakeClock();
    const { promise: answered, resolve: answer } = Promise.withResolvers<Look>();
    let asks = 0;
    const polling = pollUntilSeen(
      ["slow"],
      () => {
        asks++;
        return answered;
      },
      { perSecond: 100, deadline: 60_000, clock },
    );
    await Promise.resolve();
    expect(asks).toBe(1);
    answer("seen");
    const polled = await polling;
    expect(polled).toMatchObject({ asks: 1, unseen: [] });
  });

  it("does not count an answer that arrives after the deadline", async () => {
    let now = 0;
    const clock: Clock = {
      now: () => now,
      wait: async (ms) => {
        now += ms;
      },
    };
    const { promise: answered, resolve: answer } = Promise.withResolvers<Look>();
    const polling = pollUntilSeen(["late"], () => answered, {
      perSecond: 1,
      deadline: 5_000,
      clock,
    });
    await Promise.resolve();
    now = 5_001;
    answer("seen");
    const polled = await polling;
    expect(polled.unseen).toEqual(["late"]);
    expect(polled.seenAt.size).toBe(0);
  });

  it("reads a deadline given as a function each time, for one set later", async () => {
    const clock = fakeClock();
    let deadline = Number.POSITIVE_INFINITY;
    let asks = 0;
    const polled = await pollUntilSeen(
      ["a"],
      async (): Promise<Look> => {
        asks++;
        if (asks === 3) deadline = clock.now() + 1_500;
        return "unseen";
      },
      { perSecond: 1, deadline: () => deadline, clock },
    );
    expect(polled.unseen).toEqual(["a"]);
    expect(asks).toBe(4);
  });

  it("asks nothing when there is nothing to look for", async () => {
    const clock = fakeClock();
    const polled = await pollUntilSeen([], async (): Promise<Look> => "seen", {
      perSecond: 1,
      deadline: 1_000,
      clock,
    });
    expect(polled).toMatchObject({ asks: 0, unseen: [] });
    expect(clock.waited).toEqual([]);
  });
});
