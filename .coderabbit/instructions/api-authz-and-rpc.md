---
id: api-authz-and-rpc
name: API authorization and RPC
paths:
  - "packages/api-contract/**"
  - "packages/domain/src/authz/**"
  - "apps/api/src/**"
  - "apps/api/test/authz.repo-operations.test.ts"
  - "apps/web/**"
---

Trace each API capability from its operation in `packages/api-contract/ops/`
through `apps/api/src/ops/handlers.ts` to its Durable Object or storage port.
REST, MCP and OpenAPI must derive from the operation registry. Flag a new
hand-written route that bypasses this contract for an API capability.

Verify that each operation declares either a permission from
`packages/domain/src/authz/permissions.ts` or `AUTHENTICATED`
(`packages/api-contract/src/op.ts`) when any authenticated caller is allowed,
plus its allowed principal types. Repository handlers must enforce access
themselves via `authorize` (`apps/api/src/repos/directory.ts`), called directly
or through helpers such as `repoFor` (`apps/api/src/git/chunked/operations.ts`);
registry metadata alone is insufficient. An operation on one repository needs
an input in `apps/api/test/authz.repo-operations.test.ts`. Trace the denied
case and the affected callers before reporting a missing authorization check.

`apps/api` wires packages together; business rules belong in `packages/domain`.
`apps/web` reaches the API only through the `API` service binding and
`ApiRpcContract`. Check that SSR calls preserve the authenticated principal
and that new behavior is reachable through this contract.
