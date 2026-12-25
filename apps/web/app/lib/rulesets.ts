import type { createRuleset, getRuleset, Input, Output } from "@fyrden/api-contract";
import {
  checkText,
  MAX_CHECK_NAME_LENGTH,
  MAX_REQUIRED_CHECKS,
  MERGE_METHODS,
  type MergeMethod,
  PRINCIPAL_TYPES,
  type PrincipalType,
  REPO_ROLES,
  type RepoRole,
  RULE_TYPES,
  type RuleType,
} from "@fyrden/domain";
import type { StatusTone } from "../components/status-badge.js";

export type Ruleset = Output<typeof getRuleset>;
export type RulesetBody = Omit<Input<typeof createRuleset>, "owner" | "repo">;
type Rule = RulesetBody["rules"][number];
type PullRequestRule = Extract<Rule, { type: "pull_request" }>;
type PullRequestParameters = NonNullable<PullRequestRule["parameters"]>;
type StatusChecksRule = Extract<Rule, { type: "required_status_checks" }>;
type StatusChecksParameters = StatusChecksRule["parameters"];

export type RulesetDraft = Omit<RulesetBody, "actor_types"> & {
  readonly actor_types?: readonly PrincipalType[] | null | undefined;
};

export const TARGETS = ["branch", "tag"] as const;
export const ENFORCEMENTS = ["active", "evaluate", "disabled"] as const;

export const ENFORCEMENT_TONE: Readonly<Record<RulesetBody["enforcement"], StatusTone>> = {
  active: "active",
  evaluate: "running",
  disabled: "inactive",
};

export const ENFORCEMENT_TEXT: Readonly<Record<RulesetBody["enforcement"], string>> = {
  active: "Active: refuses what breaks a rule",
  evaluate: "Evaluate: only records what it would refuse",
  disabled: "Disabled: does nothing",
};

/** Rules a tag can point past: signatures and checks are of commits. */
export const BRANCH_ONLY_RULES: readonly RuleType[] = [
  "required_signatures",
  "required_status_checks",
];

export const RULE_TEXT: Readonly<Record<RuleType, { label: string; hint: string }>> = {
  creation: { label: "Restrict creation", hint: "A matching ref cannot be created." },
  update: { label: "Restrict updates", hint: "A matching ref cannot be moved." },
  deletion: { label: "Restrict deletion", hint: "A matching ref cannot be deleted." },
  non_fast_forward: { label: "Block force pushes", hint: "Updates must fast-forward." },
  required_signatures: {
    label: "Require signed commits",
    hint: "Every new commit must be verified. Branch rulesets only.",
  },
  pull_request: {
    label: "Require a pull request",
    hint: "No direct pushes: changes come through pull requests, merged as set below.",
  },
  require_up_to_date: {
    label: "Require branches to be up to date",
    hint: "A pull request merged into the branch must already contain the branch's latest commit.",
  },
  required_status_checks: {
    label: "Require status checks to pass",
    hint: "The named checks must pass on a commit before a matching branch points at it. Branch rulesets only.",
  },
};

export const PRINCIPAL_TEXT: Readonly<Record<PrincipalType, string>> = {
  user: "People",
  agent: "Agents",
  org: "Organizations",
  installation: "Installations",
};

export const BYPASS_TEXT: Readonly<Record<RepoRole, string>> = {
  read: "Everyone with read access or more",
  triage: "Triage, write, maintain and admin roles",
  write: "Write, maintain and admin roles",
  maintain: "Maintain and admin roles",
  admin: "Admins only",
};

export const PULL_REQUEST_DEFAULTS: PullRequestParameters = {
  required_approving_review_count: 0,
  dismiss_stale_reviews_on_push: false,
  require_last_push_approval: false,
  required_review_thread_resolution: false,
  require_code_owner_review: false,
  allowed_merge_methods: [...MERGE_METHODS],
  allow_agent_approvals: false,
};

export const PULL_REQUEST_FLAGS = [
  ["dismiss_stale_reviews_on_push", "Dismiss stale reviews when new commits are pushed"],
  ["require_last_push_approval", "Require approval of the most recent push by someone else"],
  ["required_review_thread_resolution", "Require every review thread to be resolved"],
  ["require_code_owner_review", "Require a review from code owners"],
] as const satisfies readonly (readonly [keyof PullRequestParameters, string])[];

export const SPARE_CHECK_ROWS = 3;

const MAX_PATTERNS = 100;
const MAX_PATTERN_LENGTH = 255;
const MAX_PUBLISHER_LENGTH = 64;
/**
 * A ruleset form with every field at the contract's limits, each code point taken as
 * four UTF-8 bytes and each byte percent-encoded (three), patterns twice (as typed and as
 * shown): a stored ruleset always saves.
 */
export const RULESET_FORM_MAX_BYTES =
  64 * 1024 +
  12 *
    (2 * MAX_PATTERNS * MAX_PATTERN_LENGTH +
      (MAX_REQUIRED_CHECKS + SPARE_CHECK_ROWS) * (MAX_CHECK_NAME_LENGTH + MAX_PUBLISHER_LENGTH));

export const NEW_RULESET: RulesetDraft = {
  name: "",
  target: "branch",
  enforcement: "active",
  conditions: { ref_name: { include: ["~DEFAULT_BRANCH"], exclude: [] } },
  rules: [{ type: "deletion" }, { type: "non_fast_forward" }],
  bypass_actors: [],
};

export function ruleOf<T extends RuleType>(
  draft: Pick<RulesetDraft, "rules">,
  type: T,
): Extract<Rule, { type: T }> | undefined {
  return draft.rules.find((r): r is Extract<Rule, { type: T }> => r.type === type);
}

export function pullRequestParameters(draft: Pick<RulesetDraft, "rules">): PullRequestParameters {
  return { ...PULL_REQUEST_DEFAULTS, ...ruleOf(draft, "pull_request")?.parameters };
}

/** The weakest role that bypasses: each listed role's stronger ones bypass too. */
export function bypassRole(draft: Pick<RulesetDraft, "bypass_actors">): RepoRole | null {
  return REPO_ROLES.find((role) => draft.bypass_actors.some((a) => a.actor_id === role)) ?? null;
}

const lineBreaksAsLf = (text: string) => text.replace(/\r\n?/g, "\n");

const lines = (text: string) => text.split("\n").filter((l) => l.trim() !== "");

/**
 * The stored value a field was drawn from (`<name>_shown`, JSON), sent in place of what
 * the field posts when that is the drawn value as a browser posts it: a stored name keeps
 * its spaces, a stored pattern its line breaks, a stored bypass list all its roles.
 */
function shownOf<T>(form: FormData, name: string, is: (value: unknown) => value is T): T | null {
  const value = form.get(`${name}_shown`);
  if (typeof value !== "string") return null;
  try {
    const parsed: unknown = JSON.parse(value);
    return is(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

const isString = (value: unknown): value is string => typeof value === "string";
const isStrings = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every(isString);
const isBypassActors = (value: unknown): value is RulesetBody["bypass_actors"] =>
  Array.isArray(value) &&
  value.every(
    (a: Partial<RulesetBody["bypass_actors"][number]> | null) =>
      a?.actor_type === "RepositoryRole" &&
      isOneOf(REPO_ROLES, a.actor_id) &&
      a.bypass_mode === "always",
  );

function patterns(form: FormData, name: "include" | "exclude"): string[] {
  const typed = lineBreaksAsLf(String(form.get(name) ?? ""));
  const shown = shownOf(form, name, isStrings);
  return shown && lineBreaksAsLf(shown.join("\n")) === typed ? shown : lines(typed);
}

function rulesetName(form: FormData): string {
  const typed = String(form.get("name") ?? "");
  const shown = shownOf(form, "name", isString);
  return shown !== null && shown.replace(/[\r\n]/g, "") === typed ? shown : typed.trim();
}

function bypassActors(form: FormData): RulesetBody["bypass_actors"] {
  const chosen = form.get("bypass");
  const shown = shownOf(form, "bypass", isBypassActors);
  if (shown && (bypassRole({ bypass_actors: shown }) ?? "") === chosen) return shown;
  return isOneOf(REPO_ROLES, chosen)
    ? [{ actor_type: "RepositoryRole", actor_id: chosen, bypass_mode: "always" }]
    : [];
}

const isOneOf = <T extends string>(values: readonly T[], value: unknown): value is T =>
  typeof value === "string" && (values as readonly string[]).includes(value);

/** The whole ruleset the form describes: `repos.rulesets.update` replaces, never merges. */
export function rulesetFromForm(form: FormData): {
  body: RulesetBody;
  draft: RulesetDraft;
  errors: string[];
} {
  const errors: string[] = [];
  const name = rulesetName(form);
  if (!name) errors.push("Give the ruleset a name.");
  else if (name.length > 100) errors.push("A name is at most 100 characters.");
  const targetValue = form.get("target");
  const target = isOneOf(TARGETS, targetValue) ? targetValue : "branch";
  const enforcementValue = form.get("enforcement");
  const enforcement = isOneOf(ENFORCEMENTS, enforcementValue) ? enforcementValue : "active";
  const include = patterns(form, "include");
  const exclude = patterns(form, "exclude");
  if (include.length === 0) errors.push("Name at least one branch or tag pattern to include.");
  if (include.length > 50 || exclude.length > 50)
    errors.push("At most 50 patterns to include and 50 to exclude.");
  if ([...include, ...exclude].some((p) => p.length > 255))
    errors.push("A pattern is at most 255 characters.");

  const chosen = new Set(form.getAll("rule").map(String));
  const rules: Rule[] = [];
  for (const type of RULE_TYPES) {
    if (!chosen.has(type)) continue;
    if (type === "pull_request") {
      const count = Number(form.get("pr_required_approving_review_count") ?? 0);
      if (!Number.isInteger(count) || count < 0 || count > 10)
        errors.push("Required approvals are a whole number from 0 to 10.");
      const methods = form.getAll("pr_allowed_merge_methods").map(String);
      const allowed = MERGE_METHODS.filter((m: MergeMethod) => methods.includes(m));
      if (allowed.length === 0) errors.push("Allow at least one merge method.");
      rules.push({
        type,
        parameters: {
          required_approving_review_count: Number.isInteger(count) ? count : 0,
          dismiss_stale_reviews_on_push: form.get("pr_dismiss_stale_reviews_on_push") === "on",
          require_last_push_approval: form.get("pr_require_last_push_approval") === "on",
          required_review_thread_resolution:
            form.get("pr_required_review_thread_resolution") === "on",
          require_code_owner_review: form.get("pr_require_code_owner_review") === "on",
          allowed_merge_methods: allowed,
          allow_agent_approvals: form.get("pr_allow_agent_approvals") === "on",
        },
      });
    } else if (type === "required_status_checks") {
      const contexts = form.getAll("check_context").map(String);
      const sources = form.getAll("check_integration_id").map((c) => String(c).trim());
      const checks: StatusChecksParameters["required_status_checks"] = [];
      contexts.forEach((context, i) => {
        const source = sources[i] ?? "";
        if (context === "") {
          if (source) errors.push(`A check's publisher (${source}) needs the check's name.`);
          return;
        }
        if (!checkText(context, MAX_CHECK_NAME_LENGTH).ok)
          errors.push(
            `A check name is 1-${MAX_CHECK_NAME_LENGTH} characters, with no control characters.`,
          );
        checks.push(source ? { context, integration_id: source } : { context });
      });
      if (checks.length === 0) errors.push("Name at least one required status check.");
      if (checks.length > MAX_REQUIRED_CHECKS)
        errors.push(`At most ${MAX_REQUIRED_CHECKS} required status checks.`);
      rules.push({
        type,
        parameters: {
          required_status_checks: checks,
          strict_required_status_checks_policy: form.get("checks_strict") === "on",
          do_not_enforce_on_create: form.get("checks_do_not_enforce_on_create") === "on",
        },
      });
    } else rules.push({ type });
  }
  if (rules.length === 0) errors.push("Choose at least one rule.");
  if (target === "tag" && rules.some((r) => BRANCH_ONLY_RULES.includes(r.type)))
    errors.push("Signed commits and status checks apply to branch rulesets only.");

  const someTypes = form.get("applies_to") === "some";
  const actorTypes = PRINCIPAL_TYPES.filter((t) => form.getAll("actor_types").includes(t));
  if (someTypes && actorTypes.length === 0)
    errors.push("Choose who the ruleset applies to, or apply it to everyone.");

  const body: RulesetBody = {
    name,
    target,
    enforcement,
    conditions: { ref_name: { include, exclude } },
    rules,
    bypass_actors: bypassActors(form),
    ...(someTypes && actorTypes.length > 0 && { actor_types: actorTypes }),
  };
  return {
    body,
    draft: { ...body, actor_types: someTypes ? actorTypes : null },
    errors,
  };
}

export const rulesetsPath = (owner: string, repo: string) =>
  `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/rulesets`;

export const rulesPagePath = (owner: string, repo: string, id?: number | "new") =>
  `/${owner}/${repo}/settings/rules${id === undefined ? "" : `/${id}`}`;

export function appliesToText(actorTypes: readonly PrincipalType[] | null | undefined): string {
  if (!actorTypes || actorTypes.length === 0) return "everyone";
  return actorTypes.map((t) => PRINCIPAL_TEXT[t].toLowerCase()).join(", ");
}
