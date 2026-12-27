import type { RepoGitStorage } from "@fyrden/adapters-cloudflare/git";
import {
  type ApprovalInput,
  evaluateApprovals,
  type MergeAsks,
  type MergeMethod,
  mergeAsks,
  rootIdentity,
  strictestApprovals,
} from "@fyrden/domain";
import { isAncestor, type Oid, oidFromHex, oidToHex, WalkLimitError } from "@fyrden/git-core";
import type { CheckOrigin } from "../run/check-key.js";
import type { AclPurpose } from "./acl.js";
import {
  type ActivityMemo,
  activityMemo,
  type RepoAuthority,
  type RequiredChecksView,
} from "./authority.js";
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

export const MAX_STATUS_FAILING_JOBS = 50;

const STATUS_ATTEMPTS = 3;

export interface PullStatusSections {
  readonly checks: boolean;
  readonly jobs: boolean;
}

export type FailingRunCheck = Omit<CheckRunRecord, "output"> & { readonly origin: CheckOrigin };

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

export class PullStatusReader {
  constructor(private readonly deps: PullStatusDeps) {}

  /**
   * The status of pull request `number`; undefined when there is none.
   * Never works anything out nor asks for it: the awaits (reviewers'
   * activity, the last pusher's owners, a bounded walk) come first, and
   * the rest is read with none between, again when the pull request, its
   * base tip, its reviews, who of its reviewers writes, the rulesets or the
   * default branch moved meanwhile.
   */
  async read(
    number: number,
    sections: PullStatusSections,
    memo?: ActivityMemo,
    purpose: AclPurpose = "write",
  ): Promise<PullStatusView | undefined> {
    for (let tries = 0; tries < STATUS_ATTEMPTS; tries++) {
      const pull = this.deps.pulls.get(number);
      if (!pull) return undefined;
      // Moved meanwhile: read again from the directory.
      const awaited = await this.#awaited(
        pull,
        this.#asks(pull.baseRef),
        tries === 0 ? memo : undefined,
        purpose,
      );
      const now = this.deps.pulls.get(number);
      if (!now) return undefined;
      if (this.#stamp(now) === awaited.stamp && !awaited.writersMoved())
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

  /**
   * Whether a push to a pull request onto `baseRef` leaves it short of the
   * approvals a rule there asks: one that wants the last push approved, or one
   * that dismisses stale reviews and asks for approvals or the code owners'.
   */
  allowedMethods(baseRef: string): readonly MergeMethod[] {
    return this.#asks(baseRef).allowedMethods;
  }

  approvalsLostOnPush(baseRef: string): boolean {
    const asks = this.#asks(baseRef);
    return asks.pullRules.some(
      (rule) =>
        rule.requireLastPushApproval ||
        (rule.dismissStale && (rule.required > 0 || asks.requireCodeOwnerReview)),
    );
  }

  /**
   * The statuses of pull requests `numbers`, as `read` answers each, their
   * reviewers' activity read from the directory together, once.
   */
  async readAll(
    numbers: readonly number[],
    sections: PullStatusSections,
  ): Promise<(PullStatusView | undefined)[]> {
    const memo = activityMemo();
    const principals = new Set<string>();
    for (const number of numbers)
      for (const r of this.deps.reviews.standing(number).reviews)
        for (const id of [r.reviewerRoot, r.reviewerId, ...r.actChain]) principals.add(id);
    if (principals.size > 0) await this.deps.authority.activeOwnersPulled([...principals], memo);
    const views: (PullStatusView | undefined)[] = [];
    for (const number of numbers) views.push(await this.read(number, sections, memo));
    return views;
  }

  #stamp(pull: PullRecord, base = this.deps.pulls.branchTip(pull.baseRef)): string {
    return JSON.stringify([
      pull.version,
      pull.headSha,
      base && oidToHex(base),
      this.deps.reviews.stamp(pull.number),
      this.deps.rulesets().current().version,
      this.deps.git.refStore.head(),
    ]);
  }

  async #awaited(
    pull: PullRecord,
    asks: MergeAsks,
    memo: ActivityMemo | undefined,
    purpose: AclPurpose,
  ): Promise<{
    stamp: string;
    writersMoved: () => boolean;
    approvals: ApprovalInput | undefined;
    upToDate: boolean | null;
  }> {
    const base = this.deps.pulls.branchTip(pull.baseRef);
    const stamp = this.#stamp(pull, base);
    const { authority, discussion } = this.deps;
    const now = await discussion.reviewersNow(pull.number, memo, purpose);
    const lastPush =
      pull.lastPusher === null ||
      pull.lastPushAt === null ||
      now === undefined ||
      now.facts.length === 0 ||
      !asks.pullRules.some((r) => r.requireLastPushApproval)
        ? null
        : {
            pusherRoot: rootIdentity({
              principalId: pull.lastPusher,
              grantId: pull.lastPusherGrant,
              ceilingIds: await authority.ceilingsOf(pull.lastPusher, pull.lastPusherGrant, memo),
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
    const upToDate =
      pull.state === "open" && asks.requireUpToDate && base
        ? await this.#contains(oidFromHex(pull.headSha), base)
        : null;
    const eligible = (roots: Iterable<string>, principals: Iterable<string>) =>
      JSON.stringify([[...roots], [...principals]]);
    const writersMoved = () =>
      now !== undefined &&
      (now.promoted().length > 0 ||
        eligible(now.writers(now.roots), now.writers(now.principals)) !==
          eligible(now.eligibleRoots, now.eligiblePrincipals));
    return { stamp, writersMoved, approvals, upToDate };
  }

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
    const strictest = strictestApprovals(asks.pullRules);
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
    const outcomes = (asks.pullRules.length > 0 ? asks.pullRules : [strictest]).map((rule) =>
      evaluateApprovals(approvals, rule),
    );
    const met = asks.pullRules.length === 0 || outcomes.every((o) => o.satisfied);
    return {
      approvals: Math.min(...outcomes.map((o) => o.approvals)),
      changesRequested: new Set(outcomes.flatMap((o) => o.changesRequested)).size,
      commented: this.deps.reviews.commenters(pull.number),
      ...settings,
      // Short of the approvals whatever the code owners say; met, it waits on them.
      satisfied: asks.requireCodeOwnerReview && met ? null : met,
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
      return { status: "conflicts", count: null, snapshot };
    case "manual":
    case "unknown":
    case "error":
      return { status: "unavailable", count: null, snapshot: null };
  }
}
