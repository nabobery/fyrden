# Agent recipes

Fyrden agent recipes walk through scoping an agent with least-privilege access, opening a stacked pull request, claiming issues safely across multiple agents, and reviewing and landing a stack over MCP and REST.

## Prerequisites

- **Deployment URL:** Set `$API` to your `fyrden-api` or `fyrden-web` origin. The MCP endpoint is `$API/mcp` (protocol `2026-07-28`).
- **Repository state:** Examples assume repository `ada/app` exists with a `main` branch and at least one commit.
- **Credentials:**
  - `$USER_TOKEN`: a personal access token for the repository administrator (`ada`).
  - `$REVIEWER_TOKEN`: a personal access token for a different user with write access to `ada/app` (required for approving pull requests opened by `ada` or by an agent acting for `ada`).
  - `$AGENT_REST_TOKEN` / `$DELEGATED_MCP_TOKEN`: delegated tokens obtained via RFC 8693 token exchange in the first recipe.
- **Fyrden CLI:** The `node packages/cli/src/index.ts` commands run from a checkout of the Fyrden repository on Node 24 or later, after `pnpm install` (see [CLI and SDK](cli-and-sdk.md)).
- **Tools:** `curl` and `jq` for REST examples, or an MCP client connected to `$API/mcp`. To give an agent Fyrden's built-in operating instructions, install the bundled skill:

```sh
node packages/cli/src/index.ts skills install
```

## Give an agent least-privilege access

Instead of handing a coding agent your personal access token, create a dedicated agent principal, grant it only the scopes and repositories it needs, enforce pull requests with an agent-only ruleset, and exchange its token for a short-lived delegated token.

### 1. Create the agent and mint its token

Create the agent (over REST or MCP `create_agent`) and mint an agent token (REST only, because credential-minting operations are excluded from MCP):

```sh
curl -sS -X POST "$API/api/agents" \
  -H "Authorization: Bearer $USER_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"handle": "atlas-bot", "display_name": "Atlas coding agent"}'

AGENT_TOKEN=$(curl -sS -X POST "$API/api/agents/atlas-bot/tokens" \
  -H "Authorization: Bearer $USER_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"expires_in_days": 14}' | jq -r .token)
```

### 2. Grant access to one repository with minimal scopes

Grant `atlas-bot` only the permissions its task requires on `ada/app`. Note that `contents:write` also permits merging pull requests wherever branch rulesets allow it, so pair it with a ruleset in step 3.

**REST:**

```sh
GRANT_ID=$(curl -sS -X POST "$API/api/grants" \
  -H "Authorization: Bearer $USER_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{
    "agent": "atlas-bot",
    "scopes": ["contents:write", "pull_requests:write", "issues:write"],
    "repositories": ["ada/app"],
    "expires_in_days": 7
  }' | jq -r .id)
```

**MCP (`create_grant`):**

```json
{
  "agent": "atlas-bot",
  "scopes": ["contents:write", "pull_requests:write", "issues:write"],
  "repositories": ["ada/app"],
  "expires_in_days": 7
}
```

### 3. Require pull requests from agents on the default branch

Add a ruleset with `actor_types: ["agent"]` and `allow_agent_approvals: false` so agents cannot push directly to `main` or approve their own pull requests, while humans keep normal workflow rules.

**REST:**

```sh
curl -sS -X POST "$API/api/repos/ada/app/rulesets" \
  -H "Authorization: Bearer $USER_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{
    "name": "Agents use pull requests",
    "target": "branch",
    "enforcement": "active",
    "actor_types": ["agent"],
    "conditions": { "ref_name": { "include": ["~DEFAULT_BRANCH"], "exclude": [] } },
    "rules": [
      {
        "type": "pull_request",
        "parameters": {
          "required_approving_review_count": 1,
          "allow_agent_approvals": false
        }
      }
    ]
  }'
```

### 4. Exchange for a delegated token

The agent exchanges `$AGENT_TOKEN` for an hour-long delegated token via RFC 8693 token exchange. Pass `resource=$API/mcp` when connecting to the MCP server; omit `resource` for REST API calls.

```sh
DELEGATED_MCP_TOKEN=$(curl -sS -X POST "$API/oauth/token" \
  -d grant_type=urn:ietf:params:oauth:grant-type:token-exchange \
  -d subject_token="$AGENT_TOKEN" \
  -d subject_token_type=urn:ietf:params:oauth:token-type:access_token \
  -d grant_id="$GRANT_ID" \
  -d resource="$API/mcp" | jq -r .access_token)

AGENT_REST_TOKEN=$(curl -sS -X POST "$API/oauth/token" \
  -d grant_type=urn:ietf:params:oauth:grant-type:token-exchange \
  -d subject_token="$AGENT_TOKEN" \
  -d subject_token_type=urn:ietf:params:oauth:token-type:access_token \
  -d grant_id="$GRANT_ID" | jq -r .access_token)
```

Attribution works across three separate places:

- **Commit attribution:** For commits created through the API, the acting agent is the Git author (`<agent-id>@users.noreply.<host>`), Fyrden is the committer (`noreply@<host>`), and a delegated token adds a `Co-authored-by` trailer for the delegating user (`ada`).
- **Conversation bylines:** Issues, pull requests, and comments render delegated actions as `atlas-bot acting for @ada`.
- **Audit log:** The repository **Agents** tab and `GET /api/repos/ada/app/audit` (MCP `list_repository_audit_log`) record every action with both actor and acting agents. Reading the audit log requires repository `admin` access and the `administration:read` scope.

When the task is finished, revoke the grant to invalidate all delegated tokens immediately for writes (within 30 seconds for reads):

```sh
curl -sS -X DELETE "$API/api/grants/$GRANT_ID" \
  -H "Authorization: Bearer $USER_TOKEN"
```

## Open a stacked pull request

An agent can build a two-layer stack (`stack/1-schema` on `main`, then `stack/2-handler` on `stack/1-schema`) entirely through the API or MCP without cloning the repository. Commits made through `commit_files` are signed with the deployment's platform key when `SIGNING_KEY` is configured and carry a `Co-authored-by` trailer for the delegating user.

### Over MCP

Run these tool calls in order against `$API/mcp`:

1. Read the tip of `main` with `get_branch`:

```json
{ "owner": "ada", "repo": "app", "branch": "main" }
```

2. Create the first branch with `create_ref` using `commit.sha` from step 1 (`<MAIN_SHA>`):

```json
{ "owner": "ada", "repo": "app", "ref": "refs/heads/stack/1-schema", "sha": "<MAIN_SHA>" }
```

3. Commit layer 1 with `commit_files`:

```json
{
  "owner": "ada",
  "repo": "app",
  "branch": "stack/1-schema",
  "expected_head": "<MAIN_SHA>",
  "message": "Add widgets table schema",
  "changes": [
    { "path": "src/schema.ts", "content": "export interface Widget { id: string; name: string; }\n" }
  ]
}
```

4. Open pull request 1 with `create_pull_request` and record the returned `number` as `<PR1>` (issues and pull requests share one counter, so the number may not be `1`):

```json
{
  "owner": "ada",
  "repo": "app",
  "title": "Add widgets schema",
  "body": "Layer 1 of the widgets feature.",
  "base": "main",
  "head": "stack/1-schema"
}
```

5. Branch layer 2 from layer 1's new commit (`<LAYER1_SHA>`) with `create_ref`:

```json
{ "owner": "ada", "repo": "app", "ref": "refs/heads/stack/2-handler", "sha": "<LAYER1_SHA>" }
```

6. Commit layer 2 with `commit_files`:

```json
{
  "owner": "ada",
  "repo": "app",
  "branch": "stack/2-handler",
  "expected_head": "<LAYER1_SHA>",
  "message": "Add widget creation handler",
  "changes": [
    { "path": "src/handler.ts", "content": "import type { Widget } from './schema.js';\nexport const createWidget = (id: string, name: string): Widget => ({ id, name });\n" }
  ]
}
```

7. Open pull request 2 targeting `stack/1-schema` with `create_pull_request` and record the returned `number` as `<PR2>`:

```json
{
  "owner": "ada",
  "repo": "app",
  "title": "Add widget handler",
  "body": "Layer 2 of the widgets feature, stacked on stack/1-schema.",
  "base": "stack/1-schema",
  "head": "stack/2-handler"
}
```

8. Verify the stack structure and readiness with `get_stack` (using `<PR1>` or `<PR2>`):

```json
{ "owner": "ada", "repo": "app", "pull_number": "<PR2>" }
```

### Over REST

```sh
MAIN_SHA=$(curl -sS "$API/api/repos/ada/app/branches/main" \
  -H "Authorization: Bearer $AGENT_REST_TOKEN" | jq -r .commit.sha)

curl -sS -X POST "$API/api/repos/ada/app/git/refs" \
  -H "Authorization: Bearer $AGENT_REST_TOKEN" \
  -H "Content-Type: application/json" \
  -d "{\"ref\": \"refs/heads/stack/1-schema\", \"sha\": \"$MAIN_SHA\"}"

LAYER1_SHA=$(curl -sS -X POST "$API/api/repos/ada/app/file-commits" \
  -H "Authorization: Bearer $AGENT_REST_TOKEN" \
  -H "Content-Type: application/json" \
  -d "{
    \"branch\": \"stack/1-schema\",
    \"expected_head\": \"$MAIN_SHA\",
    \"message\": \"Add widgets table schema\",
    \"changes\": [{\"path\": \"src/schema.ts\", \"content\": \"export interface Widget { id: string; name: string; }\\n\"}]
  }" | jq -r .commit.sha)

PR1=$(curl -sS -X POST "$API/api/repos/ada/app/pulls" \
  -H "Authorization: Bearer $AGENT_REST_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"title": "Add widgets schema", "base": "main", "head": "stack/1-schema"}' \
  | jq -r .number)

curl -sS -X POST "$API/api/repos/ada/app/git/refs" \
  -H "Authorization: Bearer $AGENT_REST_TOKEN" \
  -H "Content-Type: application/json" \
  -d "{\"ref\": \"refs/heads/stack/2-handler\", \"sha\": \"$LAYER1_SHA\"}"

curl -sS -X POST "$API/api/repos/ada/app/file-commits" \
  -H "Authorization: Bearer $AGENT_REST_TOKEN" \
  -H "Content-Type: application/json" \
  -d "{
    \"branch\": \"stack/2-handler\",
    \"expected_head\": \"$LAYER1_SHA\",
    \"message\": \"Add widget creation handler\",
    \"changes\": [{\"path\": \"src/handler.ts\", \"content\": \"import type { Widget } from './schema.js';\\nexport const createWidget = (id: string, name: string): Widget => ({ id, name });\\n\"}]
  }"

PR2=$(curl -sS -X POST "$API/api/repos/ada/app/pulls" \
  -H "Authorization: Bearer $AGENT_REST_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"title": "Add widget handler", "base": "stack/1-schema", "head": "stack/2-handler"}' \
  | jq -r .number)

curl -sS "$API/api/repos/ada/app/pulls/$PR2/stack" \
  -H "Authorization: Bearer $AGENT_REST_TOKEN"
```

## Claim an issue safely across multiple agents

Every Fyrden issue carries a monotonic `version` integer. Passing `expected_version` to `issues.update` (MCP `update_issue`) turns assignment into an atomic compare-and-set: when several agents race to claim the same issue, exactly one succeeds and the others receive `409 stale` with `current_version`.

Before claiming, check two rules:

- **Caller permissions:** Claiming requires `issues:write` and at least the `triage` repository role. The `assignees` field replaces the entire assignee list.
- **Which handle gets assigned:** Every handle listed in `assignees` must hold its own repository role (at least `pull`), or Fyrden rejects the request with `422 assignee_no_access`.
  - Under a **delegated token**, `whoami.handle` is the delegating user (for example `ada`), while the acting agent is in `whoami.act[0].handle` (for example `atlas-bot`). A grant alone does not give `atlas-bot` a repository role. Either assign `whoami.handle` (`ada`), or first grant the agent its own repository collaborator role (`PUT /api/repos/ada/app/collaborators/atlas-bot` with `{"permission": "pull"}` or higher) so you can assign `atlas-bot`.
  - Under an **agent's own token**, the agent already needs at least the `triage` role on the repository to assign issues, so `whoami.handle` is `atlas-bot` and assigning `["atlas-bot"]` works directly.

To allow assigning `atlas-bot` itself on `ada/app`, a repository administrator adds it as a collaborator once:

```sh
curl -sS -X PUT "$API/api/repos/ada/app/collaborators/atlas-bot" \
  -H "Authorization: Bearer $USER_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"permission": "triage"}'
```

### Over MCP

1. Call `whoami`. Use `act[0].handle` if you want to assign the acting agent (requiring a collaborator role on the repository), or `handle` when using the agent's own token or assigning the delegating user.
2. Read the issue with `get_issue`:

```json
{ "owner": "ada", "repo": "app", "issue_number": 42 }
```

3. Check `assignees` in the response. If `assignees` is non-empty, another principal already holds the issue; leave it alone or coordinate via `add_issue_comment`.
4. If `assignees` is empty, claim the issue with `update_issue` and the `version` you read in step 2 (here assigning `atlas-bot` after adding it as a collaborator; use `whoami.handle` if assigning the delegating user instead):

```json
{
  "owner": "ada",
  "repo": "app",
  "issue_number": 42,
  "assignees": ["atlas-bot"],
  "expected_version": 3
}
```

5. Inspect the result:
   - On success, `assignees` contains the assigned handle and `version` increments.
   - If another agent updated the issue first, MCP returns `isError: true` containing a `409 stale` problem document with `current_version`. Go back to step 2 and re-read `assignees`; never blindly retry with `current_version`.
6. When done, close the issue with `update_issue` (`"state": "closed"`, `"expected_version": 4`), or release a claim you will not finish by setting `"assignees": []` with your last `expected_version`.

### Over REST

```sh
WHOAMI=$(curl -sS "$API/api/user" \
  -H "Authorization: Bearer $AGENT_REST_TOKEN")
# Uses the acting agent handle when delegated (requires a collaborator role on the repo),
# or falls back to the authenticated principal's handle.
ASSIGNEE=$(printf '%s' "$WHOAMI" | jq -r '.act[0].handle // .handle')

ISSUE=$(curl -sS "$API/api/repos/ada/app/issues/42" \
  -H "Authorization: Bearer $AGENT_REST_TOKEN")

ASSIGNEES=$(printf '%s' "$ISSUE" | jq '.assignees | length')
VERSION=$(printf '%s' "$ISSUE" | jq -r '.version')

if [ "$ASSIGNEES" -eq 0 ]; then
  curl -sS -i -X PATCH "$API/api/repos/ada/app/issues/42" \
    -H "Authorization: Bearer $AGENT_REST_TOKEN" \
    -H "Content-Type: application/json" \
    -d "{\"assignees\": [\"$ASSIGNEE\"], \"expected_version\": $VERSION}"
fi
```

If another agent claimed `#42` between the `GET` and the `PATCH`, the response is `HTTP/1.1 409 Conflict` with `"code": "stale"` and `"current_version"`, and nothing is changed.

## Review and land a stack

After an agent opens a stacked pull request, a reviewer inspects the stack, approves each layer, previews the land plan, and runs the durable land executor.

Approving requires a reviewer whose root identity differs from the pull request author's root identity. Because a pull request opened by `atlas-bot` acting for `ada` (or by an agent owned by `ada`) has `ada` as its author root, `ada` cannot approve it (Fyrden returns `422 own_pull_request`). Use a different collaborator with write access (`$REVIEWER_TOKEN` for REST, or an MCP connection authenticated as that reviewer).

### Over MCP

Run steps 1 and 2 as a reviewer other than `ada` (the delegating user). Either the reviewer or `ada` can run steps 3 to 5. Preview requires repository write access, `contents:write` and `pull_requests:read`. Starting or resuming needs `pull_requests:write` in place of `pull_requests:read`. Include `statuses:read` to count required checks. Aborting needs repository write access and `contents:write`.

1. Read the stack and each layer's `head_sha` and `status` with `get_stack` (using `<PR1>` or `<PR2>` captured when opening the stack):

```json
{ "owner": "ada", "repo": "app", "pull_number": "<PR2>" }
```

2. Approve each layer at its current `head_sha` with `submit_review` (as the reviewer, not `ada`):

```json
{ "owner": "ada", "repo": "app", "pull_number": "<PR1>", "event": "APPROVE", "commit_id": "<LAYER1_SHA>" }
```

```json
{ "owner": "ada", "repo": "app", "pull_number": "<PR2>", "event": "APPROVE", "commit_id": "<LAYER2_SHA>" }
```

3. Preview with `land_stack`. Check that `plan.allowed_methods` includes the chosen method. Inspect `plan.layers` and their heads, the steps in `preview`, `readiness`, and the layers in `reapproval` that may need fresh approvals. Save `plan_digest` as `<DIGEST>`.

```json
{ "owner": "ada", "repo": "app", "pull_number": "<PR2>", "merge_method": "squash", "dry_run": true }
```

4. Start with `land_stack` using the same options and the reviewed digest. If either call returns `409 plan_changed`, preview again and review the new heads and steps before starting with the new digest and a fresh key. Save the start response’s `land.land_id` as `<LAND_ID>`.

```json
{ "owner": "ada", "repo": "app", "pull_number": "<PR2>", "merge_method": "squash", "expected_plan_digest": "<DIGEST>", "idempotency_key": "land-widgets-1" }
```

5. Poll `get_stack_land` while `state` is `running`. It returns the latest land that held this pull request. Stop if its `land_id` differs from the one you saved.

```json
{ "owner": "ada", "repo": "app", "pull_number": "<PR2>" }
```

When `state` is `paused`, inspect `pause.reason` and `detail`. For example, a layer may need another approval after a rebase. Fix the cause, then call `land_stack` with the saved ID and the pause’s numeric `revision` (here, `4`).

```json
{ "owner": "ada", "repo": "app", "pull_number": "<PR2>", "resume": true, "expected_land_id": "<LAND_ID>", "expected_revision": 4, "idempotency_key": "land-widgets-resume-1" }
```

For `head_drift`, review `pause.observed_head_sha` first. Only after accepting that commit, include its SHA as `accept_head_sha` in the resume request. If the pause revision changed, resume returns `409 stale`. Read the land again and inspect the current pause before resuming. Use a fresh key for each new request and reuse it only to retry that same request.

To stop the land, call `abort_stack_land` with the saved ID. If abort returns `409 merge_in_progress`, wait for the rebase merge to finish and check progress before trying again with a fresh key. For either resume or abort, read progress again on `409 land_changed` or `land_finished`.

```json
{ "owner": "ada", "repo": "app", "pull_number": "<PR2>", "expected_land_id": "<LAND_ID>", "idempotency_key": "land-widgets-abort-1" }
```

A `completed` land merged all requested layers. An `aborted` land keeps earlier merges. For `failed`, inspect `detail`.

### Over REST

```sh
# 1. Inspect the stack and grab each layer's head SHA (using $PR1 and $PR2 from above)
STACK=$(curl -sS "$API/api/repos/ada/app/pulls/$PR2/stack" \
  -H "Authorization: Bearer $REVIEWER_TOKEN")
SHA1=$(printf '%s' "$STACK" | jq -r --argjson n "$PR1" '.layers[] | select(.number == $n) | .head_sha')
SHA2=$(printf '%s' "$STACK" | jq -r --argjson n "$PR2" '.layers[] | select(.number == $n) | .head_sha')

# 2. Approve both layers as a reviewer other than ada ($REVIEWER_TOKEN)
curl -sS -X POST "$API/api/repos/ada/app/pulls/$PR1/reviews" \
  -H "Authorization: Bearer $REVIEWER_TOKEN" \
  -H "Content-Type: application/json" \
  -d "{\"event\": \"APPROVE\", \"commit_id\": \"$SHA1\"}"

curl -sS -X POST "$API/api/repos/ada/app/pulls/$PR2/reviews" \
  -H "Authorization: Bearer $REVIEWER_TOKEN" \
  -H "Content-Type: application/json" \
  -d "{\"event\": \"APPROVE\", \"commit_id\": \"$SHA2\"}"

# 3. Review the dry run before continuing
URL="$API/api/repos/ada/app/pulls/$PR2/stack/land"
PREVIEW=$(curl -sS --fail-with-body "$URL" \
  -H "Authorization: Bearer $REVIEWER_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"merge_method":"squash","dry_run":true}')
printf '%s\n' "$PREVIEW" | jq .

# 4. Start only with that digest
DIGEST=$(printf '%s' "$PREVIEW" | jq -er '.plan_digest') &&
START=$(curl -sS --fail-with-body "$URL" \
  -H "Authorization: Bearer $REVIEWER_TOKEN" \
  -H "Idempotency-Key: land-widgets-1" \
  -H "Content-Type: application/json" \
  -d "$(jq -n --arg d "$DIGEST" '{merge_method:"squash",expected_plan_digest:$d}')") &&
LAND_ID=$(printf '%s' "$START" | jq -er '.land.land_id')

# 5. Check the saved land while it runs
curl -sS "$URL" -H "Authorization: Bearer $REVIEWER_TOKEN" | \
  jq -e --arg id "$LAND_ID" 'select(.land_id == $id)'
```

On `409 plan_changed`, repeat step 3 and review the result before starting with the new digest and a fresh key. To resume or abort, pass `$LAND_ID` as `expected_land_id`. See the [REST examples](stacked-pull-requests.md#rest-api) for pause revisions, head confirmation and abort.

You can also inspect and approve individual layers with the CLI (`fyrden pr status "$PR1"`, `FYRDEN_TOKEN="$REVIEWER_TOKEN" fyrden pr review "$PR1" --approve`) before triggering the stack land over REST or MCP.

## Related pages

- [Agents and MCP](agents-and-mcp.md) for agent principals, grants, scopes, and OAuth 2.1.
- [Stacked pull requests](stacked-pull-requests.md) for all readiness states, pause reasons, and land semantics.
- [Public repositories](public-repositories.md) for `llms.txt`, Markdown twins, and anonymous MCP reads.
- [CLI and SDK](cli-and-sdk.md) for `fyrden skills install` and CLI commands.
