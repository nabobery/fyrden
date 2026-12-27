import type { TokenRecord } from "@fyrden/adapters-cloudflare/auth";
import { TokenCache } from "@fyrden/adapters-cloudflare/auth";
import type { Metrics } from "@fyrden/adapters-cloudflare/obs";
import { REPO_NAME_PATTERN } from "@fyrden/api-contract";
import {
  evaluate,
  isValidHandle,
  ownsUserAccount,
  PERMISSIONS,
  principalTypeOf,
  REPO_ROLES,
  type RepoPermission,
  type RepoRole,
} from "@fyrden/domain";
import { isPublicReader } from "../anonymous/reader.js";
import { AUTHORITY_HOLDS, authorityParams, type CallerAuthority } from "../auth/authority.js";
import { chargeRepositoryOwner } from "../costs/payer.js";
import type { RepoRead, RepoReader, RepoReadResult } from "../do/RepoDO.js";
import { OperationError } from "../ops/execute.js";
import { clock } from "../services.js";
import type { PublicReads } from "./public-reads.js";

/** A name `repos.create` would accept; anything else cannot exist. */
export function isValidRepoName(name: string): boolean {
  return REPO_NAME_PATTERN.test(name);
}

/** A row of the repo directory, with the owner's handle. */
export interface RepoEntry {
  readonly id: string;
  readonly ownerId: string;
  readonly ownerHandle: string;
  readonly name: string;
  readonly networkId: string;
  readonly visibility: "public" | "internal" | "private";
  readonly createdAt: number;
  /** How many times the repository was renamed. */
  readonly nameGen: number;
  /** The repository it was forked from; null when it is not a fork. */
  readonly parentId: string | null;
  readonly isTemplate: boolean;
  /** When it is deleted (Unix ms); null to keep it. */
  readonly expiresAt: number | null;
  /** Whether a user or an organization owns it, as the directory read it (absent when built otherwise). */
  readonly ownerType?: "user" | "org";
}

/** The columns of a repository entry (`repos r` joined with its owner, `principals p`). */
export const REPO_COLUMNS = `r.id, r.owner_id, p.handle, p.type AS owner_type, r.name,
  r.network_id, r.visibility, r.created_at, r.name_gen, r.parent_id, r.is_template, r.expires_at`;

export type RepoRow = {
  id: string;
  owner_id: string;
  handle: string;
  owner_type: string;
  name: string;
  network_id: string;
  visibility: RepoEntry["visibility"];
  created_at: number;
  name_gen: number;
  parent_id: string | null;
  is_template: number;
  expires_at: number | null;
};

// Found repositories, per isolate, for 30 s (the token cache's bound): a
// renamed or transferred repository can be reported by its old name and
// owner for that long (access is not decided from a cached owner).
const found = new TokenCache<RepoEntry>(clock);

// Repositories this isolate marked for deletion, for as long as a cached
// entry for them can live: any name it was cached under misses at once.
const deleted = new TokenCache<true>(clock);

/**
 * Entries read from the directory's primary just now: their owner is the
 * repository's owner, not one a transfer replaced (a cached or replica
 * answer, or a copy of an entry, may name a former owner).
 */
const currentOwner = new WeakSet<Pick<RepoEntry, "ownerId">>();

const cacheKey = (owner: string, name: string) => `${owner.toLowerCase()}/${name.toLowerCase()}`;

/**
 * Resolves `owner/name` to its active repository, or to the one a rename
 * gave that name up (a redirect); names compare ignoring case, as handles
 * and repo names do. `consistency: "primary"` reads the
 * D1 primary and skips the cache (writes, and checks right after a create);
 * otherwise a cached or replica answer is used, falling back to the primary
 * on a miss so a repository created a moment ago is found.
 */
export async function resolveRepo(
  env: Env,
  owner: string,
  name: string,
  options: { consistency?: "primary" | "cached"; metrics?: Metrics } = {},
): Promise<RepoEntry | undefined> {
  if (!isValidHandle(owner) || !isValidRepoName(name)) return undefined;
  const key = cacheKey(owner, name);
  const primary = options.consistency === "primary";
  if (!primary) {
    const cached = found.get(key);
    if (cached && !deleted.get(cached.id)) return cached;
  }
  const lookup = async (session: D1DatabaseSession) => {
    options.metrics?.count("d1.query", { db: "directory", op: "repo_resolve" });
    // Two index seeks: the repository with the name, else a redirect's
    // (a rename's, or a transfer's to the repository's owner now).
    // `state <> 'deleted'` lets the partial (owner_id, name) index serve it.
    return session
      .prepare(
        `SELECT ${REPO_COLUMNS}, 0 AS redirected
         FROM principals p JOIN repos r ON r.owner_id = p.id
         WHERE p.handle = ?1 COLLATE NOCASE AND p.lifecycle IN ('active', 'suspended')
           AND r.name = ?2 COLLATE NOCASE AND r.state <> 'deleted' AND r.state = 'active'
         UNION ALL
         SELECT ${REPO_COLUMNS}, 1
         FROM principals o JOIN repo_redirects d ON d.owner_id = o.id
           JOIN repos r ON r.id = d.repo_id JOIN principals p ON p.id = r.owner_id
         WHERE o.handle = ?1 COLLATE NOCASE AND o.lifecycle IN ('active', 'suspended')
           AND d.name = ?2 AND r.state = 'active' AND p.lifecycle IN ('active', 'suspended')
         ORDER BY redirected LIMIT 1`,
      )
      .bind(owner, name)
      .first<RepoRow>();
  };
  const checkedAt = clock();
  let row = primary ? null : await lookup(env.DIRECTORY.withSession());
  const fromPrimary = !row;
  row ??= await lookup(env.DIRECTORY.withSession("first-primary"));
  // A replica may not know yet of a deletion this isolate started.
  if (!row || deleted.get(row.id)) return undefined;
  const entry = entryOf(row);
  // The cache keeps a copy: only this answer, read from the primary, names its owner for sure.
  found.set(key, { ...entry }, checkedAt);
  if (fromPrimary) currentOwner.add(entry);
  return entry;
}

export function entryOf(row: RepoRow): RepoEntry {
  return {
    id: row.id,
    ownerId: row.owner_id,
    ownerHandle: row.handle,
    ...((row.owner_type === "user" || row.owner_type === "org") && { ownerType: row.owner_type }),
    name: row.name,
    networkId: row.network_id,
    visibility: row.visibility,
    createdAt: row.created_at,
    nameGen: row.name_gen,
    parentId: row.parent_id ?? null,
    isTemplate: row.is_template === 1,
    expiresAt: row.expires_at,
  };
}

/**
 * The active forks of repository `parentId` that `ownerId` owns (and, when
 * given, among `onlyIds`: a token's repository list), oldest first (by
 * creation time, then id), the first `limit` after `after`, from the D1
 * primary.
 */
export async function listOwnedForks(
  env: Env,
  parentId: string,
  ownerId: string,
  page: {
    readonly after: { readonly at: number; readonly id: string } | null;
    readonly limit: number;
    readonly onlyIds: readonly string[] | null;
  },
  metrics?: Metrics,
): Promise<RepoEntry[]> {
  metrics?.count("d1.query", { db: "directory", op: "repo_forks" });
  const after = page.after ?? { at: -1, id: "" };
  const { results } = await env.DIRECTORY.withSession("first-primary")
    .prepare(
      `SELECT ${REPO_COLUMNS}
       FROM repos r JOIN principals p ON p.id = r.owner_id
       WHERE r.parent_id = ? AND r.owner_id = ? AND r.state = 'active'
         AND p.lifecycle IN ('active', 'suspended')
         AND (r.created_at, r.id) > (?, ?)
         AND (? IS NULL OR r.id IN (SELECT value FROM json_each(?)))
       ORDER BY r.created_at, r.id LIMIT ?`,
    )
    .bind(
      parentId,
      ownerId,
      after.at,
      after.id,
      page.onlyIds === null ? null : 1,
      JSON.stringify(page.onlyIds ?? []),
      page.limit,
    )
    .all<RepoRow>();
  return results.map(entryOf);
}

/**
 * The repositories an account holds now, in one read: those it owns (but
 * deleted ones) and those a transfer has moved away from it in the
 * directory that it has not let go of yet (the `grants` step).
 */
export const HELD_REPOS = `SELECT id FROM repos WHERE owner_id = ?1 AND state <> 'deleted'
  UNION SELECT repo_id FROM repo_transfers WHERE from_owner = ?1 AND step = 'grants'`;

/** `HELD_REPOS` of `ownerId`, from the D1 primary. */
export async function heldRepos(env: Env, ownerId: string, metrics?: Metrics): Promise<string[]> {
  metrics?.count("d1.query", { db: "directory", op: "held_repos" });
  const { results } = await env.DIRECTORY.withSession("first-primary")
    .prepare(HELD_REPOS)
    .bind(ownerId)
    .all<{ id: string }>();
  return results.map((row) => row.id);
}

/** The active repositories among `ids` (of enabled owners), in one query, from the D1 primary. */
export async function findReposById(
  env: Env,
  ids: readonly string[],
  metrics?: Metrics,
): Promise<RepoEntry[]> {
  if (ids.length === 0) return [];
  metrics?.count("d1.query", { db: "directory", op: "repos_by_id" });
  const { results } = await env.DIRECTORY.withSession("first-primary")
    .prepare(
      `SELECT ${REPO_COLUMNS}
       FROM repos r JOIN principals p ON p.id = r.owner_id
       WHERE r.id IN (SELECT value FROM json_each(?)) AND r.state = 'active'
         AND p.lifecycle IN ('active', 'suspended')`,
    )
    .bind(JSON.stringify(ids))
    .all<RepoRow>();
  return results.map(entryOf);
}

/**
 * A page, by id, of those of `ids` that are active repositories of
 * `ownerId` now, and how many there are: a list kept elsewhere (an
 * organization secret's repositories) read as the directory has it, so an
 * id of a repository being deleted, or moved to another owner, is neither
 * listed nor counted.
 */
export async function ownedReposPage(
  env: Env,
  ownerId: string,
  ids: readonly string[],
  page: { readonly page: number; readonly perPage: number },
  metrics?: Metrics,
): Promise<{ total: number; repos: RepoEntry[] }> {
  if (ids.length === 0) return { total: 0, repos: [] };
  const db = env.DIRECTORY.withSession("first-primary");
  const owned = `FROM repos r JOIN principals p ON p.id = r.owner_id
    WHERE r.id IN (SELECT value FROM json_each(?1)) AND r.owner_id = ?2 AND r.state = 'active'
      AND p.lifecycle IN ('active', 'suspended')`;
  const list = JSON.stringify(ids);
  metrics?.count("d1.query", { db: "directory", op: "owned_repos_page" }, 2);
  const [count, rows] = await db.batch([
    db.prepare(`SELECT count(*) AS n ${owned}`).bind(list, ownerId),
    db
      .prepare(`SELECT ${REPO_COLUMNS} ${owned} ORDER BY r.id LIMIT ?3 OFFSET ?4`)
      .bind(list, ownerId, page.perPage, (page.page - 1) * page.perPage),
  ]);
  return {
    total: (count?.results[0] as { n: number } | undefined)?.n ?? 0,
    repos: ((rows?.results ?? []) as RepoRow[]).map(entryOf),
  };
}

/** The repositories of one owner in a fork network a pull request's head is looked for among. Proposed. */
export const MAX_HEAD_CANDIDATES = 10;

/**
 * The active repositories of fork network `networkId` that the principal
 * with `handle` owns (a pull request's head is a branch of one), named
 * `name` when given; the first `MAX_HEAD_CANDIDATES` by name. From the D1
 * primary, so a fork made a moment ago is found.
 */
export async function networkReposOf(
  env: Env,
  networkId: string,
  handle: string,
  name: string | undefined,
  metrics?: Metrics,
): Promise<RepoEntry[]> {
  if (!isValidHandle(handle) || (name !== undefined && !isValidRepoName(name))) return [];
  metrics?.count("d1.query", { db: "directory", op: "network_repos" });
  const { results } = await env.DIRECTORY.withSession("first-primary")
    .prepare(
      `SELECT ${REPO_COLUMNS}
       FROM repos r JOIN principals p ON p.id = r.owner_id
       WHERE r.network_id = ? AND p.handle = ? COLLATE NOCASE AND r.state = 'active'
         AND p.lifecycle IN ('active', 'suspended') AND (?3 IS NULL OR r.name = ?3 COLLATE NOCASE)
       ORDER BY r.name LIMIT ?4`,
    )
    .bind(networkId, handle, name ?? null, MAX_HEAD_CANDIDATES)
    .all<RepoRow>();
  return results.map(entryOf);
}

/** The active repository fork network `networkId` grew from (forked from none), if any. */
export async function findNetworkSource(
  env: Env,
  networkId: string,
  metrics?: Metrics,
): Promise<RepoEntry | undefined> {
  metrics?.count("d1.query", { db: "directory", op: "network_source" });
  const row = await env.DIRECTORY.prepare(
    `SELECT ${REPO_COLUMNS}
     FROM repos r JOIN principals p ON p.id = r.owner_id
     WHERE r.network_id = ? AND r.parent_id IS NULL AND r.state = 'active'
       AND p.lifecycle IN ('active', 'suspended')
     LIMIT 1`,
  )
    .bind(networkId)
    .first<RepoRow>();
  return row ? entryOf(row) : undefined;
}

/**
 * A principal's active repositories in name order (ignoring case), the
 * first `limit` after `after` and, when given, among `onlyIds` (a token's
 * repository list), from the D1 primary so a repository created a moment
 * ago is listed.
 */
export async function listOwnedRepos(
  env: Env,
  ownerId: string,
  options: { after: string; limit: number; onlyIds: readonly string[] | null },
  metrics?: Metrics,
): Promise<RepoEntry[]> {
  metrics?.count("d1.query", { db: "directory", op: "repo_list" });
  const { results } = await env.DIRECTORY.withSession("first-primary")
    .prepare(
      // `state <> 'deleted'` lets the partial (owner_id, name) index serve the query.
      `SELECT ${REPO_COLUMNS}
       FROM repos r JOIN principals p ON p.id = r.owner_id
       WHERE r.owner_id = ?1 AND r.state <> 'deleted' AND r.state = 'active'
         AND r.name > ?2 COLLATE NOCASE
         AND (?3 IS NULL OR r.id IN (SELECT value FROM json_each(?3)))
       ORDER BY r.name COLLATE NOCASE LIMIT ?4`,
    )
    .bind(ownerId, options.after, options.onlyIds && JSON.stringify(options.onlyIds), options.limit)
    .all<RepoRow>();
  return results.map(entryOf);
}

/** An owner's active repositories with `names` (current names, ignoring case), from the D1 primary. */
export async function findOwnedRepos(
  env: Env,
  ownerId: string,
  names: readonly string[],
  metrics?: Metrics,
): Promise<RepoEntry[]> {
  metrics?.count("d1.query", { db: "directory", op: "repo_find" });
  const { results } = await env.DIRECTORY.withSession("first-primary")
    .prepare(
      `SELECT ${REPO_COLUMNS}
       FROM repos r JOIN principals p ON p.id = r.owner_id
       WHERE r.owner_id = ?1 AND r.state <> 'deleted' AND r.state = 'active'
         AND r.name COLLATE NOCASE IN (SELECT value FROM json_each(?2))`,
    )
    .bind(ownerId, JSON.stringify(names))
    .all<RepoRow>();
  return results.map(entryOf);
}

export interface NewRepoRow {
  readonly id: string;
  readonly ownerId: string;
  readonly name: string;
  readonly networkId: string;
  readonly orgShard: string;
  readonly visibility: RepoEntry["visibility"];
  readonly parentId: string | null;
  readonly expiresAt: number | null;
  readonly now: number;
  /** Set for a repository generated from a template, until its first commit is made. */
  readonly generatingSince?: number | null;
  /** The agent creating it acting for its owner, and that agent's limit of active repositories. */
  readonly createdBy?: { readonly agentId: string; readonly maxRepos: number } | null;
}

/** Hooks into repository publication (a create, generation or fork). For tests. */
export const publishHooks: { before?: () => Promise<void> } = {};

/**
 * An SQL condition: the account bound at `owner` may own repositories (not
 * a user being deleted or deleted: a deletion that began meanwhile wins).
 */
export const OWNER_REMAINS = (owner: string) =>
  `EXISTS (SELECT 1 FROM principals WHERE id = ${owner} AND lifecycle IN ('active', 'suspended'))`;

/**
 * The statements of one directory batch that publishes a new repository:
 * its row, taking the name from any redirect holding it, and its audit
 * row, all only while the caller's authority holds (`AUTHORITY_HOLDS`) and
 * the owner has fewer than `maxRepos` active repositories and none of that
 * name (checked in the batch, so a revocation or a concurrent create
 * cannot slip in between). Pass the batch's results to `heldBack` for why
 * it was held back, read in the same transaction. Never for an owner being
 * deleted (`OWNER_REMAINS`).
 */
export function newRepoStatements(
  db: D1Database,
  row: NewRepoRow,
  audit: {
    readonly actorId: string;
    readonly requestId?: string;
    readonly action: string;
    readonly details: Record<string, unknown>;
    /** The agents acting, the current one first. */
    readonly act?: readonly string[];
  },
  maxRepos: number,
  authority: CallerAuthority,
): D1PreparedStatement[] {
  const inserted = "EXISTS (SELECT 1 FROM repos WHERE id = ?)";
  const agent = row.createdBy ?? null;
  return [
    // What the insert below sees: the name taken, the active repositories (the agent's too).
    db
      .prepare(
        `SELECT EXISTS (SELECT 1 FROM repos WHERE owner_id = ?1 AND name = ?2 COLLATE NOCASE
                  AND state <> 'deleted') AS taken,
                (SELECT count(*) FROM repos WHERE owner_id = ?1 AND state <> 'deleted'
                  AND state = 'active') AS repos,
                (SELECT count(*) FROM repos WHERE created_by = ?3 AND state = 'active')
                  AS agent_repos,
                ${OWNER_REMAINS("?1")} AS owner,
                ${AUTHORITY_HOLDS(4, "?9")} AS authority`,
      )
      .bind(row.ownerId, row.name, agent?.agentId ?? null, ...authorityParams(authority), row.now),
    // `repos.visibility` is a copy of the repository object's, kept by
    // `syncDirectoryVisibility` and `holdBackAsPublic`. Runner claims and re-offers read it.
    db
      .prepare(
        `INSERT INTO repos (id, owner_id, name, network_id, org_shard, visibility, parent_id,
           expires_at, created_at, updated_at, generating_since, created_by)
         SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?9, ?11, ?12
         WHERE (SELECT count(*) FROM repos WHERE owner_id = ?2 AND state <> 'deleted'
           AND state = 'active') < ?10
           AND NOT EXISTS (SELECT 1 FROM repos WHERE owner_id = ?2 AND name = ?3 COLLATE NOCASE
             AND state <> 'deleted')
           AND (?12 IS NULL
             OR (SELECT count(*) FROM repos WHERE created_by = ?12 AND state = 'active') < ?13)
           AND ${OWNER_REMAINS("?2")}
           AND ${AUTHORITY_HOLDS(14, "?9")}`,
      )
      .bind(
        row.id,
        row.ownerId,
        row.name,
        row.networkId,
        row.orgShard,
        row.visibility,
        row.parentId,
        row.expiresAt,
        row.now,
        maxRepos,
        row.generatingSince ?? null,
        agent?.agentId ?? null,
        agent?.maxRepos ?? 0,
        ...authorityParams(authority),
      ),
    db
      .prepare(`DELETE FROM repo_redirects WHERE owner_id = ? AND name = ? AND ${inserted}`)
      .bind(row.ownerId, row.name, row.id),
    db
      .prepare(
        `INSERT INTO audit_log (at, actor_id, action, target_id, details, request_id, act_chain)
         SELECT ?, ?, ?, ?, ?, ?, ? WHERE ${inserted}`,
      )
      .bind(
        row.now,
        audit.actorId,
        audit.action,
        row.id,
        JSON.stringify(audit.details),
        audit.requestId ?? null,
        actChain(audit.act),
        row.id,
      ),
  ];
}

/**
 * Why a `newRepoStatements` batch did not publish its repository, or
 * undefined when it did. The caller's authority ending comes first: a
 * caller that no longer holds learns nothing of the owner, the name or the
 * quotas.
 */
export function heldBack(
  results: readonly D1Result[],
  /** The creating agent's limit, when an agent creates it. */
  agentMaxRepos?: number,
): PublishRefusal | undefined {
  if ((results[1]?.meta.changes ?? 0) > 0) return undefined;
  const seen = results[0]?.results[0] as
    | { taken: number; agent_repos: number; owner: number; authority: number }
    | undefined;
  if (seen?.authority !== 1) return "authority_revoked";
  if (seen.owner !== 1) return "owner_gone";
  if (seen.taken) return "name_taken";
  return agentMaxRepos !== undefined && seen.agent_repos >= agentMaxRepos
    ? "agent_quota_exceeded"
    : "quota_exceeded";
}

/**
 * Whether `ownerId` may create repository `name` now: not when it has one
 * of that name (409 `name_taken`), or has `maxRepos` active ones (403
 * `quota_exceeded`). Read from the D1 primary; the create's batch checks
 * the limit again.
 */
export async function checkNewRepo(
  env: Env,
  owner: { readonly id: string; readonly handle: string },
  name: string,
  maxRepos: number,
  metrics?: Metrics,
  createdBy?: NewRepoRow["createdBy"],
): Promise<void> {
  metrics?.count("d1.query", { db: "directory", op: "repo_name_check" });
  const row = await env.DIRECTORY.withSession("first-primary")
    .prepare(
      `SELECT EXISTS (SELECT 1 FROM repos WHERE owner_id = ?1 AND name = ?2 COLLATE NOCASE
                AND state <> 'deleted') AS taken,
              (SELECT count(*) FROM repos WHERE owner_id = ?1 AND state <> 'deleted'
                AND state = 'active') AS repos,
              (SELECT count(*) FROM repos WHERE created_by = ?3 AND state = 'active')
                AS agent_repos`,
    )
    .bind(owner.id, name, createdBy?.agentId ?? null)
    .first<{ taken: number; repos: number; agent_repos: number }>();
  if (row?.taken) throw nameTakenError(owner.handle, name);
  if ((row?.repos ?? 0) >= maxRepos) throw repoQuotaError(owner.handle, maxRepos);
  if (createdBy && (row?.agent_repos ?? 0) >= createdBy.maxRepos)
    throw agentRepoQuotaError(createdBy.maxRepos);
}

export type PublishRefusal =
  "authority_revoked" | "owner_gone" | "name_taken" | "quota_exceeded" | "agent_quota_exceeded";

export const authorityRevokedError = () =>
  new OperationError(401, "invalid_token", "The token is invalid, expired or revoked.");

export const ownerGoneError = (handle: string) =>
  new OperationError(404, "owner_not_found", `No account ${handle} was found.`);

export const nameTakenError = (handle: string, name: string) =>
  new OperationError(409, "name_taken", `${handle} already has a repository named ${name}.`);

export const repoQuotaError = (handle: string, maxRepos: number) =>
  new OperationError(
    403,
    "quota_exceeded",
    `${handle} has ${maxRepos} repositories, as many as its quota allows; delete one first.`,
  );

export const agentRepoQuotaError = (maxRepos: number) =>
  new OperationError(
    403,
    "quota_exceeded",
    `This agent has created ${maxRepos} repositories, as many as its limit allows; delete one first.`,
  );

/** This isolate stops resolving `repoId` from its cache, under any name (its deletion started). */
export function forgetRepo(repoId: string): void {
  deleted.set(repoId, true);
}

/** Forgets what this isolate resolved `owner/name` to: the name now belongs to another repository, or none. */
export function forgetResolved(ownerHandle: string, name: string): void {
  found.delete(cacheKey(ownerHandle, name));
}

/** An audit row's act chain: JSON, or null when no agent acts. */
export const actChain = (act: readonly string[] | undefined): string | null =>
  act && act.length > 0 ? JSON.stringify(act) : null;

/** In a statement on `repos`: no transfer is moving the repository (renames, settings and deletions wait). */
export const NOT_TRANSFERRING = `NOT EXISTS (SELECT 1 FROM repo_transfers
  WHERE repo_transfers.repo_id = repos.id AND repo_transfers.step NOT IN ('done', 'failed'))`;

/**
 * In a statement on `repos`, with the caller's clock bound as `?n`: no
 * export holds the repository's directory settings (see `repos/exports.ts`).
 */
export const notExporting = (n: number) => `(export_id IS NULL OR export_fenced_until <= ?${n})`;

/**
 * In the `SET` of an `UPDATE repos` whose conditions include `notExporting`
 * (or that moves the repository): clears an export's marker, lapsed there,
 * with the change that lands past it, so that export can no longer be
 * sealed or renewed.
 */
export const CLEAR_EXPORT_MARKER =
  "export_id = NULL, export_token = NULL, export_fenced_until = NULL";

/** Bound to the repository's id as ?1 and the caller's clock as ?2: whether an export holds it. */
export const EXPORTING = `SELECT EXISTS (SELECT 1 FROM repos
  WHERE id = ?1 AND NOT ${notExporting(2)}) AS exporting`;

/** Bound to the repository's id as ?1: whether a transfer is moving it. */
export const TRANSFERRING = `SELECT EXISTS (SELECT 1 FROM repo_transfers
  WHERE repo_id = ?1 AND step NOT IN ('done', 'failed')) AS transferring`;

/**
 * Renames an active repository in the directory, in one batch: its old
 * name becomes a redirect to it, a redirect holding the new name goes, and
 * the rename is audited. Returns the name and the rename count to record
 * in the repository object, `"name_taken"` when another repository of the
 * owner has the name, `"transferring"` while a transfer moves it,
 * `"exporting"` while an export holds it (nothing renamed), or
 * undefined when the repository is not active or no longer belongs to
 * `repo.ownerId` (the owner the caller was authorized for). This
 * isolate forgets the old and new names, and `alias` (the name the caller
 * used, maybe one a redirect holds), at once; others within the cache's bound.
 */
export async function renameRepo(
  env: Env,
  repo: Pick<RepoEntry, "id" | "ownerId" | "ownerHandle" | "name">,
  name: string,
  options: {
    actorId: string;
    /** The agents acting for `actorId` (a delegated token's act chain), for the audit row. */
    act?: readonly string[];
    requestId?: string;
    alias?: string;
    metrics?: Metrics;
  },
): Promise<
  { value: string; gen: number } | "name_taken" | "transferring" | "exporting" | undefined
> {
  const db = env.DIRECTORY;
  const now = clock();
  options.metrics?.count("d1.query", { db: "directory", op: "repo_rename" }, 8);
  // Only while it belongs to the owner the caller was authorized for (parameter `?n`) and no
  // export holds it (the caller's clock as `?t`).
  const active = (n: number, t: number) =>
    `state = 'active' AND ${NOT_TRANSFERRING} AND owner_id = ?${n} AND ${notExporting(t)}`;
  let results: D1Result<{
    name: string;
    name_gen: number;
    old_name: string;
    transferring: number;
    exporting: number;
  }>[];
  try {
    results = await db.batch([
      db.prepare(TRANSFERRING).bind(repo.id),
      // Only for an active repository: a failed rename keeps another one's redirect.
      db
        .prepare(
          `DELETE FROM repo_redirects WHERE owner_id = ?2 AND name = ?3
           AND EXISTS (SELECT 1 FROM repos WHERE id = ?1 AND ${active(2, 4)})`,
        )
        .bind(repo.id, repo.ownerId, name, now),
      // The old name, read in the batch: a concurrent rename cannot make it stale.
      db
        .prepare(
          `INSERT INTO repo_redirects (owner_id, name, repo_id, created_at)
           SELECT owner_id, name, id, ?3 FROM repos
           WHERE id = ?1 AND ${active(4, 3)} AND name <> ?2 COLLATE NOCASE
           ON CONFLICT (owner_id, name) DO UPDATE SET repo_id = excluded.repo_id,
             created_at = excluded.created_at`,
        )
        .bind(repo.id, name, now, repo.ownerId),
      db
        .prepare(
          `INSERT INTO audit_log (at, actor_id, act_chain, action, target_id, details, request_id)
           SELECT ?3, ?4, ?7, 'repo.rename', id, json_object('from', name, 'to', ?2), ?5 FROM repos
           WHERE id = ?1 AND ${active(6, 3)}
           RETURNING json_extract(details, '$.from') AS old_name`,
        )
        .bind(
          repo.id,
          name,
          now,
          options.actorId,
          options.requestId ?? null,
          repo.ownerId,
          actChain(options.act),
        ),
      db
        .prepare(
          `UPDATE repos SET name = ?2, name_gen = name_gen + 1, updated_at = ?3, ${CLEAR_EXPORT_MARKER}
           WHERE id = ?1 AND ${active(4, 3)} RETURNING name, name_gen`,
        )
        .bind(repo.id, name, now, repo.ownerId),
      db
        .prepare(
          `UPDATE ci_pending_jobs SET dedicated_until = NULL
           WHERE account_id = ?3 AND repo_id = ?1 AND dedicated_until IS NOT NULL
             AND EXISTS (SELECT 1 FROM repos WHERE id = ?1 AND name = ?2 AND ${active(3, 4)})`,
        )
        .bind(repo.id, name, repo.ownerId, now),
      db
        .prepare(
          "UPDATE ci_dispatch SET tasks_version = tasks_version + 1 WHERE account_id = ? AND changes() > 0",
        )
        .bind(repo.ownerId),
      db.prepare(EXPORTING).bind(repo.id, now),
    ]);
  } catch (error) {
    if (error instanceof Error && /UNIQUE constraint failed/i.test(error.message))
      return "name_taken";
    throw error;
  }
  if (results[0]?.results[0]?.transferring) return "transferring";
  if (results[7]?.results[0]?.exporting) return "exporting";
  const previous = results[3]?.results[0]?.old_name ?? repo.name;
  for (const forgotten of [previous, repo.name, name, options.alias ?? name])
    forgetResolved(repo.ownerHandle, forgotten);
  const row = results[4]?.results[0];
  return row && { value: row.name, gen: row.name_gen };
}

type OwnershipRow = {
  id: string;
  owner_id: string;
  visibility: RepoEntry["visibility"];
  name_gen: number;
  transfer_id: string | null;
  step: string | null;
};

const OWNERSHIP_COLUMNS = "r.id, r.owner_id, r.visibility, r.name_gen, t.transfer_id, t.step";

function ownershipOf(row: OwnershipRow) {
  return {
    ownerId: row.owner_id,
    visibility: row.visibility,
    nameGen: row.name_gen,
    transferring: row.step !== null && row.step !== "done" && row.step !== "failed",
    lastTransfer: row.transfer_id,
  };
}

/**
 * Who owns `repoId` now, its visibility and name generation now, whether a
 * transfer is moving it, and the id of the last transfer started for it
 * (null when none ever was): a transfer away and back leaves the owner as it
 * was but not this id.
 */
export async function ownershipState(
  env: Env,
  repoId: string,
  metrics?: Metrics,
): Promise<ReturnType<typeof ownershipOf> | undefined> {
  metrics?.count("d1.query", { db: "directory", op: "ownership_state" });
  const row = await env.DIRECTORY.withSession("first-primary")
    .prepare(
      `SELECT ${OWNERSHIP_COLUMNS}
       FROM repos r LEFT JOIN repo_transfers t ON t.repo_id = r.id WHERE r.id = ?`,
    )
    .bind(repoId)
    .first<OwnershipRow>();
  return row ? ownershipOf(row) : undefined;
}

/** `ownershipState` of each of `ids` that is a repository, by id, in one query. */
export async function ownershipStates(
  env: Env,
  ids: readonly string[],
  metrics?: Metrics,
): Promise<Map<string, ReturnType<typeof ownershipOf>>> {
  if (ids.length === 0) return new Map();
  metrics?.count("d1.query", { db: "directory", op: "ownership_states" });
  const { results } = await env.DIRECTORY.withSession("first-primary")
    .prepare(
      `SELECT ${OWNERSHIP_COLUMNS}
       FROM repos r LEFT JOIN repo_transfers t ON t.repo_id = r.id
       WHERE r.id IN (SELECT value FROM json_each(?))`,
    )
    .bind(JSON.stringify(ids))
    .all<OwnershipRow>();
  return new Map(results.map((row) => [row.id, ownershipOf(row)]));
}

/**
 * The repository an action grant names, read on the primary by its id, when it is still as the
 * grant was minted: active, at `owner/name` now (never through a redirect), owned by the grant's
 * owner with no transfer moving it, and no transfer started since (`lastTransfer`). Undefined
 * otherwise: the request is refused, never authorized another way.
 */
export async function grantedRepo(
  env: Env,
  grant: {
    readonly repoId: string;
    readonly ownerId: string;
    readonly lastTransfer: string | null;
  },
  owner: string,
  name: string,
  metrics?: Metrics,
): Promise<RepoEntry | undefined> {
  metrics?.count("d1.query", { db: "directory", op: "granted_repo" });
  const row = await env.DIRECTORY.withSession("first-primary")
    .prepare(
      `SELECT ${REPO_COLUMNS}, t.transfer_id, t.step AS transfer_step
       FROM repos r JOIN principals p ON p.id = r.owner_id
         LEFT JOIN repo_transfers t ON t.repo_id = r.id
       WHERE r.id = ?1 AND r.state = 'active' AND p.lifecycle IN ('active', 'suspended')
         AND p.handle = ?2 COLLATE NOCASE AND r.name = ?3 COLLATE NOCASE AND r.owner_id = ?4`,
    )
    .bind(grant.repoId, owner, name, grant.ownerId)
    .first<RepoRow & { transfer_id: string | null; transfer_step: string | null }>();
  if (!row) return undefined;
  const transferring =
    row.transfer_step !== null && row.transfer_step !== "done" && row.transfer_step !== "failed";
  if (transferring || row.transfer_id !== grant.lastTransfer) return undefined;
  return entryOf(row);
}

/**
 * Why the repository may not be used now: a transfer is moving it
 * (`transferring` says so), it moved from the owner `entry` names, or
 * (`since` given) a transfer started after `since` was read, even one that
 * has since brought it back.
 */
function ownershipRefusal(
  now: Ownership,
  entry: RepoEntry,
  notFound: () => OperationError,
  transferring: string,
  since?: Ownership,
): OperationError | undefined {
  if (now?.transferring || (since && now?.lastTransfer !== since.lastTransfer))
    return new OperationError(409, "repo_transferring", transferring);
  if (!now || now.ownerId !== entry.ownerId) return notFound();
  return undefined;
}

type Ownership = Awaited<ReturnType<typeof ownershipState>>;

/**
 * The repository `owner/repo`, if `auth` may use `permission` there, with
 * the decision bound to settled ownership: until a transfer completes, the
 * repository object can decide access for one account while the directory
 * already names the other. So ownership is read before and after the
 * decision, and the decision is used only if no transfer was under way
 * before it, none started after (the last transfer's id is unchanged,
 * which a transfer away and back also changes), and the owner is still the
 * one found. Missing and forbidden look the same (404 `repo_not_found`); a
 * transfer under way is said (409 `repo_transferring`, with `transferring`
 * as its detail) only to a caller the repository object lets in. The entry
 * answered carries the visibility of the second read.
 */
export async function settledRepo(
  env: Env,
  auth: Caller,
  owner: string,
  repo: string,
  permission: RepoPermission,
  options: {
    readonly transferring: string;
    readonly metrics?: Metrics;
    /** Refuse, as `transferring`, a rename since the repository was looked up too. */
    readonly sameName?: boolean;
    /** A test seam: between the access decision and the second ownership read. */
    readonly afterAuthorize?: () => Promise<void>;
  },
): Promise<RepoEntry & { readonly lastTransfer: string | null }> {
  const { metrics, transferring } = options;
  const notFound = () =>
    new OperationError(404, "repo_not_found", `No repository ${owner}/${repo} was found.`);
  const entry = await resolveRepo(env, owner, repo, {
    consistency: PERMISSIONS[permission].writes ? "primary" : "cached",
    ...(metrics && { metrics }),
  });
  if (!entry) throw notFound();
  const first = await ownershipState(env, entry.id, metrics);
  const before = ownershipRefusal(first, entry, notFound, transferring);
  if (before) {
    if (before.status !== 409 || !(await authorize(env, auth, entry, permission, metrics)))
      throw notFound();
    throw before;
  }
  if (!(await authorize(env, auth, entry, permission, metrics))) throw notFound();
  await options.afterAuthorize?.();
  const now = await ownershipState(env, entry.id, metrics);
  const after = ownershipRefusal(now, entry, notFound, transferring, first);
  if (after || !now) throw after ?? notFound();
  if (options.sameName && now.nameGen !== entry.nameGen)
    throw new OperationError(409, "repo_transferring", transferring);
  return { ...entry, visibility: now.visibility, lastTransfer: now.lastTransfer };
}

/**
 * Why a change authorized for `ownerId` was not made to `repoId`: a
 * transfer is moving it, it moved to another owner since, or neither.
 */
export async function ownershipChange(
  env: Env,
  repoId: string,
  ownerId: string,
  metrics?: Metrics,
): Promise<"transferring" | "moved" | undefined> {
  metrics?.count("d1.query", { db: "directory", op: "ownership_change" });
  const row = await env.DIRECTORY.withSession("first-primary")
    .prepare(
      `SELECT owner_id, EXISTS (SELECT 1 FROM repo_transfers
         WHERE repo_id = ?1 AND step NOT IN ('done', 'failed')) AS transferring
       FROM repos WHERE id = ?1`,
    )
    .bind(repoId)
    .first<{ owner_id: string; transferring: number }>();
  if (row?.transferring) return "transferring";
  return row && row.owner_id !== ownerId ? "moved" : undefined;
}

/**
 * Changes the settings the directory holds for an active repository
 * (whether it is a template, when it expires) in one batch, auditing a
 * change. Returns the settings it now has, `"transferring"` while a
 * transfer moves it, `"exporting"` while an export holds it (nothing
 * changed), or undefined when the repository is not active or no
 * longer belongs to `repo.ownerId` (the owner the caller was authorized for). This isolate forgets the repository's name at
 * once; others see the change within the cache's bound.
 */
export async function updateDirectorySettings(
  env: Env,
  repo: Pick<RepoEntry, "id" | "ownerId" | "ownerHandle" | "name">,
  change: { readonly isTemplate?: boolean; readonly expiresAt?: number | null },
  options: {
    actorId: string;
    /** The agents acting for `actorId` (a delegated token's act chain), for the audit row. */
    act?: readonly string[];
    requestId?: string;
    metrics?: Metrics;
  },
): Promise<Pick<RepoEntry, "isTemplate" | "expiresAt"> | "transferring" | "exporting" | undefined> {
  const db = env.DIRECTORY;
  const now = clock();
  // ?2 and ?3 are the new values, or null and 0 to keep the column.
  const template = change.isTemplate === undefined ? null : change.isTemplate ? 1 : 0;
  const expiry = change.expiresAt === undefined ? 0 : 1;
  const next = `coalesce(?2, is_template)`;
  const nextExpiry = `CASE WHEN ?3 THEN ?4 ELSE expires_at END`;
  const changed = `(is_template <> ${next} OR expires_at IS NOT ${nextExpiry})`;
  // ?8: the owner the caller was authorized for; ?5: the caller's clock, for the export marker.
  const active = `state = 'active' AND ${NOT_TRANSFERRING} AND owner_id = ?8 AND ${notExporting(5)}`;
  options.metrics?.count("d1.query", { db: "directory", op: "repo_settings" }, 4);
  const [pending, , , current] = await db.batch<{
    is_template: number;
    expires_at: number | null;
    transferring: number;
    exporting: number;
  }>([
    db.prepare(TRANSFERRING).bind(repo.id),
    db
      .prepare(
        `INSERT INTO audit_log (at, actor_id, act_chain, action, target_id, details, request_id)
         SELECT ?5, ?6, ?9, 'repo.settings', id,
           json_object('is_template', ${next}, 'expires_at', ${nextExpiry}), ?7 FROM repos
         WHERE id = ?1 AND ${active} AND ${changed}`,
      )
      .bind(
        repo.id,
        template,
        expiry,
        change.expiresAt ?? null,
        now,
        options.actorId,
        options.requestId ?? null,
        repo.ownerId,
        actChain(options.act),
      ),
    db
      .prepare(
        `UPDATE repos SET is_template = ${next}, expires_at = ${nextExpiry},
           updated_at = ?5, ${CLEAR_EXPORT_MARKER}
         WHERE id = ?1 AND ${active} AND ${changed}`,
      )
      .bind(repo.id, template, expiry, change.expiresAt ?? null, now, null, null, repo.ownerId),
    db
      .prepare(
        `SELECT is_template, expires_at, ${changed} AND NOT ${notExporting(5)} AS exporting
         FROM repos WHERE id = ?1 AND state = 'active' AND owner_id = ?6`,
      )
      .bind(repo.id, template, expiry, change.expiresAt ?? null, now, repo.ownerId),
  ]);
  if (pending?.results[0]?.transferring) return "transferring";
  const row = current?.results[0];
  if (row?.exporting) return "exporting";
  forgetResolved(repo.ownerHandle, repo.name);
  return row && { isTemplate: row.is_template === 1, expiresAt: row.expires_at };
}

export const visibilityHooks: {
  queued?: (repoId: string) => void;
  beforeObjectCommit?: (repoId: string) => Promise<void>;
  /** In the object's commit transaction. */
  duringObjectCommit?: (repoId: string) => void;
  afterObjectCommit?: (repoId: string) => Promise<void>;
  /** Before the directory is put back to what the object has, after a change did not commit. */
  beforeRollback?: (repoId: string) => Promise<void>;
} = {};

export interface VisibilityState {
  readonly visibility: RepoEntry["visibility"];
  readonly gen: number;
}

/** A visibility as a repository object copies it: with its restore generation (`epochGen`). */
export interface VisibilityCopy extends VisibilityState {
  readonly epoch: number;
}

/** True while no restore of the object has outdated `?epoch`, the copy's generation. */
const OF_CURRENT_EPOCH = (repo: string, epoch: string) =>
  `coalesce((SELECT epoch_gen FROM source_epochs WHERE source_id = ${repo}), 0) <= ${epoch}`;

/**
 * Copies the repository object's visibility to the directory, unless the
 * directory has a newer one (a higher count) or a restore of the object
 * has since outdated the copy's generation (one landing late from the
 * history it replaced, whose counts the restored object may reuse); at
 * the same count the
 * object's wins, which repairs a copy left by a change that failed between
 * the two writes. When the copy leaves the repository not public, every
 * runner of its owner (as the directory has it now) searches again: its
 * queued jobs may have become claimable. Answers whether the directory
 * holds it now: it took it, or already had this visibility at the copy's
 * count or a later one. Cached entries keep the visibility they were read
 * with for their bound: no access is decided from an entry's visibility.
 */
export async function syncDirectoryVisibility(
  env: Env,
  repoId: string,
  state: VisibilityCopy,
  metrics?: Metrics,
): Promise<boolean> {
  const db = env.DIRECTORY;
  metrics?.count("d1.query", { db: "directory", op: "repo_visibility" }, 2);
  const [updated] = await db.batch([
    db
      .prepare(
        `UPDATE repos SET visibility = ?2, visibility_gen = ?3, updated_at = ?4
         WHERE id = ?1 AND (visibility_gen < ?3 OR (visibility_gen = ?3 AND visibility <> ?2))
           AND ${OF_CURRENT_EPOCH("?1", "?5")}`,
      )
      .bind(repoId, state.visibility, state.gen, clock(), state.epoch),
    db
      .prepare(
        `INSERT INTO ci_dispatch (account_id, tasks_version)
         SELECT owner_id, 1 FROM repos
         WHERE id = ?1 AND visibility <> 'public' AND visibility_gen = ?2 AND changes() > 0
         ON CONFLICT (account_id) DO UPDATE SET tasks_version = tasks_version + 1`,
      )
      .bind(repoId, state.gen),
  ]);
  if ((updated?.meta.changes ?? 0) > 0) return true;
  metrics?.count("d1.query", { db: "directory", op: "repo_visibility" });
  const held = await db
    .prepare("SELECT visibility, visibility_gen FROM repos WHERE id = ?1")
    .bind(repoId)
    .first<{ visibility: string; visibility_gen: number }>();
  return held?.visibility === state.visibility && held.visibility_gen >= state.gen;
}

/**
 * Before the repository object makes a repository public: the directory
 * says public first, at `gen`, the count the object reserved for the
 * change (`reserveVisibilityChange`), so what holds back for a public
 * repository (runner claims, CI secrets scoped to private repositories)
 * does so before anyone else may read it, and no late copy of an earlier
 * change (a lower count, or a restore generation outdated) takes it back
 * meanwhile. Answers whether it took: a directory at `gen` or newer, or a
 * restore since `epoch`, changes nothing, and the object does not make it
 * public. Should the object not take the change, `syncDirectoryVisibility`
 * with what it has (at `gen`) puts it back.
 */
export async function holdBackAsPublic(
  env: Env,
  repoId: string,
  gen: number,
  epoch: number,
  metrics?: Metrics,
): Promise<boolean> {
  metrics?.count("d1.query", { db: "directory", op: "repo_visibility" });
  const held = await env.DIRECTORY.prepare(
    `UPDATE repos SET visibility = 'public', visibility_gen = ?2, updated_at = ?3
     WHERE id = ?1 AND visibility_gen < ?2 AND ${OF_CURRENT_EPOCH("?1", "?4")}`,
  )
    .bind(repoId, gen, clock(), epoch)
    .run();
  return held.meta.changes > 0;
}

/** Access git asks for: fetch and clone read the contents, push writes them. */
export type RepoAccess = "read" | "write";

export const GIT_PERMISSION = {
  read: "contents:read",
  write: "contents:write",
} as const satisfies Record<RepoAccess, RepoPermission>;

type Caller = Pick<TokenRecord, "principalId" | "principalType" | "scopes" | "repoIds"> &
  Partial<Pick<TokenRecord, "ceilingIds">>;

/** The decision for `role` on the repository, with the token's own limits (type, scopes, repository list). */
export function allowedWithRole(
  auth: Caller,
  repo: Pick<RepoEntry, "id">,
  permission: RepoPermission,
  role: RepoRole | null,
): boolean {
  return evaluate({
    permission,
    actorType: auth.principalType,
    // Instance administration gives no repository role.
    rights: { isInstanceAdmin: false, accountRole: null, repoRole: role },
    token: { scopes: auth.scopes, repoIds: auth.repoIds },
    repoId: repo.id,
  }).allow;
}

export type AuthorizationResult =
  | { readonly allowed: false }
  | { readonly allowed: true; readonly role: RepoRole | null; readonly read?: RepoReadResult };

export async function authorizeWithRole(
  env: Env,
  auth: Caller,
  repo: Pick<RepoEntry, "id" | "ownerId">,
  permission: RepoPermission,
  metrics?: Metrics,
  options: {
    readonly publicRead?: PublicReads | undefined;
    readonly read?: RepoRead | undefined;
  } = {},
): Promise<AuthorizationResult> {
  // The token's limits need no call: no role widens them.
  if (!allowedWithRole(auth, repo, permission, "admin")) return { allowed: false };
  const purpose = PERMISSIONS[permission].writes ? "write" : "read";
  const asPublic = purpose === "read" ? options.publicRead : undefined;
  const publicGens: number[] = [];
  let read: RepoReader["read"];
  const request =
    !options.read || auth.ceilingIds?.length || !allowedWithRole(auth, repo, permission, "read")
      ? undefined
      : options.read;
  let heldRole: RepoRole | null = "admin";
  const narrowRole = (role: RepoRole | null) => {
    if (role === null) heldRole = null;
    else if (heldRole !== null && REPO_ROLES.indexOf(role) < REPO_ROLES.indexOf(heldRole))
      heldRole = role;
  };
  const roleFor = async (principalId: string): Promise<RepoRole | null> => {
    if (!asPublic) {
      const role = await roleOf(env, repo, principalId, purpose, metrics);
      narrowRole(role);
      return role;
    }
    const reader = await readerOf(env, repo, principalId, metrics, request);
    read = reader?.read;
    if (reader === null) {
      narrowRole(null);
      return null;
    }
    if ("role" in reader) {
      narrowRole(reader.role);
      return reader.role;
    }
    publicGens.push(reader.publicGen);
    narrowRole(null);
    return "read";
  };
  if (!allowedWithRole(auth, repo, permission, await roleFor(auth.principalId)))
    return { allowed: false };
  for (const owner of new Set(auth.ceilingIds ?? [])) {
    if (owner === auth.principalId) continue;
    if (!allowedWithRole(auth, repo, permission, await roleFor(owner))) return { allowed: false };
  }
  for (const gen of publicGens) asPublic?.admit(repo.id, gen);
  chargeRepositoryOwner(repo.ownerId);
  if (read && "failed" in read) throw new Error("Repository read failed");
  return { allowed: true, role: heldRole, ...(read && { read }) };
}

/**
 * Whether a token may use `permission` on one of its principal's own
 * repositories (a user's own listing): no snapshot is needed. Any other
 * repository goes through `authorize`.
 */
export function canAccessOwn(
  auth: Caller,
  repo: Pick<RepoEntry, "id" | "ownerId">,
  permission: RepoPermission,
): boolean {
  return (
    ownsUserAccount(auth.principalId, repo.ownerId) &&
    // An agent acting is capped by its owner: only the user's own agents act on its own outright.
    (auth.ceilingIds ?? []).every((owner) => owner === auth.principalId) &&
    allowedWithRole(auth, repo, permission, "admin")
  );
}

/**
 * Which of the principal's own repositories `entries` a token may use
 * `permission` on: for the user itself and its own agents, at once
 * (`canAccessOwn`); for an agent of another owner acting for the user,
 * each one as `authorize` decides (the owner's role caps it).
 */
export async function ownAccessible<T extends Pick<RepoEntry, "id" | "ownerId">>(
  env: Env,
  auth: Caller,
  entries: readonly T[],
  permission: RepoPermission,
  metrics?: Metrics,
): Promise<T[]> {
  if ((auth.ceilingIds ?? []).every((owner) => owner === auth.principalId))
    return entries.filter((entry) => canAccessOwn(auth, entry, permission));
  const allowed = await Promise.all(
    entries.map((entry) => authorize(env, auth, entry, permission, metrics)),
  );
  return entries.filter((_, i) => allowed[i]);
}

/**
 * The repositories of the principal's own (user) account a listing may
 * show to `auth`: its token's repository list, narrowed, for an agent of
 * another owner acting for the user, to those every such owner
 * collaborates on (in a user's account, the only roles another principal
 * holds; an organization holds none there). In the query, so neither a
 * page nor its cursor names one it may not see.
 */
export async function ownListable(
  env: Env,
  auth: Caller,
  metrics?: Metrics,
): Promise<readonly string[] | null> {
  let ids: readonly string[] | null = auth.repoIds;
  for (const owner of new Set(auth.ceilingIds ?? [])) {
    if (owner === auth.principalId) continue;
    metrics?.count("do.request", { class: "OrgDO", method: "collaboratorRepos" });
    const theirs: string[] =
      principalTypeOf(owner) === "user"
        ? await env.ORG.getByName(auth.principalId).collaboratorRepos(owner, "read")
        : [];
    ids = ids === null ? theirs : ids.filter((id) => theirs.includes(id));
  }
  return ids;
}

/**
 * Whether a token may use `permission` on a repository: the token's own
 * limits, then the principal's role there, then, for an agent acting
 * (with its own token, or for a user under a delegation grant), each
 * agent's owner's role: an agent never exceeds its owner. The owner of a
 * user's account administers it outright; anyone else's role, and
 * everyone's on an organization's repository, comes from the repository
 * object's ACL snapshot (a write from one pulled within its window; fail
 * closed). The owner is taken from `repo` only when it was read from the
 * directory's primary just now (a transfer may have replaced a cached
 * one); else the repository object, which knows its owner, decides.
 * `publicRead` (a public read: an operation that declares it, or a git
 * fetch): a public repository gives a principal without a role `read`, as
 * its object has the visibility now (never a cached entry's), and the
 * repository joins `publicRead` at its object's count of visibility changes
 * (see `PublicReads`). An anonymous read comes here as the public reader
 * (`asPublicReader`), whose role is never looked up, so only this way.
 */
export async function authorize(
  env: Env,
  auth: Caller,
  repo: Pick<RepoEntry, "id" | "ownerId">,
  permission: RepoPermission,
  metrics?: Metrics,
  options: { readonly publicRead?: PublicReads | undefined } = {},
): Promise<boolean> {
  return (await authorizeWithRole(env, auth, repo, permission, metrics, options)).allowed;
}

/**
 * `principalId`'s role on `repo` for `purpose`, as `authorize` reads it
 * (null: none, or no answer).
 */
async function roleOf(
  env: Env,
  repo: Pick<RepoEntry, "id" | "ownerId">,
  principalId: string,
  purpose: "read" | "write",
  metrics?: Metrics,
): Promise<RepoRole | null> {
  if (isPublicReader(principalId)) return null;
  // Only from an answer that names the owner for sure; else the repository object decides.
  if (currentOwner.has(repo) && principalId === repo.ownerId) return "admin";
  metrics?.count("do.request", { class: "RepoDO", method: "roleOf" });
  try {
    return await env.REPO.getByName(repo.id).roleOf(principalId, purpose, repo.ownerId);
  } catch {
    // The repository object could not answer: deny (fail closed).
    return null;
  }
}

/** How `principalId` may read `repo` (`RepoDO.readerOf`), as `authorize` reads it. */
async function readerOf(
  env: Env,
  repo: Pick<RepoEntry, "id" | "ownerId">,
  principalId: string,
  metrics?: Metrics,
  request?: RepoRead,
): Promise<RepoReader | null> {
  if (currentOwner.has(repo) && principalId === repo.ownerId) return { role: "admin" };
  metrics?.count("do.request", { class: "RepoDO", method: "readerOf" });
  try {
    return await env.REPO.getByName(repo.id).readerOf(principalId, repo.ownerId, request);
  } catch {
    if (request) {
      const access = await readerOf(env, repo, principalId, metrics);
      return access && { ...access, read: { failed: true } };
    }
    const role = await roleOf(env, repo, principalId, "read", metrics);
    return role === null ? null : { role };
  }
}

/** Every repository starts with HEAD at this branch; the branch exists after the first push. */
export const INITIAL_BRANCH = "main";

/**
 * The default branch a repository reports: the branch its symbolic HEAD
 * names (an import or a fork takes the source's), or the initial branch
 * when HEAD is unset or names something other than a branch.
 */
export function defaultBranchOf(headTarget: string | null): string {
  const prefix = "refs/heads/";
  return headTarget?.startsWith(prefix) && headTarget.length > prefix.length
    ? headTarget.slice(prefix.length)
    : INITIAL_BRANCH;
}
