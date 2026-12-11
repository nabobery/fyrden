import { describe, expect, it } from "vitest";
import type { PushLoadReport } from "../../ci/src/push-load.ts";
import type { Clock } from "../git/lib/poll.ts";
import { pushRounds } from "../git/lib/scenario.ts";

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

function report(pushes: number): PushLoadReport {
  return {
    agents: 1,
    pushes,
    failed: 0,
    failed429: 0,
    failed503: 0,
    seconds: 1,
    pushesPerSecond: pushes,
    latencyMs: { p50: 10, p95: 20, max: 30 },
    errors: [],
  };
}

async function flush(): Promise<void> {
  for (let i = 0; i < 10; i++) await Promise.resolve();
}

describe("pushRounds", () => {
  it("says the pushes started only once the first round's pushes start", async () => {
    const round = Promise.withResolvers<PushLoadReport>();
    let hooks: { onStart: () => void; onPush: () => void } | undefined;
    const rounds = pushRounds(
      (given) => {
        hooks = given;
        return round.promise;
      },
      1_000,
      () => false,
      fakeClock(),
    );
    let started = false;
    void rounds.started.then(() => {
      started = true;
    });
    await flush();
    expect(started).toBe(false);
    hooks?.onStart();
    await rounds.started;
    hooks?.onPush();
    hooks?.onPush();
    expect(rounds.finished()).toBe(2);
    round.resolve(report(2));
    expect((await rounds.report).values).toMatchObject({ "push.rounds": 1, "push.count": 2 });
  });

  it("fails the start when the first round fails before its pushes start", async () => {
    const rounds = pushRounds(
      async () => {
        throw new Error("clone failed");
      },
      1_000,
      () => true,
      fakeClock(),
    );
    await expect(rounds.started).rejects.toThrow("clone failed");
    await expect(rounds.report).rejects.toThrow("clone failed");
  });

  it("fails the start when the rounds end without starting", async () => {
    const rounds = pushRounds(
      async () => report(0),
      1_000,
      () => false,
      fakeClock(),
    );
    await expect(rounds.started).rejects.toThrow(/ended before any started/);
  });

  it("runs rounds while busy, each paced from the start of the one before", async () => {
    const clock = fakeClock();
    let made = 0;
    const rounds = pushRounds(
      async ({ onStart, onPush }) => {
        made++;
        onStart();
        onPush();
        return report(1);
      },
      1_000,
      () => made < 3,
      clock,
    );
    const { values } = await rounds.report;
    expect(made).toBe(3);
    expect(clock.waited).toEqual([1_000, 1_000]);
    expect(rounds.finished()).toBe(3);
    expect(values).toMatchObject({ "push.rounds": 3, "push.count": 3 });
  });

  it("counts, for work done under the pushes, only the pushes that finish while it runs", async () => {
    const round = Promise.withResolvers<PushLoadReport>();
    let hooks: { onStart: () => void; onPush: () => void } | undefined;
    const rounds = pushRounds(
      (given) => {
        hooks = given;
        return round.promise;
      },
      1_000,
      () => false,
      fakeClock(),
    );
    const work = Promise.withResolvers<string>();
    let workStarted = false;
    const during = rounds.during(() => {
      workStarted = true;
      return work.promise;
    });
    hooks?.onPush();
    await flush();
    expect(workStarted).toBe(false);
    hooks?.onStart();
    await flush();
    expect(workStarted).toBe(true);
    hooks?.onPush();
    hooks?.onPush();
    work.resolve("measured");
    const result = await during;
    hooks?.onPush();
    expect(result).toEqual({ result: "measured", pushedDuring: 2 });
    round.resolve(report(4));
    await rounds.report;
  });

  it("does no work when the pushes never start", async () => {
    const rounds = pushRounds(
      async () => {
        throw new Error("clone failed");
      },
      1_000,
      () => true,
      fakeClock(),
    );
    let workStarted = false;
    await expect(
      rounds.during(async () => {
        workStarted = true;
      }),
    ).rejects.toThrow("clone failed");
    expect(workStarted).toBe(false);
    await expect(rounds.report).rejects.toThrow("clone failed");
  });
});
