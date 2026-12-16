import { PRINCIPAL_TYPES, type PrincipalType } from "../principals/principal.js";
import type { OrgRole, RepoRole } from "./roles.js";

/**
 * An operation that only needs an authenticated caller (whoami). Not a
 * permission: no role grants it and no token scope names it.
 */
export const AUTHENTICATED = "authenticated";

interface PermissionBase {
  summary: string;
  /** Principal types that may ever hold it. */
  principals: readonly PrincipalType[];
  /** Permissions that come with it (a write permission includes its read); names from this table. */
  implies: readonly string[];
  /** Granting it lets the holder change state, so checks for it read the primary. */
  writes: boolean;
  /**
   * Held only through a web session (the user's account security): no
   * token scope may name it, and its operations refuse other credentials.
   */
  sessionOnly?: true;
}

/** Who holds a permission depends on the resource it is checked against. */
export type PermissionDef = PermissionBase &
  (
    | { resource: "instance" } // instance administrators
    | { resource: "account"; minAccountRole: OrgRole } // that role in the account (a user owns its own namespace)
    | { resource: "repo"; minRole: RepoRole } // that role on the repository, or stronger
  );

/**
 * Every permission. Operations, roles, token scopes and the authorization
 * matrix are all checked against this one table. Names follow GitHub's
 * fine-grained token permissions where one exists, so a client written
 * for GitHub reads them without a mapping.
 */
export const PERMISSIONS = {
  "instance:admin": {
    resource: "instance",
    summary: "Administer this instance: create users and mint their tokens.",
    principals: ["user"],
    implies: ["instance:read"],
    writes: true,
  },
  "instance:read": {
    resource: "instance",
    summary: "See this instance's operational state.",
    principals: ["user"],
    implies: [],
    writes: false,
  },
  "repos:create": {
    resource: "account",
    // GitHub's default: members of an organization may create its repositories.
    minAccountRole: "member",
    summary: "Create repositories in an account, including forks.",
    principals: PRINCIPAL_TYPES,
    implies: [],
    writes: true,
  },
  "members:read": {
    resource: "account",
    minAccountRole: "member",
    summary:
      "See the organizations the caller belongs to, an account's quota, and an organization's members and teams.",
    principals: PRINCIPAL_TYPES,
    implies: [],
    writes: false,
  },
  "costs:read": {
    resource: "account",
    minAccountRole: "owner",
    summary: "See an organization's estimated Cloudflare cost.",
    principals: ["user"],
    implies: [],
    writes: false,
  },
  "members:write": {
    resource: "account",
    minAccountRole: "owner",
    summary: "Add and remove an organization's members, and manage its teams.",
    principals: ["user"],
    implies: ["members:read"],
    writes: true,
  },
  "starring:read": {
    resource: "account",
    minAccountRole: "owner",
    summary: "See the repositories the user starred.",
    principals: ["user"],
    implies: [],
    writes: false,
  },
  "starring:write": {
    resource: "account",
    minAccountRole: "owner",
    summary: "Star and unstar repositories as the user.",
    principals: ["user"],
    implies: ["starring:read"],
    writes: true,
  },
  "watching:read": {
    resource: "account",
    minAccountRole: "owner",
    summary: "See the repositories the user (or an agent, itself) watches or ignores.",
    principals: ["user", "agent"],
    implies: [],
    writes: false,
  },
  "watching:write": {
    resource: "account",
    minAccountRole: "owner",
    summary: "Watch, ignore and stop watching repositories as the user (or an agent, itself).",
    principals: ["user", "agent"],
    implies: ["watching:read"],
    writes: true,
  },
  "notifications:read": {
    resource: "account",
    minAccountRole: "owner",
    summary: "See the user's (or an agent's own) notification threads.",
    principals: ["user", "agent"],
    implies: [],
    writes: false,
  },
  "notifications:write": {
    resource: "account",
    minAccountRole: "owner",
    summary: "Mark the user's (or an agent's own) notification threads read or done.",
    principals: ["user", "agent"],
    implies: ["notifications:read"],
    writes: true,
  },
  "ssh_signing_keys:read": {
    resource: "account",
    minAccountRole: "owner",
    summary: "See the SSH keys the user (or an agent, its own) signs commits with.",
    principals: ["user", "agent"],
    implies: [],
    writes: false,
  },
  "ssh_signing_keys:write": {
    resource: "account",
    minAccountRole: "owner",
    summary: "Add and remove the SSH keys the user (or an agent, its own) signs commits with.",
    principals: ["user", "agent"],
    implies: ["ssh_signing_keys:read"],
    writes: true,
  },
  "tokens:read": {
    resource: "account",
    minAccountRole: "owner",
    summary: "See the user's own personal access and git tokens.",
    principals: ["user"],
    implies: [],
    writes: false,
  },
  "tokens:write": {
    resource: "account",
    minAccountRole: "owner",
    summary: "Create and revoke the user's own personal access and git tokens.",
    principals: ["user"],
    implies: ["tokens:read"],
    writes: true,
  },
  "emails:read": {
    resource: "account",
    minAccountRole: "owner",
    summary: "See the user's own notification email addresses (web sessions only).",
    principals: ["user"],
    implies: [],
    writes: false,
    sessionOnly: true,
  },
  "emails:write": {
    resource: "account",
    minAccountRole: "owner",
    summary:
      "Add, confirm and remove the user's own notification email addresses (web sessions only).",
    principals: ["user"],
    implies: ["emails:read"],
    writes: true,
    sessionOnly: true,
  },
  "passkeys:read": {
    resource: "account",
    minAccountRole: "owner",
    summary: "See the user's own passkeys (web sessions only).",
    principals: ["user"],
    implies: [],
    writes: false,
    sessionOnly: true,
  },
  "passkeys:write": {
    resource: "account",
    minAccountRole: "owner",
    summary: "Remove the user's own passkeys (web sessions only).",
    principals: ["user"],
    implies: ["passkeys:read"],
    writes: true,
    sessionOnly: true,
  },
  "agents:read": {
    resource: "account",
    minAccountRole: "owner",
    summary: "See an account's agents.",
    principals: ["user"],
    implies: [],
    writes: false,
  },
  "agents:write": {
    resource: "account",
    minAccountRole: "owner",
    summary: "Create and disable an account's agents, and mint their tokens.",
    principals: ["user"],
    implies: ["agents:read"],
    writes: true,
  },
  "grants:read": {
    resource: "account",
    minAccountRole: "owner",
    summary: "See the delegation grants the user made, or the agent holds.",
    principals: ["user", "agent"],
    implies: [],
    writes: false,
  },
  "grants:write": {
    resource: "account",
    minAccountRole: "owner",
    summary:
      "Let an agent act for the user (a delegation grant), pass a narrower grant to a sub-agent, and revoke them.",
    principals: ["user", "agent"],
    implies: ["grants:read"],
    writes: true,
  },
  // GitHub's organization "Self-hosted runners" permission; GitHub asks for
  // admin access to the organization to list runners as well as to add and
  // remove them (https://docs.github.com/en/rest/actions/self-hosted-runners,
  // not rechecked here). A runner runs the account's jobs, so both are an
  // owner's; an agent may read them for one, and changing them stays with people.
  "self_hosted_runners:read": {
    resource: "account",
    minAccountRole: "owner",
    summary: "See an account's self-hosted runners.",
    principals: ["user", "agent"],
    implies: [],
    writes: false,
  },
  "self_hosted_runners:write": {
    resource: "account",
    minAccountRole: "owner",
    summary:
      "Register self-hosted runners for an account (registration tokens), choose which jobs they may be given, and remove them.",
    principals: ["user"],
    implies: ["self_hosted_runners:read"],
    writes: true,
  },
  // Actions secrets and variables. GitHub lets Write manage them; Fyrden
  // keeps them to administrators (repository) and owners (organization).
  // Never a job token's: CI jobs get them delivered, not through the API.
  "secrets:read": {
    resource: "repo",
    minRole: "admin",
    summary: "List the repository's Actions secrets (names only) and read its public key.",
    principals: ["user", "agent"],
    implies: ["metadata:read"],
    writes: false,
  },
  "secrets:write": {
    resource: "repo",
    minRole: "admin",
    summary: "Set and delete the repository's Actions secrets.",
    principals: ["user", "agent"],
    implies: ["secrets:read"],
    writes: true,
  },
  "variables:read": {
    resource: "repo",
    minRole: "admin",
    summary: "Read the repository's Actions variables.",
    principals: ["user", "agent"],
    implies: ["metadata:read"],
    writes: false,
  },
  "variables:write": {
    resource: "repo",
    minRole: "admin",
    summary: "Create, change and delete the repository's Actions variables.",
    principals: ["user", "agent"],
    implies: ["variables:read"],
    writes: true,
  },
  // Deployment environments (their secrets and variables take the permissions above).
  "environments:read": {
    resource: "repo",
    minRole: "admin",
    summary: "List the repository's deployment environments and their deployment branch policies.",
    principals: ["user", "agent"],
    implies: ["metadata:read"],
    writes: false,
  },
  "environments:write": {
    resource: "repo",
    minRole: "admin",
    summary:
      "Create, change and delete the repository's deployment environments and their deployment branch policies.",
    principals: ["user", "agent"],
    implies: ["environments:read"],
    writes: true,
  },
  "organization_secrets:read": {
    resource: "account",
    minAccountRole: "owner",
    summary:
      "List an organization's Actions secrets (names only), the repositories they reach, and read its public key.",
    principals: ["user", "agent"],
    implies: [],
    writes: false,
  },
  "organization_secrets:write": {
    resource: "account",
    minAccountRole: "owner",
    summary:
      "Set and delete an organization's Actions secrets, and choose the repositories they reach.",
    principals: ["user", "agent"],
    implies: ["organization_secrets:read"],
    writes: true,
  },
  "organization_variables:read": {
    resource: "account",
    minAccountRole: "owner",
    summary: "Read an organization's Actions variables and the repositories they reach.",
    principals: ["user", "agent"],
    implies: [],
    writes: false,
  },
  "organization_variables:write": {
    resource: "account",
    minAccountRole: "owner",
    summary:
      "Create, change and delete an organization's Actions variables, and choose the repositories they reach.",
    principals: ["user", "agent"],
    implies: ["organization_variables:read"],
    writes: true,
  },
  // GitHub's organization "Administration" permission, of which Fyrden has
  // the Actions settings: how long the organization's CI runs are kept.
  "organization_administration:read": {
    resource: "account",
    minAccountRole: "owner",
    summary: "Read an organization's Actions settings: how long its CI runs are kept.",
    principals: ["user", "agent"],
    implies: [],
    writes: false,
  },
  "organization_administration:write": {
    resource: "account",
    minAccountRole: "owner",
    summary: "Change an organization's Actions settings: how long its CI runs are kept.",
    principals: ["user", "agent"],
    implies: ["organization_administration:read"],
    writes: true,
  },
  "organization_exports:read": {
    resource: "account",
    minAccountRole: "owner",
    summary: "See an organization's exports and download their archives.",
    principals: ["user"],
    implies: [],
    writes: false,
  },
  "organization_exports:write": {
    resource: "account",
    minAccountRole: "owner",
    summary: "Start an export of every repository of an organization.",
    principals: ["user"],
    implies: ["organization_exports:read"],
    writes: true,
  },
  "metadata:read": {
    resource: "repo",
    minRole: "read",
    summary: "See that a repository exists and read its details.",
    principals: PRINCIPAL_TYPES,
    implies: [],
    writes: false,
  },
  "contents:read": {
    resource: "repo",
    minRole: "read",
    summary: "Clone, fetch and read files, uploads and imports.",
    principals: PRINCIPAL_TYPES,
    implies: ["metadata:read"],
    writes: false,
  },
  "contents:write": {
    resource: "repo",
    minRole: "write",
    summary: "Push, upload packs and import into the repository.",
    principals: PRINCIPAL_TYPES,
    implies: ["contents:read"],
    writes: true,
  },
  "pull_requests:read": {
    resource: "repo",
    minRole: "read",
    summary: "Read pull requests.",
    principals: PRINCIPAL_TYPES,
    implies: ["metadata:read"],
    writes: false,
  },
  "pull_requests:write": {
    resource: "repo",
    // Anyone who reads a repository may open pull requests; what it may do
    // to someone else's depends on its role (the pull request matrix).
    minRole: "read",
    summary:
      "Open pull requests, and edit, retarget, close and reopen your own (others' as your role allows).",
    principals: PRINCIPAL_TYPES,
    implies: ["pull_requests:read"],
    writes: true,
  },
  "issues:read": {
    resource: "repo",
    minRole: "read",
    summary: "Read issues.",
    principals: PRINCIPAL_TYPES,
    implies: ["metadata:read"],
    writes: false,
  },
  "issues:write": {
    resource: "repo",
    // Anyone who reads a repository may open issues; what it may do to
    // someone else's depends on its role (the issue matrix).
    minRole: "read",
    summary: "Open issues, and edit, close and reopen your own (others' as your role allows).",
    principals: PRINCIPAL_TYPES,
    implies: ["issues:read"],
    writes: true,
  },
  "administration:read": {
    resource: "repo",
    minRole: "admin",
    summary:
      "Read the repository's administrator settings, such as who may use its actions and how long its CI runs are kept.",
    principals: PRINCIPAL_TYPES,
    implies: ["metadata:read"],
    writes: false,
  },
  "administration:write": {
    resource: "repo",
    minRole: "admin",
    summary: "Change settings, visibility and access; delete or transfer the repository.",
    principals: PRINCIPAL_TYPES,
    implies: ["administration:read"],
    writes: true,
  },
  "repository_hooks:read": {
    resource: "repo",
    minRole: "admin",
    summary: "Read the repository's webhooks and their deliveries.",
    principals: PRINCIPAL_TYPES,
    implies: ["metadata:read"],
    writes: false,
  },
  "repository_hooks:write": {
    resource: "repo",
    minRole: "admin",
    summary: "Create, change, ping and delete the repository's webhooks; rotate their secrets.",
    principals: PRINCIPAL_TYPES,
    implies: ["repository_hooks:read"],
    writes: true,
  },
  // GitHub's "Commit statuses" permission: apart from contents, so a CI
  // token can report on commits without being able to change code.
  "statuses:read": {
    resource: "repo",
    minRole: "read",
    summary: "Read the statuses posted on commits.",
    principals: PRINCIPAL_TYPES,
    implies: ["metadata:read"],
    writes: false,
  },
  "statuses:write": {
    resource: "repo",
    minRole: "write",
    summary: "Post statuses on commits.",
    principals: PRINCIPAL_TYPES,
    implies: ["statuses:read"],
    writes: true,
  },
  // GitHub's "Actions" permission: a repository's CI runs, apart from
  // contents and statuses.
  "actions:read": {
    resource: "repo",
    minRole: "read",
    summary: "Read the repository's CI runs and their jobs.",
    principals: PRINCIPAL_TYPES,
    implies: ["metadata:read"],
    writes: false,
  },
  "actions:write": {
    resource: "repo",
    minRole: "write",
    summary: "Cancel and re-run the repository's CI runs, and delete their artifacts.",
    principals: PRINCIPAL_TYPES,
    implies: ["actions:read"],
    writes: true,
  },
} as const satisfies Record<string, PermissionDef>;

export type Permission = keyof typeof PERMISSIONS;

export type RepoPermission = {
  [P in Permission]: (typeof PERMISSIONS)[P]["resource"] extends "repo" ? P : never;
}[Permission];

export const PERMISSION_NAMES = Object.keys(PERMISSIONS) as Permission[];

/** The permissions a token may carry as scopes (every one but a web session's only). */
export const SCOPE_NAMES = PERMISSION_NAMES.filter(
  (name) => (PERMISSIONS[name] as PermissionDef).sessionOnly !== true,
) as [Permission, ...Permission[]];

export function isPermission(name: string): name is Permission {
  return Object.hasOwn(PERMISSIONS, name);
}

/** Whether a token may carry `name` as a scope: a permission, and not a session's only. */
export function isScope(name: string): name is Permission {
  return isPermission(name) && permissionDef(name).sessionOnly !== true;
}

export function permissionDef(permission: Permission): PermissionDef {
  return PERMISSIONS[permission];
}

const closure = new Map<Permission, ReadonlySet<Permission>>();

/** `permission` and everything it implies, transitively. */
export function impliedBy(permission: Permission): ReadonlySet<Permission> {
  let set = closure.get(permission);
  if (!set) {
    const found = new Set<Permission>();
    const visit = (p: Permission) => {
      if (found.has(p)) return;
      found.add(p);
      for (const q of permissionDef(p).implies) if (isPermission(q)) visit(q);
    };
    visit(permission);
    set = found;
    closure.set(permission, set);
  }
  return set;
}

/**
 * Whether a token's scopes allow `permission`: one of them is it or implies
 * it. A token without scopes is not narrowed (it acts with its principal's
 * full rights). A scope this table does not know grants nothing.
 */
export function scopesAllow(scopes: readonly string[], permission: Permission): boolean {
  if (scopes.length === 0) return true;
  return scopes.some((scope) => isPermission(scope) && impliedBy(scope).has(permission));
}
