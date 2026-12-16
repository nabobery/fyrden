import type { deleteUserPasskey, Input, listUserPasskeys, Output } from "@fyrden/api-contract";
import { LOGIN_POLICY, PASSKEY_REQUIRED } from "../auth/login.js";
import { type OpContext, OperationError } from "../ops/execute.js";
import { clock } from "../services.js";

type PasskeyRow = Output<typeof listUserPasskeys>["passkeys"][number];

/** The `users.passkeys.list` operation: oldest first. */
export async function listUserPasskeysOperation(
  ctx: OpContext,
  _input: Input<typeof listUserPasskeys>,
): Promise<Output<typeof listUserPasskeys>> {
  ctx.metrics.count("d1.query", { db: "directory", op: "passkeys_list" });
  const { results } = await ctx.env.DIRECTORY.withSession("first-primary")
    .prepare(
      `SELECT id, name, created_at, last_used_at FROM passkeys
       WHERE user_id = ? ORDER BY created_at, id LIMIT ?`,
    )
    .bind(ctx.auth.principalId, LOGIN_POLICY.maxPasskeysPerUser)
    .all<PasskeyRow>();
  return { passkeys: results };
}

export async function deleteUserPasskeyOperation(
  ctx: OpContext,
  input: Input<typeof deleteUserPasskey>,
): Promise<Output<typeof deleteUserPasskey>> {
  if (ctx.originHeader !== ctx.requestOrigin)
    throw new OperationError(403, "cross_origin", "Use Fyrden's own pages.");
  if (ctx.auth.sessionSourceId !== null)
    throw new OperationError(403, PASSKEY_REQUIRED.code, PASSKEY_REQUIRED.detail);
  const db = ctx.env.DIRECTORY;
  ctx.metrics.count("d1.query", { db: "directory", op: "passkey_delete" }, 2);
  // The audit row and the removal together: written only for a passkey of this user.
  const [, removed] = await db.batch([
    db
      .prepare(
        `INSERT INTO audit_log (at, actor_id, action, target_id, details, request_id)
         SELECT ?1, ?2, 'passkey.remove', ?3, NULL, ?4
         WHERE EXISTS (SELECT 1 FROM passkeys WHERE id = ?3 AND user_id = ?2)`,
      )
      .bind(clock(), ctx.auth.principalId, input.passkey_id, ctx.requestId ?? null),
    db
      .prepare("DELETE FROM passkeys WHERE id = ? AND user_id = ?")
      .bind(input.passkey_id, ctx.auth.principalId),
  ]);
  if ((removed?.meta.changes ?? 0) === 0)
    throw new OperationError(404, "passkey_not_found", "No such passkey of yours.");
  return null;
}
