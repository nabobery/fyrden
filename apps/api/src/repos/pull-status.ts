import type { getPullStatus, Input, Output } from "@fyrden/api-contract";
import type { RepoPermission } from "@fyrden/domain";
import { repoFor } from "../git/chunked/operations.js";
import { hasPermission, type OpContext, OperationError } from "../ops/execute.js";
import { authorize, type RepoEntry } from "./directory.js";

type Status = Output<typeof getPullStatus>;

const unavailable = { status: "unavailable", reason: "missing_permission" } as const;

/** Whether the caller may read `permission` on `entry` too: its token, and its role. */
async function mayRead(ctx: OpContext, entry: RepoEntry, permission: RepoPermission) {
  return (
    hasPermission(permission, ctx.auth) &&
    (await authorize(ctx.env, ctx.auth, entry, permission, ctx.metrics))
  );
}

/** The `pulls.status.get` operation (Fyrden's). */
export async function getPullStatusOperation(
  ctx: OpContext,
  input: Input<typeof getPullStatus>,
): Promise<Status> {
  const entry = await repoFor(ctx, input.owner, input.repo, "pull_requests:read");
  const [checks, jobs] = await Promise.all([
    mayRead(ctx, entry, "statuses:read"),
    mayRead(ctx, entry, "actions:read"),
  ]);
  ctx.metrics.count("do.request", { class: "RepoDO", method: "pullStatus" });
  const found = await ctx.env.REPO.getByName(entry.id).pullStatus(input.pull_number, {
    checks,
    jobs,
  });
  if (found === null)
    throw new OperationError(
      404,
      "repo_not_found",
      `No repository ${entry.ownerHandle}/${entry.name} was found.`,
    );
  if (!found)
    throw new OperationError(
      404,
      "pull_not_found",
      `The repository has no pull request ${input.pull_number}.`,
    );
  const { pull, reviews, threads, rules, requiredChecks, failingJobs } = found;
  return {
    number: pull.number,
    state: pull.state === "open" ? "open" : "closed",
    draft: pull.draft,
    merged: pull.state === "merged",
    base_ref: pull.baseRef,
    base_sha: found.baseSha,
    head_ref: pull.headRef,
    head_sha: pull.headSha,
    head_ref_deleted: pull.headRefDeleted,
    mergeability: found.mergeability,
    conflicts: found.conflicts,
    reviews: {
      approvals: reviews.approvals,
      changes_requested: reviews.changesRequested,
      commented: reviews.commented,
      allow_agent_approvals: reviews.allowAgentApprovals,
      required_approvals: reviews.requiredApprovals,
      require_last_push_approval: reviews.requireLastPushApproval,
      require_code_owner_review: reviews.requireCodeOwnerReview,
      satisfied: reviews.satisfied,
      status: reviews.status,
    },
    threads: {
      unresolved: threads.unresolved,
      require_resolved: threads.requireResolved,
      satisfied: threads.satisfied,
    },
    rules: {
      require_up_to_date: rules.requireUpToDate,
      up_to_date: rules.upToDate,
      require_signatures: rules.requireSignatures,
      allowed_methods: [...rules.allowedMethods],
    },
    required_checks: requiredChecks
      ? {
          status: requiredChecks.checks.some((c) => c.state === "failing")
            ? "failing"
            : requiredChecks.checks.some((c) => c.state !== "passed")
              ? "pending"
              : "ready",
          head_sha: requiredChecks.headSha,
          strict: requiredChecks.strict,
          blocking: requiredChecks.checks.some((c) => c.state !== "passed"),
          stale: requiredChecks.headSha !== pull.headSha,
          checks: requiredChecks.checks.map((c) => ({
            context: c.check.context,
            integration_id: c.check.integration_id ?? null,
            state: c.state,
            rulesets: [...c.rulesets],
            deciding: c.deciding.map((d) => ({
              kind: d.kind,
              source: d.source,
              state: d.state,
              details_url: d.detailsUrl,
            })),
          })),
        }
      : { ...unavailable, checks: [] },
    failing_jobs: failingJobs
      ? {
          status: "ready",
          truncated: failingJobs.more,
          jobs: failingJobs.checks.map((c) => ({
            run_id: c.origin.runId,
            job_id: c.origin.jobId,
            name: c.name,
            status: c.status,
            conclusion: c.conclusion,
            details_url: c.detailsUrl,
          })),
        }
      : { ...unavailable, jobs: [] },
  };
}
