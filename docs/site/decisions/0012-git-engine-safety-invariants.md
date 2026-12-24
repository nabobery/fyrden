# ADR-0012: Git engine safety invariants

- Status: Accepted, 2026-10-10 (amended 2026-10-10 after review)

## Context

The adversarial review of the engine design (ADR-0010, ADR-0011) concluded "not ready to build as written": the direction matches JGit DFS, but five blockers and thirteen should-fix items had to be designed in first. All of them were accepted as engine invariants, each with tests. A second adversarial review of the docs (2026-10-10) added the invariants marked "(review 2026-10-10)" below.

Key facts behind them:

- **Request body size** depends on the Cloudflare account plan: 100 MB on Free and Pro, 200 MB on Business (verified). A git push sends the whole pack in one POST, so a larger push is rejected before the Worker runs (verified), and Fyrden cannot customize that 413 response.
- **Subrequests**: 50 on Free, 10,000 on Paid per invocation (verified). A cold walk of a 1 GB repo in 64 KB blocks is about 16,384 range reads (estimate), above the Paid limit.
- **DO input gates** close around storage operations; an `await` on fetch or R2 opens the gate so other requests interleave (verified for fetch in the rules page; the R2 case is unverified, and the review treats it as open).
- **DO CPU** is reset per request (30 s, measured); a 1M-object push needs about 13 s of indexing CPU before inflate and connectivity checks (estimate from the measured 130 ms per 10k objects), so large pushes can be reset mid-index.
- **Memory** is 128 MB per isolate (verified, Workers limits), shared by every request the isolate serves; per-object JS maps cost about 80–100 bytes per entry (estimate), so 1M objects reaches the limit.
- `crypto.DigestStream` gives streaming SHA-1 in the Workers runtime (verified, developers.cloudflare.com/workers/runtime-apis/web-crypto/).

## Decision

Each item below is an invariant of the engine with at least one test.

### Ingress and size

1. **Push body limit.** The git-push ceiling is the plan's request body limit (100 MB Free/Pro, 200 MB Business), documented to users. Larger content goes through a **server-side import** path (ADR-0027) or the **chunked-push CLI helper**, which is the canonical large-push path: `fyrden push` runs `git pack-objects`, uploads the pack in parts (each under about 95 MB) through the **multipart upload-session API**, completes the session, then applies the ref updates with CAS; the Worker writes parts to R2 multipart and the DO completes and indexes the upload. Because the platform 413 cannot be customized, the guidance comes from the CLI preflight (`fyrden push` checks pack size first) and the docs. Test: platform 413 → refs unchanged, no staging leftovers.
2. **Per-object cap and inflate bound.** Objects over 32 MiB are rejected with a clear error in v1 (ADR-0021). For each pack entry the indexer tracks three sizes: `entry_size` (from the entry header; for a delta, the size of the delta program; inflate is bounded to `entry_size + 1`), and `base_size` and `result_size` (both decoded from the delta program header). It checks that `base_size` equals the actual base length, that `result_size` ≤ 32 MiB before allocating, and that the applied result length equals `result_size`. A fixture has all three sizes different (review 2026-10-10).

### Visibility and caching

3. **Wants must be reachable from this repo's refs.** Upload-pack rejects any `want` that is not reachable from the repo's current ref tips (or the refs advertised in this session) with the standard "not our ref" error. This is the visibility boundary in shared fork networks.
4. **Fork detach is a reachable-closure rewrite**, verified against the closure; never a byte copy (ADR-0011).
5. **Authorize before any cache.** Authorization runs before any cache lookup. All response caches (blobs, trees, rendered views, diffs, archives) use **repo-scoped** keys (for example, repo id + SHA + content kind). Only the internal pack-block tier is network-scoped, and it is read only after the repo-level check. Object authorization outside git (commit context for trees and blobs, both diff endpoints checked) is in ADR-0011.

### Ingest correctness (review 2026-10-10)

5a. **Quarantine unverified commits.** Commit rows parsed during indexing are written as `pending`, keyed by `upload_id`, and are invisible to negotiation, merge-base, connectivity boundaries and every query. Connectivity may use verified rows plus the same upload's pending rows. The final commit validator (fast-forward and ancestry checks, the signed-commit set, ruleset commit-time checks) reads verified rows **plus this upload's connectivity-validated pending rows**; pending rows stay invisible to every other request, and they are never traversal boundaries before their closure is proven. Pending rows become verified inside the final commit transaction; rejected or expired uploads delete them. Test: push A (commit C, missing tree) rejected → push B with a child of C is rejected.
5b. **Typed closure.** Connectivity validates the closure of every proposed ref target by type: commit → tree and parents; annotated tag → follow the tag chain and validate the final target's closure (commit, tree or blob); tree → full closure; blob → exists. Verified closures (objects reachable from verified commits) are traversal boundaries. Tests: tag → tree with a missing blob, tag → tag → commit, tag → blob.
5c. **Shallow correctness.** In fetch regeneration, the unchanged-subtree skip is valid only against trees the client is proven to have (the have closure). At a shallow boundary commit, the full tree closure is sent minus objects in the proven have closure. Tests: an empty tip commit whose tree equals its parent's, unchanged directories, `deepen` and `deepen-relative`.
5d. **Fetch arguments.** Upload-pack implements `include-tag` (adds annotated tags whose targets are sent) and `deepen-relative` alongside the other supported arguments. The regenerated-pack cache key includes wants, haves, shallow/deepen arguments, capabilities (`ofs-delta`, `thin-pack`, `include-tag`) and the repo's ref/registry version.
5e. **Streaming SHA-1.** A `Hasher` port has two implementations: `crypto.DigestStream` for streaming, and a pure-TS SHA-1 with serializable state for alarm-sliced writers that must resume (benchmarked in a spike). Test: the pack trailer is identical across arbitrary chunking and writer restarts.
5f. **Thin packs form pack units** with their completion pack (ADR-0010). Test: the pack unit resolves every object; compaction output passes `git verify-pack`.

### Concurrency

6. **Explicit per-repo locks and leases.** Correctness never depends on the DO input gate staying closed across R2 awaits. Multi-step operations (push indexing, repack, GC) are DO-owned state machines with a `jobs`/lease row set and checked in a SQLite transaction. The ref CAS and registry commit, plus the object-set check, happen in one transaction. Race tests interleave two requests across an R2 await.
6a. **Re-authorize at the commit point** (review 2026-10-10). Every ref-moving operation (push finalization, merge, rebase finalization, import, API commit) records its initiating principal, grant id and token id. Before the final `transactionSync`, the DO refreshes an expired ACL snapshot (failing closed if `OrgDO` is unavailable) and reads token and grant revocation from the D1 primary, bypassing the isolate cache; inside the transaction it checks that the snapshot is still within `valid_until`. A token that merely expired during an accepted upload does not abort the push; a revoked token or grant does. Tests: revoke during upload, during indexing, and during an alarm-sliced rebase.
6b. **Signed-commit rule at commit time** (review 2026-10-10). For each updated ref under "require signed commits", the set to check is the commits reachable from that ref's **new tip and not from that same ref's old tip**, never "not from other refs". New commits are verified during indexing; commits already stored (for example pushed earlier to an unprotected branch) are checked too, using cached per-SHA verification results, verified on demand if absent. At the commit point the ref update is accepted only if every commit in the set verified, using the ruleset version current at commit (ADR-0014). Tests: promoting an unsigned commit from an unprotected branch; an unsigned ancestor introduced through an unprotected branch under a signed tip. Server-created commits are signed by the platform key.
7. **Pack leases vs GC.** A fetch plan takes a lease on the packs it will stream, renewed as ranges are read. GC skips leased packs. Garbage TTL is measured from last touch. Physical deletion uses the two-phase `condemned` fence (ADR-0011) and waits for the 30-day retention.
8. **Regenerated packs are materialized to R2** before streaming. The DO never streams a clone or fetch body itself, so a slow client cannot hold the DO.

### Bounded work

9. **Large range reads and verbatim pack streaming.** Bulk walks prefetch large contiguous ranges (for example 8 MiB), and full clones stream clean-closure packs verbatim, so a cold clone of a 1 GB repo stays under 10,000 subrequests. The 64 KB block cache is for random reads only.
10. **Hard pack-count cap at write time** (for example 16 live packs). When a push would exceed it, the smallest tail packs are merged in the same operation; if inline compaction cannot get under the cap within budget, the push is rejected with a retryable error and compaction is scheduled. Alarm-driven geometric repack handles the rest. A repo's full view (own + borrowed packs) also has a **view cap** (**Proposed** 32 packs), enforced by `NetworkDO` compacting shared base packs (ADR-0011). Completion packs count in subrequest accounting.
11. **Resumable indexing.** Large pushes index in chunks with a cursor in the `jobs` table, continued by alarms; refs move only when indexing completes. Small pushes keep the synchronous path.
12. **Compact in-memory structures.** Push indexing uses typed arrays (offsets, 20-byte oid rows) and spills sorted runs to R2, instead of per-object JS maps or per-object SQLite rows. Reachability uses per-pack bitsets.
12a. **Memory admission per DO** (review 2026-10-10). The 128 MB limit is per isolate, so budgets are per DO, not per request: **Proposed** 96 MiB total usable per DO isolate: a 24 MiB fixed block cache and a 72 MiB operation pool. Heavy operations (indexing arrays, delta resolution, fetch regeneration, merge, archive generation) reserve from the operation pool before starting, and wait (alarm-continued) or spill to R2 scratch when it is short. Concurrent uploads are limited by the budget, not only by a count. Test: overlapping maximum-size operations.
13. **Two-pass delta resolution.** REF_DELTA bases that appear after the delta in the same pack resolve correctly.
14. **Cheap connectivity checks.** Object existence is checked against an in-memory per-pack filter or sorted oid array, falling back to the `.idx` only on a positive hit.
15. **Delta-base cache** per request, so deep delta chains do not re-read bases.
16. **Pack-block edge cache.** Immutable pack blocks are also cached with the Cache API keyed by `(network_id, pack_id, block_index)`, counted against the subrequest budget, so evicted DOs do not start fully cold. This is the only network-scoped cache tier, and it is read only after the repo-level authorization check (item 5).

### Hygiene

17. **Orphaned-upload reaper.** A `pending` registry row (with its `pack_id`) is written before an upload starts. The reaper deletes R2 objects under `net/<network_id>/p/` that have no row or a `pending` row past its TTL, and deletes those rows; there is no separate staging prefix (ADR-0010). Multipart uploads are aborted on failure.
18. **R2 key hygiene.** `pack_id` values are validated as ULIDs and content hashes as lowercase hex of the expected length before use; keys use immutable ids, never names.
19. **Network GC fence** between mark and fork creation (ADR-0011), and the two-phase deletion fence for condemned packs (ADR-0011). GC tests cover a borrowed pack and a pause between snapshot and deletion.

## Consequences

Positive:

- The known failure paths (oversized push, cross-fork reads, cache leaks, GC racing pushes and clones, cold clones, 1M-object pushes) are covered by design and by named tests.
- Correctness comes from explicit state, not from assumptions about runtime behaviour.

Negative:

- More engine code: leases, job state machines, chunked indexing, a pack-upload API, a CLI helper, pending-commit quarantine, memory admission.
- Large pushes become asynchronous (the ref moves when indexing finishes), which clients and the UI must surface.
- The chunked-push helper is a Fyrden-specific tool; stock `git push` cannot exceed the plan body limit.

Follow-ups:

- Tests named by the review: interleaved requests across an R2 await; want of an unadvertised SHA and of a sibling fork's object; cache lookup by SHA from an unauthorized repo; REF_DELTA base after delta; repack during a long verbatim clone; push dying after R2 upload and before the DO call; cold clone of a 1 GB fixture under the subrequest limit (ADR-0025).
- Values for the pack-count cap, lease durations, pending-row TTL and large-push threshold. **Open**. Proposed starting values: view cap 32 packs; 96 MiB total usable per DO isolate, split into a 24 MiB fixed block cache and a 72 MiB operation pool.
- Whether R2 lifecycle rules for incomplete multipart uploads are available on the plans in use (unverified).
- Whether DO-internal R2 binding calls count toward the subrequest limit (unverified; the design assumes they do).

## Alternatives considered

- **Rely on the DO input gate for GC safety** (chr33s's approach). Rejected: unverified across R2 awaits; explicit locks are testable.
- **Time-based grace only for GC vs clones.** Rejected: a client-paced clone has no upper bound.
- **Presigned R2 URLs for bulk upload.** Not chosen as the primary path: availability and constraints on the plans in use are unverified.
- **Allow any SHA in want (`allowAnySHA1InWant`).** Rejected: breaks fork visibility.

## Evidence

- https://developers.cloudflare.com/workers/platform/limits/
- https://developers.cloudflare.com/durable-objects/best-practices/rules-of-durable-objects/
