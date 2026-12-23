// A pull request's stack as fyrden-api answers it (`GET …/pulls/{n}/stack`), and the words for it.

export type StackLayerStatus =
  "ready" | "blocked_downstack" | "waiting" | "conflicted" | "draft" | "already_merged" | "closed";

export interface StackLayer {
  readonly number: number;
  readonly title: string;
  readonly status: StackLayerStatus;
}

export interface PullStack {
  readonly kind: string;
  readonly trunk: string | null;
  readonly layers: readonly StackLayer[];
  readonly land: {
    readonly state: string;
    readonly pause: { readonly reason: string; readonly number: number } | null;
  } | null;
}

export const LAYER_STATUS: Record<StackLayerStatus, string> = {
  ready: "Ready",
  blocked_downstack: "Blocked below",
  waiting: "Waiting",
  conflicted: "Conflicts",
  draft: "Draft",
  already_merged: "Merged",
  closed: "Closed",
};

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
export function landSummary(land: PullStack["land"]): string | null {
  if (!land) return null;
  if (land.state === "paused" && land.pause)
    return `Land paused at #${land.pause.number}: ${PAUSE[land.pause.reason] ?? "see the land"}`;
  if (land.state === "preparing" || land.state === "running") return "Land under way";
  return null;
}

/** A stack worth showing: two or more layers. */
export function shownStack(stack: PullStack | null): PullStack | null {
  return stack?.kind === "stack" && stack.trunk !== null && stack.layers.length > 1 ? stack : null;
}
