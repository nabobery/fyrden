---
id: operation-authz-completeness
name: Operation authorization completeness
paths:
  - "packages/api-contract/ops/**"
  - "apps/api/src/ops/**"
mode: warning
report: platform
---

Pass when each added or changed API capability has an operation in
`packages/api-contract/ops/`, a permission from
`packages/domain/src/authz/permissions.ts`, allowed principal types and a
handler in `apps/api/src/ops/handlers.ts`. Repository handlers must enforce
`canAccess` themselves. Each operation on one repository must have an input
in `apps/api/test/authz.repo-operations.test.ts` proving denied access.

Fail with the operation, missing enforcement or test input, and affected
caller if any requirement is absent or bypassed. Check REST, MCP and RPC
callers for registry bypasses. Pass with an explanation when the change
adds no capability and preserves the existing authorization contract.
