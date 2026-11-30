---
id: migration-forward-only
name: Forward-only migrations
paths:
  - "apps/api/migrations/**"
  - "apps/api/src/do/schema/**"
  - "apps/api/test/fixtures/do-schemas/**"
mode: warning
report: platform
---

Compare the changes with the PR base. Fail if an already released numbered
D1 migration is edited, deleted or renamed, or a released numbered DO
migration is changed. Schema changes must add the next numbered migration;
destructive steps must be marked as contract steps.

Pass when applicable expected schema snapshots are updated and each new
DO version has its frozen fixture under `apps/api/test/fixtures/do-schemas/`,
the latest version included. Verify that upgrade tests retain all released
versions. Expected SQL snapshots may change with a forward migration;
their update alone does not prove a safe upgrade. Fail with the exact
migration, missing fixture or unmarked destructive step. Pass when no
migration or schema contract changes and the existing history is intact.
