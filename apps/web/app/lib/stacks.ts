// A pull request's stack as fyrden-api answers it: its summary (`GET …/pulls/{n}/stack/summary`)
// on every page, each layer's readiness (`GET …/pulls/{n}/stack`) only when asked for.

export interface StackSummaryLayer {
  readonly number: number;
  readonly title: string;
  readonly state: "open" | "closed" | "merged";
  readonly draft: boolean;
}

export interface StackSummary {
  readonly kind: string;
  readonly trunk: string | null;
  readonly layers: readonly StackSummaryLayer[];
  readonly land: {
    readonly state: string;
    readonly current: { readonly number: number; readonly step: string } | null;
    readonly pause_reason: string | null;
  } | null;
}

export type StackLayerStatus =
  "ready" | "blocked_downstack" | "waiting" | "conflicted" | "draft" | "already_merged" | "closed";

export interface StackReadiness {
  readonly kind: string;
  readonly checks_included: boolean;
  readonly layers: readonly { readonly number: number; readonly status: StackLayerStatus }[];
}

/** Query parameter that asks the page for each layer's readiness. */
export const STACK_READINESS = "stack";

const READINESS: Record<StackLayerStatus, string> = {
  ready: "Ready",
  blocked_downstack: "Blocked below",
  waiting: "Waiting",
  conflicted: "Conflicts",
  draft: "Draft",
  already_merged: "Merged",
  closed: "Closed",
};

/**
 * A layer's word and `data-status`: its readiness when read, else its state alone. A layer
 * read without its required checks is never called ready.
 */
export function layerStatus(
  layer: StackSummaryLayer,
  readiness: StackReadiness | null,
): { readonly status: string; readonly label: string } {
  const judged = readiness?.layers.find((l) => l.number === layer.number)?.status;
  if (judged === "ready" && !readiness?.checks_included)
    return { status: "unchecked", label: "Checks not read" };
  if (judged) return { status: judged, label: READINESS[judged] };
  if (layer.state === "merged") return { status: "already_merged", label: "Merged" };
  if (layer.state === "closed") return { status: "closed", label: "Closed" };
  if (layer.draft) return { status: "draft", label: "Draft" };
  return { status: "open", label: "Open" };
}

const PAUSE: Record<string, string> = {
  stop_on_layer: "stopped as asked",
  head_drift: "head moved",
  base_changed: "retargeted",
  layer_not_ready: "not ready",
  merge_refused: "merge refused",
  retarget_refused: "retarget refused",
  rebase_conflicted: "rebase conflicts",
  rebase_refused: "rebase refused",
  checks_failed: "checks failed",
};

/** A land under way, in a few words; null once it is over. */
export function landSummary(land: StackSummary["land"]): string | null {
  if (!land) return null;
  const at = land.current ? ` at #${land.current.number}` : "";
  if (land.state === "paused")
    return `Land paused${at}: ${PAUSE[land.pause_reason ?? ""] ?? "see the land"}`;
  if (land.state === "running") return `Land under way${at}`;
  return null;
}

/** A stack worth showing: two or more layers. */
export function shownStack(stack: StackSummary | null): StackSummary | null {
  return stack?.kind === "stack" && stack.trunk !== null && stack.layers.length > 1 ? stack : null;
}

/** Readiness of the same stack, or none. */
export function shownReadiness(readiness: StackReadiness | null): StackReadiness | null {
  return readiness?.kind === "stack" ? readiness : null;
}
