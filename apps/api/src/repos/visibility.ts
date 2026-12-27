import type { Input, Output, setRepoVisibility } from "@fyrden/api-contract";
import { repoFor } from "../git/chunked/operations.js";
import { type OpContext, OperationError } from "../ops/execute.js";
import { defaultBranchOf, forgetResolved } from "./directory.js";
import { repoOutput, starCounts, visibleParents } from "./output.js";

const notFound = (input: { owner: string; repo: string }) =>
  new OperationError(
    404,
    "repo_not_found",
    `No repository ${input.owner}/${input.repo} was found.`,
  );

/**
 * The `repos.visibility.set` operation: the repository object commits the
 * change and copies it to the directory (`RepoDO.setVisibility`). A fork
 * stays private.
 */
export async function setRepoVisibilityOperation(
  ctx: OpContext,
  input: Input<typeof setRepoVisibility>,
): Promise<Output<typeof setRepoVisibility>> {
  const { env, auth, metrics } = ctx;
  const entry = await repoFor(ctx, input.owner, input.repo, "administration:write");
  if (input.visibility === "public" && entry.parentId !== null)
    throw new OperationError(409, "fork_stays_private", "A fork can't be made public.");
  const stub = env.REPO.getByName(entry.id);
  const actor = {
    principal: auth.principalId,
    tokenId: auth.id,
    grantId: auth.grantId,
    actChain: auth.act,
    requestId: ctx.requestId ?? null,
    via: "api" as const,
  };
  metrics.count("do.request", { class: "RepoDO", method: "setVisibility" });
  const set = await stub.setVisibility({ visibility: input.visibility, actor });
  if (!set.ok) {
    if (set.code === "repo_not_found") throw notFound(input);
    if (set.code === "visibility_sync_pending")
      throw new OperationError(503, set.code, set.error, undefined, undefined, 1);
    throw new OperationError(set.status, set.code, set.error);
  }
  if (!set.value.synced)
    throw new OperationError(
      503,
      "visibility_sync_pending",
      `The repository is ${set.value.visibility} now; the directory has not caught up. Send the same change again, with a new key, to finish it.`,
      undefined,
      undefined,
      1,
    );
  forgetResolved(entry.ownerHandle, entry.name);
  metrics.count("do.request", { class: "RepoDO", method: "details" });
  const [details, parents, stars] = await Promise.all([
    stub.details(),
    visibleParents(env, auth, [entry], metrics),
    starCounts(env.DIRECTORY.withSession("first-primary"), [entry.id], metrics),
  ]);
  return repoOutput(
    { ...entry, visibility: set.value.visibility },
    {
      stars: stars.get(entry.id) ?? 0,
      defaultBranch: defaultBranchOf(details.headTarget),
      description: details.description,
      parentVisible: parents.has(entry.parentId ?? ""),
    },
  );
}
