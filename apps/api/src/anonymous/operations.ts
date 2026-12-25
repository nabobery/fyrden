import type { getRepo, OperationDef } from "@fyrden/api-contract";
import { publicDetailsOf } from "../anonymous/access.js";
import { chargeRepositoryOwner } from "../costs/payer.js";
import {
  type AnonymousOpContext,
  type AnonymousOpHandler,
  OperationError,
} from "../ops/execute.js";
import { defaultBranchOf, resolveRepo } from "../repos/directory.js";
import { repoOutput, starCounts } from "../repos/output.js";

/**
 * `repos.get` for an anonymous caller, while the repository's object has it
 * public now: its visibility is never a cached directory entry's say. The
 * owner and name are the directory's, so they may lag a rename or transfer
 * by up to its cache bound. A private repository, a missing one and one
 * whose lookups fail answer the same 404.
 */
async function getPublicRepo(
  { env, log, metrics }: AnonymousOpContext,
  { owner, repo }: { owner: string; repo: string },
) {
  const notFound = new OperationError(
    404,
    "repo_not_found",
    `No repository ${owner}/${repo} was found.`,
  );
  let entry: Awaited<ReturnType<typeof resolveRepo>>;
  let stars: Map<string, number>;
  try {
    entry = await resolveRepo(env, owner, repo, { metrics });
    if (!entry) throw notFound;
    // Counted before the object says it is public: no star given after it was made private shows.
    stars = await starCounts(env, [entry.id], metrics);
  } catch (error) {
    if (error === notFound) throw notFound;
    log.warn("an anonymous repository lookup failed", {
      error: error instanceof Error ? error.message : String(error),
    });
    throw notFound;
  }
  const details = await publicDetailsOf(env, entry.id, metrics, log);
  if (!details) throw notFound;
  chargeRepositoryOwner(details.ownerId);
  return {
    ...repoOutput(
      { ...entry, visibility: "public" },
      {
        defaultBranch: defaultBranchOf(details.headTarget),
        description: details.description,
        parentVisible: false,
        stars: stars.get(entry.id) ?? 0,
      },
    ),
    source_id: null,
    permissions: { admin: false, maintain: false, push: false, triage: false, pull: true },
  };
}

export const ANONYMOUS_HANDLERS: Readonly<Record<string, AnonymousOpHandler<OperationDef>>> = {
  "repos.get": getPublicRepo satisfies AnonymousOpHandler<
    typeof getRepo
  > as AnonymousOpHandler<OperationDef>,
};
