import type { Metrics } from "@fyrden/adapters-cloudflare/obs";
import type { getRepo, Output } from "@fyrden/api-contract";
import { authorize, findNetworkSource, findReposById, type RepoEntry } from "./directory.js";

/**
 * A repository as the API answers it: its directory entry and the details
 * its object holds. `parentVisible`: whether the caller may see the
 * repository it was forked from; otherwise `parent_id` is null (`fork`
 * still says it is one).
 */
export function repoOutput(
  repo: RepoEntry,
  details: {
    defaultBranch: string;
    description: string | null;
    parentVisible?: boolean;
    stars: number;
  },
): Output<typeof getRepo> {
  return {
    id: repo.id,
    owner: repo.ownerHandle,
    ...(repo.ownerType && { owner_type: repo.ownerType === "org" ? "Organization" : "User" }),
    name: repo.name,
    full_name: `${repo.ownerHandle}/${repo.name}`,
    visibility: repo.visibility,
    description: details.description,
    default_branch: details.defaultBranch,
    fork: repo.parentId !== null,
    is_template: repo.isTemplate,
    stargazers_count: details.stars,
    expires_at: repo.expiresAt,
    parent_id: details.parentVisible ? repo.parentId : null,
    created_at: repo.createdAt,
  };
}

/**
 * The repository a fork's network grew from (the one forked from no other),
 * by id, when the caller may see it (its metadata); null for a repository
 * forked from nothing, or a source gone or hidden from the caller.
 */
export async function networkSource(
  env: Env,
  auth: Parameters<typeof authorize>[1],
  repo: RepoEntry,
  metrics?: Metrics,
): Promise<string | null> {
  if (repo.parentId === null) return null;
  const source = await findNetworkSource(env, repo.networkId, metrics);
  if (!source || (auth.repoIds !== null && !auth.repoIds.includes(source.id))) return null;
  return (await authorize(env, auth, source, "metadata:read", metrics)) ? source.id : null;
}

/** Which of the parents of `repos` the caller may see (its metadata), by id. */
export function visibleParents(
  env: Env,
  auth: Parameters<typeof authorize>[1],
  repos: readonly RepoEntry[],
  metrics?: Metrics,
): Promise<Set<string>> {
  return visibleRepos(
    env,
    auth,
    repos.flatMap((r) => (r.parentId ? [r.parentId] : [])),
    metrics,
  );
}

/** Which of the repositories `ids` the caller may see (its metadata) with its own role, by id. */
export async function visibleRepos(
  env: Env,
  auth: Parameters<typeof authorize>[1],
  ids: readonly string[],
  metrics?: Metrics,
): Promise<Set<string>> {
  // Repositories a token's repository list leaves out are not looked up at all.
  const wanted = [...new Set(ids)].filter(
    (id) => auth.repoIds === null || auth.repoIds.includes(id),
  );
  if (wanted.length === 0) return new Set();
  const found = await findReposById(env, wanted, metrics);
  const allowed = await Promise.all(
    found.map((repo) => authorize(env, auth, repo, "metadata:read", metrics)),
  );
  return new Set(found.filter((_, i) => allowed[i]).map((r) => r.id));
}

/** How many enabled users starred each of `ids`, in one query (a repository no one starred is absent). */
export async function starCounts(
  directory: D1DatabaseSession,
  ids: readonly string[],
  metrics?: Metrics,
): Promise<Map<string, number>> {
  if (ids.length === 0) return new Map();
  metrics?.count("d1.query", { db: "directory", op: "star_counts" });
  const { results } = await directory
    .prepare(
      `SELECT s.repo_id, count(*) AS n FROM stars s JOIN principals p ON p.id = s.user_id
     WHERE s.repo_id IN (SELECT value FROM json_each(?)) AND p.disabled_at IS NULL
     GROUP BY s.repo_id`,
    )
    .bind(JSON.stringify(ids))
    .all<{ repo_id: string; n: number }>();
  return new Map(results.map((r) => [r.repo_id, r.n]));
}
