import type {
  getRepoActionsAccess,
  Input,
  Output,
  setRepoActionsAccess,
} from "@fyrden/api-contract";
import { type ActionsAccessLevel, actionsAccessFits } from "@fyrden/domain";
import { type OpContext, OperationError } from "../ops/execute.js";
import { clock } from "../services.js";
import { actChain, NOT_TRANSFERRING, settledRepo, TRANSFERRING } from "./directory.js";

/** A test seam: between the access decision and the final read or write. */
export const actionsAccessHooks: { afterAuthorize?: () => Promise<void> } = {};

const TRANSFERRING_MESSAGE =
  "The repository is being transferred, or was transferred after this request was authorized. Once any active transfer ends, look the repository up again (its owner may have changed) and retry, with a new Idempotency-Key if the request had one: the same key answers this refusal again.";

/**
 * In a statement on `repos`, with the repository's id as ?1, the owner the
 * caller was authorized for as ?2 and the last transfer it read as ?3: the
 * repository is still as authorized (active, not moving, same owner, no
 * transfer since, so not one that went away and came back).
 */
const AS_AUTHORIZED = `id = ?1 AND state = 'active' AND ${NOT_TRANSFERRING} AND owner_id = ?2
  AND (SELECT transfer_id FROM repo_transfers WHERE repo_transfers.repo_id = repos.id) IS ?3`;

const settled = (
  ctx: OpContext,
  owner: string,
  repo: string,
  permission: "administration:read" | "administration:write",
) =>
  settledRepo(ctx.env, ctx.auth, owner, repo, permission, {
    transferring: TRANSFERRING_MESSAGE,
    metrics: ctx.metrics,
  });

const notFound = (owner: string, repo: string) =>
  new OperationError(404, "repo_not_found", `No repository ${owner}/${repo} was found.`);

export async function getRepoActionsAccessOperation(
  ctx: OpContext,
  input: Input<typeof getRepoActionsAccess>,
): Promise<Output<typeof getRepoActionsAccess>> {
  const entry = await settled(ctx, input.owner, input.repo, "administration:read");
  await actionsAccessHooks.afterAuthorize?.();
  ctx.metrics.count("d1.query", { db: "directory", op: "repo_actions_access" });
  const row = await ctx.env.DIRECTORY.withSession("first-primary")
    .prepare(`SELECT actions_access FROM repos WHERE ${AS_AUTHORIZED}`)
    .bind(entry.id, entry.ownerId, entry.lastTransfer)
    .first<{ actions_access: ActionsAccessLevel }>();
  if (!row) throw notFound(input.owner, input.repo);
  return { access_level: row.actions_access };
}

/**
 * One batch: the change is audited and written only while the repository is
 * as the caller was authorized for it, so the level checked against that
 * owner's type is the level stored for it.
 */
export async function setRepoActionsAccessOperation(
  ctx: OpContext,
  input: Input<typeof setRepoActionsAccess>,
): Promise<Output<typeof setRepoActionsAccess>> {
  const { env, auth, metrics } = ctx;
  const entry = await settled(ctx, input.owner, input.repo, "administration:write");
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
  metrics.count("d1.query", { db: "directory", op: "repo_actions_access_set" }, 3);
  const [pending, , updated] = await db.batch<{ transferring?: number; id?: string }>([
    db.prepare(TRANSFERRING).bind(entry.id),
    db
      .prepare(
        `INSERT INTO audit_log (at, actor_id, act_chain, action, target_id, details, request_id)
         SELECT ?5, ?6, ?7, 'repo.actions_access', id,
           json_object('from', actions_access, 'to', ?4), ?8 FROM repos
         WHERE ${AS_AUTHORIZED} AND actions_access <> ?4`,
      )
      .bind(
        entry.id,
        entry.ownerId,
        entry.lastTransfer,
        input.access_level,
        now,
        auth.principalId,
        actChain(auth.act),
        ctx.requestId ?? null,
      ),
    db
      .prepare(
        `UPDATE repos SET actions_access = ?4,
           updated_at = CASE WHEN actions_access <> ?4 THEN ?5 ELSE updated_at END
         WHERE ${AS_AUTHORIZED} RETURNING id`,
      )
      .bind(entry.id, entry.ownerId, entry.lastTransfer, input.access_level, now),
  ]);
  if (pending?.results[0]?.transferring)
    throw new OperationError(409, "repo_transferring", TRANSFERRING_MESSAGE);
  if (!updated?.results[0]) throw notFound(input.owner, input.repo);
  return null;
}
