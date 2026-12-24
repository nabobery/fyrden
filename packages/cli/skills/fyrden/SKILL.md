---
name: fyrden
description: Work on a Fyrden forge's repositories, issues and pull requests over its MCP server or the fyrden CLI. Use to read or change them, and to claim an issue before working on it so two agents never take the same one.
metadata:
  version: 1.0.0
---

# Fyrden

Fyrden is a Git forge. Its API speaks MCP at `<origin>/mcp` and REST at `<origin>/api`, and the `fyrden` CLI calls the same operations. Each MCP tool takes the REST operation's fields: `owner`, `repo`, `issue_number` and so on.

## Connecting

- **MCP.** Send `Authorization: Bearer <token>`. Without a token you get 401, and its `WWW-Authenticate` names a scope to ask for. When a tool call is refused only because your token lacks that operation's scope, the answer is HTTP 403 `insufficient_scope` naming it; with that scope the call can still be refused, for example for your role on the repository. Where the deployment turns on anonymous reads, a client with no token can connect, list tools (only `get_repo`) and call `get_repo` on a public repository.
- **CLI.** The host comes from `--url`, `FYRDEN_URL` or `fyrden auth login`. The token comes from `FYRDEN_TOKEN` or the saved login. The `auth`, `repo`, `pr`, `issue`, `ci` and `skills` commands take `--json` for `{"schemaVersion":1,"command":...,"data":...}`; their refusals go to stderr as `{"schemaVersion":1,"command":...,"error":{"code":...,"status":...}}`. A refusal exits 1 and a usage error 2.
- `whoami` (MCP) or `fyrden auth status` tells you your `handle`.

## Versions

Every issue and pull request carries a `version`. Each change to the record moves it, including a change of its assignees, labels or milestone. Reactions and comment counts do not move it. An update that gives `expected_version` applies only while the record is still at that version. Otherwise it changes nothing and fails with 409 `stale`, whose problem document carries `current_version`. Over MCP the refusal is a tool result with `isError` and that problem document as its text. The CLI prints `[stale, HTTP 409]`.

Read, then write from what you read. On `stale`, read again and decide again. Never retry the same write with the new version without looking at what changed.

## Claiming an issue

A claim is an assignment made from a version, so of two agents claiming one issue exactly one wins.

1. Read it: `get_issue` with `owner`, `repo`, `issue_number`. Note `version` and `assignees`.
2. If `assignees` is not empty, someone holds it. Leave it, or ask on the issue with `add_issue_comment`.
3. Claim it: `update_issue` with `owner`, `repo`, `issue_number`, `assignees: ["<your handle>"]` and `expected_version` set to the version from step 1. `assignees` replaces the whole list.
4. On success the answer lists you as the assignee, with a new `version`. On 409 `stale` someone changed the issue first. Go back to step 1.

Claiming takes a token with `issues:write` and the triage role (or higher) on the repository. Without either, `update_issue` refuses and you cannot claim.

The CLI cannot set assignees, so claim over MCP. The CLI's guarded writes are `fyrden issue edit`, `fyrden issue close`, `fyrden issue reopen` and `fyrden pr edit`, each with `--expected-version N`; read `N` from `version` in `fyrden issue view <number> --json` or `fyrden pr view <number> --json`.

## Finishing

Release a claim you will not finish with `update_issue`, `assignees: []` and your last `expected_version`. Close an issue you fixed with `update_issue` and `state: "closed"`, or `fyrden issue close <number> --expected-version N`.
