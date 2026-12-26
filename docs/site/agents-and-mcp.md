# Agents and MCP

Give coding agents their own identity in Fyrden, let them act for a user under a grant, and connect them through the MCP server.

## Agents are principals

An agent is a principal of its own, owned by a user or by an organization. It has a handle, its own tokens and its own collaborator roles, and it never gets more rights than its owner has. Audit records name the agents that acted. [ADR-0006](decisions/0006-principals-identity-and-delegation.md) explains the model.

Create an agent and a token for it:

```sh
curl -sS -X POST "$API/api/agents" \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"handle": "alice-bot"}'

AGENT_TOKEN=$(curl -sS -X POST "$API/api/agents/alice-bot/tokens" \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"expires_in_days": 7}' | jq -r .token)
```

Pass `org` to create an agent owned by an organization you own. An agent's token is a `pat` (the default) or a `git` token, never wider than the token that minted it. `GET /api/agents/{agent}/tokens` lists them, and `DELETE /api/agents/{agent}/tokens/{token_id}` revokes one.

An agent can work in two ways:

- **With its own token.** It acts as itself, with the roles it has been given on repositories.
- **For a user, under a delegation grant.** It acts as that user, limited to the grant's scopes and repositories.

## Delegation grants

A user lets an agent act for them with a grant:

```sh
GRANT_ID=$(curl -sS -X POST "$API/api/grants" \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"agent": "alice-bot", "scopes": ["contents:write", "pull_requests:write"], "repositories": ["alice/hello"], "expires_in_days": 7}' \
  | jq -r .id)
```

- `scopes` is required. `repositories` is optional; without it the grant covers every repository the user can reach.
- A grant lasts up to 365 days and is never wider or longer-lived than the token that makes it.
- An agent holding a grant can pass a narrower one (`parent`) to another agent of the same owner, one hop down at most.

The agent then exchanges its own token for a delegated one at the token endpoint, with RFC 8693 token exchange:

```sh
curl -sS -X POST "$API/oauth/token" \
  -d grant_type=urn:ietf:params:oauth:grant-type:token-exchange \
  -d subject_token="$AGENT_TOKEN" \
  -d subject_token_type=urn:ietf:params:oauth:token-type:access_token \
  -d grant_id="$GRANT_ID"
```

The delegated token lasts up to an hour. It is for the REST API unless `resource` asks for the MCP server (`resource=$API/mcp`). A delegated token cannot make or revoke grants, mint tokens other than a git token for itself, change who has access, or manage signing keys.

`DELETE /api/grants/{grant_id}` revokes a grant. It also revokes the grants passed down from it and the tokens issued under them: at once for writes and within 30 seconds for reads. Disabling an agent does the same for all its tokens.

Every limit is in [Agents and delegation](../operations/limits.md#agents-and-delegation).

### Repositories agents create

An agent acting for a user under a grant with `repos:create` can create repositories, in the user's account or in organizations where the user may create them, and fork repositories it can read into the user's account. Generating from a template also needs `contents:write` in the grant and write access where the repository lands. A token limited to listed repositories creates none. Each such repository expires after 7 days unless `expires_at` sets another time, at most a year ahead. An agent may have at most 100 active repositories of its own making by default, on top of the account's quota. An agent's own token creates no repositories.

### Rulesets for agents

A ruleset with `actor_types: ["agent"]` applies only to agents, including agents acting for a user. With a `pull_request` rule, agents must open pull requests while people can still push. Reviews by agents count toward required approvals only when the rule sets `allow_agent_approvals`. See [Repositories](repositories.md#rulesets).

## Scopes

Scopes are Fyrden permissions. A token with no scopes carries its principal's full rights. A grant needs at least one scope. A write scope implies its read scope.

| Area | Scopes |
|---|---|
| Repository | `metadata:read`, `contents:read`, `contents:write`, `pull_requests:read`, `pull_requests:write`, `issues:read`, `issues:write`, `statuses:read`, `statuses:write`, `actions:read`, `actions:write`, `administration:read`, `administration:write`, `repository_hooks:read`, `repository_hooks:write`, `secrets:read`, `secrets:write`, `variables:read`, `variables:write`, `environments:read`, `environments:write` |
| Account (a user's or an organization's) | `repos:create`, `tokens:read`, `tokens:write`, `agents:read`, `agents:write`, `grants:read`, `grants:write`, `ssh_signing_keys:read`, `ssh_signing_keys:write`, `starring:read`, `starring:write`, `watching:read`, `watching:write`, `notifications:read`, `notifications:write`, `members:read`, `members:write`, `organization_administration:read`, `organization_administration:write`, `organization_secrets:read`, `organization_secrets:write`, `organization_variables:read`, `organization_variables:write`, `organization_exports:read`, `organization_exports:write`, `self_hosted_runners:read`, `self_hosted_runners:write`, `costs:read` |
| Instance | `instance:read`, `instance:admin` |

The definitions are in `packages/domain/src/authz/permissions.ts`. Passkey and email permissions belong to web sessions only and cannot be put on a token.

## The MCP server

The MCP server is at `$API/mcp`, or `/mcp` on the web origin. It serves stateless Streamable HTTP, protocol revision `2026-07-28`. Most API operations are tools. Operations that return a credential are not, except `create_git_token`, which mints a short-lived git token, and a few administrative operations are REST only. `packages/api-contract/test/mcp-tools.txt` lists every tool.

### Connecting

There are two ways to authenticate:

- **A token.** Send a personal access token, an agent's token or a delegated token as `Authorization: Bearer <token>`. A DPoP-bound token goes as `Authorization: DPoP <token>` with a fresh `DPoP` proof instead.
- **OAuth 2.1.** Fyrden is its own authorization server, for MCP clients acting for a signed-in user. A `401` from `/mcp` names the protected resource metadata in `WWW-Authenticate`. Discovery is at `/.well-known/oauth-protected-resource/mcp` and `/.well-known/oauth-authorization-server`. Clients are public (PKCE `S256`), registered at `POST /oauth/register` or known by a client ID metadata document. `resource` must be `$API/mcp`. Tokens can be DPoP-bound.

A configuration for a client that takes a URL and headers looks like this:

```json
{
  "mcpServers": {
    "fyrden": {
      "type": "http",
      "url": "https://<host>/mcp",
      "headers": { "Authorization": "Bearer <token>" }
    }
  }
}
```

Browsers may call `/mcp` only from the deployment's own hosts: Fyrden checks `Origin` against DNS rebinding. Native clients send no `Origin`.

The OAuth server's limits are in [OAuth authorization server](../operations/limits.md#oauth-authorization-server).

### What `tools/list` shows

`tools/list` lists only the tools the caller could call at all:

- tools its principal type may call (a user, an agent, an instance administrator);
- tools its token's scopes allow;
- no tools that need a web session;
- for a delegated token, no tools that refuse every delegated token.

The list is a hint, not authorization. `tools/call` dispatches any tool, and Fyrden checks each call as it checks the REST request. A tool left out of the list answers with the same refusal REST would give.

### Toolsets

Add `?toolset=` to narrow the list further, comma-separated or repeated:

```text
https://<host>/mcp?toolset=code,pulls
```

The toolsets are `account`, `activity`, `admin`, `ci`, `code`, `issues`, `orgs`, `pulls`, `releases` and `repos`. An unknown name answers `400 invalid_toolset`. Without the parameter, the list holds every tool the caller may call.

Only a request that is a single `tools/list` is narrowed. A JSON-RPC batch, which only the 2025-03-26 protocol revision allows, lists every tool.

### Tool metadata and errors

Each tool carries MCP annotations: `readOnlyHint`, `idempotentHint` and `destructiveHint`. They are hints for clients, not guarantees.

Writes that take an `Idempotency-Key` over REST take the same key as an `idempotency_key` argument. A REST request and a tool call by the same token with the same key and input share one result.

A refused tool call returns the same problem document as REST, as JSON text with `isError: true`. A rate-limited call carries `retry_after`.

### Resources, prompts and the activity feed

- Repository files are resources, read by URI and not listed: `fyrden://repos/{owner}/{repo}/files/{+path}` on the default branch, and `fyrden://repos/{owner}/{repo}/refs/{ref}/files/{+path}` at a branch, tag or commit.
- The caller's activity feed is `fyrden://feed/{principal id}`.
- The server sends short `instructions` and three prompts: `review_pull_request`, `triage_issue` and `catch_up_on_activity`.

To follow the activity feed, call `sync_feed` and pass its `head_cursor` as `since` to `get_feed`. Then pass each `get_feed` answer's `next_cursor` as the next `since`, waiting `poll_after_ms` between calls. Call `sync_feed` again on `cursor_expired`.

Where an operator has turned live hints on, a caller with its own token can also use `subscriptions/listen` on its feed URI to be told when to read again. Delegated tokens are not offered this and poll instead. See [Live hints](../operations/limits.md#live-hints-off-unless-turned-on).

The MCP server's limits, including measured `tools/list` sizes per credential, are in [MCP server](../operations/limits.md#mcp-server). For deployments that opt in to unauthenticated `get_repo` calls on public repositories, see [Public repositories](public-repositories.md#what-anonymous-users-can-and-cannot-do).

## Recipes and agent skill

- [Agent recipes](agent-recipes.md) walks through least-privilege grants, opening a stacked pull request, compare-and-set issue claiming and landing a stack over MCP and REST.
- Run `fyrden skills install` to install Fyrden's bundled `SKILL.md` for coding agents; see [CLI and SDK](cli-and-sdk.md).
