/**
 * The protected resources this deployment serves (RFC 8707 resource
 * indicators, RFC 9728 metadata): the REST API (with its raw files,
 * archives and chunked upload parts) and the MCP server. An access token
 * the authorization server issues names one of them as its audience and is
 * accepted only there; other tokens (personal access, git) have none.
 */
export const RESOURCES = ["api", "mcp"] as const;
export type Resource = (typeof RESOURCES)[number];

/** A resource's identifier: its URL on this deployment's origin. */
export const resourceUri = (origin: string, resource: Resource): string => `${origin}/${resource}`;

export function resourceOf(origin: string, uri: string): Resource | undefined {
  return RESOURCES.find((r) => resourceUri(origin, r) === uri);
}

/** Where a resource's RFC 9728 metadata is. */
export const resourceMetadataUri = (origin: string, resource: Resource): string =>
  `${origin}/.well-known/oauth-protected-resource/${resource}`;

/** Whether a token for `audience` (null: any of this deployment's) may be used at `resource`. */
export const audienceAllows = (audience: string | null, origin: string, resource: Resource) =>
  audience === null || audience === resourceUri(origin, resource);

/**
 * The `WWW-Authenticate` challenge of a 401 at `resource`, pointing clients
 * at its metadata; `scope`, the scopes the request needs (RFC 6750 §3).
 */
export function bearerChallenge(
  origin: string,
  resource: Resource,
  error?: string,
  scope?: string,
): string {
  const parts = [
    'Bearer realm="fyrden"',
    `resource_metadata="${resourceMetadataUri(origin, resource)}"`,
  ];
  if (error) parts.push(`error="${error}"`);
  if (scope) parts.push(`scope="${scope}"`);
  return parts.join(", ");
}

/**
 * The challenge of a 403 whose token lacks only `scope` (RFC 6750 §3.1),
 * at the same metadata as a 401's, for a client to authorize again with it.
 */
export const insufficientScopeChallenge = (origin: string, resource: Resource, scope: string) =>
  `Bearer error="insufficient_scope", scope="${scope}", resource_metadata="${resourceMetadataUri(origin, resource)}"`;
