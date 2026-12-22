import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { PULL_STATES } from "../../src/pulls/pull.js";
import { discoverStacks, MAX_STACK_SIZE, type StackPull } from "../../src/stacks/discover.js";
import {
  advanceStackLand,
  planStackLand,
  resumeStackLand,
  type StackLandAction,
  type StackLandEvent,
  type StackLandState,
  StackLandStateSchema,
} from "../../src/stacks/land.js";
import {
  computeStackReadiness,
  STACK_GATES,
  STACK_MERGEABILITY,
  type StackLayerFacts,
} from "../../src/stacks/readiness.js";
import { present, requestLayer, sha, succeed } from "./fixtures.js";

const branches = ["main", "a", "b", "c", "d", "e", "f", "g"] as const;

const arbitraryPulls = fc
  .uniqueArray(fc.integer({ min: 1, max: 40 }), { minLength: 0, maxLength: 16 })
  .chain((numbers) =>
    fc.tuple(
      ...numbers.map((number) =>
        fc.record({
          number: fc.constant(number),
          state: fc.constantFrom(...PULL_STATES),
          draft: fc.boolean(),
          baseRef: fc.constantFrom(...branches),
          headRef: fc.constantFrom(...branches),
          headRepoId: fc.option(fc.constant("repo_fork"), { freq: 6 }),
          headSha: fc.constant(sha(number)),
          headRefDeleted: fc.oneof(
            { weight: 4, arbitrary: fc.constant(false) },
            { weight: 1, arbitrary: fc.constant(true) },
          ),
        }),
      ),
    ),
  )
  .map((pulls): StackPull[] => pulls);

function chainOf(numbers: readonly number[]): StackPull[] {
  return numbers.map((number, i) => ({
    number,
    state: "open",
    draft: false,
    baseRef: i === 0 ? "main" : `layer-${numbers[i - 1]}`,
    headRef: `layer-${number}`,
    headRepoId: null,
    headSha: sha(number),
    headRefDeleted: false,
  }));
}

const arbitraryChain = (minLength: number, maxLength: number) =>
  fc.uniqueArray(fc.integer({ min: 1, max: 10_000 }), { minLength, maxLength });

describe("stack discovery properties", () => {
  it("accepts only linear same-repository chains of open layers within the limit", () => {
    fc.assert(
      fc.property(arbitraryPulls, (pulls) => {
        const byNumber = new Map(pulls.map((p) => [p.number, p]));
        const { stacks } = discoverStacks(pulls);
        for (const stack of stacks) {
          expect(stack.layers.length).toBeGreaterThanOrEqual(2);
          expect(stack.layers.length).toBeLessThanOrEqual(MAX_STACK_SIZE);
          expect(stack.layers[0]?.baseRef).toBe(stack.trunk);
          const heads = new Set(stack.layers.map((l) => l.headRef));
          expect(heads.size).toBe(stack.layers.length);
          expect(heads.has(stack.trunk)).toBe(false);
          stack.layers.forEach((layer, i) => {
            const pull = byNumber.get(layer.number);
            expect(pull?.state).toBe("open");
            expect(pull?.headRepoId).toBeNull();
            if (i > 0) expect(layer.baseRef).toBe(stack.layers[i - 1]?.headRef);
          });
        }
      }),
    );
  });

  it("places each open pull request in at most one stack or rejection", () => {
    fc.assert(
      fc.property(arbitraryPulls, (pulls) => {
        const { stacks, rejected } = discoverStacks(pulls);
        const placed = [
          ...stacks.flatMap((s) => s.layers.map((l) => l.number)),
          ...rejected.flatMap((r) => r.pulls),
        ];
        expect(new Set(placed).size).toBe(placed.length);
        const open = new Set(pulls.filter((p) => p.state === "open").map((p) => p.number));
        for (const number of placed) expect(open.has(number)).toBe(true);
      }),
    );
  });

  it("does not depend on the input order", () => {
    fc.assert(
      fc.property(
        arbitraryPulls.chain((pulls) =>
          fc.tuple(fc.constant(pulls), fc.shuffledSubarray(pulls, { minLength: pulls.length })),
        ),
        ([pulls, shuffled]) => {
          expect(discoverStacks(shuffled)).toStrictEqual(discoverStacks(pulls));
        },
      ),
    );
  });

  it("finds a chain in its own order, however the input is shuffled", () => {
    fc.assert(
      fc.property(
        arbitraryChain(2, MAX_STACK_SIZE).chain((numbers) =>
          fc.tuple(
            fc.constant(numbers),
            fc.shuffledSubarray(chainOf(numbers), { minLength: numbers.length }),
          ),
        ),
        ([numbers, pulls]) => {
          const { stacks, rejected } = discoverStacks(pulls);
          expect(rejected).toStrictEqual([]);
          expect(stacks.map((s) => s.layers.map((l) => l.number))).toStrictEqual([numbers]);
        },
      ),
    );
  });

  it("rejects every chain longer than the limit", () => {
    fc.assert(
      fc.property(arbitraryChain(MAX_STACK_SIZE + 1, MAX_STACK_SIZE + 20), (numbers) => {
        const { stacks, rejected } = discoverStacks(chainOf(numbers));
        expect(stacks).toStrictEqual([]);
        expect(rejected).toHaveLength(1);
        expect(rejected[0]?.diagnostics).toContainEqual({
          kind: "too_large",
          size: numbers.length,
          max: MAX_STACK_SIZE,
        });
      }),
      { numRuns: 20 },
    );
  });

  it("never accepts a chain closed into a cycle", () => {
    fc.assert(
      fc.property(arbitraryChain(1, 12), (numbers) => {
        const pulls = chainOf(numbers);
        pulls[0] = { ...present(pulls[0]), baseRef: present(pulls.at(-1)).headRef };
        const { stacks, rejected } = discoverStacks(pulls);
        expect(stacks).toStrictEqual([]);
        expect(rejected).toHaveLength(1);
        expect(rejected[0]?.diagnostics).toContainEqual({
          kind: "cycle",
          pulls: [...numbers].sort((a, b) => a - b),
        });
      }),
    );
  });
});

const arbitraryFacts = (number: number) =>
  fc.record({
    number: fc.constant(number),
    state: fc.constantFrom(...PULL_STATES),
    draft: fc.boolean(),
    mergeability: fc.constantFrom(...STACK_MERGEABILITY),
    gates: fc.constantFrom(...STACK_GATES),
  });

const arbitraryLayers = fc
  .integer({ min: 0, max: 12 })
  .chain((n) => fc.tuple(...Array.from({ length: n }, (_, i) => arbitraryFacts(i + 1))))
  .map((layers): StackLayerFacts[] => layers);

describe("stack readiness properties", () => {
  it("can land all exactly when every layer is ready or merged and one is ready", () => {
    fc.assert(
      fc.property(arbitraryLayers, (layers) => {
        const readiness = computeStackReadiness(layers);
        const statuses = readiness.layers.map((l) => l.status);
        expect(readiness.canLandAll).toBe(
          statuses.every((s) => s === "ready" || s === "already_merged") &&
            statuses.includes("ready"),
        );
      }),
    );
  });

  it("blocks above the lowest blocking layer and lands only below it", () => {
    fc.assert(
      fc.property(arbitraryLayers, (layers) => {
        const readiness = computeStackReadiness(layers);
        const blockingAt = readiness.layers.findIndex(
          (l) => l.status !== "ready" && l.status !== "already_merged",
        );
        expect(readiness.blockingLayer).toBe(readiness.layers[blockingAt]?.number ?? null);
        readiness.layers.forEach((layer, i) => {
          if (blockingAt === -1 || i < blockingAt)
            expect(layer.status).not.toBe("blocked_downstack");
          else if (i > blockingAt) expect(layer.status).not.toBe("ready");
        });
        const below = blockingAt === -1 ? readiness.layers : readiness.layers.slice(0, blockingAt);
        const lastReady = below.filter((l) => l.status === "ready").at(-1);
        expect(readiness.landableUpTo).toBe(lastReady?.number ?? null);
      }),
    );
  });
});

type Move =
  | { readonly kind: "succeed" }
  | { readonly kind: "drift" }
  | { readonly kind: "fail" }
  | { readonly kind: "pending" }
  | { readonly kind: "closed" }
  | { readonly kind: "merged_elsewhere" }
  | { readonly kind: "wrong_layer" }
  | { readonly kind: "abort" }
  | { readonly kind: "resume"; readonly accept: boolean };

const arbitraryMove: fc.Arbitrary<Move> = fc.oneof(
  { weight: 12, arbitrary: fc.constant({ kind: "succeed" } as const) },
  { weight: 3, arbitrary: fc.constant({ kind: "drift" } as const) },
  { weight: 2, arbitrary: fc.constant({ kind: "fail" } as const) },
  { weight: 2, arbitrary: fc.constant({ kind: "pending" } as const) },
  { weight: 1, arbitrary: fc.constant({ kind: "closed" } as const) },
  { weight: 1, arbitrary: fc.constant({ kind: "merged_elsewhere" } as const) },
  { weight: 1, arbitrary: fc.constant({ kind: "wrong_layer" } as const) },
  { weight: 1, arbitrary: fc.constant({ kind: "abort" } as const) },
  { weight: 4, arbitrary: fc.boolean().map((accept) => ({ kind: "resume", accept }) as const) },
);

const DRIFTED = sha(0xdead);

function eventFor(action: StackLandAction, move: Move): StackLandEvent {
  const ok = succeed(action);
  switch (move.kind) {
    case "drift":
      if (ok.type === "head_observed" || ok.type === "checks_settled")
        return { ...ok, headSha: DRIFTED };
      if (ok.type === "layer_merged")
        return {
          type: "merge_refused",
          number: action.number,
          refusal: "head_changed",
          observedHeadSha: DRIFTED,
        };
      return ok;
    case "fail":
      if (ok.type === "head_observed") return { ...ok, mergeability: "dirty" };
      if (ok.type === "layer_merged")
        return {
          type: "merge_refused",
          number: action.number,
          refusal: "rules",
          observedHeadSha: null,
        };
      if (ok.type === "retargeted")
        return { type: "retarget_refused", number: action.number, refusal: "frozen" };
      if (ok.type === "rebased") return { type: "rebase_conflicted", number: action.number };
      if (ok.type === "checks_settled") return { ...ok, outcome: "failed" };
      return ok;
    case "pending":
      if (ok.type === "head_observed") return { ...ok, gates: "pending" };
      if (ok.type === "checks_settled") return { ...ok, outcome: "pending" };
      return ok;
    case "closed":
      return ok.type === "head_observed" ? { ...ok, state: "closed" } : ok;
    case "merged_elsewhere":
      return ok.type === "head_observed" ? { ...ok, state: "merged", headSha: DRIFTED } : ok;
    case "wrong_layer":
      return { ...ok, number: action.number + 1000 } as StackLandEvent;
    case "abort":
      return { type: "abort" };
    default:
      return ok;
  }
}

const arbitraryRun = fc.record({
  size: fc.integer({ min: 1, max: 6 }),
  upTo: fc.option(fc.integer({ min: 1, max: 6 }), { nil: null }),
  stopOn: fc.option(fc.integer({ min: 1, max: 6 }), { nil: null }),
  moves: fc.array(arbitraryMove, { minLength: 0, maxLength: 80 }),
});

interface Run {
  readonly size: number;
  readonly upTo: number | null;
  readonly stopOn: number | null;
  readonly moves: readonly Move[];
}

interface Visit {
  readonly from: StackLandState;
  readonly event: StackLandEvent | null;
  readonly acceptHeadSha: string | null;
  readonly state: StackLandState;
  readonly action: StackLandAction | null;
}

function walk(run: Run) {
  const layers = Array.from({ length: run.size }, (_, i) => requestLayer(i + 1));
  const upToPull = run.upTo !== null && run.upTo <= run.size ? run.upTo : null;
  const stopOnLayer =
    run.stopOn !== null && run.stopOn <= (upToPull ?? run.size) ? run.stopOn : null;
  const planned = planStackLand({ trunk: "main", layers, upToPull, stopOnLayer, dryRun: false });
  if (!planned.ok || planned.dryRun) throw new Error("not planned");
  const visits: Visit[] = [];
  let state = planned.state;
  let action = planned.action;
  for (const move of run.moves) {
    if (state.status === "completed" || state.status === "aborted") break;
    if (move.kind === "resume" || action === null) {
      if (state.status !== "paused") continue;
      const acceptHeadSha =
        move.kind === "resume" && move.accept && state.pause?.reason === "head_drift"
          ? DRIFTED
          : null;
      const resumed = resumeStackLand(state, { acceptHeadSha });
      if (!resumed.ok) throw new Error(resumed.refusal);
      visits.push({
        from: state,
        event: null,
        acceptHeadSha,
        state: resumed.state,
        action: resumed.action,
      });
      ({ state, action } = resumed);
      continue;
    }
    const event = eventFor(action, move);
    const next = advanceStackLand(state, event);
    if (!next.ok) {
      expect(next.refusal).toBe("unexpected_event");
      continue;
    }
    visits.push({
      from: state,
      event,
      acceptHeadSha: null,
      state: next.state,
      action: next.action,
    });
    ({ state, action } = next);
  }
  return { planned, visits, final: state };
}

describe("stack landing properties", () => {
  it("merges only a head it has just verified", () => {
    fc.assert(
      fc.property(arbitraryRun, (run) => {
        for (const visit of walk(run).visits) {
          if (visit.action?.type !== "merge_layer" || visit.from.step === "merge_layer") continue;
          expect(visit.event?.type).toBe("head_observed");
          if (visit.event?.type !== "head_observed") continue;
          expect(visit.event.headSha).toBe(visit.action.expectedHeadSha);
          expect(visit.event.number).toBe(visit.action.number);
        }
      }),
    );
  });

  it("never moves on to a merge after seeing a moved head", () => {
    fc.assert(
      fc.property(arbitraryRun, (run) => {
        for (const visit of walk(run).visits) {
          const sawDrift =
            visit.event !== null &&
            "headSha" in visit.event &&
            visit.event.headSha === DRIFTED &&
            visit.from.plan.layers.every((l) => l.expectedHeadSha !== DRIFTED) &&
            visit.from.plan.above?.expectedHeadSha !== DRIFTED;
          if (sawDrift) expect(visit.action?.type).not.toBe("merge_layer");
        }
      }),
    );
  });

  it("keeps every state plain JSON that the schema reads back unchanged", () => {
    fc.assert(
      fc.property(arbitraryRun, (run) => {
        const { visits, planned } = walk(run);
        if (planned.ok)
          expect(JSON.parse(JSON.stringify(planned.plan))).toStrictEqual(planned.plan);
        for (const { state } of visits)
          expect(StackLandStateSchema.parse(JSON.parse(JSON.stringify(state)))).toStrictEqual(
            state,
          );
      }),
    );
  });

  it("transitions deterministically, from a stored copy as from the original", () => {
    fc.assert(
      fc.property(arbitraryRun, (run) => {
        for (const visit of walk(run).visits) {
          const stored = StackLandStateSchema.parse(JSON.parse(JSON.stringify(visit.from)));
          const replayed =
            visit.event === null
              ? resumeStackLand(stored, { acceptHeadSha: visit.acceptHeadSha })
              : advanceStackLand(stored, visit.event);
          expect(replayed).toStrictEqual({ ok: true, state: visit.state, action: visit.action });
        }
      }),
    );
  });

  it("merges layers in plan order, and finishes for good", () => {
    fc.assert(
      fc.property(arbitraryRun, (run) => {
        const { final } = walk(run);
        const planned = final.plan.layers.map((l) => l.number);
        expect(final.merged.map((m) => m.number)).toStrictEqual(
          planned.slice(0, final.merged.length),
        );
        expect(final.pause !== null).toBe(final.status === "paused");
        expect(final.abort !== null).toBe(final.status === "aborted");
        if (final.status === "completed") expect(final.merged).toHaveLength(planned.length);
        if (final.status === "completed" || final.status === "aborted") {
          expect(advanceStackLand(final, { type: "abort" })).toStrictEqual({
            ok: false,
            refusal: "finished",
          });
          expect(resumeStackLand(final, { acceptHeadSha: null })).toStrictEqual({
            ok: false,
            refusal: "finished",
          });
        }
      }),
    );
  });

  it("dry-runs without a state or an action to execute", () => {
    fc.assert(
      fc.property(fc.integer({ min: 1, max: MAX_STACK_SIZE }), (size) => {
        const layers = Array.from({ length: size }, (_, i) => requestLayer(i + 1));
        const dry = planStackLand({
          trunk: "main",
          layers,
          upToPull: null,
          stopOnLayer: null,
          dryRun: true,
        });
        expect(dry.ok && dry.dryRun).toBe(true);
        if (!dry.ok) return;
        expect(dry.state).toBeNull();
        expect(dry.action).toBeNull();
        expect(dry.preview.filter((s) => s.step === "merge_layer")).toHaveLength(size);
      }),
    );
  });
});
