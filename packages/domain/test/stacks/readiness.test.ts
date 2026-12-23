import { describe, expect, it } from "vitest";
import {
  computeStackReadiness,
  type StackLayerFacts,
  stackLayerOwnStatus,
} from "../../src/stacks/readiness.js";

const ready = (number: number, over: Partial<StackLayerFacts> = {}): StackLayerFacts => ({
  number,
  state: "open",
  draft: false,
  mergeability: "clean",
  gates: "met",
  ...over,
});

describe("stackLayerOwnStatus", () => {
  it.each([
    [{}, "ready"],
    [{ gates: "pending" }, "waiting"],
    [{ gates: "unmet" }, "waiting"],
    [{ mergeability: "pending" }, "waiting"],
    [{ mergeability: "unavailable" }, "waiting"],
    [{ mergeability: "dirty" }, "conflicted"],
    [{ mergeability: "dirty", gates: "unmet" }, "conflicted"],
    [{ draft: true, mergeability: "dirty" }, "draft"],
    [{ state: "closed", draft: true }, "closed"],
    [{ state: "merged", mergeability: "dirty", draft: true }, "already_merged"],
  ] as const)("%o is %s", (over, status) => {
    expect(stackLayerOwnStatus(ready(1, over))).toBe(status);
  });
});

describe("computeStackReadiness", () => {
  it("lands a stack whose every layer is ready", () => {
    expect(computeStackReadiness([ready(1), ready(2), ready(3)])).toStrictEqual({
      layers: [
        { number: 1, status: "ready" },
        { number: 2, status: "ready" },
        { number: 3, status: "ready" },
      ],
      landableUpTo: 3,
      blockingLayer: null,
      canLandAll: true,
    });
  });

  it("blocks ready layers above a blocking one, and keeps a layer's own problem above it", () => {
    expect(
      computeStackReadiness([
        ready(1),
        ready(2, { gates: "pending" }),
        ready(3),
        ready(4, { mergeability: "dirty" }),
        ready(5, { draft: true }),
      ]),
    ).toStrictEqual({
      layers: [
        { number: 1, status: "ready" },
        { number: 2, status: "waiting" },
        { number: 3, status: "blocked_downstack" },
        { number: 4, status: "conflicted" },
        { number: 5, status: "draft" },
      ],
      landableUpTo: 1,
      blockingLayer: 2,
      canLandAll: false,
    });
  });

  it("lands nothing when the bottom layer blocks", () => {
    const readiness = computeStackReadiness([ready(1, { draft: true }), ready(2)]);
    expect(readiness.landableUpTo).toBeNull();
    expect(readiness.blockingLayer).toBe(1);
    expect(readiness.canLandAll).toBe(false);
    expect(readiness.layers[1]?.status).toBe("blocked_downstack");
  });

  it("skips merged layers below and counts what is left", () => {
    expect(
      computeStackReadiness([ready(1, { state: "merged" }), ready(2), ready(3)]),
    ).toStrictEqual({
      layers: [
        { number: 1, status: "already_merged" },
        { number: 2, status: "ready" },
        { number: 3, status: "ready" },
      ],
      landableUpTo: 3,
      blockingLayer: null,
      canLandAll: true,
    });
  });

  it("has nothing to land once every layer is merged, and nothing for no layers", () => {
    const merged = computeStackReadiness([ready(1, { state: "merged" })]);
    expect(merged).toStrictEqual({
      layers: [{ number: 1, status: "already_merged" }],
      landableUpTo: null,
      blockingLayer: null,
      canLandAll: false,
    });
    expect(computeStackReadiness([])).toStrictEqual({
      layers: [],
      landableUpTo: null,
      blockingLayer: null,
      canLandAll: false,
    });
  });

  it("blocks on a closed layer", () => {
    const readiness = computeStackReadiness([ready(1), ready(2, { state: "closed" }), ready(3)]);
    expect(readiness.layers.map((l) => l.status)).toStrictEqual([
      "ready",
      "closed",
      "blocked_downstack",
    ]);
    expect(readiness.blockingLayer).toBe(2);
    expect(readiness.landableUpTo).toBe(1);
  });
});
