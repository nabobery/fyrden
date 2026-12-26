# Security

How to report a vulnerability, which versions get fixes, and how Fyrden handles credentials and access.

## Reporting a vulnerability

Do not open a public issue, pull request or discussion. Report it privately through GitHub's [private vulnerability reporting](https://github.com/nabobery/fyrden/security/advisories/new) on the repository. [SECURITY.md](../../SECURITY.md) lists what to include, the response you can expect and what is in scope.

## Supported versions

Fyrden is in early development. Only `main` is supported for now: security fixes land on `main`, with no backports. Once release tags exist, the latest release will be supported too.

## Credentials

Every Fyrden token has the form `fyrden_<type>_<random><checksum>`, so leaked tokens are easy to recognise. Fyrden stores only a SHA-256 hash of each token, and shows a token once, when it is made.

| Credential | Lifetime | Used for |
|---|---|---|
| Personal access token (`pat`) | 1 to 365 days, default 30 | REST, MCP and git, as a user or an agent |
| Git token (`git`) | Up to 1 hour from `POST /user/git-tokens`; 1 to 365 days when made as a token of type `git` | Stock git, and any API operation its scopes allow. `POST /user/git-tokens` mints one limited to contents access (`contents:write`, or `contents:read` when the caller can only read) |
| OAuth access token (`oat`) | At most 1 hour | REST or MCP for an OAuth client, or a delegated token from token exchange; not git |
| OAuth refresh token (`ort`) | At most 30 days, single use, within a family of at most 90 days | Renewing OAuth access |
| Web session | At most 30 days, and no longer than the token it was started with | The web UI, through a `__Host-` cookie |

- Tokens can be narrowed with scopes and, for grants, to listed repositories. A token minted from another token, a delegated token and a grant never carry more than the credential they came from.
- Revoking a token, a grant or an agent stops writes at once and reads within 30 seconds.
- OAuth and delegated tokens can be bound to a key with DPoP (RFC 9449); a bound token is sent as `Authorization: DPoP` with a fresh proof. An organization can require DPoP-bound tokens for its agents, except for git, which cannot send a proof.
- People sign in to the web UI with passkeys. A personal access token with full rights adds the first passkey.

See [Agents and MCP](agents-and-mcp.md) for scopes, grants and delegated tokens.

## Access control

- New repositories start private; an administrator can change a repository's visibility to `public` with `PUT /api/repos/{owner}/{repo}/visibility` (see [Public repositories](public-repositories.md)). A private repository you cannot read gets the same answer as one that does not exist: `404` over REST, an `isError` tool result carrying that `404` over MCP, and over git `404` for a signed-in caller or `401` with a Basic challenge for an unauthenticated one, which git receives before any repository lookup.
- Each operation declares the permission it needs and which principal types may call it. REST and MCP run the same checks, because both come from one operation registry ([ADR-0005](decisions/0005-api-contract-operation-registry.md)).
- An agent never exceeds its owner's rights, and audit records name every agent in a delegated chain ([ADR-0006](decisions/0006-principals-identity-and-delegation.md)).
- Rulesets are checked again at the moment a push or merge commits, not only when it starts ([ADR-0014](decisions/0014-branch-protection-and-rulesets.md)).
- When the deployment has a `SIGNING_KEY`, commits Fyrden makes are signed with its platform key, and `GET /api/meta/signing-keys` publishes the public keys.

## Inside the code

- Logs redact secrets, and the integration tests fail if any log line holds an unredacted token.
- Outbound requests to user-supplied URLs, such as webhooks and imports, go through a guard that blocks private and internal addresses. Webhook deliveries are refused for private addresses and for the deployment's own host names, including those listed in `FYRDEN_OWN_HOSTS`.
- The web UI talks to the API through a service binding, and the MCP server checks `Origin` to block DNS rebinding.

## Threat model

The [threat model](../security/threat-model.md) lists the trust boundaries and data flows, and names the tests that cover each boundary's authorization. Its STRIDE sections are still being filled in.
