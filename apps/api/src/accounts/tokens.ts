import {
  type MintInput,
  MintRefusedError,
  parseTokenRestrictions,
  TokenExpiredError,
} from "@fyrden/adapters-cloudflare/auth";
import type {
  createGitToken,
  createUserToken,
  Input,
  listUserTokens,
  Output,
  revokeUserToken,
} from "@fyrden/api-contract";
import { isScope, scopesAllow } from "@fyrden/domain";
import { decodeSeekCursor, encodeSeekCursor } from "../ops/cursor.js";
import { type OpContext, OperationError } from "../ops/execute.js";
import { tokenStore } from "../services.js";
import { issuerRefused } from "./lifecycle.js";

/** A user's own personal access and git tokens: listed, minted (never wider than the caller's), revoked. */

const DAY_MS = 24 * 60 * 60 * 1000;

type TokenRow = {
  id: string;
  type: "pat" | "git";
  scopes: string;
  repo_ids: string | null;
  created_at: number;
  expires_at: number;
  last_used_at: number | null;
  revoked_at: number | null;
  grant_id: string | null;
};

/** The `users.tokens.list` operation: newest first. */
export function listUserTokensOperation(
  ctx: OpContext,
  input: Input<typeof listUserTokens>,
): Promise<Output<typeof listUserTokens>> {
  return listTokensOf(ctx, ctx.auth.principalId, input);
}

/**
 * The personal access and git tokens of `principalId`, newest first: a
 * user's own and the git tokens agents acting for it minted under its
 * grants, or an agent's own for its owner. Never the token values.
 */
export async function listTokensOf(
  ctx: OpContext,
  principalId: string,
  input: { readonly per_page: number; readonly cursor?: string | undefined },
): Promise<Output<typeof listUserTokens>> {
  const before = decodeSeekCursor(input.cursor, "tok") ?? { at: Number.MAX_SAFE_INTEGER, id: "" };
  ctx.metrics.count("d1.query", { db: "directory", op: "user_tokens_list" });
  const { results } = await ctx.env.DIRECTORY.withSession("first-primary")
    .prepare(
      `SELECT id, type, scopes, repo_ids, created_at, expires_at, last_used_at, revoked_at,
         grant_id
       FROM tokens WHERE principal_id = ?1
         -- Its own, and git tokens an agent acting for it minted under a grant.
         AND (type = 'pat' AND grant_id IS NULL OR type = 'git')
         AND (created_at < ?2 OR (created_at = ?2 AND id < ?3))
       ORDER BY created_at DESC, id DESC LIMIT ?4`,
    )
    .bind(principalId, before.at, before.id, input.per_page + 1)
    .all<TokenRow>();
  const page = results.slice(0, input.per_page);
  const last = page.at(-1);
  return {
    tokens: page.map((row) => {
      const restrictions = parseTokenRestrictions(row.scopes, row.repo_ids);
      return {
        id: row.id,
        type: row.type,
        scopes: restrictions?.scopes ?? [],
        repositories: restrictions?.repoIds ?? null,
        created_at: row.created_at,
        expires_at: row.expires_at,
        last_used_at: row.last_used_at,
        revoked: row.revoked_at !== null,
        grant_id: row.grant_id,
      };
    }),
    next_cursor:
      results.length > input.per_page && last
        ? encodeSeekCursor({ at: last.created_at, id: last.id })
        : null,
  };
}

export function mintSource(auth: OpContext["auth"]): string | null {
  if (auth.type !== "ses") return auth.id;
  if (auth.sessionSourceId === undefined) throw issuerRefused();
  return auth.sessionSourceId;
}

export async function createUserTokenOperation(
  ctx: OpContext,
  input: Input<typeof createUserToken>,
): Promise<Output<typeof createUserToken>> {
  // Never wider than the token (or session) making it.
  const own = ctx.auth.scopes;
  const scopes = input.scopes.length === 0 ? own : input.scopes;
  if (!scopes.every((scope) => isScope(scope) && scopesAllow(own, scope)))
    throw new OperationError(403, "scope_exceeds_token", "The scopes exceed your token's.");
  const minted = await mintAs(
    ctx,
    {
      principalId: ctx.auth.principalId,
      type: input.type,
      scopes,
      repoIds: ctx.auth.repoIds,
      ttlMs: input.expires_in_days * DAY_MS,
      audit: {
        actorId: ctx.auth.principalId,
        ...(ctx.requestId !== undefined && { requestId: ctx.requestId }),
      },
    },
    issuerRefused,
  );
  return {
    id: minted.id,
    token: minted.token,
    type: input.type,
    scopes,
    expires_at: minted.expiresAt,
  };
}

/**
 * Mints a token `ctx` authorizes: only while the principal it was
 * authenticated as (its issuer) still holds (see `issuerHolds`), so a
 * user's request checked before their suspension mints nothing after it.
 * One whose minting token expired or whose issuer moved on meanwhile
 * answers as the token's own refusal would; one whose principal was
 * disabled meanwhile, `disabled`.
 */
export async function mintAs(
  ctx: OpContext,
  input: Omit<MintInput, "issuer" | "notAfter" | "sourceId">,
  disabled: () => OperationError,
  purpose: "derive" | "provision" = "derive",
): Promise<{ token: string; id: string; expiresAt: number }> {
  try {
    const provisionOther =
      purpose === "provision" &&
      ctx.auth.type !== "ses" &&
      input.principalId !== ctx.auth.principalId;
    const sourceId = provisionOther ? null : mintSource(ctx.auth);
    return await tokenStore(ctx.env, { defer: (p) => ctx.waitUntil(p), metrics: ctx.metrics }).mint(
      {
        ...input,
        sourceId,
        ...(sourceId !== null && { notAfter: ctx.auth.expiresAt }),
        issuer: { principalId: ctx.auth.principalId, gen: ctx.auth.lifecycleGen },
      },
    );
  } catch (error) {
    if (error instanceof TokenExpiredError)
      throw new OperationError(401, "token_expired", "Your token expired.");
    if (error instanceof MintRefusedError && error.who === "issuer") throw issuerRefused();
    if (error instanceof MintRefusedError) throw disabled();
    throw error;
  }
}

export async function createGitTokenOperation(
  ctx: OpContext,
  input: Input<typeof createGitToken>,
): Promise<Output<typeof createGitToken>> {
  const own = ctx.auth.scopes;
  // Git's scopes within the caller's: pushing if it may write, else fetching.
  const scopes = scopesAllow(own, "contents:write")
    ? ["contents:write"]
    : scopesAllow(own, "contents:read")
      ? ["contents:read"]
      : null;
  if (!scopes)
    throw new OperationError(403, "scope_exceeds_token", "Your token cannot read contents.");
  if (ctx.auth.type === "git")
    throw new OperationError(403, "forbidden", "A git token cannot mint another token.");
  const delegated = ctx.auth.grantId !== null;
  const minted = await mintAs(
    ctx,
    {
      principalId: ctx.auth.principalId,
      type: "git",
      scopes,
      repoIds: ctx.auth.repoIds,
      ttlMs: input.expires_in_minutes * 60_000,
      // The grant and the agents acting stay: revoking the grant stops it.
      ...(delegated && {
        delegation: { grantId: ctx.auth.grantId as string, act: ctx.auth.act },
      }),
      audit: {
        actorId: delegated ? (ctx.auth.act[0] as string) : ctx.auth.principalId,
        ...(delegated && { act: ctx.auth.act }),
        ...(ctx.requestId !== undefined && { requestId: ctx.requestId }),
      },
    },
    issuerRefused,
  );
  return {
    id: minted.id,
    token: minted.token,
    type: "git",
    scopes,
    expires_at: minted.expiresAt,
  };
}

/** The `users.tokens.revoke` operation: revoking again answers the same. */
export function revokeUserTokenOperation(
  ctx: OpContext,
  input: Input<typeof revokeUserToken>,
): Promise<Output<typeof revokeUserToken>> {
  return revokeTokenOf(ctx, ctx.auth.principalId, input.token_id);
}

/**
 * Revokes one of `principalId`'s own tokens (personal access or git), as
 * the caller: at once for writes, audited. A token of anyone else is not
 * found; revoking again answers the same.
 */
export async function revokeTokenOf(
  ctx: OpContext,
  principalId: string,
  tokenId: string,
): Promise<Output<typeof revokeUserToken>> {
  const row = await ctx.env.DIRECTORY.withSession("first-primary")
    .prepare(
      "SELECT revoked_at FROM tokens WHERE id = ? AND principal_id = ? AND type IN ('pat', 'git')",
    )
    .bind(tokenId, principalId)
    .first<{ revoked_at: number | null }>();
  if (!row) throw new OperationError(404, "token_not_found", `There is no token ${tokenId}.`);
  if (row.revoked_at === null)
    await tokenStore(ctx.env, { defer: (p) => ctx.waitUntil(p), metrics: ctx.metrics }).revoke(
      tokenId,
      {
        actorId: ctx.auth.principalId,
        ...(ctx.requestId !== undefined && { requestId: ctx.requestId }),
      },
    );
  return { id: tokenId, revoked: true };
}
