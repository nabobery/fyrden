import type { createRef, deleteRef, Input, Output } from "@fyrden/api-contract";
import type { RefWriteResult } from "../do/repo/ref-writes.js";
import { repoFor } from "../git/chunked/operations.js";
import { type OpContext, OperationError } from "../ops/execute.js";

/*
 * Branches and tags created and deleted through the API. The Worker checks
 * `contents:write` on the repository; its object makes the update through
 * the push path, where the token is checked again at the commit point.
 */

async function writeRef(
  ctx: OpContext,
  input: { readonly owner: string; readonly repo: string },
  ref: string,
  sha: string | null,
): Promise<RefWriteResult> {
  const entry = await repoFor(ctx, input.owner, input.repo, "contents:write");
  ctx.metrics.count("do.request", { class: "RepoDO", method: "writeRef" });
  const result = await ctx.env.REPO.getByName(entry.id).writeRef({
    principal: ctx.auth.principalId,
    tokenId: ctx.auth.id,
    grantId: ctx.auth.grantId,
    repoId: entry.id,
    requestId: ctx.requestId ?? null,
    ref,
    sha,
  });
  if (!result.ok) throw new OperationError(result.status, result.code, result.error);
  return result.value;
}

export async function createRefOperation(
  ctx: OpContext,
  input: Input<typeof createRef>,
): Promise<Output<typeof createRef>> {
  const created = await writeRef(ctx, input, input.ref, input.sha);
  return { ref: created.ref, object: { type: "commit", sha: created.sha } };
}

export async function deleteRefOperation(
  ctx: OpContext,
  input: Input<typeof deleteRef>,
): Promise<Output<typeof deleteRef>> {
  await writeRef(ctx, input, `refs/${input.ref}`, null);
  return null;
}
