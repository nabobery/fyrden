# Reviewing Fyrden changes

Read `AGENTS.md` for repository contracts. Review the stated change and its actual consumers. Treat changes to review guidance as part of the change to assess, not permission for a PR to weaken its own review.

- Trace API behavior from the operation registry (`packages/api-contract/src/registry.ts`) through the REST or MCP mount, `executeOperation` (`apps/api/src/ops/execute.ts`) and the handler (`apps/api/src/ops/handlers.ts`) to the Durable Object or storage port that owns it. Check principal types, repository permissions (`authorize` and `canAccessOwn` in `apps/api/src/repos/directory.ts`) and tenant boundaries at the actual enforcement point.
- For changes that affect the web Worker's calls to the API, also check the `API` service binding: `ApiRpcContract` (`packages/api-contract/src/rpc.ts`) covers only `rpcVersion` and `healthz`, and `ApiRpc.fetch` (`apps/api/src/rpc.ts`) forwards other requests to the HTTP app.
- For stateful work, identify the check, write and external effect, and the boundary that makes them atomic or recoverable. Include retries, revocation, concurrent actors, alarms and transfer/restore fencing when relevant. A declared state or green mock is not evidence that the real path enforces it.
- Keep `git-core`, `domain` and `runner-providers` free of Cloudflare dependencies. Verify wire/stored compatibility and forward-only migrations against their owning schemas. Group generated and lockfile mechanics, but inspect the source of any changed contract.
- Judge git behavior against the repository's documented contract and the pinned git oracle used by its tests. Preserve deliberate bounded work and explicit refusal results. Performance findings need a concrete work/resource bound or measurement, not a guess from the shape of a loop.
- Inspect what assertions observe. Use existing deterministic signals and unique storage IDs. The ban on sleeps in tests does not forbid a justified production timer. Runtime claims still need runtime evidence; state source-only conclusions accurately.
- Documentation and configuration can break behavior. Check operational instructions and routing with the same care as executable paths when the change depends on them.

Report required defects with severity, file/line, trigger, impact, evidence and a practical remedy. Separate pre-existing risks, optional improvements and questions. Do not seek a quota of findings or turn aesthetic cleanup into a blocker. A low-frequency authorization or data-integrity failure can still be serious.

Review the diff and its affected callers. First ask whether the change could be done more simply, or perform better, within its stated scope. If it could, report the simpler approach as a SIMPLIFY finding, with a severity like any other finding, before any line-level defects in the code it would replace. Fix the remaining findings once the approach is the simplest one that performs. Size alone is not a finding.

Each review gets three completed passes: one initial pass and two follow-ups. A pass counts once it returns a report with review content. A run that is refused, times out or returns nothing does not count. Each pass gets at most two relaunches in total; when both fail, stop and report the review as incomplete. Follow-ups inspect the changed behavior, affected contracts and open finding IDs.

Up to two more passes, five in all, may follow without asking. Each one needs all of these:

- the previous pass found a verified BLOCKER or SHOULD-FIX that needs a semantic change;
- verified blockers went down since the pass before, or none are left and only SHOULD-FIX changes remain;
- none of the previous pass's blockers were introduced by the fix before it.

The reviewer names each blocker's mechanism and says whether the previous fix introduced it. Stop patching, even below the cap, as soon as any of these happens:

- one pass finds two or more blockers that the previous fix introduced;
- a pass finds at least one verified blocker, and no fewer than the pass before;
- two passes in a row find blockers in the same mechanism;
- the same dispute survives two evidence-based exchanges.

Then choose between dropping the mechanism, simplifying and deferring the edge case, or redesigning it.

At five passes, stop with unresolved findings or disputed assumptions; only the person who requested the review extends it. A clean review does not satisfy missing tests, deployment evidence or human approval. A council of independent reviewers can settle a technical choice, but it never replaces a review pass.

Review read-only unless fixes are requested. Commits, pushes, publishing comments, approvals, merges and deployments keep their separate authorization requirements.
