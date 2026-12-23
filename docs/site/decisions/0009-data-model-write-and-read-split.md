# ADR-0009: Data model: per-aggregate Durable Objects as write model, D1 as directory and read models

- Status: Accepted, 2026-10-10 (amended 2026-10-10 after review; 2026-12-24: three Durable Object classes added during the build are recorded under Topology)

## Context

A forge needs strongly ordered writes (issue numbers, PR state transitions, ref updates, merges) and cross-repo queries ("PRs assigned to me", issue search). On Cloudflare these pull in different directions.

Verified platform facts:

- Cloudflare recommends one DO per "atom of coordination" and warns against global singletons. Throughput guidance is about 1,000 req/s soft limit per object, 200–500 req/s for work with storage writes.
- A DO cannot read another DO's storage; cross-DO data needs RPC or an external store.
- `await` on non-storage I/O (fetch, R2, Queues) opens the DO input gate, so other requests can interleave.
- Alarms are at-least-once, retry up to 6 times with exponential backoff, and one alarm per DO at a time.
- **Queues are at-least-once and do not guarantee order.** Retention is 24 h on Free, up to 14 days on Paid; default 3 retries, then a dead-letter queue. A queue is not a replay log. Each message costs 3 operations, per 64 KB.
- **D1 is single-threaded per database**, 10 GB per database and not raisable, 500 MB on Free; `batch()` is a transaction. FTS5 is supported.
- Workers bindings are static configuration (about 5,000 per script), so a Worker cannot bind thousands of per-org D1 databases.
- DO PITR restores a SQLite DO to any point in the last 30 days; D1 Time Travel is 30 days on Paid, 7 on Free.
- GitLab Cells isolates by organization; GitHub moved repositories, issues and PRs together as one table group. No official Cloudflare reference pairs a DO write model with D1 read models (not found).

The first proposal had six blockers in review: high-water-mark apply under reordering, rebuild from a deleted outbox, a merge/push race across two sources of truth, unbounded ACL staleness when an event is lost, PITR rewind reusing versions, and per-org D1 routing for hosted multi-tenancy. The fixes were adopted.

## Decision

### Topology

| Store | Key | Owns |
|---|---|---|
| `RepoDO` (SQLite DO) | immutable repo id from the D1 directory, never the name | refs and pack registry (ADR-0010), issues, PRs, reviews, comments, labels, per-repo counters, mergeability results, merge/rebase sagas, code-search manifest, outbox |
| `OrgDO` | org id | teams, org-wide labels and projects, ACL source of truth and versioned snapshots, CI secrets (ADR-0020), quotas (ADR-0007) |
| `UserDO` | user or agent id | notification inbox, WebSocket fan-out (ADR-0017) |
| `RunDO` | CI run id | job graph, job state, log fan-out (ADR-0018) |
| `NetworkDO` | fork-network id | network pack refcounts, leases, GC (ADR-0011) |
| D1 `directory` | — | users, agents, orgs, memberships, token hashes, delegation grants, `source_epochs` (epoch generation per source), SSH signing keys (v1; SSH authentication keys post-v1), repo directory (immutable id ↔ name, network id, org shard), repo deletion jobs (ADR-0007), auth audit log |
| D1 `org-<id>` | per org | read models: issue/PR/repo search (FTS5), cross-repo views |

Added during the build (recorded 2026-12-24, verified in `apps/api/wrangler.jsonc` on `origin/main` at `205db7b8`). `ConcurrencyDO` is the single writer for CI concurrency state, moved out of `RepoDO`. The other two hold only scheduling state:

| Class | Key | Owns |
|---|---|---|
| `ConcurrencyDO` | repo id | CI concurrency groups for one repository, kept outside the repository's restore history ([CI concurrency authority](../../decisions/ci-concurrency-authority.md)) |
| `DeletionDO` | user id | the alarm that runs one user deletion a slice at a time; the job's state is in D1 `directory` |
| `MaintenanceDO` | one instance | the five-minute maintenance cron's work and the hourly budget check, run with a Durable Object's CPU instead of the cron's Free 10 ms |

DO ids never change. Rename changes only directory rows. **Transfer** is a resumable job: freeze writes; update `RepoDO` `repo_meta.org_id` and `owner_gen`; apply the grant policy (old org team grants and installations dropped, individual collaborators kept, webhooks kept, repo rulesets kept, org rulesets replaced by the new org's); rebuild read-model rows in the new org's D1; fence the old org shard, then purge it; move quota usage; update the directory; unfreeze. ACL refresh always uses `RepoDO`'s current `org_id` and `owner_gen`; events carry `owner_gen`, and consumers drop stale ones. **Transfer fence:** each org shard keeps `source_owner(source_id, owner_gen)`, and every projection or effect D1 batch checks it in the same batch. The transfer job bumps the old shard's row (so writes from the old generation fail) **before** purging it. Tests: transfer with in-flight events and an open WebSocket; a consumer paused after routing and before its D1 commit.

### Event propagation

1. **Transactional outbox.** The state change, the outbox insert and the per-repo `seq` increment happen in one `transactionSync` with no `await` inside.
2. **Drain.** An alarm drains the outbox in bounded batches, sends **one Queue message per drain batch** (not per event; a large event travels alone, and an oversized one by reference, item 2a), deletes rows with `seq <= lastSentSeq` computed from what was actually sent, catches all errors, and re-arms itself with backoff. It never relies on the 6 built-in alarm retries. Batches are transport only.
2a. **Oversized events.** When a snapshot is too large for a Queue message, `RepoDO` writes the immutable payload into an `event_payloads` table keyed by event id **in the same transaction** as the change; the event carries only the id, and the consumer fetches the payload by event id. The payload is deleted only after the event's effects complete, or after a **Proposed** 7-day retention. Test: edit and delete between publication and consumption.
3. **Events are per-entity versioned snapshots** with a **stable event id** assigned in the originating transaction: `(source_id, epoch_gen, source_seq)`, with one `source_seq` per event. Each event carries `(entity_type, entity_id, version, full_row, deleted)`. Consumers apply with a version guard that compares `(epoch_gen, version)` lexicographically (`UPDATE ... WHERE (epoch_gen, version) < (:epoch_gen, :incoming)`). There is no per-repo high-water-mark skip. Counters are carried as absolute values. `source_seq` is also used for gap detection and reconciliation. All dedupe (projections, effects, webhooks) uses the event id.
4. **Effects journal.** The `events` consumer writes, in one D1 batch, the projection upsert and pending effect rows (`effect_id` = event id + sink + target, `INSERT OR IGNORE`). A dispatcher sends the effects (queues, `UserDO` calls) after commit and marks them done; a cron sweeper retries stuck effects; every destination dedupes by `effect_id`. Crash tests run after each sink.
5. **Read models are rebuildable from DO state.** `exportSnapshot(cursor)` pages over the current entity tables plus a per-repo **tombstone** table (tombstones within retention), not the outbox, and returns the export's start watermark. Rebuild applies version-guarded upserts of every exported row and tombstone, then deletes rows for that source whose `updated_seq` is below the start watermark and that were not seen. There is no transaction across pages. The outbox is not a replay source. Tests: concurrent create, edit and delete during rebuild.
6. **Projection tombstones.** D1 projections keep soft tombstones (`deleted = 1`, `version`) for **Proposed** 30 days. Inserts and updates are guarded by the tombstone's version, and FTS rows are removed when a tombstone is accepted. Test: delete at v3, then an update at v2 arrives → the row stays deleted.
7. **Restore epoch.** The epoch is a monotonic integer `epoch_gen` (plus a UUID for logs). It is allocated by the D1 `directory` (a `source_epochs` counter per source, monotonic, never restored with the DO); the restore runbook takes the next generation from the directory after any PITR restore. Consumers store the current `epoch_gen` per source: lower generations are dropped; a higher one triggers a rebuild of that source's rows, fenced by a rebuild lock row and its rebuild generation. When that rebuild completes, it deletes every row of the source with an older `epoch_gen`, independent of sequence numbers. `OrgDO` ACL snapshots carry `epoch_gen` too. Tests: old-epoch messages delivered after the new epoch's rebuild; repeated restores of the same source; restored lower versions; obsolete rows with higher sequence numbers.
8. Consumers resolve repo id to the current org shard at apply time. For a repo being deleted they process only purge events and reject ordinary updates (ADR-0007).

### Correctness rules on the write path

9. **SHA-bound approvals and checks.** An approval or check result is bound to an exact head SHA. A merge re-reads the head ref and requires approvals and checks for that SHA, inside **one DO transaction** with the ref compare-and-swap. Because refs live in the same `RepoDO` (ADR-0010), there is one source of truth for heads.
10. **ACL snapshots with `valid_until`.** `OrgDO` is the source of truth. Each `RepoDO` caches a versioned snapshot. Writes (push, merge, PR state change) require `now < valid_until`; on expiry the DO refetches by RPC from `OrgDO`, and fails closed if that fails. Unknown versions are denied. Revocation writes to `OrgDO` are synchronous; outbox events only speed up propagation. ACL changes are bounded by the snapshot window (**Proposed** 60 s) and are immediate when invalidation is acknowledged. Token revocation is immediate for writes, which read the D1 primary (ADR-0006). Ref-moving operations re-check both at the commit point (ADR-0012).
11. **Auth lookups stay off the shared D1 quota path** (ADR-0006).
12. **Hot repos.** Per-job CI state stays in `RunDO`; `RepoDO` stores summarized check state and coalesces status writes.

The review's amendment list was adopted in full; it covers items 3, 5, 7 and 8–12 above. The stable event id, oversized-event payloads, effects journal, rebuild watermark, projection tombstones, `epoch_gen` and the transfer job were added after the 2026-10-10 doc reviews.

## Consequences

Positive:

- Issue numbering, PR transitions, ref updates and merges are serialized per repo with no distributed lock.
- Read models tolerate duplicate and reordered delivery, and can be dropped and rebuilt.
- Permission staleness has a hard, documented bound; a lost revoke event cannot grant access indefinitely.
- Per-org read models bound the blast radius of D1's single writer and 10 GB cap.

Negative:

- Cross-repo views are eventually consistent (seconds), and read-after-write holds only within a D1 session.
- More moving parts than a single SQL database: outbox, drains, consumers, effects journal and sweeper, rebuild tooling, epoch handling.
- A very large org can approach D1's 10 GB cap; FTS5 indexes add size (ratio unverified).
- Per-repo DO throughput (200–500 req/s with writes) bounds a single hot repo.

Follow-ups:

- **Open: per-org D1 routing for hosted multi-tenancy** (from the design review): a static set of D1 shards with org-to-shard mapping in the directory, or one deployment per tenant. Single-org v1 needs one or two bindings and is unaffected.
- Cross-org "my work" views (resolved): a per-user `my_work` projection in `UserDO`, built with the activity feed (ADR-0017).
- Projection tombstone retention: **Proposed** 30 days (item 6). Rebuild rate limits: **Open**.
- Hot-repo split point (for example moving PR review writes or the event log to child DOs). **Open**.
- Whether a D1 `batch()` counts once or per statement toward the per-invocation query limit is unverified.
- DO schema migrations are covered in ADR-0023; backups and restore drills in ADR-0027.

## Alternatives considered

- **Everything in D1, sharded per org.** Rejected: puts the hot write path on D1's single writer per org, and gives no per-repo serialization primitive.
- **One DO per org holding everything.** Rejected: 10 GB per object caps large orgs and one hot repo serializes unrelated repos.
- **Per-repo DO plus one global D1 read model.** Rejected: one writer and 10 GB for all read traffic.
- **Event-sourced read models replayed from the outbox or a queue.** Rejected: Queues retention is 24 h to 14 days and outbox rows are deleted after send.
- **Repo-level high-water-mark dedupe.** Rejected: wrong under reordering.
- **DO id derived from repo name (`idFromName`).** Rejected: rename and transfer would require moving data, which DOs cannot do.

## Evidence

- https://developers.cloudflare.com/durable-objects/best-practices/rules-of-durable-objects/
- https://developers.cloudflare.com/durable-objects/api/alarms/
- https://developers.cloudflare.com/durable-objects/api/sqlite-storage-api/
- https://developers.cloudflare.com/queues/reference/delivery-guarantees/
- https://developers.cloudflare.com/queues/reference/how-queues-works/
- https://developers.cloudflare.com/d1/platform/limits/
- https://docs.gitlab.com/development/cells/
