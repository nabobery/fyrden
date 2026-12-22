import type {
  ActorSummary,
  getPull,
  listComments,
  listPullFiles,
  listReviewComments,
  listReviews,
  Output,
} from "@fyrden/api-contract";
import { data } from "react-router";

export type PullRequest = Output<typeof getPull>;

export type IssueCommentsPage = Output<typeof listComments>;
export type IssueComment = IssueCommentsPage["comments"][number];

export type ReviewsPage = Output<typeof listReviews>;
export type Review = ReviewsPage["reviews"][number];
export type ReviewState = Review["state"];

export type PullStatus = "open" | "draft" | "closed" | "merged";

export function statusOf(pull: Pick<PullRequest, "state" | "merged" | "draft">): PullStatus {
  if (pull.merged) return "merged";
  if (pull.state === "closed") return "closed";
  return pull.draft ? "draft" : "open";
}

export const repoApiPath = (owner: string, repo: string): string =>
  `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`;

export const pullApiPath = (owner: string, repo: string, number: number | string): string =>
  `${repoApiPath(owner, repo)}/pulls/${encodeURIComponent(String(number))}`;

export const pullPage = (owner: string, repo: string, number: number | string): string =>
  `/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/pull/${encodeURIComponent(String(number))}`;

/** A route's pull request number: a positive integer, else the page is not found. */
export function pullNumber(param: string | undefined): number {
  const number = Number(param);
  if (!/^[1-9][0-9]{0,15}$/.test(param ?? "") || !Number.isSafeInteger(number))
    throw data("Not found", { status: 404 });
  return number;
}

/** A moment (Unix milliseconds) as the pages show it: UTC, to the minute. */
export function when(ms: number): string {
  const [day, time] = new Date(ms).toISOString().split("T");
  return `${day} ${time?.slice(0, 5)} UTC`;
}

/**
 * How long before `now` a moment was: "just now" under 45 s (or ahead of `now`), then whole
 * minutes, hours and days up to 30, then its UTC `YYYY-MM-DD`. "" for an unusable `ms`,
 * `when(ms)` for an unusable `now`. Callers pass `now` so server and client draw the same text.
 */
export function relativeWhen(ms: number, now: number): string {
  const moment = new Date(ms);
  if (Number.isNaN(moment.getTime())) return "";
  if (!Number.isFinite(now)) return when(ms);
  const age = now - ms;
  if (age < 45_000) return "just now";
  if (age < 3_600_000) return ago(Math.max(1, Math.floor(age / 60_000)), "minute");
  if (age < 86_400_000) return ago(Math.floor(age / 3_600_000), "hour");
  if (age <= 30 * 86_400_000) return ago(Math.floor(age / 86_400_000), "day");
  return moment.toISOString().slice(0, 10);
}

function ago(count: number, unit: string): string {
  return `${count} ${unit}${count === 1 ? "" : "s"} ago`;
}

/** A principal as an answer names it: inline, or by id alone where an answer has only that. */
export type ActorRef = ActorSummary | string;

export const UNAVAILABLE_ACTOR = "unavailable account";

/**
 * Who a principal is to the viewer, as text: "you"; else its handle; "unavailable account"
 * when the answer names it inline without one; its id where an answer names it by id alone.
 */
export function who(actor: ActorRef, viewer: string | null): string {
  if (typeof actor === "string") return actor === viewer ? "you" : actor;
  if (actor.id === viewer) return "you";
  return actor.login ?? UNAVAILABLE_ACTOR;
}

/** Principals by id from answers that name them inline, to name ones another answer gives by id alone. */
export function actorsById(actors: Iterable<ActorSummary>): ReadonlyMap<string, ActorSummary> {
  const known = new Map<string, ActorSummary>();
  for (const actor of actors) if (actor.login !== null) known.set(actor.id, actor);
  return known;
}

/** Who did something, as text: "atlas-bot acting for ada", the acting agent first. */
export function whoActed(
  actor: ActorRef,
  agents: readonly ActorSummary[],
  viewer: string | null,
): string {
  return [...agents.map((agent) => who(agent, viewer)), who(actor, viewer)].join(" acting for ");
}

export function problemDetail(body: unknown, fallback: string): string {
  const detail = (body as { detail?: unknown } | null)?.detail;
  return typeof detail === "string" && detail ? detail : fallback;
}

export function problemCode(body: unknown): string | undefined {
  const code = (body as { code?: unknown } | null)?.code;
  return typeof code === "string" ? code : undefined;
}

/** A form field as trimmed text ("" when absent). */
export function field(form: FormData, name: string): string {
  const value = form.get(name);
  return typeof value === "string" ? value.trim() : "";
}

/** A form field as written (a body keeps its leading spaces: Markdown reads them). */
export function rawField(form: FormData, name: string): string {
  const value = form.get(name);
  return typeof value === "string" ? value : "";
}

export type ReviewCommentsPage = Output<typeof listReviewComments>;
export type ReviewComment = ReviewCommentsPage["comments"][number];
export type DiffSide = ReviewComment["side"];

export type PullFilesPage = Output<typeof listPullFiles>;
export type PullFile = PullFilesPage["files"][number];
export type PatchOmitted = NonNullable<PullFile["patch_omitted"]>;

export const OMITTED_REASON: Record<PatchOmitted, string> = {
  binary: "Binary file: its changes are not shown.",
  too_large: "This file is too large to compare here.",
  patch_too_large: "This file's changes are too large to show here.",
  submodule: "Submodule: its changes are not shown.",
  budget: "This file's changes could not be read on this page; open the next page or reload.",
};

export interface ThreadComment {
  id: number;
  author: ActorSummary;
  agents: ActorSummary[];
  /** Its Markdown source (rendered in the browser). */
  body: string;
  at: number;
  /**
   * It is on the head's side at the current head of an open pull request:
   * a suggested change it holds (the browser reads its body) can be applied.
   */
  onHead: boolean;
}

/** A review thread on lines of a file, its comments oldest first. */
export interface Thread {
  id: number;
  /** The path its comments name: a renamed file's old path on the old side. */
  path: string;
  /** The listed file it belongs to (its current name). */
  file: string;
  side: DiffSide;
  /**
   * The (last) line in the current comparison; null once outdated: the head
   * moved, or, on the old side, the merge base did.
   */
  line: number | null;
  startLine: number | null;
  /** The line at the commit it was started on. */
  originalLine: number;
  commit: string;
  outdated: boolean;
  resolved: boolean;
  comments: ThreadComment[];
}

/**
 * Whether a page of patches compares what the listing compared: the same
 * head and the same merge base (the base branch can move to a commit the
 * head already has, changing the comparison with the head unchanged).
 */
export function sameComparison(
  patches: { head_sha: string; merge_base_sha: string },
  listed: { headSha: string; mergeBaseSha: string },
): boolean {
  return patches.head_sha === listed.headSha && patches.merge_base_sha === listed.mergeBaseSha;
}
