# ADR-0003: Cloudflare plan target and cost-efficiency principles

- Status: Accepted, 2026-10-10
- Supersedes: the original answer on plan target ("do everything possible on Free")

## Context

The first answer on plan target was "do everything possible on Free; move to Paid only when unavoidable". On 2026-10-10 the owner revised it: **Paid is fine, but design for scale and maximum cost-efficiency. Free stays a supported mode for small/test deployments; it is no longer a design constraint.**

Facts that shape the design:

**Measured (Free-plan probe, 2026-10-10, the user's own Free account):**

| Runtime on Free | CPU ceiling |
|---|---|
| Plain Worker | ~10 ms per request, with occasional burst tolerance |
| SQLite Durable Object | 30 s per request (25.2 s ok; 30 s reset with "Durable Object exceeded its CPU time limit and was reset") |

Git-shaped work in a DO is cheap: SHA-1 of 16 MiB in 17–21 ms, inflate of 32 MiB in 179 ms, 10,000 small objects inflate + SHA-1 in 121–134 ms, regex over 32 MiB in 43–65 ms. This resolved a docs conflict: the DO limits table's 30 s applies on Free. Not measured: memory ceiling under real packs, alarm/queue/Workflow-step CPU on Free.

**Verified pricing (developers.cloudflare.com, fetched 2026-10-10):**

| Item | Price |
|---|---|
| DO SQLite storage | $0.20/GB-month |
| R2 Standard storage | $0.015/GB-month (about 13x cheaper than DO storage) |
| DO rows written | $1.00/million after 50M/month included |
| DO rows read | $0.001/million |
| DO duration | billed on wall-clock while active, for the full 128 MB, $12.50/million GB-s |
| Workers Standard | no charge or limit for duration; CPU $0.02/million CPU-ms |
| R2 operations | Class A $4.50/million, Class B $0.36/million, zero egress |

**Verified limits:** Paid Worker CPU 30 s default, 5 min max; subrequests 50 (Free) / 10,000 (Paid); Queues bill 3 operations per message (write, read, delete), per 64 KB chunk; Free gets 100,000 Worker requests/day, 10,000 Queue ops/day, 100,000 DO and D1 rows written/day; Containers, Artifacts and outbound Email Sending are not available on Free.

**Estimate (engine review):** 1,000 agent repos at 20 pushes/day and 50 clones/repo/day costs under about $20/month in R2 and DO usage on Paid. The binding risks are subrequest counts and CPU resets, not the bill.

## Decision

1. **Design target is Workers Paid.** Free remains a supported mode for small and test deployments, documented with its limits. Features that need Paid (Containers runners, Cloudflare Email Sending, Secrets Store, larger Queues retention, CI at volume) degrade or are disabled on Free with a clear message.
2. **Cost-efficiency principles** that every component follows:
   - **Bulk bytes in R2, small hot state in DO SQLite.** Packs, indexes, logs, artifacts, LFS objects, search shards and cached diffs go to R2. DOs hold refs, registries, metadata and small caches (about 13x storage price difference).
   - **Slow I/O in Workers, CPU work in DOs.** DO duration is billed on wall-clock while active; Workers are not billed for duration. Pushes stream from the client into R2 multipart uploads in the Worker; clones stream from R2 range reads in the Worker. The DO is called only for the CPU-bound and transactional parts (indexing, planning, ref CAS).
   - **Thin Worker proxy.** The stateless Worker authenticates, authorizes and routes in a few ms. Pack, merge, diff and search work runs in DOs (30 s per request, measured).
   - **Batch writes.** Group DO row writes per operation; one Queue message per outbox drain batch, not per event (3 ops per message).
   - **Edge cache for immutable, SHA-keyed content** after authorization, with repo-scoped keys for private content (ADR-0012).
   - **Measure, then optimize.** Cost dashboards and budget alerts (ADR-0007) and per-request CPU/subrequest metrics (ADR-0026) are part of v1.
3. **Probe results drive limits.** The 30 s DO budget is treated as a per-request reset, so large work is chunked across requests or alarms (ADR-0012), not squeezed into one call.

## Consequences

Positive:

- The architecture is sized for real use without contortions to fit Free quotas (for example, the queue-op and D1-write ceilings that the data model review found would bite at about 1k–10k events/day on Free).
- Clear placement rules (R2 vs DO, Worker vs DO) make cost predictable and reviewable.

Negative:

- A production deployment costs at least $5/month plus usage.
- Free-mode users get a reduced product (no hosted runners, no Cloudflare email, short queue retention, 7-day D1 Time Travel).
- Splitting work between Worker and DO adds a hand-off protocol (upload to R2, then DO indexes) with its own failure modes (orphaned uploads, ADR-0012).

Follow-ups:

- Measure memory under real pack sizes, and CPU of alarms, queue consumers and Workflow steps on Free (not measured).
- Confirm Workflows step/storage billing status (changelog says "no earlier than 2026-08-10"; actual status unverified).
- Whether DO-internal R2 binding calls count against the subrequest limit is unverified; the engine assumes they do.

## Alternatives considered

- **Free-first design (the original answer).** Rejected by the owner on 2026-10-10: it forced designs around 10 ms Worker CPU, 50 subrequests and 10k queue ops/day, at the cost of scale.
- **Everything in DO SQLite (no R2).** Rejected: 13x storage price, 10 GB per DO, 2 MB rows.
- **Do I/O inside the DO too (simpler code).** Rejected: DO duration is billed while it waits on a client upload or a slow clone, and a slow client would hold the DO.

## Evidence

- https://developers.cloudflare.com/durable-objects/platform/pricing/
- https://developers.cloudflare.com/workers/platform/pricing/
- https://developers.cloudflare.com/r2/pricing/
- https://developers.cloudflare.com/workers/platform/limits/
