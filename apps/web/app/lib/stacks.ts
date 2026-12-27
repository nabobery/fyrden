import type { getStackLand, landStack, Output } from "@fyrden/api-contract";
import type { MergeMethod } from "./merge.js";

export type StackLand = Output<typeof getStackLand>;
export type LandAnswer = Output<typeof landStack>;
export type StackPreview = {
  [K in "plan_digest" | "plan" | "preview" | "readiness" | "reapproval"]: NonNullable<
    LandAnswer[K]
  >;
} & { merge_method: MergeMethod; up_to_pull?: number; opKey: string; viewer: string };

export type LandKeys = { resume: string; abort: string };

export type StackResult =
  | { preview: StackPreview }
  | { land: StackLand; landKeys: LandKeys }
  | { error: string; retry?: Record<string, string | number | boolean> };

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
  readonly land: StackLand | null;
  readonly kind: string;
  readonly trunk: string | null;
  readonly checks_included: boolean;
  readonly layers: readonly {
    readonly number: number;
    readonly status: StackLayerStatus;
    readonly head_sha: string;
    readonly base_ref: string;
    readonly draft: boolean;
  }[];
}

/** Each layer's readiness as the page asked for it: read, or asked for and not read. */
export type AskedReadiness =
  | { readonly state: "read"; readonly body: StackReadiness }
  | { readonly state: "sign-in" }
  | { readonly state: "unread" };

export const STACK_READINESS = "stack";

/** `url` asking for each layer's readiness, or (`asked` false) not. */
export function withReadiness(url: URL, asked: boolean): string {
  const query = new URLSearchParams(url.search);
  if (asked) query.set(STACK_READINESS, "readiness");
  else query.delete(STACK_READINESS);
  const search = query.toString();
  return search ? `${url.pathname}?${search}` : url.pathname;
}

export const READINESS: Record<StackLayerStatus, string> = {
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

export const PAUSE: Record<string, string> = {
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

export function landSummary(land: StackSummary["land"]): string | null {
  if (!land) return null;
  const at = land.current ? ` at #${land.current.number}` : "";
  if (land.state === "paused")
    return `Land paused${at}: ${PAUSE[land.pause_reason ?? ""] ?? "see the land"}`;
  if (land.state === "running") return `Land under way${at}`;
  return null;
}

export function shownStack(stack: StackSummary | null): StackSummary | null {
  return stack?.kind === "stack" && stack.trunk !== null && stack.layers.length > 1 ? stack : null;
}

/**
 * Readiness judged of the stack and pull request shown (the same trunk, layers in the same
 * order, and this pull request at the same head, base and draft state), else unread: a
 * retarget or push between the two reads judged another.
 */
export function readinessOf(
  readiness: StackReadiness,
  stack: StackSummary,
  pull: {
    readonly number: number;
    readonly headSha: string;
    readonly baseRef: string;
    readonly draft: boolean;
  },
): AskedReadiness {
  const self = readiness.layers.find((l) => l.number === pull.number);
  const same =
    readiness.kind === "stack" &&
    readiness.trunk === stack.trunk &&
    readiness.layers.map((l) => l.number).join() === stack.layers.map((l) => l.number).join() &&
    self?.head_sha === pull.headSha &&
    self.base_ref === pull.baseRef &&
    self.draft === pull.draft;
  return same ? { state: "read", body: readiness } : { state: "unread" };
}
