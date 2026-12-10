import { SESSION_COOKIE } from "@fyrden/api-contract/session";
import { generateToken, hashToken, parseToken, secureRandomBytes } from "@fyrden/domain";
import { getCookie } from "hono/cookie";
import { chargeCredential } from "../costs/payer.js";
import { clock, newId } from "../services.js";
import type { OAuthContext } from "./params.js";

/**
 * Human sessions: a cookie (`fyrden_ses_…`, only its SHA-256 stored) that
 * names a signed-in user to the authorization server's consent step and,
 * later, the web UI. How a user signs in (and so gets one) is the login's
 * business; this is what everything else reads.
 */

export { SESSION_COOKIE };

/** Proposed. */
export const SESSION_POLICY = {
  ttlMs: 30 * 24 * 60 * 60 * 1000,
};

export interface SessionUser {
  readonly sessionId: string;
  readonly rootTokenId: string | null;
  readonly sourceTokenId: string | null;
  readonly userId: string;
  readonly handle: string;
  readonly isInstanceAdmin: boolean;
  /** The user's lifecycle generation (see `TokenRecord.lifecycleGen`). */
  readonly lifecycleGen: number;
  readonly expiresAt: number;
}

/** The signed-in user the request's session cookie names, if it is live and the user enabled. */
export async function sessionUser(c: OAuthContext): Promise<SessionUser | undefined> {
  const cookie = getCookie(c, SESSION_COOKIE);
  if (!cookie || !parseToken(cookie).ok || !cookie.startsWith("fyrden_ses_")) return undefined;
  const row = await c.env.DIRECTORY.withSession("first-primary")
    .prepare(
      `SELECT s.id, s.source_token_id, coalesce(t.root_source_id, s.source_token_id) AS root_id,
              s.user_id, p.handle, p.is_instance_admin, p.lifecycle_gen, s.expires_at
       FROM sessions s JOIN principals p ON p.id = s.user_id
       LEFT JOIN tokens t ON t.id = s.source_token_id
       WHERE s.token_hash = ? AND s.revoked_at IS NULL AND s.expires_at > ?
         AND p.type = 'user' AND p.disabled_at IS NULL`,
    )
    .bind(await hashToken(cookie), clock())
    .first<{
      id: string;
      root_id: string | null;
      source_token_id: string | null;
      user_id: string;
      handle: string;
      is_instance_admin: number;
      lifecycle_gen: number;
      expires_at: number;
    }>();
  if (!row) return undefined;
  chargeCredential({ principalId: row.user_id, principalType: "user", ceilingIds: [] });
  return {
    sessionId: row.id,
    sourceTokenId: row.source_token_id,
    rootTokenId: row.root_id,
    userId: row.user_id,
    handle: row.handle,
    isInstanceAdmin: row.is_instance_admin === 1,
    lifecycleGen: row.lifecycle_gen,
    expiresAt: row.expires_at,
  };
}

/**
 * Starts a session for `userId`, audited, if the user is still active at
 * `lifecycleGen` (the generation it was authenticated at: a suspension
 * since, even one lifted, refuses it); returns the cookie's value, shown
 * once, or undefined when refused.
 */
export async function startSession(
  env: Env,
  userId: string,
  lifecycleGen: number,
  audit: { readonly requestId?: string } & (
    | { readonly via: "passkey" }
    | { readonly via: "token"; readonly token: { id: string; expiresAt: number } }
  ),
): Promise<{ cookie: string; sessionId: string; expiresAt: number } | undefined> {
  const cookie = generateToken("ses", secureRandomBytes);
  const sessionId = newId("ses");
  const now = clock();
  const source = audit.via === "token" ? audit.token : null;
  const expiresAt = Math.min(now + SESSION_POLICY.ttlMs, source?.expiresAt ?? Infinity);
  if (expiresAt <= now) return undefined;
  const db = env.DIRECTORY;
  const [started] = await db.batch([
    db
      .prepare(
        `INSERT INTO sessions (id, token_hash, user_id, created_at, expires_at, source_token_id)
         SELECT ?1, ?2, ?3, ?4, ?5, ?7
         WHERE (?7 IS NULL OR EXISTS (SELECT 1 FROM tokens WHERE id = ?7 AND principal_id = ?3
           AND type = 'pat' AND revoked_at IS NULL AND expires_at >= ?5))
         AND EXISTS (SELECT 1 FROM principals
           WHERE id = ?3 AND type = 'user' AND lifecycle = 'active' AND lifecycle_gen = ?6)`,
      )
      .bind(
        sessionId,
        await hashToken(cookie),
        userId,
        now,
        expiresAt,
        lifecycleGen,
        source?.id ?? null,
      ),
    db
      .prepare(
        `INSERT INTO audit_log (at, actor_id, action, target_id, details, request_id)
         SELECT ?1, ?2, 'session.start', ?3, json_object('via', ?4), ?5
         WHERE EXISTS (SELECT 1 FROM sessions WHERE id = ?3)`,
      )
      .bind(now, userId, sessionId, audit.via, audit.requestId ?? null),
  ]);
  if ((started?.meta.changes ?? 0) === 0) return undefined;
  return { cookie, sessionId, expiresAt };
}
