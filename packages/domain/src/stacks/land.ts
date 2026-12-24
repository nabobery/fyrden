import { z } from "zod";
import { MAX_STACK_SIZE } from "./discover.js";
import {
  computeStackReadiness,
  STACK_LAYER_STATUSES,
  type StackLayerFacts,
  type StackLayerOwnStatus,
  type StackReadiness,
  stackLayerOwnStatus,
} from "./readiness.js";

export const STACK_LAND_STEPS = [
  "verify_head",
  "merge_layer",
  "retarget_next",
  "rebase_next",
  "await_checks",
] as const;
export type StackLandStep = (typeof STACK_LAND_STEPS)[number];

export const STACK_LAND_STATUSES = ["running", "paused", "completed", "aborted"] as const;
export type StackLandStatus = (typeof STACK_LAND_STATUSES)[number];

export interface StackLandLayer {
  readonly number: number;
  /** The head a merge of this layer must be at: the planned one, an accepted one, or the one its rebase made. */
  readonly expectedHeadSha: string;
  /**
   * The planned head of the layer below, which this layer's own commits sit on: a rebase
   * replays `upstreamSha..expectedHeadSha`. Never rewritten by the rebase of the layer below.
   * Null for the bottom layer of a stack.
   */
  readonly upstreamSha: string | null;
}

export interface StackLandPlan {
  readonly trunk: string;
  /** The layers to merge, bottom first. */
  readonly layers: readonly StackLandLayer[];
  /** The layer above the last one merged: retargeted to the trunk and rebased, not merged. */
  readonly above: StackLandLayer | null;
  /** Pause before verifying this layer, once. */
  readonly stopOnLayer: number | null;
  /**
   * Whether the bottom layer was merged before the land: the land starts by
   * retargeting the layer above it to the trunk, and never verifies, merges
   * or stops on it.
   */
  readonly startsMerged: boolean;
}

export type StackLandPause =
  | { readonly reason: "stop_on_layer"; readonly number: number; readonly resumeAt: "verify_head" }
  | {
      readonly reason: "head_drift";
      readonly number: number;
      readonly resumeAt: "verify_head" | "rebase_next" | "await_checks";
      readonly expectedHeadSha: string;
      readonly observedHeadSha: string | null;
    }
  | {
      readonly reason: "base_changed";
      readonly number: number;
      readonly resumeAt: "verify_head";
      readonly expectedBaseRef: string;
      readonly observedBaseRef: string;
    }
  | {
      readonly reason: "layer_not_ready";
      readonly number: number;
      readonly resumeAt: "verify_head";
      readonly status: StackLayerOwnStatus;
    }
  | {
      readonly reason: "merge_refused";
      readonly number: number;
      readonly resumeAt: "verify_head";
      readonly refusal: string;
    }
  | {
      readonly reason: "retarget_refused";
      readonly number: number;
      readonly resumeAt: "retarget_next";
      readonly refusal: string;
    }
  | {
      readonly reason: "rebase_conflicted";
      readonly number: number;
      readonly resumeAt: "rebase_next";
    }
  | {
      readonly reason: "rebase_refused";
      readonly number: number;
      readonly resumeAt: "rebase_next";
      readonly refusal: string;
    }
  | {
      readonly reason: "checks_failed";
      readonly number: number;
      readonly resumeAt: "await_checks";
      readonly headSha: string;
    };
export type StackLandPauseReason = StackLandPause["reason"];

export const STACK_LAND_ABORT_REASONS = [
  "requested",
  "layer_closed",
  "merged_at_other_head",
  "merged_into_other_base",
] as const;
export type StackLandAbortReason = (typeof STACK_LAND_ABORT_REASONS)[number];

export interface StackLandAbort {
  readonly reason: StackLandAbortReason;
  readonly number: number | null;
}

export interface StackLandMerged {
  readonly number: number;
  /** Null when the layer was found merged without its merge being reported. */
  readonly mergeCommitSha: string | null;
}

/** Plain JSON: persist it as is, and read it back through `StackLandStateSchema`. */
export interface StackLandState {
  readonly version: 1;
  /** Bumped by each transition that changes the state; actions carry it, and events must echo it. */
  readonly revision: number;
  readonly plan: StackLandPlan;
  readonly status: StackLandStatus;
  /** The index in `plan.layers` of the layer being landed. */
  readonly position: number;
  readonly step: StackLandStep;
  readonly stopPassed: boolean;
  readonly aboveRebased: boolean;
  readonly merged: readonly StackLandMerged[];
  /** Set exactly when paused. */
  readonly pause: StackLandPause | null;
  /** Set exactly when aborted. */
  readonly abort: StackLandAbort | null;
}

/**
 * Each action carries the revision of the state that issued it; the executor reports its
 * outcome as a `StackLandEvent` with that revision, and an outcome for any other revision is
 * refused as stale. Writes must be fenced at the write itself: a merge on `expectedBaseRef` at
 * `expectedHeadSha`, a rebase of `expectedHeadSha`.
 */
export type StackLandAction =
  | {
      readonly type: "verify_head";
      readonly revision: number;
      readonly number: number;
      readonly expectedHeadSha: string;
      readonly expectedBaseRef: string;
    }
  | {
      readonly type: "merge_layer";
      readonly revision: number;
      readonly number: number;
      readonly expectedHeadSha: string;
      readonly expectedBaseRef: string;
    }
  | {
      readonly type: "retarget_next";
      readonly revision: number;
      readonly number: number;
      readonly baseRef: string;
      readonly expectedHeadSha: string;
    }
  | {
      readonly type: "rebase_next";
      readonly revision: number;
      readonly number: number;
      readonly onto: string;
      readonly expectedHeadSha: string;
      readonly upstreamSha: string;
      readonly mergedNumber: number;
    }
  | {
      readonly type: "await_checks";
      readonly revision: number;
      readonly number: number;
      readonly headSha: string;
    };

interface Issued {
  readonly revision: number;
  readonly number: number;
}

export type StackLandEvent =
  | (Issued & {
      readonly type: "head_observed";
      readonly headSha: string;
      readonly baseRef: string;
    } & StackLayerFacts)
  | (Issued & { readonly type: "layer_merged"; readonly mergeCommitSha: string })
  | (Issued & {
      readonly type: "merge_refused";
      readonly refusal: string;
      /** The head the merge found, when it refused because the head moved. */
      readonly observedHeadSha: string | null;
    })
  | (Issued & { readonly type: "retargeted" })
  | (Issued & { readonly type: "retarget_refused"; readonly refusal: string })
  | (Issued & { readonly type: "rebased"; readonly headSha: string })
  | (Issued & { readonly type: "rebase_conflicted" })
  | (Issued & { readonly type: "rebase_refused"; readonly refusal: string })
  | (Issued & { readonly type: "rebase_head_moved"; readonly observedHeadSha: string | null })
  | (Issued & {
      readonly type: "checks_settled";
      readonly headSha: string;
      readonly outcome: "passed" | "failed" | "pending";
    })
  | { readonly type: "abort" };

export type StackLandTransition =
  | { readonly ok: true; readonly state: StackLandState; readonly action: StackLandAction | null }
  | {
      readonly ok: false;
      readonly refusal:
        | "finished"
        | "not_running"
        | "stale_event"
        | "unexpected_event"
        | "invalid_event";
    };

export interface StackLandRequestLayer extends StackLayerFacts {
  readonly headSha: string;
}

export interface StackLandRequest {
  readonly trunk: string;
  /** The whole stack, bottom first: merged layers below, then open ones. */
  readonly layers: readonly StackLandRequestLayer[];
  /** The last layer to merge; null for the top. */
  readonly upToPull: number | null;
  readonly stopOnLayer: number | null;
  readonly dryRun: boolean;
}

export interface StackLandPreviewStep {
  readonly step: StackLandStep;
  readonly number: number;
}

export type StackLandPlanRefusal =
  | "empty"
  | "too_large"
  | "invalid_trunk"
  | "missing_layer"
  | "invalid_pull_number"
  | "invalid_head_sha"
  | "duplicate_layer"
  | "merged_above_unmerged"
  | "nothing_to_land"
  | "pull_not_in_stack"
  | "stop_on_layer_not_merged";

export type StackLandPlanResult =
  | { readonly ok: false; readonly refusal: StackLandPlanRefusal }
  | {
      readonly ok: true;
      readonly dryRun: true;
      readonly plan: StackLandPlan;
      readonly readiness: StackReadiness;
      /** Every step a run would take if each succeeded. */
      readonly preview: readonly StackLandPreviewStep[];
      readonly state: null;
      readonly action: null;
    }
  | {
      readonly ok: true;
      readonly dryRun: false;
      readonly plan: StackLandPlan;
      readonly readiness: StackReadiness;
      readonly preview: readonly StackLandPreviewStep[];
      readonly state: StackLandState;
      readonly action: StackLandAction | null;
    };

export type StackLandResumeResult =
  | { readonly ok: true; readonly state: StackLandState; readonly action: StackLandAction | null }
  | {
      readonly ok: false;
      readonly refusal: "finished" | "accept_head_sha_not_allowed" | "invalid_head_sha";
    };

const SHA = /^[0-9a-f]{40}$/;
const sha = z.string().regex(SHA);
const pullNumber = z.number().int().positive();
const LandLayerSchema = z.strictObject({
  number: pullNumber,
  expectedHeadSha: sha,
  upstreamSha: sha.nullable(),
});

function nextLayer(plan: StackLandPlan, position: number): StackLandLayer | null {
  return plan.layers[position + 1] ?? plan.above;
}

function mergedBefore(step: StackLandStep, position: number): number {
  return step === "verify_head" || step === "merge_layer" ? position : position + 1;
}

function stepFits(state: StackLandState, step: StackLandStep): boolean {
  if (state.merged.length !== mergedBefore(step, state.position)) return false;
  if (step === "retarget_next" || step === "rebase_next")
    return nextLayer(state.plan, state.position) !== null;
  if (step === "await_checks") return state.plan.layers[state.position + 1] !== undefined;
  return true;
}

function pauseTarget(state: StackLandState, step: StackLandStep): number | undefined {
  return step === "verify_head" || step === "merge_layer"
    ? state.plan.layers[state.position]?.number
    : nextLayer(state.plan, state.position)?.number;
}

function stepsRaising(pause: StackLandPause): readonly StackLandStep[] {
  if (pause.reason === "stop_on_layer") return ["verify_head"];
  if (pause.reason === "merge_refused") return ["merge_layer"];
  return pause.resumeAt === "verify_head" ? ["verify_head", "merge_layer"] : [pause.resumeAt];
}

function startStep(plan: StackLandPlan): StackLandStep {
  return plan.startsMerged ? "retarget_next" : "verify_head";
}

function inconsistency(state: StackLandState): string | null {
  const { plan } = state;
  if (state.position >= plan.layers.length) return "position past the plan";
  if ((state.pause !== null) !== (state.status === "paused")) return "pause without paused";
  if ((state.abort !== null) !== (state.status === "aborted")) return "abort without aborted";
  const numbers = [...plan.layers, ...(plan.above === null ? [] : [plan.above])].map(
    (l) => l.number,
  );
  if (new Set(numbers).size !== numbers.length) return "a layer appears twice";
  if ([...plan.layers.slice(1), plan.above].some((l) => l !== null && l?.upstreamSha === null))
    return "a layer above the bottom has no upstream";
  if (plan.stopOnLayer !== null && !plan.layers.some((l) => l.number === plan.stopOnLayer))
    return "stop_on_layer is not merged";
  if (plan.startsMerged && plan.layers.length < 2) return "nothing above the merged layer";
  if (plan.startsMerged && plan.layers[0]?.number === plan.stopOnLayer)
    return "stop_on_layer was merged before the land";
  if (plan.startsMerged && state.merged[0]?.mergeCommitSha !== null)
    return "the layer merged before the land is not merged";
  if (state.merged.some((m, i) => m.number !== plan.layers[i]?.number))
    return "merged out of plan order";
  if (
    state.revision === 0 &&
    (state.step !== startStep(plan) || state.position !== 0 || state.stopPassed)
  )
    return "revision 0 is not the start";
  const stopAt = plan.layers.findIndex((l) => l.number === plan.stopOnLayer);
  if (state.status === "completed") {
    if (state.merged.length !== plan.layers.length) return "completed with layers unmerged";
    if (state.position !== plan.layers.length - 1) return "completed before the last layer";
    const finalSteps: readonly StackLandStep[] =
      plan.above === null ? ["verify_head", "merge_layer"] : ["rebase_next"];
    if (!finalSteps.includes(state.step)) return "completed before its last step";
    if (state.aboveRebased !== (plan.above !== null))
      return "completed without rebasing the layer above";
    return stopAt !== -1 && !state.stopPassed ? "completed without stopping" : null;
  }
  if (state.aboveRebased) return "layer above rebased before completing";
  if (state.status === "aborted") return null;
  if (!stepFits(state, state.step)) return "step does not fit position and merged layers";
  const pause = state.pause;
  if (stopAt !== -1 && state.stopPassed && state.position < stopAt)
    return "stop passed before its layer";
  if (
    stopAt !== -1 &&
    !state.stopPassed &&
    (state.position > stopAt || (state.position === stopAt && pause?.reason !== "stop_on_layer"))
  )
    return "stop_on_layer skipped";
  if (pause === null) return null;
  if (!stepsRaising(pause).includes(state.step)) return "pause raised at another step";
  if (!stepFits(state, pause.resumeAt)) return "pause resumes where it cannot";
  if (pause.number !== pauseTarget(state, pause.resumeAt)) return "pause names another layer";
  if (pause.reason === "stop_on_layer" && pause.number !== plan.stopOnLayer)
    return "stop_on_layer pause for another layer";
  return null;
}

export const StackLandStateSchema = z
  .strictObject({
    version: z.literal(1),
    revision: z.number().int().min(0),
    plan: z.strictObject({
      trunk: z.string().min(1),
      layers: z.array(LandLayerSchema).min(1).max(MAX_STACK_SIZE),
      above: LandLayerSchema.nullable(),
      stopOnLayer: pullNumber.nullable(),
      startsMerged: z.boolean(),
    }),
    status: z.enum(STACK_LAND_STATUSES),
    position: z.number().int().min(0),
    step: z.enum(STACK_LAND_STEPS),
    stopPassed: z.boolean(),
    aboveRebased: z.boolean(),
    merged: z.array(z.strictObject({ number: pullNumber, mergeCommitSha: sha.nullable() })),
    pause: z
      .discriminatedUnion("reason", [
        z.strictObject({
          reason: z.literal("stop_on_layer"),
          number: pullNumber,
          resumeAt: z.literal("verify_head"),
        }),
        z.strictObject({
          reason: z.literal("head_drift"),
          number: pullNumber,
          resumeAt: z.enum(["verify_head", "rebase_next", "await_checks"]),
          expectedHeadSha: sha,
          observedHeadSha: sha.nullable(),
        }),
        z.strictObject({
          reason: z.literal("base_changed"),
          number: pullNumber,
          resumeAt: z.literal("verify_head"),
          expectedBaseRef: z.string(),
          observedBaseRef: z.string(),
        }),
        z.strictObject({
          reason: z.literal("layer_not_ready"),
          number: pullNumber,
          resumeAt: z.literal("verify_head"),
          status: z.enum(STACK_LAYER_STATUSES).exclude(["blocked_downstack"]),
        }),
        z.strictObject({
          reason: z.literal("merge_refused"),
          number: pullNumber,
          resumeAt: z.literal("verify_head"),
          refusal: z.string(),
        }),
        z.strictObject({
          reason: z.literal("retarget_refused"),
          number: pullNumber,
          resumeAt: z.literal("retarget_next"),
          refusal: z.string(),
        }),
        z.strictObject({
          reason: z.literal("rebase_conflicted"),
          number: pullNumber,
          resumeAt: z.literal("rebase_next"),
        }),
        z.strictObject({
          reason: z.literal("rebase_refused"),
          number: pullNumber,
          resumeAt: z.literal("rebase_next"),
          refusal: z.string(),
        }),
        z.strictObject({
          reason: z.literal("checks_failed"),
          number: pullNumber,
          resumeAt: z.literal("await_checks"),
          headSha: sha,
        }),
      ])
      .nullable(),
    abort: z
      .strictObject({ reason: z.enum(STACK_LAND_ABORT_REASONS), number: pullNumber.nullable() })
      .nullable(),
  })
  .superRefine((state, ctx) => {
    const problem = inconsistency(state);
    if (problem !== null) ctx.addIssue({ code: "custom", message: problem });
  }) satisfies z.ZodType<StackLandState>;

type Ok = Extract<StackLandTransition, { ok: true }>;

function currentLayerOf(plan: StackLandPlan, position = 0): StackLandLayer {
  const layer = plan.layers[position];
  if (layer === undefined) throw new RangeError("stack land position is past its plan");
  return layer;
}

function currentLayer(state: StackLandState): StackLandLayer {
  return currentLayerOf(state.plan, state.position);
}

function requireNext(state: StackLandState): StackLandLayer {
  const next = nextLayer(state.plan, state.position);
  if (next === null) throw new RangeError(`stack land step ${state.step} has no next layer`);
  return next;
}

function withExpectedHead(plan: StackLandPlan, number: number, headSha: string): StackLandPlan {
  const update = (layer: StackLandLayer) =>
    layer.number === number ? { ...layer, expectedHeadSha: headSha } : layer;
  return {
    ...plan,
    layers: plan.layers.map(update),
    above: plan.above === null ? null : update(plan.above),
  };
}

function previewOf(plan: StackLandPlan): StackLandPreviewStep[] {
  const steps = plan.layers.flatMap((layer, i) => {
    const steps: StackLandPreviewStep[] = [
      { step: "verify_head", number: layer.number },
      { step: "merge_layer", number: layer.number },
    ];
    const next = nextLayer(plan, i);
    if (next !== null)
      steps.push(
        { step: "retarget_next", number: next.number },
        { step: "rebase_next", number: next.number },
      );
    const following = plan.layers[i + 1];
    if (following !== undefined) steps.push({ step: "await_checks", number: following.number });
    return steps;
  });
  return plan.startsMerged ? steps.slice(2) : steps;
}

function changed(state: StackLandState, patch: Partial<StackLandState>): StackLandState {
  return { ...state, ...patch, revision: state.revision + 1 };
}

function settle(state: StackLandState): Ok {
  return { ok: true, state, action: nextStackLandAction(state) };
}

function stopIfAsked(state: StackLandState): StackLandState {
  const layer = currentLayer(state);
  if (state.stopPassed || state.plan.stopOnLayer !== layer.number) return state;
  return {
    ...state,
    status: "paused",
    pause: { reason: "stop_on_layer", number: layer.number, resumeAt: "verify_head" },
  };
}

function paused(state: StackLandState, pause: StackLandPause): Ok {
  return settle(changed(state, { status: "paused", pause }));
}

function aborted(state: StackLandState, reason: StackLandAbortReason, number: number | null): Ok {
  return settle(changed(state, { status: "aborted", pause: null, abort: { reason, number } }));
}

function afterMerge(state: StackLandState, mergeCommitSha: string | null): Ok {
  const layer = currentLayer(state);
  const merged = [...state.merged, { number: layer.number, mergeCommitSha }];
  if (nextLayer(state.plan, state.position) === null)
    return settle(changed(state, { status: "completed", merged }));
  return settle(changed(state, { step: "retarget_next", merged }));
}

function observe(
  state: StackLandState,
  event: Extract<StackLandEvent, { type: "head_observed" }>,
): Ok {
  const layer = currentLayer(state);
  const { trunk } = state.plan;
  if (event.state === "merged") {
    if (event.headSha !== layer.expectedHeadSha)
      return aborted(state, "merged_at_other_head", layer.number);
    if (event.baseRef !== trunk) return aborted(state, "merged_into_other_base", layer.number);
    return afterMerge(state, null);
  }
  if (event.state === "closed") return aborted(state, "layer_closed", layer.number);
  if (event.headSha !== layer.expectedHeadSha)
    return paused(state, {
      reason: "head_drift",
      number: layer.number,
      resumeAt: "verify_head",
      expectedHeadSha: layer.expectedHeadSha,
      observedHeadSha: event.headSha,
    });
  if (event.baseRef !== trunk)
    return paused(state, {
      reason: "base_changed",
      number: layer.number,
      resumeAt: "verify_head",
      expectedBaseRef: trunk,
      observedBaseRef: event.baseRef,
    });
  const status = stackLayerOwnStatus(event);
  if (status !== "ready")
    return paused(state, {
      reason: "layer_not_ready",
      number: layer.number,
      resumeAt: "verify_head",
      status,
    });
  if (state.step === "merge_layer") return settle(state);
  return settle(changed(state, { step: "merge_layer" }));
}

function headDrift(
  state: StackLandState,
  target: StackLandLayer,
  resumeAt: "verify_head" | "rebase_next" | "await_checks",
  observedHeadSha: string | null,
): Ok {
  return paused(state, {
    reason: "head_drift",
    number: target.number,
    resumeAt,
    expectedHeadSha: target.expectedHeadSha,
    observedHeadSha,
  });
}

function advanceRunning(
  state: StackLandState,
  event: Exclude<StackLandEvent, { type: "abort" }>,
): StackLandTransition {
  const unexpected = { ok: false, refusal: "unexpected_event" } as const;
  const layer = currentLayer(state);
  const target =
    state.step === "verify_head" || state.step === "merge_layer" ? layer : requireNext(state);
  if (event.number !== target.number) return unexpected;
  switch (state.step) {
    case "verify_head":
      return event.type === "head_observed" ? observe(state, event) : unexpected;
    case "merge_layer":
      if (event.type === "head_observed") return observe(state, event);
      if (event.type === "layer_merged") return afterMerge(state, event.mergeCommitSha);
      if (event.type !== "merge_refused") return unexpected;
      if (event.observedHeadSha !== null && event.observedHeadSha !== layer.expectedHeadSha)
        return headDrift(state, layer, "verify_head", event.observedHeadSha);
      return paused(state, {
        reason: "merge_refused",
        number: layer.number,
        resumeAt: "verify_head",
        refusal: event.refusal,
      });
    case "retarget_next":
      if (event.type === "retargeted") return settle(changed(state, { step: "rebase_next" }));
      if (event.type !== "retarget_refused") return unexpected;
      return paused(state, {
        reason: "retarget_refused",
        number: target.number,
        resumeAt: "retarget_next",
        refusal: event.refusal,
      });
    case "rebase_next": {
      if (event.type === "rebase_conflicted")
        return paused(state, {
          reason: "rebase_conflicted",
          number: target.number,
          resumeAt: "rebase_next",
        });
      if (event.type === "rebase_refused")
        return paused(state, {
          reason: "rebase_refused",
          number: target.number,
          resumeAt: "rebase_next",
          refusal: event.refusal,
        });
      if (event.type === "rebase_head_moved")
        return headDrift(state, target, "rebase_next", event.observedHeadSha);
      if (event.type !== "rebased") return unexpected;
      const plan = withExpectedHead(state.plan, target.number, event.headSha);
      if (state.plan.layers[state.position + 1] === undefined)
        return settle(changed(state, { plan, status: "completed", aboveRebased: true }));
      return settle(changed(state, { plan, step: "await_checks" }));
    }
    case "await_checks":
      if (event.type !== "checks_settled") return unexpected;
      if (event.headSha !== target.expectedHeadSha)
        return headDrift(state, target, "await_checks", event.headSha);
      if (event.outcome === "pending") return settle(state);
      if (event.outcome === "failed")
        return paused(state, {
          reason: "checks_failed",
          number: target.number,
          resumeAt: "await_checks",
          headSha: event.headSha,
        });
      return settle(
        stopIfAsked(changed(state, { position: state.position + 1, step: "verify_head" })),
      );
  }
}

function landLayer(layers: readonly StackLandRequestLayer[], index: number): StackLandLayer | null {
  const layer = layers[index];
  if (layer === undefined) return null;
  return {
    number: layer.number,
    expectedHeadSha: layer.headSha,
    upstreamSha: layers[index - 1]?.headSha ?? null,
  };
}

export function planStackLand(request: StackLandRequest): StackLandPlanResult {
  const { layers } = request;
  if (layers.length === 0) return { ok: false, refusal: "empty" };
  if (layers.length > MAX_STACK_SIZE) return { ok: false, refusal: "too_large" };
  for (let i = 0; i < layers.length; i++)
    if (layers[i] === undefined) return { ok: false, refusal: "missing_layer" };
  if (request.trunk.length === 0) return { ok: false, refusal: "invalid_trunk" };
  if (layers.some((l) => !Number.isSafeInteger(l.number) || l.number < 1))
    return { ok: false, refusal: "invalid_pull_number" };
  if (layers.some((l) => !SHA.test(l.headSha))) return { ok: false, refusal: "invalid_head_sha" };
  if (new Set(layers.map((l) => l.number)).size !== layers.length)
    return { ok: false, refusal: "duplicate_layer" };
  const first = layers.findIndex((l) => l.state !== "merged");
  if (first === -1) return { ok: false, refusal: "nothing_to_land" };
  if (layers.slice(first).some((l) => l.state === "merged"))
    return { ok: false, refusal: "merged_above_unmerged" };
  const last =
    request.upToPull === null
      ? layers.length - 1
      : layers.findIndex((l) => l.number === request.upToPull);
  if (last === -1) return { ok: false, refusal: "pull_not_in_stack" };
  if (last < first) return { ok: false, refusal: "nothing_to_land" };
  if (request.stopOnLayer !== null) {
    const stop = layers.findIndex((l) => l.number === request.stopOnLayer);
    if (stop === -1) return { ok: false, refusal: "pull_not_in_stack" };
    if (stop < first || stop > last) return { ok: false, refusal: "stop_on_layer_not_merged" };
  }
  const bottom = first === 0 ? 0 : first - 1;
  const plan: StackLandPlan = {
    trunk: request.trunk,
    layers: layers
      .slice(bottom, last + 1)
      .map((_, i) => landLayer(layers, bottom + i))
      .filter((l) => l !== null),
    above: landLayer(layers, last + 1),
    stopOnLayer: request.stopOnLayer,
    startsMerged: first > 0,
  };
  const readiness = computeStackReadiness(layers);
  const preview = previewOf(plan);
  if (request.dryRun)
    return { ok: true, dryRun: true, plan, readiness, preview, state: null, action: null };
  const state = stopIfAsked({
    version: 1,
    revision: 0,
    plan,
    status: "running",
    position: 0,
    step: startStep(plan),
    stopPassed: false,
    aboveRebased: false,
    merged: plan.startsMerged
      ? [{ number: currentLayerOf(plan).number, mergeCommitSha: null }]
      : [],
    pause: null,
    abort: null,
  });
  return {
    ok: true,
    dryRun: false,
    plan,
    readiness,
    preview,
    state,
    action: nextStackLandAction(state),
  };
}

export function nextStackLandAction(state: StackLandState): StackLandAction | null {
  if (state.status !== "running") return null;
  const layer = currentLayer(state);
  const { trunk } = state.plan;
  const { revision } = state;
  switch (state.step) {
    case "verify_head":
      return {
        type: "verify_head",
        revision,
        number: layer.number,
        expectedHeadSha: layer.expectedHeadSha,
        expectedBaseRef: trunk,
      };
    case "merge_layer":
      return {
        type: "merge_layer",
        revision,
        number: layer.number,
        expectedHeadSha: layer.expectedHeadSha,
        expectedBaseRef: trunk,
      };
    case "retarget_next": {
      const next = requireNext(state);
      return {
        type: "retarget_next",
        revision,
        number: next.number,
        baseRef: trunk,
        expectedHeadSha: next.expectedHeadSha,
      };
    }
    case "rebase_next": {
      const next = requireNext(state);
      if (next.upstreamSha === null)
        throw new RangeError(`stack land layer ${next.number} has no upstream to rebase from`);
      return {
        type: "rebase_next",
        revision,
        number: next.number,
        onto: trunk,
        expectedHeadSha: next.expectedHeadSha,
        upstreamSha: next.upstreamSha,
        mergedNumber: layer.number,
      };
    }
    case "await_checks": {
      const next = requireNext(state);
      return { type: "await_checks", revision, number: next.number, headSha: next.expectedHeadSha };
    }
  }
}

function eventShasValid(event: Exclude<StackLandEvent, { type: "abort" }>): boolean {
  switch (event.type) {
    case "head_observed":
    case "rebased":
    case "checks_settled":
      return SHA.test(event.headSha);
    case "layer_merged":
      return SHA.test(event.mergeCommitSha);
    case "merge_refused":
    case "rebase_head_moved":
      return event.observedHeadSha === null || SHA.test(event.observedHeadSha);
    default:
      return true;
  }
}

export function advanceStackLand(
  state: StackLandState,
  event: StackLandEvent,
): StackLandTransition {
  if (state.status === "completed" || state.status === "aborted")
    return { ok: false, refusal: "finished" };
  if (event.type === "abort") return aborted(state, "requested", null);
  if (state.status === "paused") return { ok: false, refusal: "not_running" };
  if (event.revision !== state.revision) return { ok: false, refusal: "stale_event" };
  if (!eventShasValid(event)) return { ok: false, refusal: "invalid_event" };
  return advanceRunning(state, event);
}

export function resumeStackLand(
  state: StackLandState,
  options: { readonly acceptHeadSha: string | null },
): StackLandResumeResult {
  if (state.status === "completed" || state.status === "aborted")
    return { ok: false, refusal: "finished" };
  const { pause } = state;
  if (options.acceptHeadSha !== null && pause?.reason !== "head_drift")
    return { ok: false, refusal: "accept_head_sha_not_allowed" };
  if (pause === null) return settle(state);
  if (options.acceptHeadSha !== null && !SHA.test(options.acceptHeadSha))
    return { ok: false, refusal: "invalid_head_sha" };
  return settle(
    changed(state, {
      status: "running",
      pause: null,
      step: pause.resumeAt,
      stopPassed: state.stopPassed || pause.reason === "stop_on_layer",
      plan:
        options.acceptHeadSha === null
          ? state.plan
          : withExpectedHead(state.plan, pause.number, options.acceptHeadSha),
    }),
  );
}
