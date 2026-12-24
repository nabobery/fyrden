# ADR-0006: Principals, agent identity and delegated access

- Status: Accepted, 2026-10-10 (amended 2026-10-10 after review; 2026-11-22: the `token` scheme, see ADR-0004 decision 7; 2026-12-24: decision 2 and the OAuth state authority describe the sign-in and authorization server as built, decided on 2026-10-14)

> **As built (2026-12-24):** Decision item 8 is built differently in one respect: a delegated token carries the grant it was exchanged under, which can be a sub-agent's grant rather than the root. That grant's parent must still be live for the token to work, so revoking a grant still stops every token below it.

## Context

Agents create repos, push, open PRs and comment, often on behalf of a person or an org. GitHub's answer grew over time (classic PATs, fine-grained PATs, GitHub Apps with 1-hour installation tokens, user-to-server tokens of 8 hours with rotating refresh tokens; mostly from GHES docs and secondary sources). Fyrden starts fresh and can model agents properly.

Findings from the agent identity research:

- **No finalized IETF standard for agent identity exists** as of 2026-10-09. Several drafts (WIMSE agent identity, draft-klrc-aiagent-auth, OAuth on-behalf-of for AI agents) are individual drafts with unverified adoption status.
- The stable building blocks are OAuth 2.1, **RFC 8693 Token Exchange** (`act` claim records the acting party; nested `act` records prior actors; `may_act` lets the authorization server decide who may act for whom; confirmed), **RFC 9449 DPoP** sender-constrained tokens (not fetched), RFC 8707 resource indicators and RFC 9728 protected resource metadata (both listed in Cloudflare's provider README; confirmed).
- The **MCP 2026-07-28 authorization spec** (verified, fetched 2026-10-10) requires OAuth 2.1 with PKCE, RFC 8707 resource indicators with audience validation, and RFC 9728 protected resource metadata; prefers Client ID Metadata Documents (CIMD) and keeps Dynamic Client Registration (DCR) only for backwards compatibility (marked deprecated). Access tokens MUST be sent as `Authorization: Bearer`; access tokens SHOULD be short-lived; refresh tokens for public clients MUST be rotated. Secondary sources say DPoP was added to MCP as SEP-1932 and the TS SDK 2.1.0 supports it, without mandating it (unverified).
- **`@cloudflare/workers-oauth-provider`** implements OAuth 2.1 with PKCE and lists MCP authorization (2026-07-28), RFCs 7009, 7591, 7636, 8414, 8693, 8707, 9728 and CIMD draft-00. It stores state in KV (no D1), stores tokens only as hashes, and its README gives no license statement (confirmed absence). Depth of its RFC 8693 support is unverified.
- Off-the-shelf auth libraries were evaluated for human login and an OAuth/MCP provider. They were rejected on 2026-10-14: the candidate's D1 dialect threw on transactions and would have added its own user and session tables beside Fyrden's, and a full WebAuthn library pulled x509/ASN.1 code too heavy for a Free bundle when Fyrden needs attestation `none` only.
- Opaque, prefixed, hashed tokens let secret scanners detect leaks and make revocation a single lookup.
- The architecture review found that auth lookups in D1 share the account-wide D1 quota with everything else, and that writing `last_used` on every git request puts git traffic on the D1 write budget.

## Decision

1. **Principals** are `user`, `org`, `agent` and `installation`. An agent is a first-class principal with its own id, display name and avatar, and an **owner** (a user or an org). Agents hold their own grants; they never impersonate a user.
2. **Human authentication** is Fyrden's own code, stored in the D1 `directory` database (amended 2026-12-24). A human signs in with a passkey (WebAuthn verified on WebCrypto, attestation `none`, ES256, EdDSA or RS256 keys; `apps/api/src/auth/webauthn.ts`) or with a full-rights personal access token, which is how the first passkey is added (`apps/api/src/auth/login.ts`). Sign-in starts a session: a D1 `sessions` row holding only the SHA-256 of the `__Host-fyrden_session` cookie, 30 days (**Proposed**, `SESSION_POLICY` in `apps/api/src/oauth/session.ts`). Once a user has a passkey, a token-started session cannot manage passkeys (`passkey_required`).
3. **API and MCP authorization** follows the MCP 2026-07-28 authorization spec, and the REST API uses the same profile:
   - **OAuth 2.1 with PKCE (S256)**, **RFC 8707 resource indicators** with audience validation, and **RFC 9728 protected resource metadata**;
   - client registration: **CIMD preferred**; DCR only for backwards compatibility;
   - access tokens sent as **`Authorization: Bearer`**; short-lived access tokens; refresh-token rotation for public clients. `Authorization: token <token>` (GitHub's scheme, the only one stock `gh` sends) is accepted as an alias of `Bearer` on REST, MCP and git, but not on the live updates socket (ADR-0004 decision 7, 2026-11-22);
   - **DPoP (RFC 9449) is supported, not required.** When a client presents a DPoP proof, the token is sender-bound and must be presented with the `DPoP` scheme (never `Bearer` or `token`). An org policy can require DPoP for agent tokens;
   - **RFC 8693 token exchange and the `act` claim** for delegation ("agent A acting for user U"), recorded on every request, bounded by delegation grants (item 8).
   **OAuth state authority** (amended 2026-12-24). The authorization server is Fyrden's own (`apps/api/src/oauth/`), with D1 `directory` as the authoritative store and no KV source of truth: `oauth_clients`, `oauth_requests`, `refresh_tokens`, `tokens`, `grants` and `sessions`. All clients are public (PKCE S256, no secret). The token endpoint serves the authorization code, refresh token and RFC 8693 token exchange grants, with RFC 7009 revocation, RFC 7591 registration, and RFC 8414 and RFC 9728 metadata. A refresh token is used once and replaced in the same batch (exactly one of two concurrent uses wins); reuse revokes its whole family. Every issue writes its tokens and its audit row together, each conditional on the claim the request won (`apps/api/src/oauth/issue.ts`). DPoP proofs are checked with WebCrypto (ES256 and EdDSA, `jti` replay refused; `apps/api/src/oauth/dpop.ts`). No JWT or OAuth library is a dependency.
4. **Git over HTTPS** uses **prefixed, hashed, short-TTL tokens** sent as the Basic-auth password. Tokens use the `fyrden_` prefix. Only a SHA-256 hash is stored.
5. **Least privilege.** Tokens are scoped (repos, permissions) and have a TTL. Effective permission is the intersection of the owner's role on the resource, the installation or grant, and the token's narrowing; an agent can never exceed the principal it acts for. Rulesets apply to agents like any principal, and can target principal types (for example "agents must open a PR", ADR-0014).
6. **Attribution.** Commits made by an agent use the agent as author; a `Co-authored-by:` trailer names the human the agent acted for. An agent acting for an org with no human in the chain gets no trailer. Every privileged action writes an **audit log** entry with actor, on-behalf-of principal, `act` chain, grant id, token id, resource, action, request id and result. Trailers are not authenticated; the audit log is the record. Audit records are written durably in the originating store (ADR-0017).
7. **Auth stays off the shared D1 quota path**: verified token records are cached (KV or the org's DO; as built, a per-isolate cache only with no KV tier, ADR-0029) and `last_used` writes are throttled. **Revocation semantics:** write paths skip the isolate token cache and read the D1 primary, so token revocation is immediate for writes; reads may use the 30 s cache. ACL changes are bounded by the snapshot window (**Proposed** 60 s) and are immediate when invalidation is acknowledged (ADR-0009).
8. **Delegation grants.** Token exchange requires an explicit **delegation grant** (user or org → agent, optionally → sub-agent) with scopes, resources and expiry. Every `act` hop must match a grant edge; maximum depth **Proposed** 2. Every token carries the root `grant_id`, and revoking a grant revokes all descendant tokens. Principal-type rules evaluate the current actor (the agent). Tests: unknown actor in the chain; grant revoked → descendant tokens fail.
9. **Re-authorization at the commit point.** Ref-moving operations record their initiating principal, grant id and token id, and re-check revocation before the final ref update (ADR-0012).

## Consequences

Positive:

- Agent actions are attributable and auditable end to end, including multi-hop delegation.
- Standard OAuth flows work with MCP clients that implement the MCP authorization spec, including clients without DPoP.
- Prefixed hashed tokens enable leak detection and cheap revocation.

Negative:

- Fyrden maintains its own WebAuthn, session, OAuth and DPoP code, so protocol fixes and conformance tests are ours to keep up (amended 2026-12-24).
- Bearer tokens without DPoP can be replayed if leaked; short TTLs, audience binding and the org DPoP policy limit the exposure.
- The agent-specific standards are drafts; Fyrden may need to change when they settle.

Follow-ups (**Open** unless noted):

- Token TTLs and maximum lifetimes (research proposals: installation tokens 1 hour, delegated access 15–60 minutes, PATs with mandatory expiry up to 1 year).
- Client registration (resolved): CIMD preferred, DCR only for backwards compatibility.
- Opaque vs JWT delegated tokens (research recommends opaque for delegated tokens and PATs).
- Maximum `act` chain depth: **Proposed** 2 (item 8).
- OAuth state store and library (resolved): Fyrden's own authorization server on D1 `directory` (item 3).
- Commit signing (resolved): Fyrden signs server-created commits with a platform Ed25519 SSH key; users and agents register SSH signing keys for local commits; the delegating human appears as `Co-authored-by`, and the audit log stays the record of authorization. GPG and gitsign verification later.
- Audit log storage (resolved, ADR-0017: append-only table in the originating store, archived to R2). The long-term retention period stays **Open**.
- Checksum suffix on `fyrden_` tokens and registration with secret-scanning programs.
- License of `@cloudflare/workers-oauth-provider` (resolved: not a dependency; the authorization server is Fyrden's own).

## Alternatives considered

- **Agents as bot users with user PATs** (common GitLab and GitHub pattern). Rejected: no delegation chain, weak attribution, and tokens that outlive the task.
- **GitHub App clone (JWT-signed app, installation tokens only).** Partly adopted (installations are a principal type), but not sufficient alone: it does not express "agent acting for a specific user".
- **Wait for the IETF agent drafts.** Rejected: no finalized standard; RFC 8693 and DPoP are stable today and the drafts build on them.
- **JWT-only sessions for humans.** Rejected by the research: harder instant revocation.

## Evidence

- https://www.rfc-editor.org/rfc/rfc8693
- https://www.rfc-editor.org/rfc/rfc9449 (not fetched in research)
- https://github.com/cloudflare/workers-oauth-provider
- https://modelcontextprotocol.io/specification/2026-07-28/basic/authorization (verified, fetched 2026-10-10)
