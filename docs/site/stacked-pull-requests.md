# Stacked pull requests

A stack is a chain of pull requests in one repository. Each pull request targets the branch below it. Fyrden discovers the chain automatically and merges it from the bottom up.

Fyrden needs no special branch prefixes, PR description comments, or client-side metadata to track a stack. When pull request `#2` targets `#1`'s head branch and `#1` targets `main`, Fyrden treats `[#1, #2]` as a stack on trunk `main`. All limits and edge cases are documented in [Stacked pull requests](../operations/limits.md#stacked-pull-requests).

## What counts as a valid stack?

Fyrden walks the pull requests linked to the one you ask about through their head and base branches:

- **Open layers** chain from bottom to top, each based on the head branch of the open pull request below it.
- **Merged layers below** stay visible at the bottom of the stack when a bottom open pull request is still based on a merged pull request's head branch and that branch still points at its merged commit. The trunk is the base branch below those merged layers.
- **Single pull requests** with no linked layers above or below are a stack of one.

`stacks.get` and `stacks.summary` classify the queried pull request with a top-level `kind`:

| Response `kind` | Meaning |
|---|---|
| `stack` | A valid linear stack of 1 to 50 layers, merged layers below included |
| `rejected` | Linked pull requests fail a structural rule; `diagnostics` lists every reason found, and nothing can land |
| `fork` | The queried pull request's head branch lives in a fork (stacks require same-repository branches) |
| `not_open` | The queried pull request is closed or merged |
| `too_large` | The stack exceeds 50 layers once merged layers below are counted (`MAX_STACK_SIZE`, Proposed), or walking linked pull requests visited more than 5,000 pull requests (Proposed) |

When `kind` is `rejected`, `diagnostics` lists every structural problem found:

| Diagnostic kind | Meaning |
|---|---|
| `cycle` | Linked pull requests form a base-to-head loop |
| `fan_out` | One layer has more than one open child pull request based on its head branch |
| `fork_layer` | Another linked layer in the stack has its head branch in a fork |
| `duplicate_head` | Two open pull requests share the same head branch |
| `broken_link` | A parent layer's head branch was deleted |
| `too_large` | More than 50 open layers are linked (`MAX_STACK_SIZE`, Proposed) |

## How to create a stacked pull request

Push a chain of branches in the same repository, then open one pull request per branch with each layer targeting the branch below it.

```sh
git checkout -b stack/1-schema main
# commit layer 1
git push -u origin stack/1-schema

git checkout -b stack/2-api stack/1-schema
# commit layer 2
git push -u origin stack/2-api
```

Open each pull request with the CLI, REST API, or MCP:

```sh
# With the fyrden CLI
fyrden pr create --title "Add schema" --base main --head stack/1-schema
fyrden pr create --title "Add API handlers" --base stack/1-schema --head stack/2-api
```

Over REST (`POST $API/api/repos/{owner}/{repo}/pulls`) or MCP (`create_pull_request`), pass `"base": "main", "head": "stack/1-schema"` for layer 1 and `"base": "stack/1-schema", "head": "stack/2-api"` for layer 2. You can also create branches and commits without a local clone using `POST /api/repos/{owner}/{repo}/git/refs` and `POST /api/repos/{owner}/{repo}/file-commits` (MCP tools `create_ref` and `commit_files`); see [Open a stacked pull request](agent-recipes.md#open-a-stacked-pull-request) for a full worked example.

## Stack readiness states

Fyrden exposes two read operations for stacks:

- `GET /api/repos/{owner}/{repo}/pulls/{number}/stack/summary` (MCP tool `get_stack_summary`) returns the trunk, each layer's number, title, state, and draft flag, and any active land's state. It reads only the repository Durable Object and counts against the `read` rate limit.
- `GET /api/repos/{owner}/{repo}/pulls/{number}/stack` (MCP tool `get_stack`) evaluates each layer's readiness using the same mergeability, review, thread, ruleset, and check logic as `pulls.status.get`. It counts against the `expensive` rate limit. Required checks are included only when the caller's token has `statuses:read` (`checks_included: true`).

Each layer in `stacks.get` has one of seven readiness states:

| Status | Meaning |
|---|---|
| `ready` | Mergeable now with every layer below it ready or merged |
| `blocked_downstack` | This layer is ready on its own, but a layer below it is not |
| `waiting` | Mergeability, required approvals, unresolved review threads, rulesets, or required checks are pending or unmet |
| `conflicted` | The layer has merge conflicts with its base branch |
| `draft` | The pull request is marked as a draft |
| `already_merged` | A merged layer still sitting below open layers |
| `closed` | A closed layer in the chain |

`stacks.get` also summarizes the stack with `landable_up_to` (the highest layer ready with all layers below ready or merged), `blocking_layer` (the lowest layer neither ready nor merged), and `can_land_all`.

## How to inspect and land a stack

### Web UI

Every open pull request in a stack of two or more layers shows a **stack strip** at the top of its conversation page (`#stack`). The strip lists the trunk branch, every layer in bottom-to-top order with a link to each pull request, and the status of any land currently running or paused. Click **Check readiness** (`?stack=readiness#stack`) to evaluate every layer's readiness on demand.

Starting, resuming, and aborting a stack land are not wired to buttons in the web UI yet. Use the REST API or MCP to land a stack.

### REST API

Required permissions for stack land operations:

- **Start or resume a land (`POST .../stack/land`):** repository write access, `contents:write`, and `pull_requests:write`.
- **Dry run (`dry_run: true`):** repository write access, `contents:write`, and `pull_requests:read`. Only the pull request permission narrows for a dry run; write access and `contents:write` are still required.
- **Abort (`POST .../stack/land/abort`):** repository write access and `contents:write`.
- **Include required checks in readiness or dry-run output:** add `statuses:read`.

1. **Inspect readiness** from any pull request number in the stack:

```sh
curl -sS "$API/api/repos/ada/app/pulls/2/stack" \
  -H "Authorization: Bearer $TOKEN"
```

2. **Preview the land with a dry run.** `dry_run: true` returns the planned `preview` steps, `readiness`, and `reapproval` (layers whose approvals may stop counting after rebasing under `dismiss_stale_reviews_on_push` or `require_last_push_approval`):

```sh
curl -sS -X POST "$API/api/repos/ada/app/pulls/2/stack/land" \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"merge_method": "squash", "dry_run": true}'
```

3. **Start the durable land.** Pass `merge_method` (`merge`, `squash`, or `rebase`), an optional `up_to_pull` to stop after a specific layer, an optional `stop_on_layer` to pause before verifying that layer, and an `Idempotency-Key` header:

```sh
curl -sS -X POST "$API/api/repos/ada/app/pulls/2/stack/land" \
  -H "Authorization: Bearer $TOKEN" \
  -H "Idempotency-Key: land-stack-2-1" \
  -H "Content-Type: application/json" \
  -d '{"merge_method": "squash"}'
```

4. **Poll progress** until `state` reaches `completed`, `paused`, `aborted`, or `failed`:

```sh
curl -sS "$API/api/repos/ada/app/pulls/2/stack/land" \
  -H "Authorization: Bearer $TOKEN"
```

5. **Resume a paused land** after fixing the cause. Send `resume: true` without `accept_head_sha` first; `accept_head_sha` is valid only when the land is paused on `head_drift`:

```sh
curl -sS -X POST "$API/api/repos/ada/app/pulls/2/stack/land" \
  -H "Authorization: Bearer $TOKEN" \
  -H "Idempotency-Key: land-stack-2-resume-1" \
  -H "Content-Type: application/json" \
  -d '{"resume": true}'
```

When you fix a pause by pushing new commits to a layer's branch (such as after `rebase_conflicted`), resuming without `accept_head_sha` causes the executor to pause with `reason: "head_drift"` and report the new commit in `pause.observed_head_sha`. Verify that SHA, then resume again with `"accept_head_sha": "<observed_head_sha>"`.

Send each resume with a new `Idempotency-Key` (for example `land-stack-2-resume-2` for the one with `accept_head_sha`). Reuse a key only to retry the same request: an identical request with the same key replays the first answer without resuming, and a different request with the same key answers `422 idempotency_key_reused`.

6. **Abort an active land.** Layers already merged stay merged, and any unpublished rebase is dropped:

```sh
curl -sS -X POST "$API/api/repos/ada/app/pulls/2/stack/land/abort" \
  -H "Authorization: Bearer $TOKEN" \
  -H "Idempotency-Key: land-stack-2-abort-1"
```

If a rebase merge of the current layer is mid-flight, abort returns `409 merge_in_progress`; send the abort again once that merge finishes.

### MCP

All five stack operations are exposed in the `pulls` toolset at `$API/mcp`:

| MCP tool | Operation | What it does |
|---|---|---|
| `get_stack_summary` | `stacks.summary` | Lists layers and active land progress without evaluating readiness |
| `get_stack` | `stacks.get` | Returns layers, readiness states, diagnostics, and any active land |
| `land_stack` | `stacks.land` | Previews (`dry_run: true`), starts, or resumes (`resume: true`) a land |
| `get_stack_land` | `stacks.land.get` | Returns the latest land's state, current step, pause reason, and merged layers |
| `abort_stack_land` | `stacks.land.abort` | Stops an active land while keeping already-merged layers |

See [Review and land a stack](agent-recipes.md#review-and-land-a-stack) for a worked MCP sequence.

### CLI

You can create stack layers with `fyrden pr create --base <parent> --head <child>`, inspect single pull requests with `fyrden pr status <n>`, and approve layers with `fyrden pr review <n> --approve`. Dedicated `fyrden` CLI commands for inspecting and landing stacks are not built yet; use the REST API or MCP for stack-level operations.

## How the durable land executor works

Each land runs inside the repository Durable Object and advances one layer at a time, bottom first:

1. **Verify** the layer's head SHA, base branch, and readiness (waiting up to 10 minutes, Proposed, for pending mergeability or gates).
2. **Merge** the layer into the trunk using `merge_method` at its verified head SHA.
3. **Retarget** the next layer above from the merged layer's head branch to the trunk (preserving its approvals when its head has not moved).
4. **Rebase** that next layer onto the trunk's tip by replaying its own commits (up to 250 commits, no merge commits), publishing only if the trunk has not moved.
5. **Await required checks** on the rebased head (up to 6 hours, Proposed) before verifying and merging that layer in turn.

If the bottom open layer is already sitting on a merged layer's branch, the executor starts by retargeting and rebasing it onto the trunk before verifying it. When `up_to_pull` stops early, the layer directly above `up_to_pull` is still retargeted and rebased onto the trunk so it stays clean.

### Pause reasons

When something unexpected happens, the land pauses without changing anything past that point and populates `pause` and `detail` with structured data:

| Pause reason | Cause and recovery |
|---|---|
| `stop_on_layer` | Reached the layer requested in `stop_on_layer`; call `land` with `resume: true` when ready |
| `head_drift` | A layer's head branch moved from `expected_head_sha` to `observed_head_sha`; inspect the new commit and resume with `accept_head_sha` |
| `base_changed` | A layer was retargeted to `observed_base_ref` outside the land |
| `layer_not_ready` | The layer's status is not `ready` (for example `approval_required` after a rebase under `dismiss_stale_reviews_on_push` or `require_last_push_approval`); satisfy the gate and resume |
| `merge_refused` | The merge failed a check or ruleset (such as a missing code owner review); fix and resume |
| `retarget_refused` | Retargeting the next layer was refused; inspect `refusal` and `detail` |
| `rebase_conflicted` | Replaying the next layer onto the trunk produced conflicts (paths listed in `detail`). Rebase locally, push the fix, resume without `accept_head_sha`, inspect the resulting `head_drift` pause (`observed_head_sha`), then resume with `accept_head_sha` set to that verified SHA |
| `rebase_refused` | Rebase hit a ruleset, merge commit, or commit limit. Fix locally, push, resume without `accept_head_sha`, inspect the resulting `head_drift` pause, then resume with the verified `accept_head_sha` |
| `checks_failed` | Required checks on the rebased layer failed or timed out; fix and resume |

Only one land can hold a given layer at a time (`land_in_progress`), and a repository allows up to 5 active lands concurrently (Proposed). Three consecutive unexpected errors move a land to `failed` (Proposed).

## Related pages

- [Pull requests and reviews](pull-requests.md) for single pull request reviews, suggestions, conflicts, and merges.
- [Agent recipes](agent-recipes.md#open-a-stacked-pull-request) for complete REST and MCP stack workflows.
- [Stacked pull requests in Limits](../operations/limits.md#stacked-pull-requests) for all quotas and timeouts.
