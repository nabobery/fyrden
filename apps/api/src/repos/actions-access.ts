import type {
  getRepoActionsAccess,
  Input,
  Output,
  setRepoActionsAccess,
} from "@fyrden/api-contract";
import { type ActionsAccessLevel, actionsAccessFits } from "@fyrden/domain";
import { repoFor } from "../git/chunked/operations.js";
import { type OpContext, OperationError } from "../ops/execute.js";
import { clock } from "../services.js";
import { actChain, NOT_TRANSFERRING, TRANSFERRING } from "./directory.js";

/** A test seam: between the access decision and the write. */
export const actionsAccessHooks: { afterAuthorize?: () => Promise<void> } = {};

const notFound = (owner: string, repo: string) =>
  new OperationError(404, "repo_not_found", `No repository ${owner}/${repo} was found.`);

export async function getRepoActionsAccessOperation(
  ctx: OpContext,
  input: Input<typeof getRepoActionsAccess>,
): Promise<Output<typeof getRepoActionsAccess>> {
  const entry = await repoFor(ctx, input.owner, input.repo, "administration:read");
  ctx.metrics.count("d1.query", { db: "directory", op: "repo_actions_access" });
  const row = await ctx.env.DIRECTORY.withSession("first-primary")
    .prepare("SELECT actions_access FROM repos WHERE id = ? AND state = 'active'")
    .bind(entry.id)
    .first<{ actions_access: ActionsAccessLevel }>();
  if (!row) throw notFound(input.owner, input.repo);
  return { access_level: row.actions_access };
}

/**
 * One batch: the change is audited and written only while the repository is
 * active, not moving, and still owned by the owner the caller was
 * authorized for, so the level checked against that owner's type is the
 * level stored for it.
 */
export async function setRepoActionsAccessOperation(
  ctx: OpContext,
  input: Input<typeof setRepoActionsAccess>,
): Promise<Output<typeof setRepoActionsAccess>> {
  const { env, auth, metrics } = ctx;
  const entry = await repoFor(ctx, input.owner, input.repo, "administration:write");
  if (!entry.ownerType)
    throw new Error(`repository ${entry.id} was resolved without its owner type`);
  if (!actionsAccessFits(input.access_level, entry.ownerType))
    throw new OperationError(
      422,
      "invalid_access_level",
      entry.ownerType === "org"
        ? "An organization's repository takes `none` or `organization`."
        : "A user's repository takes `none` or `user`.",
    );
  await actionsAccessHooks.afterAuthorize?.();
  const db = env.DIRECTORY;
  const now = clock();
  const active = `id = ?1 AND state = 'active' AND ${NOT_TRANSFERRING} AND owner_id = ?3`;
  metrics.count("d1.query", { db: "directory", op: "repo_actions_access_set" }, 3);
  const [pending, , updated] = await db.batch<{ transferring?: number; id?: string }>([
    db.prepare(TRANSFERRING).bind(entry.id),
    db
      .prepare(
        `INSERT INTO audit_log (at, actor_id, act_chain, action, target_id, details, request_id)
         SELECT ?4, ?5, ?6, 'repo.actions_access', id,
           json_object('from', actions_access, 'to', ?2), ?7 FROM repos
         WHERE ${active} AND actions_access <> ?2`,
      )
      .bind(
        entry.id,
        input.access_level,
        entry.ownerId,
        now,
        auth.principalId,
        actChain(auth.act),
        ctx.requestId ?? null,
      ),
    db
      .prepare(
        `UPDATE repos SET actions_access = ?2,
           updated_at = CASE WHEN actions_access <> ?2 THEN ?4 ELSE updated_at END
         WHERE ${active} RETURNING id`,
      )
      .bind(entry.id, input.access_level, entry.ownerId, now),
  ]);
  if (pending?.results[0]?.transferring)
    throw new OperationError(
      409,
      "repo_transferring",
      "The repository is being transferred; its settings change once it lands.",
    );
  if (!updated?.results[0]) throw notFound(input.owner, input.repo);
  return null;
}
