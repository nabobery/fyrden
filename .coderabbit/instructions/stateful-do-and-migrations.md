---
id: stateful-do-and-migrations
name: Stateful objects and migrations
paths:
  - "apps/api/src/**"
  - "apps/api/migrations/**"
  - "apps/api/test/**"
  - "packages/adapters-cloudflare/**"
  - "packages/domain/**"
  - "packages/cli/**"
  - "docs/operations/**"
---

D1 changes add numbered files under `apps/api/migrations/`. Durable Object
changes append numbered migrations under `apps/api/src/do/schema/`. Compare
with the PR base: released migrations must remain unchanged. Mark destructive
steps as contract steps. Require updated expected schema snapshots and a
frozen fixture for each new DO schema version, including the latest, under
`apps/api/test/fixtures/do-schemas/`. Check upgrade paths from every released
version, not only creation of an empty database.

Trace stateful work across check -> write -> external effect. Identify the
transaction boundary, each await that permits another actor, and recovery
after an effect succeeds but its acknowledgement or local write fails.
Verify idempotent retries, revocation at the owning write, and fencing across
transfer, restore and stale actors. Check that alarms and outbox/job retries
retain enough durable state to resume without losing or duplicating effects.
Give a concrete interleaving and violated invariant for a concurrency finding.
Changes to alarms, the outbox, jobs, concurrency or workerd test setup need
`pnpm turbo run test:shuffle` evidence before merge, per `docs/testing.md`.

Use `docs/operations/d1-schema.md` and `docs/operations/backup.md` to verify
deployment, drift detection and restore steps against the code that executes
them. An expected snapshot is not a replacement for a frozen upgrade fixture.
