# Limits

Where Fyrden's limits are documented, and the ones you are most likely to meet first.

The full reference is [Limits](../operations/limits.md) in the operations docs. Every number there is labelled:

- **Platform limit:** set by Cloudflare and linked to Cloudflare's documentation. It can change without a Fyrden release.
- **Measured:** observed by the project on a real deployment, with the date and plan.
- **Default:** a Fyrden setting chosen as a starting point. Many can be changed per deployment with a Worker variable.

A Fyrden value marked **Proposed** was set from the design or measured locally, and has not been measured on a deployment yet. It can change in any release.

This page summarises a few of them with those labels. When the two pages disagree, the operations page is right.

## The ones you meet first

| What | Value | Kind | Details |
|---|---|---|---|
| Size of one `git push` | 100 MB on Cloudflare Free and Pro and on `workers.dev`; 200 MB on Business | Platform limit | [Request body limit](../operations/limits.md#request-body-limit). Use `fyrden push --chunked` for larger pushes |
| REST and MCP request body | 8 MiB | Default | [MCP server](../operations/limits.md#mcp-server) |
| API requests per token | 600 reads and 120 writes a minute; 20 a minute for expensive operations such as merging | Default (expensive: Proposed) | [Request rates](../operations/limits.md#request-rates). Past the limit, `429 rate_limited` with `Retry-After: 60` |
| Repositories per account | 1,000 active | Default (`QUOTA_MAX_REPOS`) | [Quotas](../operations/limits.md#quotas) |
| Storage per account | 1 GiB | Default (`QUOTA_MAX_STORAGE_BYTES`) | [Quotas](../operations/limits.md#quotas) |
| Repositories an agent creates for a user | 100 active; each expires after 7 days unless told otherwise | Default (`QUOTA_AGENT_MAX_REPOS`, `AGENT_REPO_TTL_DAYS`) | [Agents and delegation](../operations/limits.md#agents-and-delegation) |
| Files in one API commit | 1 to 100, 4 MiB of content in all | Default | [File writes](../operations/limits.md#file-writes) |
| Files listed for a pull request | 3,000 | Default | [Pull requests](../operations/limits.md#pull-requests) |
| Commits in a rebase merge | 250 | Default | [Pull requests](../operations/limits.md#pull-requests) |
| Rulesets per repository | 50 | Default | [Rulesets](../operations/limits.md#rulesets) |
| Personal access token lifetime | 1 to 365 days, default 30 | Default | [Security](security.md#credentials) |
| Git token lifetime from `POST /user/git-tokens` | Up to 1 hour | Default | [Git access](git-access.md#git-tokens) |
| Idempotency keys | Kept 24 hours | Default | [Idempotent requests](../operations/limits.md#idempotent-requests) |

## Free and Paid

Fyrden runs on Workers Free and Workers Paid. The plans differ in CPU time, subrequests per invocation and daily quotas, and some features, such as CI runners, default to off on Free. The differences are in [Free and Paid serving](../operations/limits.md#free-and-paid-serving), [Subrequest budgets](../operations/limits.md#subrequest-budgets) and [Durable Object CPU](../operations/limits.md#durable-object-cpu).

## Not supported

Git LFS, SHA-256 repositories, protocol v0 and v1 for fetch and clone, dumb HTTP, server-side hooks, partial clone and SSH. See [Not supported](../operations/limits.md#not-supported).
