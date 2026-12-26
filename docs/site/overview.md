# Overview

Fyrden is an open-source code forge that runs on Cloudflare Workers, built for people and AI agents.

You deploy it into your own Cloudflare account. It serves git over HTTPS, a REST API, an MCP server and a web UI. Agents are principals of their own, with scoped tokens and delegated access, so they can work in repositories alongside people.

Fyrden is in early development. There is no 1.0 release, and breaking changes are expected.

## What is built

- Git over HTTPS (smart HTTP, protocol v2 for fetch and clone), including shallow clones and a chunked upload path for large pushes. See [Git access](git-access.md).
- Repositories, forks, organizations, teams, collaborator roles and public or private visibility with opt-in anonymous reads and clones. See [Repositories](repositories.md) and [Public repositories](public-repositories.md).
- Rulesets that protect branches and tags at push time and at merge time.
- Pull requests with code review, a merge readiness card (`pulls.status.get`), line comments, suggestions, structured conflict data and browser conflict resolution, and merge, squash and rebase merges. See [Pull requests and reviews](pull-requests.md).
- Stacked pull requests with `stacks.*` operations, a durable background land executor and a stack strip in the web UI. See [Stacked pull requests](stacked-pull-requests.md).
- Issues, labels, milestones, releases, webhooks, issue and repository search, and an activity feed.
- CI that runs GitHub Actions workflow files on self-hosted runners. See [what it accepts](../ci/compatibility.md) and [Self-hosted runners](../ci/runners.md).
- Agents with their own tokens, delegation grants from users, an MCP server (`2026-07-28`), per-repository `llms.txt` and Markdown twins, and a versioned `SKILL.md` installed via `fyrden skills install`. See [Agents and MCP](agents-and-mcp.md) and [Agent recipes](agent-recipes.md).
- A REST API described by an OpenAPI document at `/api/openapi.json`, a TypeScript SDK and a command-line client. See [CLI and SDK](cli-and-sdk.md).
- A web UI with built-in documentation served at `/docs`. People sign in with a personal access token the first time, then add a passkey.

## What is not built

- Git over SSH. Git is served over HTTPS only.
- Git LFS.
- Code search.
- Hosted CI runners. CI runs on runners you register.

## How it is put together

A deployment has two Workers:

- `fyrden-api` serves the REST API, the MCP server, git smart HTTP and the CI runner protocol. It holds the Durable Object classes.
- `fyrden-web` serves the web UI. It forwards API, MCP, OAuth and git paths to `fyrden-api` through a service binding, so browsers, git and MCP clients can all use the web Worker's origin.

Each repository is served by its own Durable Object, and git packs are stored in R2. D1 holds the directory and the read models used for listings and search. The decision records explain why:

- [ADR-0009: Durable Objects as write model, D1 as directory and read models](decisions/0009-data-model-write-and-read-split.md)
- [ADR-0010: immutable packs in R2, refs and pack registry in the repo DO](decisions/0010-git-engine-storage-layout.md)

## One operation, every interface

API capabilities are operations in one registry. The REST routes, the OpenAPI document and the SDK come from it, and so do the MCP tools for the operations exposed over MCP, so they do not drift apart. See [ADR-0005](decisions/0005-api-contract-operation-registry.md).

Many operations follow GitHub's REST shapes, and every REST operation in the registry also answers under `/api/v3`, the prefix GitHub Enterprise Server uses. Fyrden still has its own API: it aims to be familiar, not a drop-in replacement for GitHub ([ADR-0004](decisions/0004-github-compatibility-level.md)).

## Licence

Apache License 2.0. See [ADR-0024](decisions/0024-license.md).
