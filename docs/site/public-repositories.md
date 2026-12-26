# Public repositories

A public repository in Fyrden lets any signed-in user read its code, commits, releases, pull requests and issues without a collaborator role. When the deployment enables `FYRDEN_ANONYMOUS_READS`, signed-out visitors can read the same things through the API and browse them in the web UI. Anonymous `git clone` is a separate switch, `FYRDEN_ANONYMOUS_GIT`.

Every repository Fyrden creates starts `private`. Making a repository public opens read access to signed-in users immediately, while unauthenticated access stays off until the operator opts in at the deployment level.

## How to change repository visibility

An administrator of the repository changes visibility with `PUT /api/repos/{owner}/{repo}/visibility` (MCP tool `set_repo_visibility`). Only a user principal with `administration:write` can call this operation.

```sh
curl -sS -X PUT "$API/api/repos/ada/app/visibility" \
  -H "Authorization: Bearer $TOKEN" \
  -H "Idempotency-Key: make-app-public-1" \
  -H "Content-Type: application/json" \
  -d '{"visibility": "public"}'
```

To make it private again, send `{"visibility": "private"}`.

- **Immediate enforcement.** The repository's Durable Object is the commit point for visibility. Switching a repository to `private` stops public and anonymous reads on the very next request, even before the D1 directory cache updates.
- **Forks stay private.** A fork cannot be made public on `main`.
- **Webhooks.** Making a repository private automatically disables any plain `http://` webhooks on it.
- **In-flight guards.** Visibility changes are refused while the repository is being transferred or exported.

## What signed-in users without a role can read

When a repository is `public`, any signed-in user (within their token's scopes) can call these 26 read operations, the public reads, and fetch over Git:

- Repository summary: `repos.get` (`GET /api/repos/{owner}/{repo}`, MCP `get_repo`)
- Branches and tags: `repos.branches.list`, `repos.branches.get`, `repos.tags.list`
- Commits: `repos.commits.list`, `repos.commits.get`
- Contents and trees: `repos.contents.get` (files up to 1 MiB), `repos.contents.root`, `repos.readme.get`, `repos.trees.get`
- Releases metadata: `releases.list`, `releases.latest`, `releases.get_by_tag`, `releases.get`
- Pull requests: `pulls.list`, `pulls.get`, `pulls.files.list` (the diff), `pulls.comments.list` (diff comments), `pulls.reviews.list`, `pulls.status.get` (merge readiness; its required checks and failing jobs show as `unavailable` without a role), `stacks.summary`
- Checks on a commit: `checks.runs.list`, `statuses.combined`
- Issues: `issues.list`, `issues.get`, `issues.comments.list` (also a pull request's conversation)
- Git fetch and clone over HTTPS (`git-upload-pack`, protocol v2)

This is a change of the read boundary. Before, a public repository's pull requests, issues, comments, reviews, commit statuses and CI checks needed a collaborator role. Now any signed-in user can read them on a public repository, whether or not the deployment sets `FYRDEN_ANONYMOUS_READS`; that flag only decides whether callers with no credential can too.

### What these answers carry

Everything below is visible to anyone who can read the repository, so treat it as public on a public repository:

- **Users** appear as id, login and type. None of the pull request, issue, review, comment, status or check answers carries an email.
- **Commits** (`repos.commits.list`, `repos.commits.get`, and a branch's commit) carry each commit's git author and committer, emails included, as the repository's history records them; so does `verification.payload`, the signed text. Anyone who clones the repository reads the same. The web UI's commit page and commit history show names and dates and do not send the emails to the browser. Comparisons and blame need a role, and their pages carry the full commits, emails included.
- **Forks:** a pull request's `head_repo_id` is the fork its head branch is in only when the caller may see that fork with their own role; otherwise it is `null`. `head_is_fork` says whether the head is in a fork either way.
- **Check runs:** `output` (title and summary) and `details_url` are shown as the check's producer wrote them.
- **Commit statuses:** `description` and `target_url` are shown as the status's publisher set them, and `creator` names the publisher by principal id.

Whatever publishes a status or a check on a public repository must never put a secret, a raw log, or an internal, credential-bearing or pre-signed URL in these fields.

Everything else still requires an explicit collaborator role (`pull` or higher): the files a commit changed (`repos.commits.files.list`), comparisons (`repos.compare*`), blame (`repos.blame.get`), `repos.paths.list`, archives, a pull request's commits, conflicts, required checks, requested reviewers and code owners, a stack's readiness (`stacks.get`), single comments and reviews, labels, milestones, references, reactions lists, raw file downloads, release asset downloads, CI runs and logs, and all writes. On a `private` repository, callers without a role get the same answer as for a repository that does not exist: HTTP `404` over REST, and over MCP an `isError` tool result carrying that `404` problem.

## Opt-in anonymous access flags

By default, every repository read on `fyrden-api` requires authentication: unauthenticated REST, MCP and Git requests for a repository answer `401`. Instance endpoints such as `GET /api/openapi.json` stay open. To serve anonymous traffic for public repositories on a self-hosted deployment, add one or both variables to `"vars"` in `apps/api/wrangler.jsonc` before running `fyrden deploy`:

```jsonc
{
  "vars": {
    "FYRDEN_ANONYMOUS_READS": "on",
    "FYRDEN_ANONYMOUS_GIT": "on"
  }
}
```

| Variable | Default | What `"on"` enables for public repositories |
|---|---|---|
| `FYRDEN_ANONYMOUS_READS` | unset (off) | Unauthenticated REST `GET` of every public read listed above, signed-out browsing of those pages in the web UI, anonymous MCP `get_repo`, and anonymous repository `llms.txt` and repository Markdown twins (summary only) |
| `FYRDEN_ANONYMOUS_GIT` | unset (off) | Unauthenticated Git fetch and clone (`git-upload-pack`, protocol v2) |

The two flags are independent because building Git packfiles consumes far more Worker CPU than serving an API read. A deployment can let visitors browse in the web UI with `FYRDEN_ANONYMOUS_READS=on` and still refuse anonymous clones by leaving `FYRDEN_ANONYMOUS_GIT` unset.

## What signed-out visitors can browse in the web UI

With `FYRDEN_ANONYMOUS_READS=on`, the web UI reads the API with no credential for a browser that has no session cookie. A signed-out visitor can browse these pages of a public repository:

- The repository's home page (files and README), folders and files (`/tree/...`, `/blob/...`), the commit history, branches, tags and releases.
- The pull request list, a pull request's conversation (comments, reviews, checks summary and merge readiness) and its changed files with their diff comments.
- The issue list and each issue with its comments.

These pages show no write controls to a signed-out visitor: no comment box, no merge or review buttons, no Add a file or Edit link. A conversation shows "Sign in to join this conversation" instead, and the pull request list offers sign-in in place of New pull request. Reading a commit's changed files, blame, comparisons, Actions runs, raw files and settings still sends the visitor to sign in, or says sign-in is needed. An image file shows a sign-in link in place of its preview, since the preview's bytes come from the raw file, which needs a role.

A signed-out visitor who opens a private repository, or one that does not exist, is sent to sign in, the same as with the flag off. The two answers look the same, so the redirect does not show whether a private repository exists. A browser that has a session cookie always reads as that user: an expired session still sends it to sign in, never to the anonymous view.

Each page makes several API requests, and each one counts against the per-address anonymous limit (see [Rate limits for anonymous requests](#rate-limits-for-anonymous-requests)). A pull request's conversation takes eight.

## What anonymous users can and cannot do

| Capability on a public repository | Anonymous (flags off) | Anonymous (`FYRDEN_ANONYMOUS_READS=on`) | Anonymous (`FYRDEN_ANONYMOUS_GIT=on`) | Signed-in user (no role) | Collaborator (`pull` role) |
|---|---|---|---|---|---|
| `GET /api/repos/{owner}/{repo}` | 401 | Summary (`no-store`) | 401 | Summary | Summary |
| `POST /mcp` (`get_repo`) | 401 | Handshake, `tools/list` (`get_repo` only), `get_repo` | 401 | Allowed per scopes | Allowed per scopes |
| Other MCP tools, resources, prompts, batches | 401 | 401 with `WWW-Authenticate` | 401 | Allowed per scopes and public-read ops | Allowed per scopes |
| Git fetch and clone over HTTPS | 401 | 401 | Allowed (protocol v2) | Allowed | Allowed |
| Contents, branches, tags, commits, releases (REST) | 401 | Allowed (`no-store`, files up to 1 MiB) | 401 | Allowed (files up to 1 MiB) | Allowed |
| Pull requests, issues, their comments, reviews, status and checks (the public reads, REST) | 401 | Allowed (`no-store`) | 401 | Allowed | Allowed |
| Other repository reads, and every write | 401 | 401 | 401 | 404 | Per role |
| Web UI pages of the repository | Sign in | The public reads' pages, read-only | Sign in | Allowed, per role | Allowed, per role |
| `/{owner}/{repo}/llms.txt` and repo Markdown twin | 401 | Summary only (no SHA, files, or README) | 401 | Summary only | Pinned commit and root files; the overview twin also includes the README |
| Issue and pull request Markdown twins | 401 | 404 | 401 | Allowed (up to 100 comments) | Allowed (up to 100 comments) |

Key security behaviors for anonymous traffic:

- **Credentials always take precedence.** Any request with an `Authorization` header or session header is authenticated as normal; an invalid token always answers `401` and never falls back to anonymous access.
- **Public reads only.** An anonymous REST request reaches only the public reads listed above. Its answer, including a refusal, goes out only after the repository object has confirmed the repository is public and still is when the answer is ready; otherwise it answers as a missing repository. Anonymous callers hold no role and no write permission, and their answers mark no reactions as their own.
- **Input errors stay input errors.** A stale cursor or an unsupported filter on a public repository answers `422`, anonymously too. On a private or missing repository it answers `404` like every other request, so a `422` never shows that a private repository exists.
- **Client IP required.** A request without `CF-Connecting-IP` is never served anonymously.
- **No caching.** Every anonymous response carries `Cache-Control: no-store`.
- **No existence leaks.** Private and missing repositories return identical responses on every protocol:
  - REST and Markdown twins answer HTTP `404` with an RFC 9457 problem document (`code: "repo_not_found"`).
  - MCP `get_repo` answers HTTP `200` with a JSON-RPC tool result (`isError: true`) containing the embedded `404 repo_not_found` problem document as JSON text.
  - Git answers HTTP `401` with `WWW-Authenticate: Basic realm="Fyrden"` so `git clone` prompts for credentials on private repositories.
- **MCP protocol rules.** When `FYRDEN_ANONYMOUS_READS=on`, unauthenticated requests to `/mcp` may send only `initialize`, `notifications/initialized`, `ping`, `server/discover`, `tools/list` (listing only `get_repo`), and a single `tools/call` for `get_repo`. Anything else returns `401` with a Bearer `WWW-Authenticate` header pointing to `/.well-known/oauth-protected-resource/mcp` and naming the required scope.

## Rate limits for anonymous requests

Anonymous traffic is limited by `RATE_LIMIT_ANONYMOUS` before Fyrden reads D1, R2, Durable Objects, or (on `/mcp`) the request body:

- **Limit:** 60 requests per minute per client IP (`CF-Connecting-IP`), shared across REST, MCP, Markdown twins, and Git (Proposed; see [Anonymous reads](../operations/limits.md#anonymous-reads)).
- **Refusal format by protocol:**
  - REST, Markdown twins, and `/mcp` answer HTTP `429` with an RFC 9457 JSON problem document (`code: "rate_limited"`), `Retry-After: 60`, and `Cache-Control: no-store`.
  - Git answers HTTP `429` as `text/plain` (`Too many requests from this address. Try again later.`), with `Retry-After: 60` and `Cache-Control: no-store`.
- **Scope of counting:** Cloudflare's Rate Limiting binding counts per Cloudflare location, not globally across the deployment. It bounds a single client's rate rather than capping total deployment spend.
- **Accounting:** Anonymous reads are attributed to the repository's owner.

## `llms.txt` and Markdown versions of pages

Fyrden serves agent-readable Markdown and `llms.txt` files on both the documentation site and individual repositories.

### Instance documentation (`/docs` and `/llms.txt`)

`fyrden-web` publishes the documentation from `docs/site/` publicly without authentication:

- `GET /llms.txt` lists every documentation page's `.md` URL with absolute links.
- Every `/docs/{page}` page has a plain Markdown twin at `/docs/{source}.md` (for example `/docs/quickstart.md` and `/docs/README.md`).
- Requesting `/docs/{page}` with `?format=markdown` or an `Accept` header preferring `text/markdown` over `text/html` also returns the Markdown twin.
- Documentation twins and `/llms.txt` return `Cache-Control: public, max-age=300` with an `ETag`.

### Per-repository `llms.txt` and Markdown twins

`fyrden-web` forwards these repository paths unchanged to `fyrden-api`, using the caller's Bearer/DPoP token, web session cookie, or anonymous access (when `FYRDEN_ANONYMOUS_READS=on`):

| Resource | URL forms | Content-Type | Cap |
|---|---|---|---|
| Repository `llms.txt` | `/{owner}/{repo}/llms.txt` | `text/plain; charset=utf-8` | 128 KiB |
| Repository overview | `/{owner}/{repo}?format=markdown` or `Accept: text/markdown` | `text/markdown; charset=utf-8` | 256 KiB |
| Issue | `/{owner}/{repo}/issues/{n}.md`, `?format=markdown`, or `Accept: text/markdown` | `text/markdown; charset=utf-8` | 256 KiB |
| Pull request | `/{owner}/{repo}/pull/{n}.md`, `?format=markdown`, or `Accept: text/markdown` | `text/markdown; charset=utf-8` | 256 KiB |

- **Role holders** receive the default branch pinned to a single commit SHA and up to 1,000 root directory entries in both `llms.txt` and the overview twin. Only the overview twin includes the README inline, up to 64 KiB (or a truncation link if over 1 MiB); `llms.txt` links each root file instead. Issue and pull request twins include up to 100 comments.
- **Anonymous callers and signed-in users without a role** receive only the repository summary in `/{owner}/{repo}/llms.txt` and the repository overview twin, with no commit SHA, file tree, or README. Issue and pull request twins return `404` to anonymous callers. A signed-in user without a role gets them for a public repository, because `issues.get`, `pulls.get` and `issues.comments.list` are public reads.
- **Tokens without `contents:read`** on a repository where the caller holds a role get the same summary-only `llms.txt` and overview twin. Issue and pull request twins don't need `contents:read`, so they are still served: an issue twin needs `metadata:read`, and a pull request twin also needs `pull_requests:read`.
- **Redirects and headers.** Asking for an issue twin whose number is a pull request answers `302` to the pull request's twin. Every repository twin returns `Vary: Accept`, `Cache-Control: no-store`, `X-Content-Type-Options: nosniff`, and `Link: <html-page>; rel="alternate"; type="text/html"`. HTML pages advertise their Markdown twin with `Link: <twin>; rel="alternate"; type="text/markdown"`.

See [Markdown twins and llms.txt](../operations/limits.md#markdown-twins-and-llmstxt) for all byte limits and escaping rules.

## Related pages

- [Repositories](repositories.md) for creating repositories, collaborator roles, and rulesets.
- [Agents and MCP](agents-and-mcp.md) for authenticated MCP setup and OAuth 2.1.
- [Self-hosting and upgrades](self-hosting.md) for configuring Worker variables in `apps/api/wrangler.jsonc`.
