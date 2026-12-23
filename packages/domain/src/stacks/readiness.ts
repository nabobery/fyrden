import type { PullState } from "../pulls/pull.js";

export const STACK_LAYER_STATUSES = [
  "ready",
  "blocked_downstack",
  "waiting",
  "conflicted",
  "draft",
  "already_merged",
  "closed",
] as const;
export type StackLayerStatus = (typeof STACK_LAYER_STATUSES)[number];
export type StackLayerOwnStatus = Exclude<StackLayerStatus, "blocked_downstack">;

/** As `pulls.status.get` reports an open, ready pull request's mergeability. */
export const STACK_MERGEABILITY = ["clean", "dirty", "pending", "unavailable"] as const;
export type StackMergeability = (typeof STACK_MERGEABILITY)[number];

/** Whether the reviews, required checks and rules a merge judges are met, still pending, or unmet. */
export const STACK_GATES = ["met", "pending", "unmet"] as const;
export type StackGates = (typeof STACK_GATES)[number];

export interface StackLayerFacts {
  readonly number: number;
  readonly state: PullState;
  readonly draft: boolean;
  readonly mergeability: StackMergeability;
  readonly gates: StackGates;
}

export interface StackLayerReadiness {
  readonly number: number;
  readonly status: StackLayerStatus;
}

export interface StackReadiness {
  /** Bottom first, as given. */
  readonly layers: readonly StackLayerReadiness[];
  /** The highest `ready` layer below every blocking one; null when none is. */
  readonly landableUpTo: number | null;
  /** The lowest layer neither `ready` nor `already_merged`; null when none is. */
  readonly blockingLayer: number | null;
  /** Every layer is `ready` or `already_merged`, and at least one is `ready`. */
  readonly canLandAll: boolean;
}

export function stackLayerOwnStatus(facts: StackLayerFacts): StackLayerOwnStatus {
  if (facts.state === "merged") return "already_merged";
  if (facts.state === "closed") return "closed";
  if (facts.draft) return "draft";
  if (facts.mergeability === "dirty") return "conflicted";
  if (facts.mergeability !== "clean" || facts.gates !== "met") return "waiting";
  return "ready";
}

export function computeStackReadiness(layers: readonly StackLayerFacts[]): StackReadiness {
  let blockingLayer: number | null = null;
  let landableUpTo: number | null = null;
  let anyReady = false;
  const statuses = layers.map((facts): StackLayerReadiness => {
    const own = stackLayerOwnStatus(facts);
    if (own === "already_merged") return { number: facts.number, status: own };
    if (own !== "ready") {
      blockingLayer ??= facts.number;
      return { number: facts.number, status: own };
    }
    if (blockingLayer !== null) return { number: facts.number, status: "blocked_downstack" };
    anyReady = true;
    landableUpTo = facts.number;
    return { number: facts.number, status: own };
  });
  return {
    layers: statuses,
    landableUpTo,
    blockingLayer,
    canLandAll: blockingLayer === null && anyReady,
  };
}
