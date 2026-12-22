import type { listHookDeliveries, listHooks, Output } from "@fyrden/api-contract";
import type { StatusTone } from "../components/status-badge.js";

export type Hook = Output<typeof listHooks>[number];
export type Delivery = Output<typeof listHookDeliveries>["deliveries"][number];

/** `repos.hooks.create`'s events, in its order; `*` is every event, later ones included. */
export const HOOK_EVENTS = [
  "push",
  "pull_request",
  "pull_request_review",
  "pull_request_review_comment",
  "issue_comment",
  "issues",
  "label",
  "milestone",
  "release",
  "status",
  "check_run",
  "workflow_run",
  "workflow_job",
  "*",
] as const;
export type HookEvent = (typeof HOOK_EVENTS)[number];

const isHookEvent = (value: string): value is HookEvent =>
  (HOOK_EVENTS as readonly string[]).includes(value);

export function chosenEvents(form: FormData): HookEvent[] | null {
  const chosen = form.getAll("events").map(String);
  if (chosen.length === 0 || !chosen.every(isHookEvent)) return null;
  return chosen.includes("*") ? ["*"] : [...new Set(chosen)];
}

export const DELIVERY_TONE: Readonly<Record<Delivery["state"], StatusTone>> = {
  pending: "running",
  done: "passed",
  failed: "failed",
  cancelled: "cancelled",
  dropped: "skipped",
};

export const DELIVERY_ID = /^msg_[0-9a-f]{32}$/;

export const hooksPath = (owner: string, repo: string) =>
  `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/hooks`;

export const hookPagePath = (owner: string, repo: string, id?: number) =>
  `/${owner}/${repo}/settings/hooks${id === undefined ? "" : `/${id}`}`;

export function lastResponseText(hook: Hook): string {
  const { last_response: last } = hook;
  if (last.status === "unused") return "No deliveries yet";
  const code = last.code === null ? "no response" : String(last.code);
  return last.status === "active" ? `Last delivery: ${code}` : `Last delivery failed: ${code}`;
}

export interface HookFormError {
  readonly field: "url" | "events" | "form";
  readonly message: string;
}

export function hookErrorOf(problem: unknown, fallback: string): HookFormError {
  const p = problem as { code?: string; detail?: string } | null;
  return { field: p?.code === "invalid_url" ? "url" : "form", message: p?.detail ?? fallback };
}

const sameEvents = (a: readonly string[], b: readonly string[]) =>
  a.length === b.length && a.every((e) => b.includes(e));

/**
 * What an edit changed against what the form showed, as `repos.hooks.update` takes it:
 * a field left as shown is not sent, so a stale form never puts back an old URL, event
 * list or state (a hook the server turned off stays off unless switched on here).
 */
export interface HookBaseline {
  readonly url: string;
  readonly events: readonly string[];
  readonly active: boolean;
}

export function shownOf(form: FormData): HookBaseline {
  return {
    url: String(form.get("shown_url") ?? ""),
    events: form.getAll("shown_events").map(String),
    active: form.get("shown_active") === "on",
  };
}

export function hookChanges(
  form: FormData,
  url: string,
  events: readonly HookEvent[],
  active: boolean,
): { config?: { url: string; content_type: "json" }; events?: HookEvent[]; active?: boolean } {
  const shownEvents = form.getAll("shown_events").map(String);
  return {
    ...(url !== form.get("shown_url") && { config: { url, content_type: "json" as const } }),
    ...(!sameEvents(events, shownEvents) && { events: [...events] }),
    ...(active !== (form.get("shown_active") === "on") && { active }),
  };
}
