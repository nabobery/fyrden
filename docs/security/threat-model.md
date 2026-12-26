# Threat model

Status: skeleton. The scope, trust boundaries and data flows below are taken
from the code at the commit that adds this file; the STRIDE sections under
each boundary are headings still to be filled. Report vulnerabilities as
[`SECURITY.md`](../../SECURITY.md) says, not here.

Requirements are cited from the
[OWASP Application Security Verification Standard 5.0.0](https://asvs.owasp.org/)
(stable release, published 30 May 2025; verified on asvs.owasp.org), by
versioned identifier as the standard asks: `v5.0.0-<chapter>.<section>.<requirement>`.

## Scope

In scope: the `fyrden-api` and `fyrden-web` Workers, their Durable Objects,
D1, R2, KV and Queues bindings, the CLI that deploys them, and CI runners
while they talk to the API. Out of scope, as in `SECURITY.md`: Cloudflare's
platform itself, an already compromised Cloudflare account or admin token,
and denial of service by volume alone.

Assets: repository contents and refs, private repository metadata, tokens
and sessions, CI secrets and variables, webhook secrets, the platform signing
key, audit and event history.

Actors: anonymous clients, signed-in users, organization members and owners,
instance administrators, agents acting for a user, runners, CI jobs
(including jobs from forks), webhook receivers and imported remotes, and the
email provider.

## Trust boundaries

| Boundary | Enters through | Authenticates with | Authorization tested in |
|---|---|---|---|
| 1. Client to API operations | REST under `/api`, MCP at `/mcp` | A token (PAT, OAuth, delegated) with the `Bearer` scheme, or a DPoP-bound one with the `DPoP` scheme and a proof (required for agents whose owner requires DPoP), or the web session cookie with the `X-Fyrden-Session` header; checked by `requireAuth` (`apps/api/src/middleware/auth.ts`) | `apps/api/test/authz.*.test.ts`: every registry operation is in a class (`authz.partition.test.ts`) |
| 2. Routes outside the registry | git smart HTTP, runner protocol, artifacts, OAuth, sign-in and sign-out, passkey registration, bootstrap, WebSockets, logs, downloads, unsubscribe, well-known | Per route; listed in `apps/api/test/authz.route-inventory.test.ts` | The file each entry names |
| 3. Web Worker to API Worker | The `API` service binding and `ApiRpcContract` | The user's session, passed through | Unfilled |
| 4. Agents and delegated `act` chains | OAuth token exchange (`apps/api/src/oauth/exchange.ts`), grants | The agent's own token and a grant id, exchanged for a delegated token carrying the acting agents | Unfilled |
| 5. Runners and CI jobs | `/api/actions/*`, `/twirp/...`, `/api/ci/artifact-blobs/*` | Registration token, runner credentials, CI runtime token, signed artifact URLs | Unfilled |
| 6. Outbound fetches | Webhooks, imports, OAuth client metadata | `guardedFetch` in `@fyrden/adapters-cloudflare/net` (the SSRF guard) | Unfilled |
| 7. Instance administration | `/admin/*` operations, suspending and unsuspending under `/users/{username}/suspended`, `/v0/admin/bootstrap` | `instance:admin` / `instance:read`; the bootstrap secret and a per-address rate limit | `authz.instance-operations.test.ts`, `bootstrap.test.ts`, `limits.test.ts` |

## 1. Client to API operations

```mermaid
flowchart LR
  client[CLI, SDK, MCP host] -->|Authorization: Bearer token| edge[fyrden-api: requireAuth]
  bound[Client with a DPoP-bound token] -->|Authorization: DPoP token, and a DPoP proof| edge
  web[fyrden-web server] -->|session cookie and X-Fyrden-Session| edge
  edge --> exec[executeOperation: session-only, rate limit, re-verify, principal type, permission scopes]
  exec --> handler[Operation handler: repository or account check]
  handler --> store[(Durable Objects, D1, R2)]
```

### Spoofing
### Tampering
### Repudiation
### Information disclosure
### Denial of service
### Elevation of privilege

### Anonymous reads

By default every operation, git request and MCP call needs a credential. A
deployment may serve public repositories to clients with none
(`FYRDEN_ANONYMOUS_READS` for the public reads through the REST API, which
the web UI uses for signed-out visitors, `FYRDEN_ANONYMOUS_GIT` for git
fetch and clone; the summary also as MCP's `get_repo`, alone in an
anonymous `tools/list`; see
[Anonymous reads](../operations/limits.md#anonymous-reads)). An anonymous
caller is its own kind of caller (`OpCaller`). The repository summary has a
handler written for it. Every other anonymous read is a `publicRead`
operation's own handler run as a public reader (`asPublicReader`): a
credential record whose id names no principal, so it holds no role
anywhere, with read scopes only, so no write is ever authorized for it. Its
role is never looked up (no ACL snapshot is pulled for it), and no answer
marks reactions as its own. The handler's own checks decide what it sees,
and the executor lets an answer out, a refusal included, only when the
handler admitted the repository as a public read that still stands; any
other outcome, an error before admission included, answers as a missing
repository. Handlers of public reads admit the repository before they
decode a cursor or a filter, so an input refusal reaches an anonymous
caller of a public repository as it is and tells nothing of a private one.
Opening an operation to anonymous callers is therefore the decision to mark
it `publicRead`, which also opens it to signed-in callers with no role. A
request with any credential, valid or not, is never anonymous. The client address's limit comes before any storage read; the
repository object decides, per request, whether the repository is public,
so making it private refuses anonymous callers at once whatever the
directory cache holds. A git fetch read only because the repository is
public, with no credential or by a signed-in caller with no role, is
refused even after admission once it is private: the object asks again as
it reads the refs and packs and after negotiation. Private and missing
repositories answer alike, also when the object cannot answer. Anonymous
answers are `no-store`. The Markdown twins and `llms.txt` (see
[Markdown twins](../operations/limits.md#markdown-twins-and-llmstxt)) show
an anonymous caller only what anonymous `repos.get` shows, and nothing of
issues or pull requests; a signed-in one with no role also gets the issue
and pull request twins of a public repository, since their operations are
public reads. Anonymous reads
are billed to the owner the object names at admission. The limit counts per Cloudflare location,
so it is no cap on the deployment's spend.

The read boundary of a public repository changed with these reads: any
signed-in user, with no role, now reads its pull requests, issues, reviews,
comments, commit statuses and check runs, whether or not the deployment
serves anonymous reads (before, those needed a collaborator role). What
such an answer carries is shown to anyone who may read the repository:

- Users appear as id, login and type; no answer of these reads carries an
  email. A commit read (`repos.commits.*`, and `verification.payload`)
  carries the commit's git identities, emails included, as the repository's
  history records them. The web UI's commit page and commit history do not
  pass them to the browser; comparison and blame pages, which need a role,
  carry the full commits.
- A pull request's `head_repo_id` is null when the caller may not see the
  fork its head is in (as a repository's `parent_id`); `head_is_fork` says
  it is a fork either way.
- A check run's `output` and `details_url`, and a status's `description` and
  `target_url`, are what their producers wrote; a producer never puts a
  secret, a raw log, or an internal, credential-bearing or pre-signed URL in
  them. A status names its creator by principal id.
- `issues.list` binds its cursor to the filters as asked (handles
  normalized), never to whom a handle names, so a cursor answers alike
  whether a handle names anyone.

## 2. Routes outside the registry

```mermaid
flowchart LR
  git[git client] -->|Basic or bearer token| smart[git smart HTTP]
  browser[Browser] -->|passkey, session cookie| login[/auth, /oauth/]
  ws[WebSocket client] -->|ticket, and the credential that took it| live[live notifications, live job logs: job logs recheck actions read]
  mail[Mail client] -->|signed link| unsub[/unsubscribe/]
  provider[Email provider] -->|webhook signature| events[/auth/email/events/]
  operator[Operator] -->|bootstrap secret| boot[/v0/admin/bootstrap/]
  smart --> store[(Repository Durable Objects, R2)]
  login --> dir[(Directory D1)]
  live --> store
```

### Spoofing
### Tampering
### Repudiation
### Information disclosure
### Denial of service
### Elevation of privilege

A full-rights personal access token (PAT) can start a session and enroll the
account's first passkey. Adding another passkey or removing any passkey
requires signing in with a passkey. The registration write checks the limit
again so only one first enrollment can succeed.

A PAT session ends at the earlier of the normal session deadline and the
PAT's expiry. Tokens, OAuth families and grants issued through it inherit
that deadline. Revoking the PAT revokes its descendants, including sessions.
A passkey session can issue credentials with their own lifetimes. Signing
out ends the browser session without revoking credentials it issued.

Derived tokens share their root token's rate limit. The API checks them
against D1 on every read so revoking an issuer also stops cached clients.
Independent tokens retain the normal read cache. An administrator using
a bearer token to provision another user issues an independent credential.
Self-issuance and PAT sessions always retain the issuer's restrictions.

The directory migration ends existing sessions because they did not record
the sign-in method. Each session the migration ends queues a live revocation
notice, so large installations should allow the queue to drain. Deploy the
updated API before resuming sign-in. Previously issued credentials without
a recorded source retain their existing lifetimes.

## 3. Web Worker to API Worker

```mermaid
flowchart LR
  browser[Browser] -->|session cookie| web[fyrden-web SSR]
  web -->|API service binding, ApiRpcContract| api[fyrden-api]
  api --> store[(Durable Objects, D1)]
```

### Spoofing
### Tampering
### Repudiation
### Information disclosure
### Denial of service
### Elevation of privilege

## 4. Agents and delegated act chains

```mermaid
flowchart LR
  user[User] -->|grants.create| grant[(Delegation grant)]
  agent[Agent] -->|token exchange: its own token as subject, and the grant id| oauth[OAuth token endpoint]
  oauth -->|delegated token, act chain| agent
  agent -->|delegated token| exec[executeOperation: principal type is the agent's]
  exec --> handler[Handler: the user's rights, within the grant]
```

### Spoofing
### Tampering
### Repudiation
### Information disclosure
### Denial of service
### Elevation of privilege

## 5. Runners and CI jobs

```mermaid
flowchart LR
  runner[Runner] -->|registration token, then runner credentials| proto[Runner protocol /api/actions/*]
  proto --> run[(Run Durable Object)]
  job[CI job, including a fork's] -->|runtime token| twirp[Artifact service /twirp/...]
  job -->|signed URL| blobs[/api/ci/artifact-blobs/*/]
  run -->|secrets, masked; none to forks by default| runner
  blobs --> r2[(R2)]
```

### Spoofing
### Tampering
### Repudiation
### Information disclosure
### Denial of service
### Elevation of privilege

## 6. Outbound fetches

```mermaid
flowchart LR
  api[fyrden-api] -->|user-supplied URL| guard[guardedFetch: SSRF guard]
  guard -->|public address only| remote[Webhook receiver, import remote, OAuth client metadata]
  guard -.->|refused| private[Private, loopback and link-local addresses]
```

### Spoofing
### Tampering
### Repudiation
### Information disclosure
### Denial of service
### Elevation of privilege

## 7. Instance administration

```mermaid
flowchart LR
  operator[Operator] -->|bootstrap secret, once| boot[/v0/admin/bootstrap/]
  boot --> admin[First instance administrator]
  admin -->|instance:admin token| ops[/admin/* and user suspension operations/]
  ops --> dir[(Directory D1, Durable Objects)]
```

### Spoofing
### Tampering
### Repudiation
### Information disclosure
### Denial of service
### Elevation of privilege
