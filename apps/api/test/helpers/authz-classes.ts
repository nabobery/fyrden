import { AUTHENTICATED, type OperationDef } from "@fyrden/api-contract";
import { permissionDef } from "@fyrden/domain";
import { ORG_CASES } from "./authz-org-cases.js";

/**
 * The authorization classes every registry operation belongs to, each with
 * the test file that proves a caller without access is refused. The class is
 * decided by the resource the operation's permission is checked against and
 * the shape of its path, never by a hand-kept list, so a new operation lands
 * in a class (or in none, or in two) by what it declares.
 */
export interface AuthzClass {
  readonly name: string;
  readonly matches: (op: OperationDef) => boolean;
  /**
   * Where its refusals are tested, with the operations its cases name when
   * they are listed here (the repository and instance files check their own).
   */
  readonly coverage: { readonly tested: string; readonly caseKeys?: readonly string[] };
}

const resourceOf = (op: OperationDef) =>
  op.permission === AUTHENTICATED ? "none" : permissionDef(op.permission).resource;

const namesRepo = (op: OperationDef) => /\{(template_)?repo\}/.test(op.path);

const onOrg = (op: OperationDef) => op.path.startsWith("/orgs/{org}");

/** Operations on one repository (a list checks each repository it returns). */
export const isRepoOp = (op: OperationDef) =>
  resourceOf(op) === "repo" && op.path.includes("{repo}");

/**
 * Operations whose declared permission is not a repository's (creating
 * repositories, starring) but that also read a repository. Organization
 * operations on a repository (a team's) check the organization first and are
 * with the organization's.
 */
export const isSecondaryRepoOp = (op: OperationDef) => !isRepoOp(op) && !onOrg(op) && namesRepo(op);

export const isInstanceOp = (op: OperationDef) => resourceOf(op) === "instance";

/** Operations on one organization, checked against the caller's role in it. */
export const isOrgOp = (op: OperationDef) => resourceOf(op) === "account" && onOrg(op);

export const AUTHZ_CLASSES: readonly AuthzClass[] = [
  {
    name: "repository",
    matches: isRepoOp,
    coverage: { tested: "authz.repo-operations.test.ts" },
  },
  {
    name: "repository, secondary",
    matches: isSecondaryRepoOp,
    coverage: { tested: "authz.repo-operations.test.ts" },
  },
  {
    name: "instance",
    matches: isInstanceOp,
    coverage: { tested: "authz.instance-operations.test.ts" },
  },
  {
    name: "organization",
    matches: isOrgOp,
    coverage: { tested: "authz.org-operations.test.ts", caseKeys: Object.keys(ORG_CASES) },
  },
  {
    // Lists and searches across repositories, and writes naming repositories in the body.
    name: "repository collection",
    matches: (op) => resourceOf(op) === "repo" && !op.path.includes("{repo}"),
    coverage: {
      tested: "authz.repo-collection-operations.test.ts",
      caseKeys: [
        "orgs.repos.list",
        "repos.delete_many",
        "repos.list",
        "search.repositories",
        "users.git_tokens.create",
      ],
    },
  },
  {
    // The caller's own account: its tokens, agents, grants, keys, passkeys, emails and notifications.
    name: "own account",
    matches: (op) => resourceOf(op) === "account" && !onOrg(op) && !namesRepo(op),
    coverage: {
      tested: "authz.own-account-operations.test.ts",
      caseKeys: [
        "agents.create",
        "agents.disable",
        "agents.get",
        "agents.list",
        "agents.tokens.create",
        "agents.tokens.list",
        "agents.tokens.revoke",
        "grants.create",
        "grants.list",
        "grants.revoke",
        "notifications.list",
        "notifications.live_ticket",
        "notifications.mark",
        "notifications.subscription_delete",
        "notifications.subscription_get",
        "notifications.subscription_put",
        "notifications.thread_done",
        "notifications.thread_get",
        "notifications.thread_read",
        "quotas.user.get",
        "repos.create",
        "stars.list",
        "users.emails.add",
        "users.emails.confirm",
        "users.emails.confirmation",
        "users.emails.delete",
        "users.emails.list",
        "users.notification_settings.get",
        "users.notification_settings.put",
        "users.orgs.list",
        "users.passkeys.delete",
        "users.passkeys.list",
        "users.ssh_signing_keys.create",
        "users.ssh_signing_keys.delete",
        "users.ssh_signing_keys.get",
        "users.ssh_signing_keys.list",
        "users.tokens.create",
        "users.tokens.list",
        "users.tokens.revoke",
        "watching.list",
      ],
    },
  },
  {
    name: "authenticated only",
    matches: (op) => op.permission === AUTHENTICATED,
    coverage: {
      tested: "authz.authenticated-operations.test.ts",
      caseKeys: [
        "feed.ack",
        "feed.digest",
        "feed.list",
        "feed.sync",
        "meta.signing_keys.list",
        "meta.whoami",
        "search.issues",
      ],
    },
  },
];

export interface Partition {
  readonly unclassified: readonly string[];
  readonly ambiguous: readonly { readonly id: string; readonly classes: readonly string[] }[];
  /** For each class with a list here, ids the class holds that it does not name, and the reverse. */
  readonly drift: readonly {
    readonly name: string;
    readonly unlisted: readonly string[];
    readonly stale: readonly string[];
  }[];
  readonly byClass: ReadonlyMap<string, readonly string[]>;
}

export function partition(ops: readonly OperationDef[], classes = AUTHZ_CLASSES): Partition {
  const byClass = new Map<string, string[]>(classes.map((c) => [c.name, []]));
  const unclassified: string[] = [];
  const ambiguous: { id: string; classes: string[] }[] = [];
  for (const op of ops) {
    const matched = classes.filter((c) => c.matches(op)).map((c) => c.name);
    for (const name of matched) byClass.get(name)?.push(op.id);
    if (matched.length === 0) unclassified.push(op.id);
    if (matched.length > 1) ambiguous.push({ id: op.id, classes: matched });
  }
  const drift = classes.flatMap((c) => {
    const list = c.coverage.caseKeys;
    if (list === undefined) return [];
    const held = new Set(byClass.get(c.name));
    const listed = new Set(list);
    const unlisted = [...held].filter((id) => !listed.has(id)).sort();
    const stale = [...listed].filter((id) => !held.has(id)).sort();
    return unlisted.length + stale.length > 0 ? [{ name: c.name, unlisted, stale }] : [];
  });
  return { unclassified, ambiguous, drift, byClass };
}

/** The operations the class `name` lists as its cases; throws for a class without a list. */
export function caseKeysOf(name: string): readonly string[] {
  const keys = AUTHZ_CLASSES.find((c) => c.name === name)?.coverage.caseKeys;
  if (keys === undefined) throw new Error(`the class ${name} lists no cases`);
  return keys;
}
