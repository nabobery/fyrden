# ADR-0017: One event stream for webhooks, real-time updates and notifications

- Status: Accepted, 2026-10-10 (amended 2026-10-10 after review; 2026-11-24: secret-delivery audit, see the amendment to decision 5a)

> **As built (2026-12-24):** Of decision item 7, only Resend is supported today (`FYRDEN_EMAIL_PROVIDER=resend`). Cloudflare Email Sending remains a design option and is not built.

## Context

Agents need to react to forge events (a review was requested, a check failed, a conflict was resolved). Humans need an inbox and, sometimes, email. External tools need webhooks. If each consumer reads state its own way, they disagree.

Facts:

- Every state change in a `RepoDO` already writes a versioned snapshot event to the outbox, drained in batches to the `events` Queue (ADR-0009).
- **Queues** are at-least-once and unordered; default 3 retries then a dead-letter queue (verified). A secondary source says Queues have no per-endpoint retry policy or `Retry-After` handling, so webhook delivery needs its own consumer logic.
- **Standard Webhooks** v1.0.0: HMAC-SHA256 over `msg_id.timestamp.payload`, headers `webhook-id`, `webhook-timestamp`, `webhook-signature`, multiple space-separated signatures during key rotation, constant-time comparison. Reference libraries exist in several languages. The spec text fetched did not confirm a timestamp tolerance (unverified).
- **DO WebSocket hibernation** keeps sockets open while an idle DO is evicted.
- **Fan-out cost**: writing every event to every watcher's `UserDO` is one DO request each; a 100-watcher repo with 1,000 events/day is 100,000 requests/day, the whole Free DO allowance.
- **Email**: Cloudflare Email Sending is not available on Workers Free; on Paid it includes 3,000 emails/month, then $0.35 per 1,000; 50 recipients and 5 MiB per message; new accounts start with a "conservative" daily quota (number unverified) (verified). Email Sending was announced as public beta in April 2026; GA status unverified. Resend's free-tier terms were not checked.
- Webhook targets are user-supplied URLs, so SSRF (private ranges, link-local, DNS rebinding, redirects) must be blocked and tested.
- **Feed prior art**: GitHub's Events API is a raw firehose of 300 events, not real-time, read by polling (verified); GitHub removed watched-repo pushes from its feed for performance (verified); GitHub Copilot ignores comments from users without write access (verified); Kubernetes watch answers an expired resource version with 410 and the client relists (verified); X ranks its home feed with ML models optimized for engagement (verified), which does not transfer to a forge.
- The `global_fetch_strictly_public` compatibility flag routes `fetch()` as if from the public Internet; a request to the deployment's own zone loops back through the Cloudflare front door and can invoke the same Worker (verified, developers.cloudflare.com/workers/configuration/compatibility-flags/). The flag alone does not stop requests to Fyrden itself.

## Decision

### Event stream

1. **One domain event stream** feeds webhooks, MCP notifications and WebSocket updates. The outbox → `events` Queue path (ADR-0009) is the source. Every event has a stable id `(source_id, epoch_gen, source_seq)` assigned in its originating transaction, and all dedupe uses it (ADR-0009).
1a. **Event size.** Issue, PR and comment bodies are capped at **Proposed** 65,536 characters (GitHub uses this limit; unverified). A large event travels as one event per Queue message; if a snapshot still exceeds the Queue message limit, `RepoDO` stores the immutable payload in its `event_payloads` table in the same transaction as the change, and the consumer fetches it by event id (ADR-0009 item 2a). Tests: an oversized row followed by normal events (the drain never stalls); an edit and a delete between publication and consumption.
2. **Event names follow GitHub** (`push`, `pull_request`, `pull_request_review`, `issues`, `issue_comment`, `check_run`, and so on); **payloads are Fyrden's own**, generated from the same schemas as the API (ADR-0005).

### Webhooks

3. **Signed with Standard Webhooks** (HMAC-SHA256, `webhook-id`/`webhook-timestamp`/`webhook-signature`, key rotation with multiple signatures). `webhook-id` = hash(event id, subscription id), stable across retries and redeliveries, so receivers can dedupe.
4. **Delivered through the `webhooks` Queue** with retries and backoff in a custom delivery consumer; a **delivery log** records each attempt (status, latency, response excerpt), and owners can **redeliver** any delivery.
5. Outbound requests go through a **shared SSRF guard module** (also used by repository import) and are tested against private, link-local, rebinding and redirect targets (ADR-0025). The URL policy explicitly denies the deployment's own hostnames (custom domains and `workers.dev`). Test: a webhook targeting Fyrden's own API is refused.

### Audit log

5a. **Audit durability.** Audit records go to an append-only `audit_log` table in the originating DO (auth events: the D1 `directory`, in the same batch as the token change), not only to the outbox. An archiver (alarm) writes batches to R2 with deterministic names `fyrden-assets/audit/<org>/<yyyy>/<mm>/<dd>/<source>-<epoch_gen>-<from_seq>-<to_seq>.ndjson` (idempotent; including `epoch_gen` keeps histories apart after a restore), and segment membership is persisted before the PUT. Rows are deleted only after the PUT succeeds and a **Proposed** 7-day local retention passes. Repo deletion waits on an audit barrier until every audit row is archived (ADR-0007). The Queue path only feeds the queryable D1 projection. Tests: a consumer outage longer than Queue retention loses no audit records; a same-day restore preserves both histories; deletion during an archive outage loses nothing.

### Notifications

6. **In-app inbox** in each user's or agent's `UserDO`, with **WebSocket push** using hibernation. The inbox is the activity feed's default human view (item 10), not a separate table, so each relevant event is written once per recipient.
7. **Pluggable email**: a provider interface with **Resend** for Free deployments and **Cloudflare Email Sending** on Paid.
8. **Fan-out by thread subscription**, not one RPC per watcher per event: subscriptions are stored per thread, and inbox writes are batched per user per drain (adopted after the design review). The outbox consumer groups by recipient within each Queue batch (one `UserDO` request per recipient per batch). Watch-only items on busy repos use digests (item 10e). The cost model counts the resulting requests and rows.
9. **Notification authorization.** Recipients are authorized at fan-out (an ACL check per recipient) and again at delivery: inbox reads filter out items the principal can no longer read; WebSocket sessions re-check authorization on a short interval and are closed on revocation events; email checks at send time. Tests: revoke, visibility change, and transfer with open sockets and pending email.

### Activity feed

10. **Per-principal activity feed** for agents and humans, holding only relevant items, following the algorithm from the feed research, with these rules:
    a. **Relevance is decided in `RepoDO` at write time.** In the same `transactionSync` as the change, `RepoDO` adds a `feed` block to each outbox event: subject and version, thread key, action, actor, `act_chain`, `actor_trust`, audience entries with reasons, kind class, priority, state, and an excerpt of at most 280 characters. Mentions are resolved to principal ids before the transaction. Audience members must pass `RepoDO`'s ACL snapshot; mentioned principals without access are dropped silently. Actor exclusion suppresses **notifications**, not **state**: the actor is never notified of its own actions (which also breaks agent loops), but its action still changes item state; for example, a reviewer's own review resolves their `review_requested` item as a silent state change (`silent: true`, no push). Terminal outcomes (`agent_session_finished`, `approved`, `changes_requested`) are explicit exceptions to on-behalf-of self-exclusion and are P0 for the delegating user; the relevance table states this precedence. **One version domain per thread:** `RepoDO` keeps a per-thread `feed_version` counter, incremented on any feed-relevant change of that thread, and computes aggregate action state at write time (for CI: the set of failing required checks on the current head SHA, with their attempt ids). Caps: **Proposed** 50 mentions per comment and 100 explicit participants per event. The relevance table covers review requested, assigned, changes requested or approved, CI failed on the current head SHA, merge conflict, mention, comment and state-change activity, approval requested, agent session finished, watch digests, including the transitions that resolve each item.
    b. **Priority classes by fixed rules, no ML ranking.** P0 = act on this, P1 = participating, P2 = watching. When an agent acts for user U, U gets P0 for terminal outcomes (`agent_session_finished`, `approved`, `changes_requested`) and P1 for routine activity on the agent's threads. An org-owned agent has no human recipient for these outcomes. Team review requests fan out to team members, capped at **Proposed** 100 members.
    c. **Fan-out.** The `events` consumer groups audience entries by principal and makes one `UserDO.applyFeed(entries[])` call per principal per batch. WebSocket push follows the commit. MCP sessions get resource-updated notifications for `fyrden://feed/{principal}`, using only the MCP 2026-07-28 mechanism.
    d. **Idempotent items, no dedupe table.** There is one item per `(repo, thread_key, kind_class)`, updated in place. Items are guarded by the thread's `feed_version` (item 10a), not by individual entity versions. Activity aggregates keep the **100 greatest member ids under a stable total order** (entity id); `truncated = true` once any member was dropped; display metadata (excerpt, last actor) comes from the greatest member, so the result is the same under any delivery order, duplicates or batch splits. Event identity is the stable event id `(source_id, epoch_gen, source_seq)` (item 1).
    e. **Busy repos.** Participating items (P0, P1) are always pushed. Watching items (P2) depend on the watcher count W: up to **Proposed** 100, pushed per event and collapsed per thread; from 101 to 5,000, a **Proposed** 15-minute digest per repo per watcher; above 5,000, capped in v1 (watch is digest-only, and new watches beyond 5,000 are refused with a clear error). Pull-at-read is deferred to v1.1. Agents do not watch repos by default.
    f. **Authorization** at write (the `RepoDO` ACL snapshot), again at read (the Worker checks current read access for the page's repos and, for agents, the intersection with their grant and delegation; items the reader cannot see are dropped without revealing counts), and purge on revoke (an `OrgDO` revocation event triggers `UserDO.purge(repo_ids)`, and `RepoDO` drops the subscriptions). Items hold ids, title, reason and the excerpt; edits and deletes update or redact the excerpt; agents re-read the subject before acting.
    g. **Cursor = arrival order in `UserDO`.** `UserDO` assigns `feed_seq` on every insert or change, so it is strictly monotonic and late or reordered Queue deliveries cannot be skipped; changed items are re-sequenced. The cursor is opaque: `base64url({v, e: userdo_epoch, s: feed_seq})`. Operations, defined in the registry and so available over REST, MCP and the SDK (ADR-0005): `GET /feed?since&limit&priority&kind` (ETag and 304, `poll_after_ms`); `GET /feed/sync` (a current-state snapshot from the `my_work` projection in `UserDO`, plus the cursor at that instant); `POST /feed/ack {item_key, version}` (version-guarded).
    h. **Retention.** 7 days plus a hard cap of **Proposed** 5,000 items per principal. A `since` below the low watermark, or from a different epoch, returns 410 `cursor_expired` with `resync: /feed/sync`. Every response carries `head_cursor`.
    i. **Defaults and trust.** Humans see P0 and P1 by default, and P2 only for repos they watch. Agents see P0, plus P1 on threads they authored. A `mention` or `comment` counts as P0 for an agent only when `actor_trust = write`, meaning the actor (or, when the actor is an agent, the root principal of its `act` chain) has write access, as GitHub Copilot does. Lower-trust items are kept, marked `untrusted`, and hidden from the default agent view.
    j. **Mute, filters and rate limits.** Thread unsubscribe, repo ignore and watch level live in `RepoDO` `subscriptions`, so they add no fan-out cost; actor mute and filters by reason, kind and priority live in `UserDO`. Every observable item change gets a new `feed_seq`; rate limits apply only to **notification emission** (WebSocket and MCP push, email, badge bumps), never to sequencing. Per (actor, recipient): **Proposed** 10 mention notifications per hour. Per recipient: **Proposed** 500 pushes per hour, with P0 exempt. Mentions from an agent whose `act` chain is already at maximum depth are P1.
    k. **Excluded by default:** notifications for the principal's own actions, including agents acting for them (state changes still apply, and terminal agent outcomes are the exception in item 10a); stars, forks, follows and releases (a separate dashboard, not the feed); raw pushes to watched repos; successful CI and intermediate check states; reactions, label and milestone edits, and description edits without new mentions; untrusted comments in agent views; events older than 7 days; events for tombstoned repos.
    l. **Cost** (estimates from the research's formula; rows written dominate): about $12.5 per million events at 3 recipients and about $52 per million at 10. A busy repo with 1,000 watchers and 10,000 events a day costs about $9 a month with digests, against about $900 a month with naive per-event push. How many rows an `UPDATE` of a unique-indexed column writes in DO SQLite is unverified and is measured in a spike.
    m. **Tests**: independence from order and duplication (fast-check permutations, duplicates, batch splits); no lost update under concurrent paging; cursor monotonicity and 304; retention 410 and epoch change; revocation with the purge dropped or delayed; one test per relevance-table row, including resolutions; exclusion of self and loops; self-review resolution; agent session completion for a human-owned agent and for an org-owned agent; trust; late arrival; a P1-only burst beyond the notification limit followed by silence (a `since` poll still returns every change); more than 100 aggregate members under permutations, duplicates and batch splits; two checks with independent versions on one PR (A passes while B still fails, and the item stays open); a rows-written budget; a busy-repo load test.

## Amendment, 2026-11-24: the secret-delivery audit

From issue #89 and PR #98, accepted by the owner. Adds to decision 5a, whose text is unchanged.

Exception: a CI job assignment's secret-delivery audit (`ci.secrets.deliver`) is written to the directory `audit_log` in the same D1 batch that records the task (`ci_tasks`), as auth changes are, because that batch is the commit point before any secret leaves. It is archived with the directory audit under `audit/instance/…`.

## Consequences

Positive:

- Webhooks, MCP and the UI see the same events with the same names and fields.
- Standard Webhooks gives receivers ready-made verification libraries and key rotation.
- Notification and feed cost is bounded by the number of recipients and the digest windows, not by watchers × events.
- Agents get one cursor-based, idempotent feed of what needs their attention, with a resync path, instead of polling many endpoints or a raw event stream.

Negative:

- Fyrden's payloads differ from GitHub's, so GitHub webhook consumers need adapting even though event names match.
- At-least-once delivery means receivers may see duplicates; `webhook-id` must be used for dedupe.
- Authorization at delivery time adds ACL checks to inbox reads and open sockets.
- Watchers of busy repos get digests rather than live items, and repos above 5,000 watchers cannot add new watchers in v1.
- The relevance table is fixed rules; new event kinds need a table change and tests.
- Two email providers to support and test; Free deployments depend on a third-party service for email.

Follow-ups (**Open** unless noted):

- Retry schedule, maximum attempts, auto-disable of failing endpoints, delivery-log retention and storage location (D1 vs R2).
- Timestamp tolerance for signature verification (spec value unverified).
- Which events notify by email by default, digest options, and per-user preferences.
- MCP notifications (resolved: resource-updated notifications on the feed resource, item 10c).
- Feed relevance (resolved: item 10). Proposed caps and digest interval are tuned with the cost model; row accounting for the `feed_seq` index is measured in a spike.
- Large watcher sets: pull-at-read deferred to v1.1 (item 10e). Also deferred by the research: snooze, keyword mutes, feed-filtered webhooks.
- Long-term audit retention in R2.
- Confirm Cloudflare Email Sending GA status and new-account quotas; confirm Resend terms.

## Alternatives considered

- **GitHub-identical payloads and `X-Hub-Signature-256`.** Rejected: Fyrden has its own API (ADR-0004); Standard Webhooks is a published spec with rotation.
- **Use Queues' built-in retries only.** Rejected: no per-endpoint policy or `Retry-After` handling (secondary source); a custom consumer is needed.
- **One RPC per watcher per event.** Rejected: blows the DO request budget for popular repos.
- **Polling only for agents.** Rejected: agents benefit from push (WebSocket, webhooks) to avoid tight polling loops that cost requests.
- **A raw per-event firehose as the feed** (like the GitHub Events API). Rejected: it is 300 events, not real-time and polled (verified), and it is the opposite of "only relevant".
- **Pure fan-out-on-write of every event to every watcher.** Rejected: GitHub removed watched-repo pushes from its feed for performance (verified), and the cost is about $900 a month for one busy repo against about $9 with digests (estimate).
- **Event-time cursors** (or a ULID minted at the source). Rejected: under unordered at-least-once delivery, a client paging forward skips late arrivals; arrival order in `UserDO` cannot be skipped.
- **ML ranking of the feed** (as X does). Rejected: the research found that engagement-optimized ranking does not transfer to a forge; the feed is recency-ordered with rule-based priority classes.

## Evidence

- https://github.com/standard-webhooks/standard-webhooks/blob/main/spec/standard-webhooks.md
- https://developers.cloudflare.com/email-service/platform/pricing/
- https://developers.cloudflare.com/durable-objects/reference/websockets/
- https://resend.com/ (terms not checked)
