import type {
  deleteRepoActionBinding,
  getRepoActionsAccess,
  Input,
  listRepoActionBindings,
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
  metrics.count("d1.query", { db: "directory", op: "repo_actions_access_set" }, 5);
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
    db
      .prepare(
        `UPDATE ci_pending_jobs SET dedicated_until = NULL
         WHERE account_id = ?2 AND repo_id = ?1 AND dedicated_until IS NOT NULL
           AND EXISTS (SELECT 1 FROM repos WHERE ${AS_AUTHORIZED} AND actions_access <> 'none')`,
      )
      .bind(entry.id, entry.ownerId, entry.lastTransfer),
    db
      .prepare(
        "UPDATE ci_dispatch SET tasks_version = tasks_version + 1 WHERE account_id = ? AND changes() > 0",
      )
      .bind(entry.ownerId),
  ]);
  if (pending?.results[0]?.transferring)
    throw new OperationError(409, "repo_transferring", TRANSFERRING_MESSAGE);
  if (!updated?.results[0]) throw notFound(input.owner, input.repo);
  return null;
}

/** The repository's action bindings, read on the primary while it is as the caller was authorized for it. */
export async function listRepoActionBindingsOperation(
  ctx: OpContext,
  input: Input<typeof listRepoActionBindings>,
): Promise<Output<typeof listRepoActionBindings>> {
  const entry = await settled(ctx, input.owner, input.repo, "administration:read");
  await actionsAccessHooks.afterAuthorize?.();
  const db = ctx.env.DIRECTORY.withSession("first-primary");
  ctx.metrics.count("d1.query", { db: "directory", op: "ci_action_bindings_list" }, 2);
  const [repo, rows] = await db.batch([
    db
      .prepare(`SELECT id FROM repos WHERE ${AS_AUTHORIZED}`)
      .bind(entry.id, entry.ownerId, entry.lastTransfer),
    db
      .prepare(
        `SELECT b.owner, b.name, b.bound_at, b.repo_id IS NULL AS github,
           CASE WHEN r.owner_id = ?2 AND r.state = 'active'
             AND NOT EXISTS (SELECT 1 FROM repo_transfers t
               WHERE t.repo_id = r.id AND t.step NOT IN ('done', 'failed'))
             AND o.handle = b.owner COLLATE NOCASE AND r.name = b.name COLLATE NOCASE
             AND (r.id = ?1 OR (r.actions_access = 'user' AND o.type = 'user')
               OR (r.actions_access = 'organization' AND o.type = 'org'))
           THEN r.id END AS repo_id
         FROM ci_action_bindings b LEFT JOIN repos r ON r.id = b.repo_id
           LEFT JOIN principals o ON o.id = r.owner_id
         WHERE b.consumer_repo_id = ?1 ORDER BY b.owner, b.name`,
      )
      .bind(entry.id, entry.ownerId),
  ]);
  if (!repo?.results[0]) throw notFound(input.owner, input.repo);
  // Security: only a repository the consumer's runs would use is named by its id.
  const bindings = (
    (rows?.results ?? []) as {
      owner: string;
      name: string;
      github: number;
      repo_id: string | null;
      bound_at: number;
    }[]
  ).map((b) => ({
    owner: b.owner,
    name: b.name,
    source: b.github
      ? ("github" as const)
      : b.repo_id === null
        ? ("unavailable" as const)
        : ("forge" as const),
    repository_id: b.repo_id,
    bound_at: b.bound_at,
  }));
  return { total_count: bindings.length, bindings };
}

/**
 * Clears one binding and audits it in one batch, only while the repository is as the caller
 * was authorized for it; answered alike whether or not there was one.
 */
export async function deleteRepoActionBindingOperation(
  ctx: OpContext,
  input: Input<typeof deleteRepoActionBinding>,
): Promise<Output<typeof deleteRepoActionBinding>> {
  const { env, auth, metrics } = ctx;
  const entry = await settled(ctx, input.owner, input.repo, "administration:write");
  await actionsAccessHooks.afterAuthorize?.();
  const db = env.DIRECTORY;
  // ?1 the repository, ?2 its owner, ?3 its last transfer, ?4 and ?5 the action's pair.
  const binding = `consumer_repo_id = ?1 AND owner = ?4 AND name = ?5
    AND EXISTS (SELECT 1 FROM repos WHERE ${AS_AUTHORIZED})`;
  metrics.count("d1.query", { db: "directory", op: "ci_action_bindings_delete" }, 4);
  const [pending, , , current] = await db.batch<{ transferring?: number; id?: string }>([
    db.prepare(TRANSFERRING).bind(entry.id),
    db
      .prepare(
        `INSERT INTO audit_log (at, actor_id, act_chain, action, target_id, details, request_id)
         SELECT ?6, ?7, ?8, 'repo.actions_binding_delete', ?1,
           json_object('owner', owner, 'name', name, 'repo_id', repo_id), ?9
         FROM ci_action_bindings WHERE ${binding}`,
      )
      .bind(
        entry.id,
        entry.ownerId,
        entry.lastTransfer,
        input.action_owner,
        input.action_repo,
        clock(),
        auth.principalId,
        actChain(auth.act),
        ctx.requestId ?? null,
      ),
    db
      .prepare(`DELETE FROM ci_action_bindings WHERE ${binding}`)
      .bind(entry.id, entry.ownerId, entry.lastTransfer, input.action_owner, input.action_repo),
    db
      .prepare(`SELECT id FROM repos WHERE ${AS_AUTHORIZED}`)
      .bind(entry.id, entry.ownerId, entry.lastTransfer),
  ]);
  if (pending?.results[0]?.transferring)
    throw new OperationError(409, "repo_transferring", TRANSFERRING_MESSAGE);
  if (!current?.results[0]) throw notFound(input.owner, input.repo);
  return null;
}
