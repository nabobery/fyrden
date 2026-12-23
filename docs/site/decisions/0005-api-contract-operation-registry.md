# ADR-0005: One operation registry for REST/OpenAPI, MCP and the SDK

- Status: Accepted, 2026-10-10 (amended 2026-10-10 after review)

## Context

Fyrden is agents-first (ADR-0001). Agents reach a forge in three ways: plain HTTP (REST), MCP tool calls, and typed SDKs used inside agent frameworks. Humans use the web UI and scripts. If each surface is written by hand, they drift: a field exists in REST but not in MCP, an error code differs, a permission check is missed on one path.

Forces:

- Hono is a small, Web-Standards router that runs on Workers; Zod-based OpenAPI generation exists for Hono (package choice not verified in the notes).
- MCP has its own authorization spec. Revision 2026-07-28 was fetched from modelcontextprotocol.io on 2026-10-10 (verified); Fyrden's profile is in ADR-0006.
- An official MCP conformance suite exists (`@modelcontextprotocol/conformance`), and Schemathesis can fuzz an OpenAPI document. Both need a single machine-readable contract to test against.

## Decision

1. **One Zod/Hono operation registry** in `packages/api-contract` defines every public operation once: id, input and output schemas, auth scopes, rate-limit class, idempotency rules, and description.
2. From that registry Fyrden generates:
   - the **REST API and its OpenAPI document**, served by `fyrden-api` (Hono);
   - the **MCP server's tools**, served by `fyrden-api` at its MCP endpoint, with the same auth and authorization path as REST (ADR-0006);
   - the **typed TypeScript SDK** (`packages/sdk`), generated from the OpenAPI document.
3. **Same semantics on every surface.** An operation has one implementation in `packages/domain` and one permission check. REST and MCP are transports over it. Features such as the merge conflict editor (ADR-0013) and diff hunks (ADR-0015) are exposed over both.
4. **Operations that return a secret** (mint git token, create PAT, create webhook secret) are flagged `secret_response` in the registry. Their idempotency record stores only the created resource id; a replay returns the resource metadata without the secret plus the error code `secret_already_disclosed`, so the client can revoke and re-mint. No plaintext secret is kept in idempotency storage (tested).
5. **Contract tests run against the generated artifacts**: Schemathesis against OpenAPI and the MCP conformance suite against the MCP endpoint, pinned to a spec version (ADR-0025).

## Consequences

Positive:

- No drift between REST, MCP and SDK; adding an operation adds it everywhere.
- Agents get typed tools with descriptions generated from the same schemas the server validates.
- Contract tests have one source of truth.

Negative:

- The registry becomes a central dependency; every API change goes through it.
- Some operations fit MCP poorly (streaming logs, large binary downloads). These need a documented MCP mapping (for example, returning a URL) rather than a literal copy.
- Code generation adds build steps and tooling to maintain.

Follow-ups:

- Choose the Zod-to-OpenAPI and MCP SDK packages and pin versions. **Open** (not verified in the notes).
- MCP spec revision: 2026-07-28 (verified against modelcontextprotocol.io). Pin the conformance suite to it.
- API versioning and deprecation policy for the REST surface. **Open**.
- Whether to publish SDKs in other languages is **Open**.

## Alternatives considered

- **Hand-written REST, MCP and SDK.** Rejected: drift and duplicated permission checks.
- **GraphQL as the primary API.** Rejected: weaker fit for MCP tool definitions and for HTTP caching of SHA-keyed content; the research also recommended deferring GraphQL.
- **MCP only.** Rejected: many agent frameworks and scripts call HTTP directly, and humans need a documented REST API.

## Evidence

- https://hono.dev/
- https://github.com/modelcontextprotocol/conformance
- https://schemathesis.io/
