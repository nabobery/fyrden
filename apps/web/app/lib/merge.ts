import type { getPullRequiredChecks, getPullStatus, Output } from "@fyrden/api-contract";

/** A pull request's required checks, judged on its head, as the API answers them. */
export type RequiredChecks = Output<typeof getPullRequiredChecks>;

/** `pulls.status.get`: a pull request's merge readiness, keyed to `(base_sha, head_sha)`. */
export type PullStatus = Output<typeof getPullStatus>;

export const MERGE_METHODS = ["merge", "squash", "rebase"] as const;
export type MergeMethod = (typeof MERGE_METHODS)[number];

export const METHOD_LABEL: Record<MergeMethod, string> = {
  merge: "Create a merge commit",
  squash: "Squash and merge",
  rebase: "Rebase and merge",
};

/** Whether the readiness says the head conflicts with the base (none known without it). */
export const conflicted = (status: Pick<PullStatus, "conflicts"> | null): boolean =>
  status?.conflicts.status === "conflicts";
