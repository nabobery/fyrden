import { MAX_CI_VALUE_BYTES } from "@fyrden/domain";

export type CiScope =
  | { readonly kind: "repository"; readonly owner: string; readonly repo: string }
  | { readonly kind: "organization"; readonly org: string }
  | {
      readonly kind: "environment";
      readonly owner: string;
      readonly repo: string;
      readonly environment: string;
    };

export type CiKind = "secret" | "variable";

/**
 * The scope a route's params name: `:org` for an organization's pages,
 * `:owner/:repo/…/:environment` for an environment's, else `:owner/:repo`.
 */
export function scopeOf(params: Readonly<Record<string, string | undefined>>): CiScope {
  if (params.org !== undefined) return { kind: "organization", org: params.org };
  if (params.environment !== undefined)
    return {
      kind: "environment",
      owner: params.owner ?? "",
      repo: params.repo ?? "",
      environment: params.environment,
    };
  return { kind: "repository", owner: params.owner ?? "", repo: params.repo ?? "" };
}

/** The scope's settings pages (`…/settings` for a repository, `/settings/orgs/:org` for an organization). */
export function settingsPath(scope: CiScope): string {
  if (scope.kind === "organization") return `/settings/orgs/${scope.org}`;
  const repo = `/${scope.owner}/${scope.repo}/settings`;
  return scope.kind === "repository"
    ? repo
    : environmentPath(scope.owner, scope.repo, scope.environment);
}

export const environmentsPath = (owner: string, repo: string): string =>
  `/${owner}/${repo}/settings/environments`;

/**
 * An environment's page. React Router reads a path ending `/_.data` or
 * `.data` as a data request (verified in react-router 8.5.3's `server.ts` and
 * `getNormalizedPath`:
 * https://github.com/remix-run/react-router/blob/react-router%408.5.3/packages/react-router/lib/server-runtime/server.ts,
 * https://github.com/remix-run/react-router/blob/react-router%408.5.3/packages/react-router/lib/server-runtime/urls.ts),
 * so a name `_`, or one ending `.data`, has those characters escaped: its
 * page is never read as another's.
 */
export function environmentPath(owner: string, repo: string, environment: string): string {
  let segment = encodeURIComponent(environment);
  if (segment === "_") segment = "%5F";
  else if (segment.endsWith(".data")) segment = `${segment.slice(0, -5)}%2Edata`;
  return `${environmentsPath(owner, repo)}/${segment}`;
}

export const listPath = (scope: CiScope, kind: CiKind): string =>
  `${settingsPath(scope)}/${kind === "secret" ? "secrets" : "variables"}${scope.kind === "environment" ? "" : "/actions"}`;

export function scopeLabel(scope: CiScope): string {
  if (scope.kind === "organization") return scope.org;
  const repo = `${scope.owner}/${scope.repo}`;
  return scope.kind === "repository" ? repo : `${scope.environment} · ${repo}`;
}

export const retentionPath = (scope: CiScope): string => `${settingsPath(scope)}/actions`;

export const editPath = (scope: CiScope, kind: CiKind, name: string): string =>
  `${listPath(scope, kind)}/${encodeURIComponent(name)}/edit`;

/** Which of an organization's repositories an entry reaches. */
export type Visibility = "all" | "private" | "selected";

export const VISIBILITIES: readonly { value: Visibility; label: string; hint: string }[] = [
  {
    value: "private",
    label: "Private repositories",
    hint: "The organization's private and internal repositories.",
  },
  {
    value: "all",
    label: "All repositories",
    hint: "Every repository of the organization, public ones included.",
  },
  {
    value: "selected",
    label: "Selected repositories",
    hint: "Only the repositories you add on this page.",
  },
];

export interface AccessRepository {
  readonly id: string;
  readonly name: string;
  readonly full_name: string;
  readonly visibility: string;
}

export interface FormErrors {
  readonly name?: string;
  readonly value?: string;
  readonly visibility?: string;
  readonly repository?: string;
  readonly confirm?: string;
  readonly form?: string;
}

export const VALUE_TOO_LARGE = `At most 48 KiB (${MAX_CI_VALUE_BYTES.toLocaleString("en")} bytes of UTF-8).`;

const NAME_RULES = {
  secret:
    "Use letters, digits and _, not starting with a digit or GITHUB_; GITEA_TOKEN is reserved.",
  variable: "Use letters, digits and _, not starting with a digit or GITHUB_.",
} as const;

export function errorsFor(
  kind: CiKind,
  scope: CiScope,
  problem: { readonly status: number; readonly code?: string; readonly detail?: string },
): FormErrors {
  switch (problem.code) {
    case "invalid_secret_name":
    case "invalid_variable_name":
      return { name: NAME_RULES[kind] };
    case "secret_too_large":
    case "variable_too_large":
      return { value: VALUE_TOO_LARGE };
    case "variable_exists":
      return { name: "A variable of that name exists: edit it instead." };
    case "undecryptable_value":
      return { form: "The value could not be saved. Send it again." };
    case "bad_key_id":
      return { form: "The key for secrets changed while saving. Send it again." };
    case "too_many_secrets":
      return {
        form:
          scope.kind === "repository"
            ? "A repository has at most 100 secrets."
            : scope.kind === "environment"
              ? "An environment has at most 100 secrets."
              : "An organization has at most 1,000 secrets.",
      };
    case "too_many_variables":
      return {
        form:
          scope.kind === "repository"
            ? "A repository has at most 500 variables."
            : scope.kind === "environment"
              ? "An environment has at most 100 variables."
              : "An organization has at most 1,000 variables.",
      };
    case "ci_key_unavailable":
      return {
        form: "Secrets cannot be saved until this deployment's CI key is set (an operator task). Lists keep working.",
      };
    case "repo_transferring":
      return { form: "The repository is being transferred. Try again when it ends." };
    case "repository_changed":
      return { form: "A repository moved meanwhile. Send it again." };
    case "environment_changed":
      return { form: "The environment was deleted and made again meanwhile. Send it again." };
    case "environment_variables_too_large":
      return { value: "An environment's variables hold 256 KiB of names and values together." };
    case "unknown_repository":
      return { repository: "Not a repository of this organization." };
    case "too_many_repositories":
      return { repository: "At most 1,000 repositories." };
    case "visibility_not_selected":
      return { form: 'Choose "Selected repositories" first.' };
    case "rate_limited":
    case "busy":
      return { form: "Too many requests. Try again shortly." };
  }
  if (problem.status === 403 || problem.status === 404)
    return { form: "You can no longer change this, or it no longer exists." };
  if (problem.status === 429) return { form: "Too many requests. Try again shortly." };
  return { form: problem.detail ?? "It was not saved." };
}
