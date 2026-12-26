<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/logo-dark.svg" />
  <source media="(prefers-color-scheme: light)" srcset="docs/assets/logo.svg" />
  <img alt="Fyrden" src="docs/assets/logo.svg" width="220" />
</picture>

**An open-source, self-hostable code forge on Cloudflare Workers, built for people and AI agents.**

[![CI](https://github.com/nabobery/fyrden/actions/workflows/ci.yml/badge.svg)](https://github.com/nabobery/fyrden/actions/workflows/ci.yml)
[![Apache-2.0 licence](https://img.shields.io/badge/licence-Apache--2.0-blue)](LICENSE)
[![MCP 2026-07-28](https://img.shields.io/badge/MCP-2026--07--28-0a7ea4)](docs/site/agents-and-mcp.md)
[![Runs on Cloudflare Workers](https://img.shields.io/badge/runs%20on-Cloudflare%20Workers-F38020)](docs/site/self-hosting.md)

</div>

<p align="center">
  <picture>
    <source srcset="docs/assets/hero.webp" type="image/webp" />
    <img src="docs/assets/hero.gif" alt="An agent opens a three-layer stacked pull request over MCP, a person asks for a change in review, the agent pushes the fix, and the person previews and lands the stack from the pull request page" width="900" />
  </picture>
</p>

## What is Fyrden?

Fyrden is an Apache-2.0, self-hostable Git code forge that runs entirely on your own Cloudflare account. It serves Git over HTTPS, a REST API at `/api` with OpenAPI at `/api/openapi.json`, an MCP server at `/mcp`, GitHub Actions-compatible CI on self-hosted runners, and a server-rendered web UI. Every repository lives in its own Durable Object with Git packs stored in R2, and coding agents operate as separate principals with delegated, scoped tokens.

## Why Fyrden

- **Agents as separate principals with delegated identity.** Users and organizations can own agents. Users delegate scoped access to them via RFC 8693 grants. Pages render delegated actions as `atlas-bot acting for @ada`, and every repository has an **Agents** tab with an audit log.
- **Built-in MCP server with per-caller tools.** `/mcp` speaks Streamable HTTP on protocol `2026-07-28` and narrows `tools/list` to the operations the caller's principal type and scopes allow. REST routes, OpenAPI, the SDK, and MCP tools all come from one operation registry.
- **Git packs in R2 with no egress fees.** Immutable Git packfiles live in Cloudflare R2, which charges no egress fees ([R2 pricing](https://developers.cloudflare.com/r2/pricing/)). Clones and CI fetches still use Worker CPU time.
- **One Durable Object per repository.** Refs, pull requests, rulesets, and stacked pull request landing serialize cleanly inside each repository's Durable Object, while D1 serves directory lookups, listings, and search.
- **Self-hosted in your Cloudflare account.** Deploy both Workers (`fyrden-api` and `fyrden-web`), D1 databases, R2 buckets, queues, and KV with `fyrden deploy`.
- **Pay for usage, not idle servers.** Fyrden runs on Cloudflare Workers Free or Workers Paid with no always-on servers to maintain. Request handling runs on demand, while scheduled maintenance runs on three 5-minute crons and one hourly cron (`apps/api/wrangler.jsonc`).

## Screenshots

<table>
  <tr>
    <td width="50%">
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="docs/assets/screenshot-repo-home-dark.png" />
        <source media="(prefers-color-scheme: light)" srcset="docs/assets/screenshot-repo-home-light.png" />
        <img src="docs/assets/screenshot-repo-home-light.png" alt="Fyrden repository home page showing the file tree, branch switcher, and README" />
      </picture>
      <br /><sub>Repository home</sub>
    </td>
    <td width="50%">
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="docs/assets/screenshot-pull-conversation-dark.png" />
        <source media="(prefers-color-scheme: light)" srcset="docs/assets/screenshot-pull-conversation-light.png" />
        <img src="docs/assets/screenshot-pull-conversation-light.png" alt="Fyrden pull request conversation showing the stack strip, delegated agent byline, and merge readiness card" />
      </picture>
      <br /><sub>Pull request conversation and stack strip</sub>
    </td>
  </tr>
  <tr>
    <td width="50%">
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="docs/assets/screenshot-agents-dark.png" />
        <source media="(prefers-color-scheme: light)" srcset="docs/assets/screenshot-agents-light.png" />
        <img src="docs/assets/screenshot-agents-light.png" alt="Fyrden repository Agents tab showing active grants and the agent audit log" />
      </picture>
      <br /><sub>Repository Agents tab and audit log</sub>
    </td>
    <td width="50%">
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="docs/assets/screenshot-connect-agent-dark.png" />
        <source media="(prefers-color-scheme: light)" srcset="docs/assets/screenshot-connect-agent-light.png" />
        <img src="docs/assets/screenshot-connect-agent-light.png" alt="Fyrden Connect an agent page with MCP setup snippets and token exchange command" />
      </picture>
      <br /><sub>Connect an agent</sub>
    </td>
  </tr>
</table>

<details>
<summary>More screenshots: pull request diffs and built-in documentation</summary>

<table>
  <tr>
    <td width="50%">
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="docs/assets/screenshot-pull-files-dark.png" />
        <source media="(prefers-color-scheme: light)" srcset="docs/assets/screenshot-pull-files-light.png" />
        <img src="docs/assets/screenshot-pull-files-light.png" alt="Fyrden pull request files tab showing diffs and inline review comments" />
      </picture>
      <br /><sub>Pull request diffs</sub>
    </td>
    <td width="50%">
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="docs/assets/screenshot-docs-dark.png" />
        <source media="(prefers-color-scheme: light)" srcset="docs/assets/screenshot-docs-light.png" />
        <img src="docs/assets/screenshot-docs-light.png" alt="Fyrden built-in documentation served at /docs with Markdown twins" />
      </picture>
      <br /><sub>Built-in documentation at /docs</sub>
    </td>
  </tr>
</table>

</details>

## Use Fyrden with your coding agent

Point any MCP client at `https://<host>/mcp` with a personal access token, an agent token, or a delegated token obtained from `/oauth/token` with `resource=https://<host>/mcp`. See [Agents and MCP](docs/site/agents-and-mcp.md) for OAuth 2.1 discovery and toolsets (`?toolset=code,pulls`).

### How do I connect Claude Code to Fyrden?

```sh
claude mcp add --transport http fyrden "https://<host>/mcp" \
  --header "Authorization: Bearer $FYRDEN_TOKEN"
```

### How do I connect Codex to Fyrden?

```sh
codex mcp add fyrden --url "https://<host>/mcp" --bearer-token-env-var FYRDEN_TOKEN
```

Or add the server to `~/.codex/config.toml` with `FYRDEN_TOKEN` set in your environment:

```toml
[mcp_servers.fyrden]
url = "https://<host>/mcp"
bearer_token_env_var = "FYRDEN_TOKEN"
```

### Generic MCP JSON configuration

```json
{
  "mcpServers": {
    "fyrden": {
      "type": "http",
      "url": "https://<host>/mcp",
      "headers": {
        "Authorization": "Bearer <token>"
      }
    }
  }
}
```

### Install the agent skill

Fyrden ships a versioned `SKILL.md` (`packages/cli/skills/fyrden/SKILL.md`) that teaches agents Fyrden's MCP tools, CLI commands, and compare-and-set issue claiming. Install it to `~/.claude/skills/fyrden` (or pass `--dir DIR`):

```sh
node packages/cli/src/index.ts skills install
```

<table>
  <tr>
    <td width="50%">
      <img src="docs/assets/terminal-mcp.gif" alt="Terminal session showing an agent calling Fyrden MCP tools to inspect a repository and open a pull request" />
      <br /><sub>Working over MCP</sub>
    </td>
    <td width="50%">
      <img src="docs/assets/terminal-cli.gif" alt="Terminal session showing the fyrden CLI creating a pull request, checking merge readiness, and viewing CI runs" />
      <br /><sub>Working with the fyrden CLI</sub>
    </td>
  </tr>
</table>

### Agent workflows

- **Open a stacked pull request.** Branch from a parent PR's head branch, commit files through `commit_files` or Git, open each layer with `create_pull_request`, and verify the chain with `get_stack`. See [Open a stacked pull request](docs/site/agent-recipes.md#open-a-stacked-pull-request) and [Stacked pull requests](docs/site/stacked-pull-requests.md).
- **Claim an issue safely across multiple agents.** Read `version` and `assignees` with `get_issue`. Only if `assignees` is empty, call `update_issue` with `expected_version` and `assignees: ["<handle>"]`. If another agent claims it first, Fyrden returns `409 stale` with `current_version`. See [Claim an issue safely across multiple agents](docs/site/agent-recipes.md#claim-an-issue-safely-across-multiple-agents).
- **Review and land a stack.** Approve each layer, preview with `land_stack` (`dry_run: true`), start the durable land executor, and poll `get_stack_land`. See [Review and land a stack](docs/site/agent-recipes.md#review-and-land-a-stack).

## How Fyrden compares

| Capability | Fyrden | GitHub | GitLab | Gitea | Forgejo |
|---|---|---|---|---|---|
| Self-hostable | Yes | Paid (Enterprise Server) | Yes (CE and EE) | Yes | Yes |
| Serverless with no idle servers | Yes | No | No | No | No |
| User-delegated scopes for distinct agent identities | Yes (user-issued scoped grants) | Partial (GitHub Apps) | Partial (Duo composite identity on runners) | No in OSS (Enterprise bots use their own permissions) | No |
| Built-in MCP server | Yes (`/mcp`) | Partial (hosted; local binary for GHES) | Yes (`/api/v4/mcp`) | Via separate binary (`gitea-mcp`) | Via third-party servers |
| GitHub Actions-compatible CI | Partial (self-hosted runners; [compatibility](docs/ci/compatibility.md)) | Yes | No (GitLab CI/CD) | Partial (Gitea Actions) | Similar syntax, compatibility not guaranteed |
| Licence | Apache-2.0 | Proprietary | MIT (CE) / proprietary (EE) | MIT | GPLv3+ |

GitLab's [composite identity](https://docs.gitlab.com/user/duo_agent_platform/composite_identity/) combines the triggering user with an agent service account and covers external agents running on runners. In Fyrden, users issue scoped grants to agents themselves. [Gitea Enterprise](https://docs.gitea.com/enterprise/features/ai/managing/permissions/) adds agent bot accounts with their own repository permissions rather than user delegation.

## Quick start: deploy to your Cloudflare account

Deploying requires Node 24 or later, pnpm, `wrangler login`, and a Cloudflare account with R2 and Workers Analytics Engine enabled.

```sh
git clone https://github.com/nabobery/fyrden.git
cd fyrden
pnpm install
node packages/cli/src/index.ts doctor
node packages/cli/src/index.ts deploy --plan free   # or --plan paid
```

`deploy` provisions the D1 databases, R2 buckets, queues, and KV namespace, deploys `fyrden-api` and `fyrden-web`, and prints a one-time bootstrap secret. Create the first administrator with that secret. The response holds the administrator's personal access token, which is shown only once, so save it:

```sh
ADMIN_TOKEN=$(curl -sS -X POST "$API/v0/admin/bootstrap" \
  -H "X-Fyrden-Bootstrap-Secret: $BOOTSTRAP_SECRET" \
  -H "Content-Type: application/json" \
  -d '{"handle": "admin"}' | jq -r .token)
```

Bootstrap works once; a second call answers `409 already_bootstrapped`. To create users with `$ADMIN_TOKEN`, continue from [Create a user and a token](docs/site/quickstart.md#3-create-a-user-and-a-token) in the Quickstart. For pushing your first repository and running locally with `wrangler dev --local`, see [Quickstart](docs/site/quickstart.md). For unattended CI deploys, upgrades, backups, monitoring, limits, and uninstalling with `destroy`, see [Self-hosting and upgrades](docs/site/self-hosting.md).

## Status and roadmap

Fyrden is in early development and has no 1.0 release yet. Expect breaking changes.

**Built on `main`:**

- Git over HTTPS (smart HTTP protocol v2, shallow clones, chunked push via `fyrden push --chunked`, Ed25519 SSH commit signing).
- REST API at `/api` (plus `/api/v3` compatibility prefix and `/api/openapi.json`) and TypeScript client `@fyrden/sdk`.
- MCP server at `/mcp` (Streamable HTTP, protocol `2026-07-28`, per-caller `tools/list`, toolsets, OAuth 2.1, optional anonymous reads).
- Agents as principals with scoped tokens, RFC 8693 delegation grants, rulesets by actor type, `acting for` attribution, and a repository **Agents** tab with an audit log.
- Pull requests with code review, suggestions, merge readiness card (`pulls.status.get`), structured conflict data and browser conflict resolution.
- Stacked pull requests (`stacks.*` operations, durable background land executor, and a stack strip in the web UI).
- Issues, labels, milestones, webhooks, releases, and issue and repository search.
- GitHub Actions-compatible CI on self-hosted runners ([compatibility](docs/ci/compatibility.md)).
- Public repositories with opt-in anonymous reads in the API and signed-out browsing in the web UI (`FYRDEN_ANONYMOUS_READS`), anonymous git clones (`FYRDEN_ANONYMOUS_GIT`), per-repository `llms.txt`, and Markdown twins.
- User CLI (`fyrden auth`, `repo`, `pr`, `issue`, `ci`, `skills`) and operator CLI (`deploy`, `upgrade`, `doctor`, `destroy`, `push`, `effects`, `read-model`).
- Public documentation served at `/docs` on `fyrden-web` with `.md` twins and a root `/llms.txt`.

**Not built yet:**

- Code search
- Git over SSH
- Git LFS
- Hosted CI runners

## Documentation, contributing, and licence

- **Documentation:** Read the [documentation index](docs/site/README.md) here, or visit `/docs` on any Fyrden deployment.
- **Contributing:** See [CONTRIBUTING.md](CONTRIBUTING.md) and [AGENTS.md](AGENTS.md). Every commit requires a [Developer Certificate of Origin](https://developercertificate.org/) sign-off (`git commit -s`).
- **Security:** Report vulnerabilities privately through GitHub's security advisory flow; see [SECURITY.md](SECURITY.md) and [Security](docs/site/security.md).
- **Licence:** [Apache License 2.0](LICENSE).
