import type { RepoGitStorage } from "@fyrden/adapters-cloudflare/git";
import {
  type ApprovalInput,
  type ApprovalSettings,
  DEFAULT_PULL_REQUEST_PARAMETERS,
  evaluateApprovals,
  MERGE_METHODS,
  type MergeMethod,
  pullRequestParameters,
  type Ruleset,
  refPatternMatches,
  requiredChecksOf,
  rootIdentity,
} from "@fyrden/domain";
import { isAncestor, type Oid, oidFromHex, oidToHex, WalkLimitError } from "@fyrden/git-core";
import type { CheckOrigin } from "../run/check-key.js";
import type { RepoAuthority, RequiredChecksView } from "./authority.js";
import type { CheckRunRecord, RepoChecks } from "./checks.js";
import {
  type MergeabilityState,
  type MergeableReason,
  type RepoMergeability,
  reasonOf,
} from "./mergeability.js";
import type { PullDiscussion } from "./pull-discussion.js";
import type { PullRecord, RepoPulls } from "./pulls.js";
import type { RepoReviewComments } from "./review-comments.js";
import type { RepoReviews } from "./reviews.js";
import type { RepoRulesets } from "./rulesets.js";

/** Commits a status read walks at most to tell whether the head contains the base tip. Proposed. */
export const STATUS_WALK_COMMITS = 1_000;

/** Failing CI jobs a status lists at most. */
export const MAX_STATUS_FAILING_JOBS = 50;

/** Reads of a pull request's status, its awaits taken again when it moved meanwhile. */
const STATUS_ATTEMPTS = 3;

export interface PullStatusSections {
  /** The caller reads commit statuses: the required checks are answered. */
  readonly checks: boolean;
  /** The caller reads CI runs: the failing jobs are answered. */
  readonly jobs: boolean;
}

export type FailingRunCheck = Omit<CheckRunRecord, "output"> & { readonly origin: CheckOrigin };

/** A pull request's readiness, keyed to `baseSha` and its head (see `pulls.status.get`). */
export interface PullStatusView {
  readonly pull: PullRecord;
  readonly baseSha: string;
  readonly mergeability: {
    readonly status: "clean" | "dirty" | "draft" | "pending" | "unavailable" | "closed";
    readonly reason: MergeableReason | null;
    readonly stale: boolean;
  };
  readonly conflicts: {
    readonly status: "none" | "conflicts" | "pending" | "unavailable" | "closed";
    readonly count: number | null;
    readonly snapshot: string | null;
  };
  readonly reviews: {
    readonly approvals: number;
    readonly changesRequested: number;
    readonly commented: number;
    readonly allowAgentApprovals: boolean;
    readonly requiredApprovals: number;
    readonly requireLastPushApproval: boolean;
    readonly requireCodeOwnerReview: boolean;
    readonly satisfied: boolean | null;
    readonly status: "ready" | "pending" | "unavailable";
  };
  readonly threads: {
    readonly unresolved: number;
    readonly requireResolved: boolean;
    readonly satisfied: boolean;
  };
  readonly rules: {
    readonly requireUpToDate: boolean;
    readonly upToDate: boolean | null;
    readonly requireSignatures: boolean;
    readonly allowedMethods: readonly MergeMethod[];
  };
  readonly requiredChecks?: RequiredChecksView;
  readonly failingJobs?: { readonly checks: readonly FailingRunCheck[]; readonly more: boolean };
}

export interface PullStatusDeps {
  readonly git: RepoGitStorage;
  readonly pulls: RepoPulls;
  readonly mergeability: RepoMergeability;
  readonly discussion: PullDiscussion;
  readonly authority: RepoAuthority;
  readonly rulesets: () => RepoRulesets;
  readonly reviews: RepoReviews;
  readonly reviewComments: RepoReviewComments;
  readonly checks: RepoChecks;
}

/** What the active branch rulesets covering a base branch ask of a merge into it, whoever merges. */
interface MergeAsks {
  readonly pullRules: readonly ApprovalSettings[];
  readonly requireCodeOwnerReview: boolean;
  readonly requireResolved: boolean;
  readonly requireUpToDate: boolean;
  readonly requireSignatures: boolean;
  readonly allowedMethods: readonly MergeMethod[];
}

export class PullStatusReader {
  constructor(private readonly deps: PullStatusDeps) {}

  /**
   * The status of pull request `number`; undefined when there is none.
   * Never works anything out nor asks for it: the awaits (reviewers'
   * activity, the last pusher's owners, a bounded walk) come first, and
   * the rest is read with none between, again when the pull request, its
   * base tip or its reviews moved meanwhile.
   */
  async read(number: number, sections: PullStatusSections): Promise<PullStatusView | undefined> {
    for (let tries = 0; tries < STATUS_ATTEMPTS; tries++) {
      const pull = this.deps.pulls.get(number);
      if (!pull) return undefined;
      const awaited = await this.#awaited(pull, this.#asks(pull.baseRef));
      const now = this.deps.pulls.get(number);
      if (!now) return undefined;
      if (this.#stamp(now) === awaited.stamp)
        return this.#view(now, this.#asks(now.baseRef), awaited, sections);
    }
    const pull = this.deps.pulls.get(number);
    if (!pull) return undefined;
    // Still moving: what the awaits read is for another state, so left out.
    return this.#view(
      pull,
      this.#asks(pull.baseRef),
      { approvals: undefined, upToDate: null },
      sections,
    );
  }

  #stamp(pull: PullRecord): string {
    const base = this.deps.pulls.branchTip(pull.baseRef);
    return JSON.stringify([
      pull.version,
      pull.headSha,
      base && oidToHex(base),
      this.deps.reviews.stamp(pull.number),
      this.deps.rulesets().current().version,
    ]);
  }

  async #awaited(
    pull: PullRecord,
    asks: MergeAsks,
  ): Promise<{
    stamp: string;
    approvals: ApprovalInput | undefined;
    upToDate: boolean | null;
  }> {
    const stamp = this.#stamp(pull);
    const { authority, discussion } = this.deps;
    const now = await discussion.reviewersNow(pull.number);
    const lastPush =
      pull.lastPusher === null || pull.lastPushAt === null
        ? null
        : {
            pusherRoot: rootIdentity({
              principalId: pull.lastPusher,
              grantId: pull.lastPusherGrant,
              ceilingIds: await authority.ceilingsOf(pull.lastPusher, pull.lastPusherGrant),
            }),
            at: pull.lastPushAt,
          };
    const approvals: ApprovalInput | undefined = now && {
      reviews: now.facts,
      headSha: pull.headSha,
      authorRoot: pull.authorRoot,
      lastPush,
      eligibleRoots: now.eligibleRoots,
      eligiblePrincipals: now.eligiblePrincipals,
    };
    const base = this.deps.pulls.branchTip(pull.baseRef);
    const upToDate =
      pull.state === "open" && asks.requireUpToDate && base
        ? await this.#contains(oidFromHex(pull.headSha), base)
        : null;
    return { stamp, approvals, upToDate };
  }

  /** Whether `head` contains `base`, within `STATUS_WALK_COMMITS`; null past it. */
  async #contains(head: Oid, base: Oid): Promise<boolean | null> {
    try {
      return await isAncestor(this.deps.git.commitGraph, "verified", base, head, {
        maxCommits: STATUS_WALK_COMMITS,
      });
    } catch (error) {
      if (error instanceof WalkLimitError) return null;
      throw error;
    }
  }

  #asks(baseRef: string): MergeAsks {
    const { rulesets } = this.deps.rulesets().current();
    const head = this.deps.git.refStore.head();
    return mergeAsks(
      rulesets.map((r) => r.ruleset),
      `refs/heads/${baseRef}`,
      head?.startsWith("refs/heads/") ? head.slice("refs/heads/".length) : null,
    );
  }

  #view(
    pull: PullRecord,
    asks: MergeAsks,
    awaited: { approvals: ApprovalInput | undefined; upToDate: boolean | null },
    sections: PullStatusSections,
  ): PullStatusView {
    const open = pull.state === "open";
    const base = open ? this.deps.pulls.branchTip(pull.baseRef) : null;
    const unresolved = this.deps.reviewComments.unresolved(pull.number);
    return {
      pull,
      baseSha: base ? oidToHex(base) : pull.baseSha,
      ...this.#merging(pull, base),
      reviews: this.#reviews(pull, asks, awaited.approvals),
      threads: {
        unresolved,
        requireResolved: asks.requireResolved,
        satisfied: !asks.requireResolved || unresolved === 0,
      },
      rules: {
        requireUpToDate: asks.requireUpToDate,
        upToDate: awaited.upToDate,
        requireSignatures: asks.requireSignatures,
        allowedMethods: asks.allowedMethods,
      },
      ...(sections.checks && { requiredChecks: this.deps.authority.pullRequiredChecks(pull) }),
      ...(sections.jobs && {
        failingJobs: this.deps.checks.failingRunChecksOn(pull.headSha, MAX_STATUS_FAILING_JOBS),
      }),
    };
  }

  #merging(pull: PullRecord, base: Oid | null): Pick<PullStatusView, "mergeability" | "conflicts"> {
    if (pull.state !== "open")
      return {
        mergeability: { status: "closed", reason: null, stale: false },
        conflicts: { status: "closed", count: null, snapshot: null },
      };
    if (!base)
      return {
        mergeability: { status: "unavailable", reason: null, stale: false },
        conflicts: { status: "unavailable", count: null, snapshot: null },
      };
    const kept = this.deps.mergeability.keptFor(pull, base);
    const status = mergeabilityStatus(kept.state);
    return {
      mergeability: {
        status: pull.draft ? "draft" : status,
        reason: reasonOf(kept.state),
        stale: kept.stale,
      },
      conflicts: conflictsOf(kept.state, oidToHex(base) + pull.headSha),
    };
  }

  #reviews(
    pull: PullRecord,
    asks: MergeAsks,
    approvals: ApprovalInput | undefined,
  ): PullStatusView["reviews"] {
    const strictest = strictestOf(asks.pullRules);
    const settings = {
      allowAgentApprovals: strictest.allowAgentApprovals,
      requiredApprovals: strictest.required,
      requireLastPushApproval: strictest.requireLastPushApproval,
      requireCodeOwnerReview: asks.requireCodeOwnerReview,
    };
    if (!approvals)
      return {
        approvals: 0,
        changesRequested: 0,
        commented: 0,
        ...settings,
        satisfied: null,
        status: "unavailable",
      };
    const counted = evaluateApprovals(approvals, strictest);
    const met = asks.pullRules.every((rule) => evaluateApprovals(approvals, rule).satisfied);
    return {
      approvals: counted.approvals,
      changesRequested: counted.changesRequested.length,
      commented: this.deps.reviews.commenters(pull.number),
      ...settings,
      satisfied: asks.requireCodeOwnerReview ? null : met,
      status: asks.requireCodeOwnerReview ? "pending" : "ready",
    };
  }
}

function mergeabilityStatus(
  state: MergeabilityState | undefined,
): PullStatusView["mergeability"]["status"] {
  switch (state) {
    case undefined:
      return "pending";
    case "clean":
      return "clean";
    case "conflicts":
    case "manual":
      return "dirty";
    case "unknown":
    case "error":
      return "unavailable";
  }
}

function conflictsOf(
  state: MergeabilityState | undefined,
  snapshot: string,
): PullStatusView["conflicts"] {
  switch (state) {
    case undefined:
      return { status: "pending", count: null, snapshot: null };
    case "clean":
      return { status: "none", count: 0, snapshot: null };
    case "conflicts":
    case "manual":
      return { status: "conflicts", count: null, snapshot };
    case "unknown":
    case "error":
      return { status: "unavailable", count: null, snapshot: null };
  }
}

/**
 * The approval settings counting fewest: the most approvals, any setting
 * that discounts a review, agents' approvals only when every rule counts
 * them (none when no rule asks for reviews).
 */
function strictestOf(rules: readonly ApprovalSettings[]): ApprovalSettings {
  if (rules.length === 0) return approvalSettings(DEFAULT_PULL_REQUEST_PARAMETERS);
  return {
    required: Math.max(...rules.map((r) => r.required)),
    dismissStale: rules.some((r) => r.dismissStale),
    requireLastPushApproval: rules.some((r) => r.requireLastPushApproval),
    allowAgentApprovals: rules.every((r) => r.allowAgentApprovals),
  };
}

function approvalSettings(p: ReturnType<typeof pullRequestParameters>): ApprovalSettings {
  return {
    required: p.required_approving_review_count,
    dismissStale: p.dismiss_stale_reviews_on_push,
    requireLastPushApproval: p.require_last_push_approval,
    allowAgentApprovals: p.allow_agent_approvals,
  };
}

/**
 * What the active rulesets on branch `ref` ask of a merge into it, as
 * `requiredChecksOn` reads them: whoever merges (a bypass or an actor type
 * changes whom they stop, decided at the merge).
 */
function mergeAsks(
  rulesets: readonly Ruleset[],
  ref: string,
  defaultBranch: string | null,
): MergeAsks {
  const pullRules: ApprovalSettings[] = [];
  let requireCodeOwnerReview = false;
  let requireResolved = false;
  let requireUpToDate = false;
  let requireSignatures = false;
  let allowedMethods: readonly MergeMethod[] = MERGE_METHODS;
  for (const ruleset of rulesets) {
    if (ruleset.enforcement !== "active" || ruleset.target !== "branch") continue;
    const { include, exclude } = ruleset.conditions.ref_name;
    const matches = (p: string) => refPatternMatches(p, ref, "branch", defaultBranch);
    if (!include.some(matches) || exclude.some(matches)) continue;
    for (const rule of ruleset.rules)
      switch (rule.type) {
        case "pull_request": {
          const p = pullRequestParameters(rule);
          pullRules.push(approvalSettings(p));
          requireCodeOwnerReview ||= p.require_code_owner_review;
          requireResolved ||= p.required_review_thread_resolution;
          allowedMethods = allowedMethods.filter((m) => p.allowed_merge_methods.includes(m));
          break;
        }
        case "require_up_to_date":
          requireUpToDate = true;
          break;
        case "required_status_checks":
          requireUpToDate ||= requiredChecksOf(rule).strict_required_status_checks_policy;
          break;
        case "required_signatures":
          requireSignatures = true;
          break;
        default:
          break;
      }
  }
  return {
    pullRules,
    requireCodeOwnerReview,
    requireResolved,
    requireUpToDate,
    requireSignatures,
    allowedMethods,
  };
}
