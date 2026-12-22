import { atLeast, type RepoRole } from "../authz/roles.js";
import { checkNameKey } from "../checks/checks.js";
import type { PrincipalType } from "../principals/principal.js";
import {
  type ApprovalInput,
  type ApprovalSettings,
  evaluateApprovals,
} from "../pulls/approvals.js";
import { type CodeOwnersInput, codeOwnerRefusal } from "../pulls/code-owner-approvals.js";
import {
  DEFAULT_PULL_REQUEST_PARAMETERS,
  MERGE_METHODS,
  type MergeMethod,
  PRECHECK_RULES,
  type PullRequestParameters,
  pullRequestParameters,
  type Rule,
  type Ruleset,
  refPatternMatches,
  requiredChecksOf,
} from "./ruleset.js";
import {
  type RequiredStatusCheck,
  requiredCheckOutcomes,
  requiredChecksRefusal,
  type StatusCheckFacts,
} from "./status-checks.js";

export interface RuleActor {
  readonly principalType: PrincipalType;
  readonly role: RepoRole | null;
}

export interface RefChange {
  readonly ref: string;
  readonly kind: "create" | "update" | "delete";
  /** Known at the commit point: whether an update keeps the old commit in its history. */
  readonly fastForward?: boolean;
  /** Known at the commit point: a new commit whose signature is not verified, if any. */
  readonly unverifiedCommit?: { readonly sha: string; readonly reason: string };
  /**
   * The pull request this update merges, built by the server from its own
   * records (never from request input). Without it, a `pull_request` rule
   * refuses the update.
   */
  readonly pullRequest?: MergeContext;
  /**
   * The check summaries of the commit whose checks count: the new tip, or a
   * merge's pull request head. Known at the commit point, and at a merge's
   * precheck; left out at the commit point, required checks are missing.
   */
  readonly statusChecks?: StatusCheckFacts;
}

export interface MergeContext {
  readonly number: number;
  readonly method: MergeMethod;
  /** Its reviews, author and last push; each rule applies its own settings. */
  readonly approvals: ApprovalInput;
  /** Review threads still unresolved. */
  readonly unresolvedThreads: number;
  /** Whether the head contains the base branch's current tip. */
  readonly upToDate: boolean;
  /**
   * Its code owners, when a rule that applies asks for their review (left
   * out, such a rule refuses: they could not be worked out).
   */
  readonly codeOwners?: CodeOwnersInput;
}

export interface RuleViolation {
  readonly rulesetId: number;
  readonly ruleset: string;
  readonly rule: Rule["type"];
  readonly message: string;
  /** False for an `evaluate` ruleset: reported, not enforced. */
  readonly blocking: boolean;
}

/** The rules of active or evaluated rulesets that apply to `ref` for `actor`. */
export function applicableRules(
  rulesets: readonly Ruleset[],
  ref: string,
  actor: RuleActor,
  defaultBranch: string | null,
): { readonly ruleset: Ruleset; readonly rule: Rule }[] {
  const out: { ruleset: Ruleset; rule: Rule }[] = [];
  for (const ruleset of rulesets) {
    if (ruleset.enforcement === "disabled") continue;
    if (ruleset.actor_types && !ruleset.actor_types.includes(actor.principalType)) continue;
    const { include, exclude } = ruleset.conditions.ref_name;
    const matches = (p: string) => refPatternMatches(p, ref, ruleset.target, defaultBranch);
    if (!include.some(matches) || exclude.some(matches)) continue;
    if (bypasses(ruleset, actor)) continue;
    for (const rule of ruleset.rules) {
      // Signatures are of commits: a tag ruleset carries no such rule.
      if (rule.type === "required_signatures" && ruleset.target !== "branch") continue;
      out.push({ ruleset, rule });
    }
  }
  return out;
}

/**
 * Whether active rulesets protect branch `name` (the short name): one that
 * targets branches, has a rule and covers the branch. Who asks plays no
 * part (a bypass or an actor type changes whom it stops, not whether the
 * branch is protected); one only evaluated, or disabled, protects nothing.
 */
export function protectsBranch(
  rulesets: readonly Ruleset[],
  name: string,
  defaultBranch: string | null,
): boolean {
  return activeOnBranch(rulesets, `refs/heads/${name}`, defaultBranch).some(
    (ruleset) => ruleset.rules.length > 0,
  );
}

/** The active branch rulesets whose conditions cover branch `ref`, whoever acts. */
function activeOnBranch(
  rulesets: readonly Ruleset[],
  ref: string,
  defaultBranch: string | null,
): Ruleset[] {
  return rulesets.filter((ruleset) => {
    if (ruleset.enforcement !== "active" || ruleset.target !== "branch") return false;
    const { include, exclude } = ruleset.conditions.ref_name;
    const matches = (p: string) => refPatternMatches(p, ref, "branch", defaultBranch);
    return include.some(matches) && !exclude.some(matches);
  });
}

/**
 * The checks the active branch rulesets covering `ref` require, each once
 * (by name, compared as checks are, and source) with the rulesets asking,
 * and whether any of them is strict. Who merges plays no part (a bypass or
 * an actor type changes whom they stop, decided at the merge).
 */
export function requiredChecksOn(
  rulesets: readonly Ruleset[],
  ref: string,
  defaultBranch: string | null,
): {
  readonly strict: boolean;
  readonly checks: readonly { check: RequiredStatusCheck; rulesets: string[] }[];
} {
  const checks = new Map<string, { check: RequiredStatusCheck; rulesets: string[] }>();
  let strict = false;
  for (const ruleset of activeOnBranch(rulesets, ref, defaultBranch)) {
    for (const rule of ruleset.rules) {
      if (rule.type !== "required_status_checks") continue;
      const parameters = requiredChecksOf(rule);
      strict ||= parameters.strict_required_status_checks_policy;
      for (const check of parameters.required_status_checks) {
        const key = JSON.stringify([checkNameKey(check.context), check.integration_id ?? null]);
        const seen = checks.get(key);
        if (!seen) checks.set(key, { check, rulesets: [ruleset.name] });
        else if (!seen.rulesets.includes(ruleset.name)) seen.rulesets.push(ruleset.name);
      }
    }
  }
  return { strict, checks: [...checks.values()] };
}

export interface MergeAsks {
  /** Each `pull_request` rule's review settings, kept apart: a merge must meet every one. */
  readonly pullRules: readonly ApprovalSettings[];
  readonly requireCodeOwnerReview: boolean;
  readonly requireResolved: boolean;
  readonly requireUpToDate: boolean;
  readonly requireSignatures: boolean;
  readonly allowedMethods: readonly MergeMethod[];
}

/**
 * What the active rulesets on branch `ref` ask of a merge into it, as
 * `requiredChecksOn` reads them: whoever merges (a bypass or an actor type
 * changes whom they stop, decided at the merge).
 */
export function mergeAsks(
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
  for (const ruleset of activeOnBranch(rulesets, ref, defaultBranch))
    for (const rule of ruleset.rules)
      switch (rule.type) {
        case "pull_request": {
          const p = pullRequestParameters(rule);
          pullRules.push(approvalSettingsOf(p));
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
  return {
    pullRules,
    requireCodeOwnerReview,
    requireResolved,
    requireUpToDate,
    requireSignatures,
    allowedMethods,
  };
}

/** The strictest of `rules` in each setting; the defaults with none. */
export function strictestApprovals(rules: readonly ApprovalSettings[]): ApprovalSettings {
  if (rules.length === 0) return approvalSettingsOf(DEFAULT_PULL_REQUEST_PARAMETERS);
  return {
    required: Math.max(...rules.map((r) => r.required)),
    dismissStale: rules.some((r) => r.dismissStale),
    requireLastPushApproval: rules.some((r) => r.requireLastPushApproval),
    allowAgentApprovals: rules.every((r) => r.allowAgentApprovals),
  };
}

function approvalSettingsOf(p: PullRequestParameters): ApprovalSettings {
  return {
    required: p.required_approving_review_count,
    dismissStale: p.dismiss_stale_reviews_on_push,
    requireLastPushApproval: p.require_last_push_approval,
    allowAgentApprovals: p.allow_agent_approvals,
  };
}

function bypasses(ruleset: Ruleset, actor: RuleActor): boolean {
  return ruleset.bypass_actors.some(
    (b) => b.actor_type === "RepositoryRole" && atLeast(actor.role, b.actor_id),
  );
}

/**
 * The rules `change` breaks. `stage` "precheck" checks only the rules that
 * need no objects (before an upload); "commit" checks every rule, with the
 * fast-forward and signature facts the commit point knows.
 */
export function ruleViolations(
  rulesets: readonly Ruleset[],
  change: RefChange,
  actor: RuleActor,
  defaultBranch: string | null,
  stage: "precheck" | "commit",
): RuleViolation[] {
  const out: RuleViolation[] = [];
  for (const { ruleset, rule } of applicableRules(rulesets, change.ref, actor, defaultBranch)) {
    // Required checks need the commit's facts: before an upload they are known only for a merge.
    const judgedEarly =
      PRECHECK_RULES.has(rule.type) ||
      (rule.type === "required_status_checks" && change.statusChecks !== undefined);
    if (stage === "precheck" && !judgedEarly) continue;
    const broken = breaks(rule, change, ruleset, stage);
    if (broken)
      out.push({
        rulesetId: ruleset.id,
        ruleset: ruleset.name,
        rule: rule.type,
        message: `${broken} (ruleset "${ruleset.name}")`,
        blocking: ruleset.enforcement === "active",
      });
  }
  return out;
}

function breaks(
  rule: Rule,
  change: RefChange,
  ruleset: Ruleset,
  stage: "precheck" | "commit",
): string | undefined {
  switch (rule.type) {
    case "creation":
      return change.kind === "create" ? "cannot create this ref" : undefined;
    case "update":
      return change.kind === "update" ? "cannot update this ref" : undefined;
    case "deletion":
      return change.kind === "delete" ? "cannot delete this ref" : undefined;
    case "pull_request":
      return pullRequestRefusal(rule, change.pullRequest);
    case "require_up_to_date":
      return upToDateRefusal(change);
    case "required_status_checks":
      return requiredChecksRefusalOf(rule, change, ruleset, stage);
    case "non_fast_forward":
      return change.kind === "update" && change.fastForward === false
        ? "cannot force-push to this ref"
        : undefined;
    case "required_signatures":
      return change.unverifiedCommit
        ? `commits must have verified signatures (${change.unverifiedCommit.sha.slice(0, 12)} is ${change.unverifiedCommit.reason})`
        : undefined;
  }
}

function upToDateRefusal(change: RefChange): string | undefined {
  return change.pullRequest && !change.pullRequest.upToDate
    ? `pull request #${change.pullRequest.number} must include the latest commit of the branch it merges into`
    : undefined;
}

/**
 * The required checks of the commit that counts, and, strict (the
 * default), being up to date as `require_up_to_date` asks: said by that
 * rule when the ruleset has it too and it is judged at this stage, so once.
 */
function requiredChecksRefusalOf(
  rule: Rule,
  change: RefChange,
  ruleset: Ruleset,
  stage: "precheck" | "commit",
) {
  if (change.kind === "delete") return undefined;
  const parameters = requiredChecksOf(rule);
  const reasons: string[] = [];
  if (!(change.kind === "create" && parameters.do_not_enforce_on_create)) {
    const outcomes = requiredCheckOutcomes(parameters.required_status_checks, change.statusChecks);
    const checks = requiredChecksRefusal(outcomes);
    if (checks) reasons.push(checks);
  }
  const saidElsewhere =
    (stage === "commit" || PRECHECK_RULES.has("require_up_to_date")) &&
    ruleset.rules.some((r) => r.type === "require_up_to_date");
  if (parameters.strict_required_status_checks_policy && !saidElsewhere) {
    const stale = upToDateRefusal(change);
    if (stale) reasons.push(stale);
  }
  return reasons.length === 0 ? undefined : reasons.join("; ");
}

function pullRequestRefusal(rule: Rule, merge: MergeContext | undefined): string | undefined {
  if (!merge) return "changes must be made through a pull request";
  const parameters = pullRequestParameters(rule);
  if (!parameters.allowed_merge_methods.includes(merge.method))
    return `pull request #${merge.number} cannot be merged by ${merge.method} (allowed: ${parameters.allowed_merge_methods.join(", ")})`;
  const settings = approvalSettingsOf(parameters);
  const outcome = evaluateApprovals(merge.approvals, settings);
  const reasons = [...outcome.reasons];
  if (parameters.require_code_owner_review) {
    const owners = codeOwnerRefusal(merge.approvals, merge.codeOwners, settings);
    if (owners) reasons.push(owners);
  }
  if (parameters.required_review_thread_resolution && merge.unresolvedThreads > 0)
    reasons.push(
      `${merge.unresolvedThreads} review thread${merge.unresolvedThreads === 1 ? " is" : "s are"} unresolved`,
    );
  return reasons.length === 0 ? undefined : `pull request #${merge.number}: ${reasons.join("; ")}`;
}
