# ADR-0013: Merge strategies, precomputed mergeability and the web conflict editor

- Status: Accepted, 2026-10-10 (amended 2026-10-10 after review)

## Context

Merging is where git storage, PR state, reviews and checks meet. The forge must produce merge commits, squashes and rebases server-side, tell users before they click whether a PR can merge, and help resolve conflicts.

Facts:

- GitHub moved merges from libgit2 to merge-ort, cutting the average merge on github/github from 71 ms to 7.74 ms. Merges are CPU-bound tree and text work.
- The DO budget is 30 s CPU per request (measured), reset per request; alarms can continue work across requests (ADR-0003, ADR-0012).
- chr33s/git has `diff3`, `mergeText` and `mergeTrees` (recursive/ours/theirs); rename-aware tree merge was not found (unverified).
- The feature inventory lists merge, squash and rebase as MVP, and "conflict detection (mergeability): background three-way merge check cached per head SHA". A search summary says Forgejo lacks on-website conflict resolution (unverified).
- The data model makes approvals and checks SHA-bound and checks them inside the merge's ref transaction (ADR-0009).
- The strategy and conflict-handling choices were reopened once; the answers below are final, including the rebase-merge gates.

## Decision

### Strategies

1. **All three strategies in v1**: merge commit, squash, and rebase.
2. **Rebase is capped at 250 commits by default** (configurable per deployment). A rebase that does not fit one DO request **runs across alarm slices** with a cursor, as a saga with explicit state (ADR-0012 locks and leases).
   **Idempotent replay.** Author and committer timestamps and the signing key id are fixed at saga start; Ed25519 signatures are deterministic (RFC 8032), so retrying a step produces the same bytes and SHA. Each step persists its input commit, new parent SHA, output SHA, pack id and state. Intermediate packs are leased by the saga until finalize or cancel. Tests inject failures before and after signing, upload, checkpoint and the final CAS.
3. **Allowed strategies are restrictable** per repo and per ruleset (ADR-0014).
4. **Rebase-merge gates follow GitHub**. Approvals and required checks are evaluated on the PR head SHA before the rebase. A rebase merge is allowed only if every commit applies cleanly. The rebased commits are recorded in `pr_commits_map`. Approvals are not re-established on the new SHAs. An optional ruleset rule `require_up_to_date` (the PR head must contain the base tip) gives the strict guarantee (ADR-0014). Running checks on the rebased result is a merge-queue feature, after v1.
5. **Merge as a saga in `RepoDO`**: compute the result tree and commit(s), sign them with the platform key, write them as a new pack (ADR-0010), then in one transaction re-authorize the initiator (ADR-0012), re-check head SHA, SHA-bound approvals, required checks and rulesets, and compare-and-swap the base ref. On CAS failure, retry from a fresh base a bounded number of times, then report a conflict.
5a. **Criss-cross merges.** The merge computes all merge bases; if there is more than one, it builds a virtual merge base by recursively merging them (the approach git's `ort` uses). If the virtual-base merge conflicts, the PR is marked as needing a manual merge. Fixtures cover criss-cross histories end to end, not only `merge-base --all`.
5b. **Fork PR revisions.** The base `RepoDO` merges the PR revision it has recorded in `refs/pull/<n>/head`; approvals are bound to that SHA, and a fork push arriving after the merge commit does not change what was merged. The merge API accepts an optional `expected_head_sha`. No cross-DO lock is needed, because only approved, recorded revisions can merge. Test: approve A while the fork pushes B → the merged result is A, or the merge is refused if B was recorded first (approval dismissed); never B without approval.

### Mergeability

6. **Mergeability is precomputed per (base SHA, head SHA)** when either side moves (on push), stored in `RepoDO`, and served instantly to the UI, API and MCP.

### Conflict editor

7. **A web conflict editor ships in v1**, with GitHub's limits:
   - text, line-level conflicts only (no binary, rename/delete or mode conflicts in the editor);
   - the user needs write access to the head branch, or "maintainer edits" for PRs from forks;
   - the resolution is committed to the head branch as a merge of base into head, signed with the platform key.
8. **The same resolution endpoint is exposed over REST and MCP** (ADR-0005), so agents can resolve conflicts without the UI.
9. **Resolving emits an event** (the new head commit), so agents and CI notice the new commit (ADR-0017).

## Consequences

Positive:

- All common merge workflows work in v1; teams can restrict them by policy.
- Users and agents see mergeability without waiting; merges re-verify everything in one transaction, closing the approve-then-push race.
- Agents and humans resolve simple conflicts on the server with the same endpoint.

Negative:

- Precomputing mergeability on every push costs DO CPU and R2 reads for every open PR targeting a moved branch.
- Long rebases are multi-request sagas with recovery logic.
- Without `require_up_to_date`, a rebase merge can land commits whose rebased result was never checked; teams that need that guarantee enable the rule or wait for the merge queue.
- Rename-aware tree merge is deferred: v1 reports rename conflicts as conflicts, including cases merge-ort would resolve.

Follow-ups (**Open** unless noted):

- Approval carry-over on rebase (resolved): approvals stay bound to the PR head; they are not re-established on rebased SHAs.
- Policy for recomputing mergeability when many PRs target a hot branch (batching, priority, limits).
- Rename detection in tree merges: deferred after v1.
- Long merges run in `RepoDO` alarm slices (resolved); Workflows are not used for them.
- Auto-merge and merge queue are not part of this decision (merge queue is "later" in the feature inventory; ADR-0028).
- GitHub's conflict-editor limits as listed here were not re-checked against GitHub's current docs (unverified).

## Alternatives considered

- **Merge commit only in v1.** Rejected: squash and rebase are standard expectations and the strategies share most code.
- **Uncapped rebase.** Rejected: unbounded work and saga length; 250 commits is a configurable default.
- **Compute mergeability on demand.** Rejected: slow page loads and repeated work; the feature inventory already describes a cached background check.
- **No web conflict editor (Forgejo-style, resolve locally).** Rejected: agents and quick human fixes benefit from server-side resolution.
- **Run merges in Containers.** Not needed: the measured DO budget and alarm slicing cover the expected sizes.

## Evidence

- https://github.blog/engineering/scaling-merge-ort-across-github/
