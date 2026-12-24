# ADR-0004: GitHub compatibility level ("familiar", own API)

- Status: Accepted, 2026-10-10 (amended 2026-11-22: a stock `gh` REST subset for CI secrets and variables)

## Context

A GitHub-like forge can aim at three levels of compatibility:

1. **Wire-compatible API**: GitHub REST v3 paths and response shapes (and some GraphQL) so `gh`, Octokit and existing scripts work unchanged.
2. **Concept-compatible ("familiar")**: the same nouns and behaviours (repos, PRs, reviews, checks, rulesets, webhooks, Actions workflows), with an API designed for this product.
3. **Unrelated**: a different model altogether.

Forces:

- The research found that `gh` CLI compatibility would be high leverage, but `gh pr list` and similar commands appear to use GraphQL (an inference from secondary sources; not checked against the `cli/cli` source). Matching GitHub's REST shapes means carrying fields such as `node_id`, `url`, `html_url` and `Link` pagination, plus a GraphQL subset.
- Fyrden is agents-first (ADR-0001). Agents work best with a clean, typed, well-described API and MCP tools (ADR-0005). GitHub's API carries ten years of history that an agent does not need.
- CI is different: users already have `.github/workflows` files, and the open runners (act_runner, forgejo-runner) run GitHub workflow syntax. Forgejo documents where its compatibility differs (for example, the `github` context is an alias of `forgejo`).
- Tools that consume webhooks key on event names (`push`, `pull_request`, `issues`), but signature schemes and payloads vary.

## Decision

1. **Compatibility level is "familiar"**: same concepts as GitHub, Fyrden's own API. There is no goal of `gh` CLI or Octokit wire compatibility in v1, beyond the stock `gh` REST subset in the 2026-11-22 amendment.
2. **The Actions-YAML exception is confirmed**: workflow files use GitHub Actions syntax, run through the Forgejo/Gitea runner protocol (ADR-0018). Compatibility is a documented, tested subset, not "runs every GitHub workflow".
3. **Webhook event names follow GitHub's** (`push`, `pull_request`, `issues`, and so on); payloads are Fyrden's own and signatures follow Standard Webhooks (ADR-0017).
4. **Git itself is fully standard**: stock `git` clients over smart HTTP (ADR-0008).
5. **Concept names follow GitHub where they exist**: rulesets, required checks, reviews, draft PRs, releases, stars, watch. This keeps the product learnable for humans and keeps agent prompts portable.

## Amendment, 2026-11-22: stock `gh` for CI secrets and variables

From issue #84 and PR #94. The compatibility level stays "familiar". This amendment narrows decision 1 and the REST shim follow-up.

6. **A stock `gh` REST subset is supported for CI secrets and variables.**
   - Every registry operation also answers under `/api/v3/<path>`, on the API origin and the web origin alike. For a host other than github.com, `gh` sends REST calls there, as it does for GitHub Enterprise Server. Downloads, live updates, the runner protocol and `openapi.json` stay under `/api/` only.
   - Lists paged by `page` and `per_page` that answer `total_count` send GitHub's `Link` header (`prev`, `next`, `last`, `first`).
   - Supported and tested: `gh secret set`, `gh secret list`, `gh variable set` and `gh variable list` at repository and organization scope, with `GH_HOST` and `GH_ENTERPRISE_TOKEN`.
   - Still unsupported:
     - GraphQL, so `gh auth login`, `--repos`, `gh pr`, `gh issue` and most other commands don't work;
     - numeric repository ids;
     - `Link` on cursor-paged lists (`next_cursor`).
   - Each divergence is documented in [limits](../../operations/limits.md) under "GitHub CLI".
7. **`Authorization: token <token>` is an accepted alias of `Bearer`** on every surface that reads credentials through `extractCredential` (REST, MCP, git). The live updates socket still takes `Bearer` or a session only. GitHub accepts both schemes, and `gh` sends only `token`. A DPoP-bound token presented this way is still refused: it needs the `DPoP` scheme and a proof. This extends the credential syntax in ADR-0006 decision 3.

## Consequences

Positive:

- The API can be designed for agents: typed operations, consistent pagination and errors, one registry for REST and MCP.
- No ongoing work tracking GitHub API drift or GraphQL schema.
- Existing workflow files and webhook consumers keyed on event names need little change.

Negative:

- `gh`, Octokit, Terraform's GitHub provider and similar tools do not work against Fyrden, except the `gh` secret and variable commands in decision 6.
- Users migrating from GitHub must adapt scripts and integrations (import of data is covered by ADR-0027).
- "Familiar" leaves room for drift in details; each divergence needs documentation.

Follow-ups:

- A GitHub REST compatibility shim (a subset for `gh api`): narrowed by decision 6, which serves `/api/v3/` paths, `Link` paging and the `token` scheme for registry operations. A broader GitHub REST shape is still not planned. **Open** for later.
- A GraphQL subset: at least `viewer { login }` for `gh auth login` and a repository's `databaseId` for `--repos`. It needs numeric repository ids. **Open**.
- A `Link` header built from `next_cursor` for cursor-paged lists. **Open**.
- Workflow directories (resolved): `.fyrden/workflows/` if present, otherwise `.github/workflows/`.
- The supported workflow syntax subset is defined by the workflow corpus tests (ADR-0025).

## Alternatives considered

- **GitHub REST v3 wire compatibility (plus a GraphQL subset).** Rejected for v1: large surface, needs GraphQL for common `gh` commands (inferred), and works against the agent-first API design.
- **Own workflow format.** Rejected: users already have GitHub workflow files, and the open runners already execute that syntax.
- **GitHub webhook signatures (`X-Hub-Signature-256`).** Rejected in favour of Standard Webhooks, which has a spec, multi-language libraries and key rotation (ADR-0017).

## Evidence

- https://forgejo.org/docs/latest/user/actions/reference/
- Amendment 2026-11-22 (verified against the tagged source): `cli/cli` v2.104.0 [`internal/ghinstance/host.go`](https://github.com/cli/cli/blob/v2.104.0/internal/ghinstance/host.go) (`/api/v3/` for other hosts), [`api/client.go`](https://github.com/cli/cli/blob/v2.104.0/api/client.go) `RESTWithNext` (follows `Link` `next`), [`pkg/cmd/auth/login/login.go`](https://github.com/cli/cli/blob/v2.104.0/pkg/cmd/auth/login/login.go) (GraphQL `viewer { login }`), and `go-gh` v2.17.0 [`pkg/auth/auth.go`](https://github.com/cli/go-gh/blob/v2.17.0/pkg/auth/auth.go) (`GH_ENTERPRISE_TOKEN`, `GH_HOST`).
