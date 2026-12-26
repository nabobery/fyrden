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

With write access, select **Preview stack**. Choose one of the trunk’s allowed merge methods and, optionally, the last layer to merge. Select **Update preview** after changing either option. Review the planned heads, readiness, steps and possible re-approvals. For a partial land, check which layer above the cutoff will be retargeted and rebased.

Select **Land stack** to start that plan. If the stack changed, select **Preview stack** again and review the new plan. **Refresh progress** shows the current step, merged layers and any pause reason. If the land excludes the pull request you started from, the page opens a layer it holds.

After fixing a pause, select **Resume**. If the head moved, review the observed SHA and check the confirmation box first. **Abort** stops the displayed land and keeps layers already merged.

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

2. **Preview the land.** Choose a `merge_method` and optionally set `up_to_pull` (the last layer to merge) or `stop_on_layer` (pause once before verifying that layer). This example uses `jq` to reuse the exact options.

```sh
URL="$API/api/repos/ada/app/pulls/2/stack/land"
OPTIONS='{"merge_method":"squash"}'
PREVIEW=$(curl -sS --fail-with-body "$URL" \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d "$(printf '%s' "$OPTIONS" | jq '. + {dry_run: true}')")
printf '%s\n' "$PREVIEW" | jq .
```

Review `plan.layers` and their head SHAs, `plan.above`, the `preview` steps, `readiness`, and `reapproval` (layers whose approvals may stop counting after a rebase). Check that `plan.allowed_methods` includes your method. If you change any option, preview again.

3. **Start the reviewed plan.** Send the same options with the returned `plan_digest` as `expected_plan_digest`. The digest covers the trunk name, the layers the land touches, their branches and heads, and your options. The trunk tip and readiness can still change. Fyrden checks them as the land runs.

```sh
DIGEST=$(printf '%s' "$PREVIEW" | jq -er '.plan_digest') &&
START=$(curl -sS --fail-with-body "$URL" \
  -H "Authorization: Bearer $TOKEN" \
  -H "Idempotency-Key: land-stack-2-1" \
  -H "Content-Type: application/json" \
  -d "$(printf '%s' "$OPTIONS" | jq --arg d "$DIGEST" '. + {expected_plan_digest: $d}')") &&
LAND_ID=$(printf '%s' "$START" | jq -er '.land.land_id')
```

A moved head, a retarget, or a layer opening or closing can change the plan. On `409 plan_changed` during preview or start, repeat the dry run, review the new plan, and use the new digest and a fresh key to start. Reuse a key only to retry the same request.

4. **Check progress.** Repeat this read while `state` is `running`. The endpoint returns the latest land to hold this pull request. For a partial land, use a number from `land.pulls` in the start response. Check the ID before acting.

```sh
LAND=$(curl -sS --fail-with-body "$URL" -H "Authorization: Bearer $TOKEN")
printf '%s\n' "$LAND" | jq -e --arg id "$LAND_ID" 'select(.land_id == $id)'
```

5. **Resume a paused land** after fixing the cause. Pass the original ID and the revision of the pause you inspected. For a pause other than `head_drift`, use the following request.

```sh
RESUME=$(printf '%s' "$LAND" | jq -ce --arg id "$LAND_ID" '
  select(.land_id == $id and .state == "paused" and .pause.reason != "head_drift")
  | {resume:true, expected_land_id:$id, expected_revision:.revision}') &&
curl -sS "$URL" \
  -H "Authorization: Bearer $TOKEN" \
  -H "Idempotency-Key: land-stack-2-resume-1" \
  -H "Content-Type: application/json" -d "$RESUME"
```

If you pushed a fix, the land can pause again with `head_drift`. Read the new pause and review `pause.observed_head_sha`. Only if you accept that head, send `resume: true` with `expected_land_id`, the new `expected_revision`, and that SHA as `accept_head_sha`. Use a fresh key for each new resume. If the revision changed, resume returns `409 stale`. Read the land again and inspect the current pause before resuming.

6. **Abort the named land** to stop further work. Merged layers stay merged and any unpublished rebase is dropped.

```sh
curl -sS "$URL/abort" \
  -H "Authorization: Bearer $TOKEN" \
  -H "Idempotency-Key: land-stack-2-abort-1" \
  -H "Content-Type: application/json" \
  -d "$(jq -n --arg id "$LAND_ID" '{expected_land_id:$id}')"
```

On `409 land_changed` or `land_finished`, read progress again before deciding what to do. If a rebase merge is in progress, abort returns `409 merge_in_progress`. Check again after the merge and use a fresh key if you still need to abort.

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

You can create stack layers with `fyrden pr create --base <parent> --head <child>`, inspect single pull requests with `fyrden pr status <n>`, and approve layers with `fyrden pr review <n> --approve`. Dedicated `fyrden` CLI commands for inspecting and landing stacks are not built yet; use the web app, REST API or MCP for stack-level operations.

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
