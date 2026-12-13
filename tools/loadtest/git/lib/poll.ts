import { setTimeout as wait } from "node:timers/promises";

export interface Clock {
  /** Milliseconds on a monotonic clock. */
  now(): number;
  wait(ms: number): Promise<void>;
}

export const realClock: Clock = {
  now: () => performance.now(),
  wait: (ms) => wait(ms),
};

/** What one ask found: the key is seen, not yet, or the ask failed (counted, asked again). */
export type Look = "seen" | "unseen" | "failed";

export interface Polled<K> {
  /** When each key was first seen, by `clock.now()` as its answer arrived, before the deadline. */
  readonly seenAt: ReadonlyMap<K, number>;
  /** Keys still unseen at the deadline. */
  readonly unseen: readonly K[];
  readonly asks: number;
  readonly failed: number;
}

/**
 * Asks `look` about each key not seen yet, round after round, at most
 * `perSecond` asks a second in all and one ask a key at a time, until every
 * key is seen or `deadline` (by `clock.now()`) passes. A deadline given as a
 * function is read again each time, so it can be set once known. The
 * deadline only ends the polling: what is unseen then is reported, for the
 * caller to fail, and an answer arriving once it passed does not count. An
 * ask that throws counts as failed.
 */
export async function pollUntilSeen<K>(
  keys: readonly K[],
  look: (key: K) => Promise<Look>,
  options: {
    readonly perSecond: number;
    readonly deadline: number | (() => number);
    readonly clock: Clock;
  },
): Promise<Polled<K>> {
  const { clock } = options;
  const given = options.deadline;
  const passed = () => clock.now() >= (typeof given === "number" ? given : given());
  const gap = 1000 / options.perSecond;
  const pending = new Set(keys);
  const seenAt = new Map<K, number>();
  const asking = new Map<K, Promise<void>>();
  let asks = 0;
  let failed = 0;
  let nextAt = clock.now();
  const ask = (key: K) => {
    asks++;
    const asked = look(key)
      .catch((): Look => "failed")
      .then((found) => {
        if (found === "failed") failed++;
        if (found === "seen" && !passed() && pending.delete(key)) seenAt.set(key, clock.now());
      })
      .finally(() => asking.delete(key));
    asking.set(key, asked);
  };
  while (pending.size > 0 && !passed()) {
    const ready = [...pending].filter((key) => !asking.has(key));
    if (ready.length === 0) {
      await Promise.race(asking.values());
      continue;
    }
    for (const key of ready) {
      const due = nextAt - clock.now();
      if (due > 0) await clock.wait(due);
      if (passed()) break;
      if (!pending.has(key)) continue;
      nextAt = Math.max(nextAt, clock.now()) + gap;
      ask(key);
    }
  }
  await Promise.all(asking.values());
  return { seenAt, unseen: [...pending], asks, failed };
}
