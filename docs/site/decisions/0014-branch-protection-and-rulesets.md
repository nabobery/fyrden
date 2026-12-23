# ADR-0014: Branch protection as rulesets, enforced at push and at merge

- Status: Accepted, 2026-10-10 (amended 2026-10-10 after review)

## Context

Branch protection is the forge's main safety control, and in an agents-first forge it is how owners keep agents from pushing straight to `main`. GitHub has two generations: classic protected branches and the newer **rulesets** (named, layered rules targeting ref patterns, with bypass lists). The feature inventory lists "CODEOWNERS, rulesets and protected branches with patterns" in its v1 tier.

Where enforcement can happen:

- **At push**: the ref-update command lines (`old-sha new-sha refname`) come at the head of the receive-pack body, before the pack. The Worker can parse them and reject a push before streaming the pack. This was inferred from the pkt-line format and gitflare's command parser and needs a test.
- **At merge**: the merge saga re-checks head SHA, approvals and checks in one `RepoDO` transaction with the ref CAS (ADR-0009, ADR-0013).
- With the own engine, refs live in `RepoDO`, so a final check can also run inside the ref transaction, not only in the Worker.

## Decision

v1 branch protection uses a **ruleset-shaped model**:

1. **Targets**: ref name patterns (branches and tags).
2. **Rules**:
   - no force-push;
   - no deletion;
   - require a pull request before merging;
   - require N approvals;
   - require named status checks to pass;
   - dismiss stale approvals when new commits are pushed (consistent with SHA-bound approvals, ADR-0009);
   - **principal-type rules**, for example "agents must open a PR" (agents cannot push directly to a protected ref even if their grant includes write access);
   - allowed merge strategies (ADR-0013);
   - require signed commits (server-created commits are signed by the platform key, agents register signing keys);
   - optional `require_up_to_date`: the PR head must contain the base tip before merging.
3. **Two evaluation points**:
   - **pre-check**, in the Worker on the ref-update commands before the pack is streamed: only rules that need ref names, the command type and the principal type (ref-name targeting, deletion, require PR, principal-type rules);
   - **commit time**, inside the `RepoDO` transaction that moves the ref (push finalization and merge): rules that need the commit graph or objects (no force-push and fast-forward checks, signed commits) and a re-check of every other rule, using the ruleset version current at commit (ADR-0012). For "require signed commits", the set checked per updated ref is the commits reachable from that ref's new tip and not from that same ref's old tip, including commits already stored from other branches (cached per-SHA verification results, verified on demand if absent; ADR-0012). Tests: unsigned tip, unsigned ancestor under a signed tip, unknown key, ruleset change during upload, atomic multi-ref push, promoting an unsigned commit from an unprotected branch.
4. Rulesets apply to every principal type (user, agent, installation). Bypass is an explicit, audited permission granted by an org admin (ADR-0006).

## Consequences

Positive:

- Owners can let agents work freely on branches and still require human review for protected refs.
- Early rejection at push saves bandwidth and R2 writes for pushes that would fail.
- The ruleset shape leaves room for more rule types later without a model change.

Negative:

- Rules run twice per push (pre-check and commit time), so evaluation must stay cheap and cacheable.
- Signature verification adds CPU to indexing for repos that require signed commits.

Follow-ups (**Open** unless noted):

- Repeating the ruleset check inside the `RepoDO` ref transaction (resolved after review: yes, the commit-time evaluation point in item 3).
- Signed-commit requirements (resolved, item 3).
- CODEOWNERS (required review from owners of changed paths) is not in the v1 rule list.
- Linear-history rules, required deployments and tag-specific rules.
- Ruleset layering semantics (org-level vs repo-level, precedence) and the bypass model.
- Test the push pre-check against real `git` clients, including atomic pushes with multiple refs (ADR-0025).

## Alternatives considered

- **Classic per-branch protection settings.** Rejected: rulesets are GitHub's newer model and layer better across org and repo.
- **Enforce only at merge.** Rejected: direct pushes to protected refs must be blocked at push; git has no pre-receive hook in this architecture other than Fyrden's own pre-check.
- **Enforce push rules only in the DO, after the pack is uploaded.** Not chosen: the pre-check rejects bad pushes before any bytes are stored.

## Evidence

- https://github.com/git/git/blob/master/Documentation/gitprotocol-pack.adoc
