# ADR-0011: Fork networks share immutable packs

- Status: Accepted, 2026-10-10 (amended 2026-10-10 after review; item 5 amended 2026-11-24, [#100](https://github.com/nabobery/fyrden/issues/100))

> **As built (2026-12-24):** Detach (a fork leaving its network) is not exposed: no REST route, MCP tool or command starts one. Part of "Detach ends or says why" has shipped inside the server: a detach that cannot go on stops as blocked, reports its state, and an operator can resume it. Inside the server, detach also keeps the reflog's ids within the reflog retention as roots, is refused while a fork of the repository is joining, and `beginFork` checks that the parent is still active and every exported pack is of its network; the "not built yet" and "today neither is checked" notes below describe the record when it was accepted. The remaining work before anything exposes detach is tracked in [#105](https://github.com/nabobery/fyrden/issues/105). See the operator page [A blocked detach](../../operations/detach.md).

## Context

Agents fork repos constantly (one fork per task is a common workflow, ADR-0007). A full copy per fork multiplies storage; a shared object pool makes forks nearly free but creates a visibility problem, because one pack can contain objects from several forks, including private ones.

Facts:

- git's `alternates`, chr33s/git's "borrowed packs" and GitHub's fork networks all share objects across forks. GitHub's Blackbird code search dedupes by blob SHA across forks (verified in the Blackbird post).
- The design study recommended a shared pool per fork network, with no dedupe across unrelated repos, because "object already present" behaviour can leak existence.
- The engine review found three ways a shared pool leaks or loses data:
  - With no want validation, a client can fetch any object in a shared pack by SHA, including a sibling private fork's objects.
  - Detaching a fork by byte-copying shared packs copies objects the fork never reached.
  - GC that snapshots refs fork by fork, with no barrier against fork creation, can delete packs a new fork just started referencing.
  - A reachability union held as a JS `Set` across 1,000 forks would exceed 128 MB.

## Decision

1. **Fork network.** Every repo belongs to a fork network (network id in the D1 directory). A fork reuses the network's immutable packs in R2 and gets its own `RepoDO` with its own refs and its own packs for new pushes.
   **Fork commit graph.** Fork creation copies the parent's verified commit-graph rows for the closure of the exported refs into the new `RepoDO` (paged, alarm-sliced); the fork is published only after the copy completes. Fork-PR import copies the rows for the PR's commits not already in the base graph. Cost: one row written per commit (about $1 per million commits past the included allowance, estimate). A network-shared commit graph in `NetworkDO` is a post-v1 optimization.
2. **`NetworkDO`** (one per network) owns the **network pack registry**: which packs exist in the network, their refcounts and leases. Fork creation, pushes that add packs, and network GC are ordered through it. GC takes a fence: no fork creation during its mark phase, or a second mark pass after the TTL.
3. **Network-wide reachability GC**. Reachability is marked per pack as a bitset indexed by object position in the pack's `.idx` (about 125 KB per million objects per pack), and GC is resumable per pack. Unreachable objects follow the `UNREACHABLE_GARBAGE` + TTL rule (ADR-0010).
4. **Visibility boundary is the want check and repo-scoped object authorization.** Upload-pack serves only objects reachable from this repo's own refs (ADR-0012). Outside git, a commit is readable through repo R only if it is in R's own verified `commits` table, which holds only commits pushed to R, created in R, copied at fork time from R's parent, or imported through R's PR refs. Trees and blobs are served only through a commit context `(commit, path)` that passes that check; raw SHA-addressed blob reads require a commit context; diffs require both `base_sha` and `head_sha` to pass. Sharing packs never widens what a fork can read. Test: two private siblings in the same network.
5. **Detach on visibility split** (for example, making a fork private while the parent stays public, or the reverse). Detach is a **reachable-closure rewrite**: walk the fork's refs, stream each reachable object out of the shared packs into new packs owned by the fork, verify the new object set equals the closure, then switch the fork to its own network. It runs in the background. Shared packs are never byte-copied.
   **Detach keeps recent reflog history** (amended 2026-11-24, accepted; not built yet, tracked in #100). Detach's roots are the refs, published releases' tags and commits, recorded CI runs' commits, and **both ids of every reflog entry within the reflog retention**, read in the same synchronous block as the refs each round. Their whole closure is marked, copied and verified before the swap, as network and repository GC already treat them. An entry whose object no source pack holds is skipped and its row kept; a held one with a missing descendant fails the round. No object that only a sibling reaches is copied: a fork does not inherit its parent's reflog, and its entries name only what its own refs named. Rejected: deleting the stale rows or having GC skip them, because a commit pushed during a detach and then abandoned is held by a new pack while its tree or parents are only in the old ones, so both the run registration and GC still fail (reproduced 2026-11-24). Detach is not a purge: a repository without forks never detaches.
   **Detach fence.** After the closure copy, a catch-up pass copies objects pushed meanwhile; then a short write freeze on the detaching repo covers the final swap, which checks `ref_state.version` (and, as first written, the network membership version: dropped 2026-11-25, see below). New packs written during detach go to the new network generation. The commit table is rebuilt from the new closure. Test: push, lease expiry and eviction during detach.
   **Detach ends or says why** (amended 2026-11-25, accepted; not built yet, tracked in [#105](https://github.com/nabobery/fyrden/issues/105); needed before anything exposes detach). A detach finishes when it can; otherwise it stops in a visible state with writes working and nothing lost, and continues when asked:
   - *Intent.* `NetworkDO` stores the operation (its id, the old and the new network id) in the transaction that sets `detaching`; a retry sends the same one, and `RepoDO` accepts it once. An unresolved operation, not the job's state, is what "detaching" means.
   - *Forward only* once the repository accepted the start: pushes already go to the new network, so undoing is a second migration. After the swap, `notify` is retried without a limit at a capped interval.
   - *`blocked`.* A missing object blocks at once, transient failures after a limited time of capped retries. Blocked releases the freeze and records the reason; an operator resumes it with its cursor. Attempts reset on the detach's own progress only. Outputs are leased while the job runs and rebuilt on resume if they are gone.
   - *Freeze.* Enforced where refs are committed (`commitSync`), against a detach's freeze only: ordinary holders of the commit lock (pushes, maintenance) must not refuse other ref updates. Renewed per slice up to a deadline (**Proposed** 2 minutes), then released and tried again later; after a few tries the detach blocks as too busy.
   - *Size limit first.* A repository over a limit (value **Open**, to be measured; GitHub's own is 1 GB) is refused before anything changes. Catching up only on what moved, instead of marking the whole closure each round, is built when a full round is measured to exceed the freeze deadline; until then large forks cannot detach.
   - *No fork is created across the start of a detach* (**Proposed**: found after the acceptance). A detach is refused while a fork of the repository is `joining`, decided in the transaction that sets `detaching`; and `beginFork` checks, when it records the exported packs, that the parent is still `active` and that every pack is of this network. Today neither is checked (reproduced 2026-11-25): a fork whose export runs after the detach began borrows a pack of the new network that no network holds a claim on.

   **The swap does not check the network membership version** (dropped 2026-11-25; the code never did). The check was to notice a network that changed under the detach. It would neither be needed nor work:
   - *What the detaching repository keeps does not depend on other members.* Its closure comes from its own refs, releases, runs and reflog, read from its own view. `ref_state.version` covers the refs and the reflog, run roots are read again in the swap, and a pack that leaves the view starts another round. Another member joining, leaving or detaching changes none of these.
   - *What other members keep does not depend on the swap.* It supersedes packs in this repository's view only. Their claims are their own, and the network deletes a pack only when nobody claims it and after the two phases of item 8.
   - *It does not stop the one membership change that matters,* a fork of this repository. New ones are refused while it is `detaching`; one already `joining` is in the version recorded at the end of the catch-up, so the check passes (at most one more round starts when the fork completes). That needs the rule above, at the start of the detach, not at the swap.
   - *It costs progress.* Every unrelated fork, deletion or detach in the network changes the version, so a busy network would force rounds without end, or a longer freeze.
   - *It cannot be atomic.* The version is in `NetworkDO` and the swap is a transaction of `RepoDO`; a version read over RPC can be old when the transaction commits.
   Reopen if some membership change is found that alters this repository's closure without moving its refs, adding a run or replacing a pack it reads.
6. **No cross-network dedupe.** Unrelated repos never share packs.
7. **All response caches use repo-scoped keys** (blobs, trees, rendered views, diffs, archives), so a shared blob SHA cannot leak through a cache. Only the internal pack-block tier is network-scoped, and it is used only after the repo-level check (ADR-0012).
8. **Two-phase pack deletion.** The lifetime authority is `NetworkDO` for shared packs and `RepoDO` for unshared own packs. Phase 1: the authority marks the pack `condemned` and tells every member `RepoDO`; members flip their view entry to `condemned` and refuse new leases on it; the authority waits for acks from all members (retried; deletion blocks until every member acks). Phase 2: after all pre-existing leases expire and the 30-day retention passes (ADR-0010), the pack is deleted physically.
9. **View cap.** A repo's full view (own + borrowed packs) is capped at **Proposed** 32 packs; when a fork's view would exceed it, `NetworkDO` compacts shared base packs (ADR-0012). Fork-of-fork fixtures test it.
10. **Restore vs network GC.** Restoring a member `RepoDO` (PITR) is a runbook step: (1) pause network GC for that network; (2) reconcile the restored pack view and claims with `NetworkDO`, re-claiming packs the restored view references and invalidating acknowledgements and deletion jobs for them; (3) reopen reads and writes. Drill: restore one member while a shared-pack deletion is pending (ADR-0027).

## Consequences

Positive:

- Forks cost a `RepoDO`, one commit-graph row per reachable commit and a registry update; no pack copy. Agent fork-per-task workflows stay cheap.
- Visibility is enforced in one place (want validation), and detach produces a clean, verified closure.

Negative:

- Two DOs (`NetworkDO` and `RepoDO`) are involved in pushes and GC, which is not one transaction. Ordering relies on the `NetworkDO` fence and leases.
- Network GC work grows with network size; it is resumable but slow for large networks.
- Detach of a large fork reads and rewrites its whole closure, which takes time and R2 operations.
- Storage attribution per fork (for quotas) is not obvious when packs are shared.

Follow-ups (**Open**):

- Exact push protocol between `RepoDO` and `NetworkDO` (which DO commits first, and recovery on partial failure). Deletion and detach are fenced (items 5 and 8); the push-time ordering is still Open.
- How shared-pack storage is attributed to forks and orgs for quotas (ADR-0007).
- Whether deleting the root repo of a network promotes another fork as the root.
- Behaviour of cross-network PRs (forks across visibility boundaries after detach).
- **Making a private repository public** (direction chosen 2026-11-24; design with the visibility feature): a commit that no ref or published release reaches at that moment stays unreadable by SHA (API, web, diffs) to anyone without write access; maintainers keep it until its retention ends. Nothing is purged. The change warns first that reachable history, pull request heads and CI history become public, and that exposed secrets must be rotated. Commits abandoned after publication were already public, so they follow the ordinary rule. Private forks stay private and detach. GitHub carries abandoned commits over; this is deliberately stricter. Open: CI runs and events that name a hidden commit; how the check is made cheap; repositories with no detach must get the same rule.

## Alternatives considered

- **Copy-on-fork.** Rejected: doubles storage per fork; impractical for agent workloads.
- **Global content-addressed object pool across all repos.** Rejected: existence leaks between unrelated repos and a GC that spans everything.
- **Detach by background pack copy** (as first decided). Replaced by the closure rewrite: byte copies carry other forks' objects.
- **Abort a detach after it started, or lengthen the freeze.** Rejected 2026-11-25: an abort must move pushes back from the new network, and a longer lock only hides a round that does not fit it.
- **Time-based grace instead of a fence between GC and fork creation.** Rejected: a fork created inside the TTL window can still lose objects.

## Evidence

- https://github.blog/engineering/architecture-optimization/the-technology-behind-githubs-new-code-search/
