---
id: operation-authz-completeness
name: Operation authorization completeness
paths:
  - "packages/api-contract/ops/**"
  - "packages/api-contract/src/**"
  - "packages/domain/src/authz/**"
  - "apps/api/src/app.ts"
  - "apps/api/src/ops/**"
  - "apps/api/src/rest/**"
  - "apps/api/src/mcp/**"
  - "apps/api/src/routes/**"
  - "apps/api/src/rpc.ts"
  - "apps/api/src/repos/directory.ts"
  - "apps/api/src/git/chunked/operations.ts"
  - "apps/api/test/authz.repo-operations.test.ts"
mode: warning
report: platform
---

Pass when each added or changed API capability has an operation in
`packages/api-contract/ops/`, a permission from
`packages/domain/src/authz/permissions.ts` or `AUTHENTICATED`
(`packages/api-contract/src/op.ts`), allowed principal types and a handler
wired in `apps/api/src/ops/handlers.ts`. Repository handlers must enforce
access themselves via `authorize` (`apps/api/src/repos/directory.ts`), called
directly or through helpers such as `repoFor`
(`apps/api/src/git/chunked/operations.ts`). Each operation on one repository
must have an input in `apps/api/test/authz.repo-operations.test.ts` proving
denied access.

Fail with the operation or hand-written route, missing enforcement or test
input, and affected caller if any requirement is absent or bypassed. Check
`apps/api/src/app.ts`, REST, MCP and RPC callers for registry bypasses. Pass
with an explanation when the change adds no capability and preserves the
existing authorization contract.
