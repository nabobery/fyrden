# Repositories

Create, fork and share repositories, protect branches with rulesets, and read or write files through the API.

REST paths below are relative to `$API/api`. Each operation is also an MCP tool unless noted, and every one is in the OpenAPI document at `$API/api/openapi.json`.

## Creating a repository

| What | Operation |
|---|---|
| In your account | `POST /user/repos` with `{"name": "..."}` |
| In an organization | `POST /orgs/{org}/repos` |
| From a template | `POST /repos/{template_owner}/{template_repo}/generate` (the template has `is_template: true`) |
| A fork | `POST /repos/{owner}/{repo}/forks` |

The create body takes `name` and an optional `expires_at`. Every repository Fyrden creates starts private: only principals with a role on it can read it (see [Access](#access)). An administrator can change a repository between `private` and `public` with `PUT /repos/{owner}/{repo}/visibility` (MCP `set_repo_visibility`); forks stay private. See [Public repositories](public-repositories.md) for public read access, opt-in anonymous flags, `llms.txt` and Markdown twins.

Forks of a repository form a fork network and share its stored packs instead of copying them ([ADR-0011](decisions/0011-fork-networks.md)). A pull request can come from a fork in the same network.

### Expiring repositories

A repository can carry `expires_at` (Unix milliseconds, at most a year ahead), set at creation or with `PATCH /repos/{owner}/{repo}`. A person who administers the repository can clear it with `null`; an agent can change it but not clear it. Every 5 minutes, expired repositories are marked for deletion, a bounded number per run with the oldest expiry first, and deleted like any other. Repositories that an agent creates for a user expire after 7 days unless `expires_at` says otherwise. See [Agents and MCP](agents-and-mcp.md#repositories-agents-create).

## Reading and changing a repository

| What | Operation |
|---|---|
| Get one | `GET /repos/{owner}/{repo}` |
| List yours | `GET /user/repos`, `GET /orgs/{org}/repos` |
| Update | `PATCH /repos/{owner}/{repo}`: `name`, `description`, `default_branch`, `is_template`, `expires_at` |
| Transfer | `POST /repos/{owner}/{repo}/transfer` (users only) |
| Delete | `DELETE /repos/{owner}/{repo}`, or up to 100 at once with `POST /user/repos/delete` |

Deletion starts at once and finishes in the background. Pushes and setting changes are refused as soon as it starts, and the name stays taken until the deletion is done. Details are in [Repository deletion](../operations/limits.md#repository-deletion).

Each account has a quota of active repositories and stored bytes. `GET /user/quota` and `GET /orgs/{org}/quota` show the limits and current use. Defaults are in [Quotas](../operations/limits.md#quotas).

## Access

### Collaborators

`PUT /repos/{owner}/{repo}/collaborators/{username}` gives a user or agent a role on one repository, `DELETE` on the same path removes it, and `GET /repos/{owner}/{repo}/collaborators` lists them. Roles use GitHub's names:

`pull` (read), `triage`, `push` (write, the default), `maintain` and `admin`. Each role can do everything the roles before it can. Settings, collaborators, rulesets and webhooks need `admin`.

In an organization, owners administer every repository, and members get the organization's base role, if it sets one. A principal's role is the strongest it gets from a direct grant, a team or the organization.

`GET /repos/{owner}/{repo}` answers the caller's `permissions` on the repository in GitHub's shape.

### Organizations and teams

An instance administrator creates an organization with `POST /admin/organizations`, naming its first owner. Owners then manage it:

- Members: `PUT /orgs/{org}/memberships/{username}` with role `member` or `admin` (GitHub's name for an owner); `DELETE` removes them.
- Teams: `POST /orgs/{org}/teams`, membership at `/orgs/{org}/teams/{team_slug}/memberships/{username}`, and repository access at `/orgs/{org}/teams/{team_slug}/repos/{owner}/{repo}`.

An organization can require DPoP-bound tokens for its agents with `PATCH /orgs/{org}` and `require_dpop`. See [Agents and MCP](agents-and-mcp.md).

## Rulesets

Rulesets protect branches and tags. They are checked when a push is committed, when the API writes files, and when a pull request merges ([ADR-0014](decisions/0014-branch-protection-and-rulesets.md)). They use GitHub's ruleset shape at `/repos/{owner}/{repo}/rulesets`, and need the `admin` role to change.

| Rule | Effect |
|---|---|
| `creation`, `update`, `deletion` | Refuse creating, moving or deleting matching refs |
| `non_fast_forward` | Refuse force pushes |
| `pull_request` | Changes only through pull requests, with review requirements (below) |
| `required_status_checks` | Named checks must pass on a commit before the branch can point at it (branches only) |
| `required_signatures` | Every new commit must be verified (branches only) |
| `require_up_to_date` | A pull request must contain the base branch's latest commit before it merges |

The `pull_request` rule takes `required_approving_review_count` (0 to 10), `dismiss_stale_reviews_on_push`, `require_last_push_approval`, `required_review_thread_resolution`, `require_code_owner_review`, `allowed_merge_methods`, and Fyrden's `allow_agent_approvals` (default false), which lets reviews by agents count.

A ruleset targets `branch` or `tag` refs by name patterns, including `~DEFAULT_BRANCH` and `~ALL`. Bypass is by repository role. Fyrden's `actor_types` limits a ruleset to principal types, so `["agent"]` with a `pull_request` rule makes agents use pull requests while people can still push.

A refused push shows `ng <ref> <reason> (ruleset "<name>")` in git's output. Rulesets in `evaluate` mode refuse nothing and record what they would have refused at `GET /repos/{owner}/{repo}/rulesets/rule-suites`. All limits are in [Rulesets](../operations/limits.md#rulesets).

## Browsing

| What | Operation |
|---|---|
| Branches and tags | `GET /repos/{owner}/{repo}/branches`, `GET /repos/{owner}/{repo}/tags` |
| Commits | `GET /repos/{owner}/{repo}/commits`, `GET /repos/{owner}/{repo}/commits/{ref}` |
| Compare | `GET /repos/{owner}/{repo}/compare/{basehead}` |
| A file or directory | `GET /repos/{owner}/{repo}/contents/{path}`; `start_line` and `max_lines` return a window of a text file, with `end_line` and `total_lines` |
| A tree | `GET /repos/{owner}/{repo}/git/trees/{tree_sha}`, paged with `per_page` and `cursor` |
| Every path | `GET /repos/{owner}/{repo}/paths` |
| Blame | `GET /repos/{owner}/{repo}/blame?path=...` |
| An archive | `GET /repos/{owner}/{repo}/archives/{format}` returns a `download_url` |

## Writing files without git

The API can make a commit without a clone. Fyrden builds the commit, signs it with its platform key when the deployment has one, and commits it through the same checks as a push, rulesets included.

| What | Operation |
|---|---|
| Create or replace one file | `PUT /repos/{owner}/{repo}/contents/{path}` |
| Delete one file | `DELETE /repos/{owner}/{repo}/contents/{path}` |
| Change up to 100 files in one commit | `POST /repos/{owner}/{repo}/file-commits` |
| Create a branch or tag | `POST /repos/{owner}/{repo}/git/refs` |
| Delete a branch or tag | `DELETE /repos/{owner}/{repo}/git/refs/heads/{branch}` or `.../tags/{tag}` |

Pass `expected_head` to `file-commits` and the write fails with `409` if the branch moved. Send an `Idempotency-Key` header so a retried write makes no second commit. Limits are in [File writes](../operations/limits.md#file-writes).

## Also in a repository

- Issues, comments, labels and milestones under `/repos/{owner}/{repo}/issues`, `/labels` and `/milestones`.
- Releases and release assets under `/repos/{owner}/{repo}/releases`.
- Webhooks under `/repos/{owner}/{repo}/hooks`, with delivery history and redelivery. See [Webhooks](../operations/webhooks.md).
- Commit statuses at `POST /repos/{owner}/{repo}/statuses/{sha}`, and check runs from CI.
- Stars (`/user/starred/{owner}/{repo}`) and watching (`/repos/{owner}/{repo}/subscription`).
- CI secrets, variables and runners. See [CI secrets](../operations/ci-secrets.md) and [Self-hosted runners](../ci/runners.md).
