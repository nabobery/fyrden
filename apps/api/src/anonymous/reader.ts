import type { TokenRecord } from "@fyrden/adapters-cloudflare/auth";
import type { RepoPermission } from "@fyrden/domain";

/** The principal id an anonymous public read runs as: it names no principal (every one has a typed prefix). */
export const PUBLIC_READER_ID = "anonymous";

export const isPublicReader = (principalId: string) => principalId === PUBLIC_READER_ID;

const PUBLIC_READER_SCOPES: readonly RepoPermission[] = [
  "metadata:read",
  "contents:read",
  "issues:read",
  "pull_requests:read",
  "statuses:read",
];

/**
 * Security: whom an anonymous public read runs as. Its id names no
 * principal, so it holds no role on any repository (role lookups skip it)
 * and `authorize` lets it read one only as a public read (`PublicReads`);
 * its scopes allow reads alone, so no write is ever authorized for it.
 */
export function publicReader(): TokenRecord {
  return {
    id: PUBLIC_READER_ID,
    type: "pat",
    principalId: PUBLIC_READER_ID,
    principalType: "user",
    principalHandle: null,
    isInstanceAdmin: false,
    lifecycleGen: 0,
    scopes: [...PUBLIC_READER_SCOPES],
    repoIds: null,
    expiresAt: Number.MAX_SAFE_INTEGER,
    lastUsedAt: null,
    act: [],
    grantId: null,
    ceilingIds: [],
    audience: null,
    dpopJkt: null,
    requiresDpop: false,
  };
}

/** Whose own reactions an answer marks: the caller's, or nobody's for the public reader. */
export const viewerOf = (auth: { readonly principalId: string }) =>
  isPublicReader(auth.principalId) ? undefined : auth.principalId;
