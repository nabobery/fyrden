import { issuerHolds, type TokenRecord } from "@fyrden/adapters-cloudflare/auth";

/**
 * The credential a request was authenticated with, as a write that must
 * still hold when it lands checks it again (see `AUTHORITY_HOLDS`).
 * `principalId` and `lifecycleGen` are whose rights the credential uses
 * (for a delegated token, the user acted for) and that principal's
 * generation when the request was authenticated.
 */
export type CallerAuthority =
  | {
      readonly kind: "session";
      readonly sessionId: string;
      readonly principalId: string;
      readonly lifecycleGen: number;
    }
  | {
      readonly kind: "token";
      readonly tokenId: string;
      readonly principalId: string;
      readonly lifecycleGen: number;
    }
  | {
      readonly kind: "delegated";
      readonly tokenId: string;
      readonly grantId: string;
      readonly principalId: string;
      readonly lifecycleGen: number;
    };

export function callerAuthority(
  auth: Pick<TokenRecord, "id" | "type" | "principalId" | "lifecycleGen" | "grantId">,
): CallerAuthority {
  const holder = { principalId: auth.principalId, lifecycleGen: auth.lifecycleGen };
  if (auth.type === "ses") return { kind: "session", sessionId: auth.id, ...holder };
  if (auth.grantId !== null)
    return { kind: "delegated", tokenId: auth.id, grantId: auth.grantId, ...holder };
  return { kind: "token", tokenId: auth.id, ...holder };
}

/** The values `AUTHORITY_HOLDS` reads, bound in this order from its first parameter. */
export function authorityParams(
  authority: CallerAuthority,
): [kind: string, credentialId: string, grantId: string | null, principalId: string, gen: number] {
  switch (authority.kind) {
    case "session":
      return ["session", authority.sessionId, null, authority.principalId, authority.lifecycleGen];
    case "token":
      return ["token", authority.tokenId, null, authority.principalId, authority.lifecycleGen];
    case "delegated":
      return [
        "delegated",
        authority.tokenId,
        authority.grantId,
        authority.principalId,
        authority.lifecycleGen,
      ];
  }
}

/**
 * An SQL condition on the directory that holds while the caller's
 * authority (`authorityParams`, bound at `?from` to `?from+4`) is not
 * revoked at `now`, as authenticating it again would find: its session, or
 * its token, unrevoked and unexpired, and the two tokens it was minted from
 * unrevoked (their expiry bounded its own); its principal enabled at the
 * same lifecycle generation (a suspension since, even one lifted, refuses
 * it), with the owner of an agent's own token enabled; and a delegated
 * token's grant and its parent unrevoked, unexpired, with their agents and
 * those agents' owners enabled.
 *
 * Only revocation the directory holds. Not seen here: an account role
 * taken away meanwhile (the account's object holds roles; `memberships` is
 * its projection), and an owner requiring DPoP of its agents since the
 * request was authenticated (a presentation rule, not a revocation).
 */
export function AUTHORITY_HOLDS(from: number, now: string): string {
  const kind = `?${from}`;
  const credential = `?${from + 1}`;
  const grant = `?${from + 2}`;
  const principal = `?${from + 3}`;
  const gen = `?${from + 4}`;
  const live = (g: string) => `${g}.revoked_at IS NULL AND ${g}.expires_at > ${now}`;
  const grantChain = `EXISTS (SELECT 1 FROM grants g
      JOIN principals ga ON ga.id = g.agent_id JOIN principals gao ON gao.id = ga.owner_id
      LEFT JOIN grants pg ON pg.id = g.parent_id
      LEFT JOIN principals pga ON pga.id = pg.agent_id
      LEFT JOIN principals pgao ON pgao.id = pga.owner_id
    WHERE g.id = ${grant} AND ${live("g")} AND ga.disabled_at IS NULL AND gao.disabled_at IS NULL
      AND (g.parent_id IS NULL OR (pg.id IS NOT NULL AND pg.parent_id IS NULL AND ${live("pg")}
        AND pgao.id IS NOT NULL AND pga.disabled_at IS NULL AND pgao.disabled_at IS NULL)))`;
  return `(CASE ${kind}
    WHEN 'session' THEN ${grant} IS NULL AND EXISTS (SELECT 1 FROM sessions s
      WHERE s.id = ${credential} AND s.user_id = ${principal} AND ${live("s")})
    WHEN 'token' THEN ${grant} IS NULL AND EXISTS (SELECT 1 FROM tokens t
        LEFT JOIN tokens ts ON ts.id = t.source_id LEFT JOIN tokens tf ON tf.id = ts.source_id
      WHERE t.id = ${credential} AND t.principal_id = ${principal} AND t.grant_id IS NULL
        AND coalesce(t.revoked_at, ts.revoked_at, tf.revoked_at) IS NULL AND t.expires_at > ${now})
    WHEN 'delegated' THEN ${grant} IS NOT NULL AND EXISTS (SELECT 1 FROM tokens t
        LEFT JOIN tokens ts ON ts.id = t.source_id LEFT JOIN tokens tf ON tf.id = ts.source_id
      WHERE t.id = ${credential} AND t.principal_id = ${principal} AND t.grant_id = ${grant}
        AND coalesce(t.revoked_at, ts.revoked_at, tf.revoked_at) IS NULL AND t.expires_at > ${now})
      AND ${grantChain}
    ELSE 0 END AND ${issuerHolds(principal, gen)})`;
}
