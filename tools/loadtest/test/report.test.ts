import { describe, expect, it } from "vitest";
import { evaluate, type Threshold } from "../git/lib/report.ts";
import { forDisplay, percentiles, quantile, splitEvenly, summarize } from "../git/lib/stats.ts";

describe("quantile", () => {
  it("is 0 for no values", () => {
    expect(quantile([], 0.95)).toBe(0);
  });

  it("takes the nearest rank", () => {
    const sorted = Array.from({ length: 20 }, (_, i) => i + 1);
    expect(quantile(sorted, 0.5)).toBe(10);
    expect(quantile(sorted, 0.95)).toBe(19);
    expect(quantile(sorted, 1)).toBe(20);
  });

  it("gives the only value for a single sample", () => {
    expect(quantile([7], 0.95)).toBe(7);
  });
});

describe("summarize", () => {
  it("sorts before ranking and keeps the values unrounded", () => {
    expect(summarize([30.4, 10.6, 20.2])).toEqual({ count: 3, p50: 20.2, p95: 30.4, max: 30.4 });
  });

  it("reports zeros for no samples", () => {
    expect(summarize([])).toEqual({ count: 0, p50: 0, p95: 0, max: 0 });
  });
});

describe("evaluate", () => {
  const thresholds: readonly Threshold[] = [
    { metric: "clone.p95_ms", below: 1000, source: "starting value" },
    { metric: "push.failed_share", atMost: 0, source: "every push must land" },
  ];

  it("passes values within their limits", () => {
    const verdicts = evaluate({ "clone.p95_ms": 999, "push.failed_share": 0 }, thresholds);
    expect(verdicts.map((v) => v.ok)).toEqual([true, true]);
  });

  it("fails a value at a strict limit and one over an inclusive limit", () => {
    const verdicts = evaluate({ "clone.p95_ms": 1000, "push.failed_share": 0.01 }, thresholds);
    expect(verdicts.map((v) => v.ok)).toEqual([false, false]);
  });

  it("fails a threshold whose metric was never measured", () => {
    const [verdict] = evaluate({}, [thresholds[0] as Threshold]);
    expect(verdict).toMatchObject({ metric: "clone.p95_ms", ok: false, value: null });
  });

  it("compares the unrounded value, so one just under a limit passes", () => {
    const [verdict] = evaluate({ "clone.p95_ms": 999.6 }, [thresholds[0] as Threshold]);
    expect(verdict?.ok).toBe(true);
  });

  it("describes each limit the way it is checked", () => {
    const verdicts = evaluate({ "clone.p95_ms": 1, "push.failed_share": 0 }, thresholds);
    expect(verdicts.map((v) => v.limit)).toEqual(["< 1000", "<= 0"]);
  });

  it("checks an at-least limit inclusively, and fails it when unmeasured", () => {
    const atLeast: Threshold = { metric: "reads.ok", atLeast: 10, source: "every read" };
    expect(evaluate({ "reads.ok": 10 }, [atLeast])[0]).toMatchObject({ ok: true, limit: ">= 10" });
    expect(evaluate({ "reads.ok": 9 }, [atLeast])[0]?.ok).toBe(false);
    expect(evaluate({}, [atLeast])[0]?.ok).toBe(false);
  });
});

describe("percentiles", () => {
  it("gives p50, p95 and max of the samples", () => {
    expect(percentiles("page", [30, 10, 20])).toEqual({
      "page.p50_ms": 20,
      "page.p95_ms": 30,
      "page.max_ms": 30,
    });
  });

  it("gives nothing without a sample, so a threshold on one fails as unmeasured", () => {
    expect(percentiles("page", [])).toEqual({});
  });
});

describe("forDisplay", () => {
  it("rounds each value to two decimals", () => {
    expect(forDisplay({ a: 999.996, b: 3, c: 0.125 })).toEqual({ a: 1000, b: 3, c: 0.13 });
  });
});

describe("splitEvenly", () => {
  it("makes exactly `parts` groups, sizes differing by at most one", () => {
    expect(splitEvenly(5, 4)).toEqual([1, 1, 1, 2]);
    expect(splitEvenly(200, 2)).toEqual([100, 100]);
    expect(splitEvenly(7, 1)).toEqual([7]);
    expect(splitEvenly(3, 3)).toEqual([1, 1, 1]);
  });

  it("refuses more groups than items, which would leave a group empty", () => {
    expect(() => splitEvenly(3, 4)).toThrow(/at most 3/);
  });
});
