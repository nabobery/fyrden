import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  STACK_LAND_PLAN_DIGEST,
  type StackLandPlanIdentity,
  stackLandPlanDigest,
  stackLandPlanPreimage,
} from "../../src/stacks/plan-digest.js";
import { sha } from "./fixtures.js";

const identity = (patch: Partial<StackLandPlanIdentity> = {}): StackLandPlanIdentity => ({
  trunk: "main",
  method: "merge",
  upToPull: null,
  stopOnLayer: null,
  merged: [],
  layers: [
    { number: 1, baseRef: "main", headRef: "a", headSha: sha(1) },
    { number: 2, baseRef: "a", headRef: "b", headSha: sha(2) },
    { number: 3, baseRef: "b", headRef: "c", headSha: sha(3) },
  ],
  ...patch,
});

describe("a stack land's plan digest", () => {
  it("is the same for the same plan, and shaped as v1 hex", async () => {
    const digest = await stackLandPlanDigest(identity());
    expect(digest).toMatch(STACK_LAND_PLAN_DIGEST);
    expect(await stackLandPlanDigest(identity())).toBe(digest);
  });

  it("changes with each thing the land would act on", async () => {
    const base = stackLandPlanPreimage(identity());
    const [one, two, three] = identity().layers;
    if (!one || !two || !three) throw new Error("three layers");
    const changed: Partial<StackLandPlanIdentity>[] = [
      { trunk: "release" },
      { method: "squash" },
      { upToPull: 2 },
      { stopOnLayer: 2 },
      { merged: [{ number: 9, headRef: "z", headSha: sha(9) }] },
      { layers: [{ ...one, headSha: sha(7) }, two, three] },
      { layers: [one, { ...two, baseRef: "main" }, three] },
      { layers: [one, two, { ...three, headRef: "d" }] },
      { layers: [one, two] },
      { layers: [one, two, three, { number: 4, baseRef: "c", headRef: "d", headSha: sha(4) }] },
    ];
    for (const patch of changed)
      expect(stackLandPlanPreimage(identity(patch)), JSON.stringify(patch)).not.toBe(base);
  });

  it("ignores layers above the one past up_to_pull, which the land never touches", () => {
    const [one, two, three] = identity().layers;
    if (!one || !two || !three) throw new Error("three layers");
    const upToOne = { upToPull: 1, layers: [one, two, three] };
    expect(stackLandPlanPreimage(identity(upToOne))).toBe(
      stackLandPlanPreimage(
        identity({ ...upToOne, layers: [one, two, { ...three, headSha: sha(8) }] }),
      ),
    );
    expect(stackLandPlanPreimage(identity(upToOne))).not.toBe(
      stackLandPlanPreimage(
        identity({ ...upToOne, layers: [one, { ...two, headSha: sha(8) }, three] }),
      ),
    );
  });

  it("tells any two different heads of a layer apart", () => {
    fc.assert(
      fc.property(fc.integer({ min: 1, max: 1000 }), fc.integer({ min: 1, max: 1000 }), (a, b) => {
        fc.pre(a !== b);
        const [one, two, three] = identity().layers;
        if (!one || !two || !three) throw new Error("three layers");
        const at = (n: number) =>
          stackLandPlanPreimage(identity({ layers: [one, { ...two, headSha: sha(n) }, three] }));
        expect(at(a)).not.toBe(at(b));
      }),
    );
  });
});
