# ADR-0010: Own git engine: immutable packs in R2, refs and pack registry in the repo Durable Object

- Status: Accepted, 2026-10-10 (amended 2026-10-10 after review)
- Refines: the first engine decision, later revised for cost

## Context

The rule set beforehand was: run a Free-plan Durable Object CPU probe; if a DO gets about 30 s, build the own engine (DO + R2) first; if 10 ms, use Cloudflare Artifacts first. The probe (run on the owner's own Free account) measured **30 s CPU per DO request** and cheap git-shaped work: 10,000 small objects inflate + SHA-1 in about 130 ms, 32 MiB inflate in 179 ms (measured). So the own engine comes first.

Prior art:

- **JGit DFS** (Google) is the closest design: everything is a pack in an abstract store; the backend's `listPacks()` is the source of truth; received packs are compacted later; GC moves unreachable objects into `UNREACHABLE_GARBAGE` packs deleted only after a TTL (default 1 day, `DfsGarbageCollector.java`); reads go through a 64 KB block cache with CLOCK eviction and a per-reader `DeltaBaseCache` (verified in source).
- **git** bounds pack count with `--geometric` repacking and keeps unreachable objects in cruft packs with an expiry (verified in docs).
- **chr33s/git** (MIT, pre-1.0, built on Effect v4 release candidates) has the same shape (DO SQLite refs with CAS, R2 objects and packs, streaming parse, 32 MiB per-object cap, inflate bounded by declared size). It has gaps: no want validation, REF_DELTA bases after the delta fail, whole-pack buffers in `ingest` and `repack`, per-object R2 HEAD for `has`, unpruned reflog (read in source; some unverified by test).
- **gitflare** and **isomorphic-git** buffer whole packs in memory; **gitorange** delegates storage to Artifacts.
- A DO SQLite transaction gives atomic multi-ref updates for free, which JGit needs a backend `commitPack` for and libgit2 lacks (per-ref locks).

Cost facts (verified, ADR-0003): R2 storage is about 13x cheaper than DO SQLite storage; DO duration is billed on wall-clock while active; Workers are not billed for duration. The review's estimate for 1,000 agent repos is under about $20/month either way; subrequests and CPU resets are the real risks.

## Decision

1. **Own engine first**, behind the git store port (ADR-0002). A Cloudflare Artifacts adapter is optional and later.
2. **Packs and `.idx` files are immutable objects in R2** (bucket `fyrden-git`) under one key layout: `net/<network_id>/p/<pack_id>.pack` and `.idx`. `pack_id` is a ULID allocated before upload (the upload identity); the registry stores the verified pack trailer SHA as the content hash. There is no separate staging prefix: the registry row is created as `pending` before upload, and a reaper deletes R2 objects under `net/<network_id>/p/` that have no row or a `pending` row past its TTL. Regenerated fetch packs are cached under `net/<network_id>/fetch/<key>`. Identifiers are validated against their expected format before use in a key.
3. **`RepoDO` holds**: refs with **atomic multi-ref compare-and-swap and a reflog**; the **pack registry** (source of truth for which packs exist and their state); the **commit graph** (parents, tree, generation numbers) for walks without R2 reads; and small caches.
4. **No inline small-object tier.** This replaces the first decision's "small objects inline (≤2 MB rows)"; all objects live in packs. The review notes the cost is similar either way; packs avoid per-object rows and keep one read path.
5. **Work placement**:
   - The stateless Worker is a thin authenticating proxy (target under 10 ms CPU).
   - **Slow I/O runs in the Worker**: a push below **Proposed** 8 MiB is buffered in the Worker and written with one PUT (2 Class A operations with the `.idx`); a larger push streams the request body into an R2 multipart upload (create, parts, complete, plus the `.idx`). A clone streams R2 range reads to the client. On Free, a fallback where the Worker pipes the body to `RepoDO`, which writes R2, is conditional on spike results.
   - **CPU and transactional work runs in the DO**: pack indexing, delta resolution, connectivity checks, fetch planning, ref CAS, merges, diffs.
6. **Read path.** A **64 KB block cache in DO memory** serves random object reads. Bulk walks use large range reads instead (ADR-0012). Immutable SHA-keyed content is cached at the edge with the Cache API, after authorization (ADR-0012).
7. **Batched writes.** Registry, ref and commit-graph updates for one push are one batched transaction.
8. **Maintenance.** Geometric repacking runs in **alarm-sliced** steps with a cursor. GC writes unreachable objects to **`UNREACHABLE_GARBAGE` packs with a 1-day TTL**, measured from last touch (JGit's default and model). That TTL governs garbage *eligibility* only. **Physical deletion** of superseded and garbage packs (own and network) happens only after **30 days**, matching DO point-in-time recovery, so a restored DO never points at a deleted pack. Deletion goes through the two-phase fence in ADR-0012.
9. **No 1 GB repo cap in the engine**. The documented v1 support limit stays at 1 GB (ADR-0001), and pushes are bounded by the plan's request body size (ADR-0012).
10. **Streaming push with per-object caps**, following chr33s/git's design but not its dependencies. The per-object cap is 32 MiB in v1 (matches chr33s's default and Artifacts' 32 MB blob limit). Inflate is bounded by the declared object size.
11. **Thin packs and pack units.** A received thin pack is stored unchanged; missing bases are written whole into a small `completion` pack, and the two form one **pack unit** with a single lifetime (live, condemned and deleted together). Readers resolve REF_DELTA bases by object id across the repo's view. Compaction output is always self-contained (passes `git verify-pack`).
12. The safety invariants in ADR-0012 (want validation, locks and leases, pack-count cap, resumable indexing, and others) are part of this decision.

Push, simplified: Worker authenticates, runs the ruleset pre-check on the ref-update commands at the head of the body (ADR-0014), has the DO create a `pending` registry row with a new `pack_id`, writes the pack to R2 (single PUT or multipart), then calls the DO to index it, check connectivity, write the `.idx`, re-authorize, and commit registry + refs in one transaction (ADR-0012).

Clone, simplified: Worker authenticates; the DO validates wants and returns a plan (verbatim pack ranges or a materialized pack in R2); the Worker streams the bytes from R2.

## Consequences

Positive:

- Works on Free and Paid, with no Artifacts dependency, no 1 GB engine cap, and portability through the port.
- Bulk storage at R2 prices; DO billed only for CPU-bound and transactional work.
- Refs, registry and PR state share one DO, so ref CAS and SHA-bound approval checks are one transaction (ADR-0009).
- Immutable packs with an upload identity (`pack_id`) and a verified content hash make retried uploads idempotent and caching safe.

Negative:

- Fyrden owns pack correctness, delta handling, GC and repack policy: the hardest parts of a git host.
- No reachability bitmaps or multi-pack index in v1; large cold clones rely on verbatim pack reuse and large range reads.
- The block cache is lost when a DO is evicted; bursty agent repos start cold.
- Server-side clones of regenerated packs send undeltified objects, which can be larger on the wire (ratio not measured).

Follow-ups (**Open** unless noted):

- Partial clone (`filter`), `thin-pack` and `packfile-uris` support; the design study recommends not advertising `filter` in phase 1.
- Reachability bitmaps or MIDX if cold-clone performance needs them.
- Repack triggers and thresholds (pack count, waste ratio), and delta depth.
- Clone wire-size ratio (regenerated undeltified vs delta'd pack) to be measured on a real repo.
- Blame is not in chr33s and not designed yet.
- WASM for delta creation or batched SHA-1 only if a benchmark shows a win (ADR-0022).

## Alternatives considered

- **Cloudflare Artifacts as the git store** (research lean before the probe). Rejected as the default: Paid-only, 1 GB repo cap, beta-era lock-in, no merge API; kept as an optional adapter.
- **Loose objects as individual R2 keys** (chr33s's loose path). Rejected: one or two subrequests per object exhausts the subrequest budget and multiplies Class A operations.
- **Inline small objects in DO SQLite** (the first decision). Superseded: 13x storage price, per-object row writes, and a second read path.
- **isomorphic-git or gitflare's approach.** Rejected: whole-pack buffering in a 128 MB isolate.
- **WASM libgit2 or gitoxide.** Not chosen: gitoxide has no object-storage backend, and a Workers path for either is unverified.
- **Copying chr33s/git with its dependencies.** Rejected: pre-1.0, built on Effect v4 release candidates, and missing several invariants.

## Evidence

- https://github.com/chr33s/git
- https://github.com/eclipse-jgit/jgit
- https://github.com/git/git/blob/master/Documentation/git-repack.adoc
- https://github.com/git/git/blob/master/Documentation/gitformat-pack.adoc
