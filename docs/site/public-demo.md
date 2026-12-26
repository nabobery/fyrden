# Run a public demo instance

A public demo instance is a deployment that people can look at without an account. The administrator makes every account, so visitors cannot sign up. Visitors read the documentation at `/docs` and browse public repositories read-only, in the web UI and over the REST API. This page deploys one on Workers Free under a custom domain, seeds it with a demo repository and links to it from the landing page.

The examples use `demo.example.com` for the instance's hostname. Use a hostname in a zone of your own account, and keep it out of commits (see [Keep the operator's values local](#keep-the-operators-values-local)).

## What a signed-out visitor gets

With `FYRDEN_ANONYMOUS_READS=on` and `FYRDEN_ANONYMOUS_GIT` left off (see [Public repositories](public-repositories.md#opt-in-anonymous-access-flags)):

| Surface | A signed-out visitor gets |
|---|---|
| `/`, the landing page | The landing page, with an **Open repository** link when `FYRDEN_DEMO_REPOSITORY` is set |
| `/docs`, `/llms.txt` and the documentation's Markdown twins | Every page |
| The repository's web pages | Read-only browsing of its code, commits, releases, pull requests and issues ([what signed-out visitors can browse](public-repositories.md#what-signed-out-visitors-can-browse-in-the-web-ui)). A commit's changed files, blame, comparisons, Actions runs, raw files and image previews ask the visitor to sign in |
| REST `GET` of the public reads | The answer a signed-in user with no role gets |
| MCP | `get_repo` only; other tools answer `401` |
| `/{owner}/{repo}/llms.txt` and the repository's Markdown twin | The summary only: no commit, files or README |
| Issue and pull request Markdown twins | `404` |
| `git clone https://demo.example.com/{owner}/{repo}.git` | `401`, unless `FYRDEN_ANONYMOUS_GIT=on` |

Signed-out traffic shares one limit of 60 requests per minute per client IP ([Public repositories](public-repositories.md)). The **Open repository** link leads a signed-out visitor straight to the repository's pages.

## Keep the operator's values local

The account id, the hostname and the demo settings belong to your deployment, not to the repository. Keep them in a local branch that you never push, so `fyrden deploy` records a clean commit (it warns about uncommitted changes):

```sh
git switch -c local/demo origin/main
# edit apps/api/wrangler.jsonc and apps/web/wrangler.jsonc as below, then
git commit -s -am "Configure the demo deployment"
```

Rebase that branch onto `main` before each upgrade.

## 1. Choose the Cloudflare account

`fyrden deploy` acts on `CLOUDFLARE_ACCOUNT_ID` when it is set, otherwise on the login's only account. It refuses to guess when the login reaches several accounts, and it refuses a `wrangler.jsonc` whose `account_id` names another account (`packages/cli/src/account.ts`). List the accounts your login reaches:

```sh
npx wrangler whoami
export CLOUDFLARE_ACCOUNT_ID=<the demo account's id>
```

The account needs R2 and Workers Analytics Engine switched on, as for any deployment (see [Self-hosting](self-hosting.md#requirements)). R2 needs an R2 subscription, added through a checkout flow in the dashboard even for its free usage (verified: [R2 get started](https://developers.cloudflare.com/r2/get-started/), read 2026-12-26).

## 2. Configure both Workers

In `apps/api/wrangler.jsonc`, add the hostname as a Custom Domain, keep the `workers.dev` URL, and turn on anonymous reads:

```jsonc
{
  "name": "fyrden-api",
  // ...
  "routes": [{ "pattern": "api.demo.example.com", "custom_domain": true }],
  "workers_dev": true,
  "vars": {
    "FYRDEN_ANONYMOUS_READS": "on",
    "FYRDEN_OWN_HOSTS": "demo.example.com,api.demo.example.com"
  }
}
```

In `apps/web/wrangler.jsonc`:

```jsonc
{
  "name": "fyrden-web",
  // ...
  "routes": [{ "pattern": "demo.example.com", "custom_domain": true }],
  "workers_dev": true,
  "vars": { "FYRDEN_DEMO_REPOSITORY": "demo/atlas" }
}
```

- **fyrden-web's domain is the one people use.** fyrden-web forwards the API's and git's paths to fyrden-api over its service binding, so the API, MCP, OAuth and git all work on `demo.example.com`. fyrden-api's own domain is optional.
- **Custom Domains** need an active Cloudflare zone for the hostname in the same account. Cloudflare creates the DNS record and the certificate (verified: [Custom Domains](https://developers.cloudflare.com/workers/configuration/routing/custom-domains/), read 2026-12-26). `fyrden deploy` passes `routes` through to `wrangler deploy` for both Workers; the web build copies them from `apps/web/wrangler.jsonc` (measured: `pnpm --filter @fyrden/web build` on 2026-12-26 wrote `routes`, `workers_dev` and `vars` into `build/server/wrangler.json`).
- **`workers_dev: true`** keeps each Worker's `workers.dev` URL, which `routes` would otherwise turn off (verified: [Wrangler configuration](https://developers.cloudflare.com/workers/wrangler/configuration/), `workers_dev`, read 2026-12-26). `fyrden deploy` checks the deployed API through fyrden-api's `workers.dev` URL, and `fyrden upgrade --url` takes fyrden-api's origin.
- **Routes in `wrangler.jsonc` win.** A deploy replaces routes added in the dashboard with the file's, and variables set in the dashboard with the file's unless `keep_vars` is set (verified: [Source of truth](https://developers.cloudflare.com/workers/wrangler/configuration/#source-of-truth), read 2026-12-26). Set them in the files.
- **`FYRDEN_OWN_HOSTS`** names the deployment's own hostnames: MCP takes browser requests only from them, and imports refuse them as sources ([Configuration variables](../operations/limits.md#configuration-variables)).
- **`FYRDEN_ANONYMOUS_GIT`** stays off here. A pack costs far more CPU than an API read, and Workers Free allows 10 ms of CPU per request. Set it to `on` only if signed-out visitors should clone, and watch the CPU limit.

## 3. Check that no account holds `docs`

`/docs` is the documentation, and `docs` is a reserved handle: no new user, organization or agent can take it. An account named `docs` made before the handle was reserved keeps its handle, but fyrden-web answers `/docs/...` before any repository page, so that account's web pages become unreachable ([The documentation](../operations/limits.md#the-documentation)). A fresh deployment has no accounts, so this check matters only when you turn an existing deployment into a demo. Before you deploy, run from the repository root:

```sh
(cd apps/api && npx wrangler d1 execute fyrden-directory --remote \
  --command "SELECT id, type, handle FROM principals WHERE lower(handle) = 'docs'")
```

No rows means nothing to do. If a row comes back, transfer that account's repositories to another account first (`POST /api/repos/{owner}/{repo}/transfer`). A transfer deletes the repository's Actions secrets and variables and its deployment environments ([Repository transfer](../operations/limits.md#repository-transfer), the "Deleted" row). Before you transfer, keep their values somewhere safe, and set them again under the new owner afterwards.

## 4. Deploy

```sh
pnpm install --frozen-lockfile
node packages/cli/src/index.ts doctor
node packages/cli/src/index.ts deploy --plan free
```

Keep the bootstrap secret that `deploy` prints. With `--plan free`, CI runners stay off, and the deployment sends no email unless you pass the email flags (see [Self-hosting](self-hosting.md#deploying)). Pass the same flags on every later deploy.

## 5. Bootstrap the administrator

Paste the bootstrap secret at the `read` prompt, so it stays out of your shell history:

```sh
DEMO=https://demo.example.com
read -rs BOOTSTRAP_SECRET && export BOOTSTRAP_SECRET
ADMIN_TOKEN=$(curl -fsS -X POST "$DEMO/v0/admin/bootstrap" \
  -H "X-Fyrden-Bootstrap-Secret: $BOOTSTRAP_SECRET" \
  -H "Content-Type: application/json" \
  -d '{"handle": "admin"}' | jq -r .token)
```

`-f` makes `curl` fail on a refusal, so `ADMIN_TOKEN` is never set to `null`. The token lasts 30 days and is shown only this once ([Quickstart](quickstart.md#2-create-the-first-admin)). Sign in to the web UI with it, then register a passkey.

An existing deployment already has its administrator, and bootstrap answers `409 already_bootstrapped`. Skip it and set `ADMIN_TOKEN` to an instance administrator's personal access token instead, the same way:

```sh
DEMO=https://demo.example.com
read -rs ADMIN_TOKEN && export ADMIN_TOKEN
```

## 6. Seed the demo

The seed uses fixed names: the users `ada` and `bo`, and the organization and repository `demo/atlas`. On an existing deployment, accounts may already hold those names. The seed refuses to take them over:

- **`demo/atlas`** is used only when its description is the one the seed gives it (`A small map-tile service for demos`). Any other `demo/atlas` stops the seed before it changes the repository's visibility or access, because the seed would make it public and give `ada` and `bo` push access. A private `demo/atlas` stops the seed too, whatever its description, because making it public publishes every branch and issue in it. A run that stopped after creating the repository and before making it public leaves it private. If it is the demo's, run again with `FYRDEN_DEMO_REUSE_REPO=1`.
- **`demo`** is used only when the administrator owns it.
- **`ada` and `bo`** are used when they exist and already hold the `push` role on `demo/atlas`, the role the seed gives them. An existing account with no role, or any other role, stops the seed, because the seed would set its role to `push`. A run that stopped after creating the users and before giving them access leaves them in that state. If both accounts are the demo's, run again with `FYRDEN_DEMO_REUSE_USERS=1`.

```sh
FYRDEN_URL="$DEMO" FYRDEN_ADMIN_TOKEN="$ADMIN_TOKEN" pnpm demo:seed
```

The command (`tools/demo/seed/`) fills the instance through its public API as the administrator:

- the users `ada` and `bo`;
- the organization `demo`, owned by the administrator, and its public repository `demo/atlas`, with a README and six commits on `main`;
- a stack of three pull requests by `ada`, `tile-etags` ← `tile-etags-304` ← `tile-etags-tests`;
- `bo`'s review asking for changes on the middle pull request, and a comment there by `ada`'s agent `atlas-bot`, made with a token delegated under a grant;
- an issue opened by `bo`.

Each step first reads what is there. A second run adds nothing, and a run that stopped part way goes on from where it stopped. The command never prints a token. The tokens and the grant it makes for `ada`, `bo` and `atlas-bot` last a day, and it tries to revoke them before it exits. A revocation that fails does not stop the run: the command prints `WARN a credential this run made was not revoked` and goes on. If you see that line, look for what is still active: `ada`'s and `bo`'s tokens, `atlas-bot`'s tokens and `ada`'s grant to it. Revoke them as their owner, as the seed does: mint a short token for that user (`POST /api/admin/users/{user_id}/tokens`), list and revoke with it, then revoke that token too. Anything you leave expires within a day.

## 7. Link the landing page to the repository

`FYRDEN_DEMO_REPOSITORY` on fyrden-web names a public repository as `owner/name`. When it is set to a valid `owner/name`, the signed-out landing page shows **Open repository** as its primary action, with **Sign in** beside it. When it is unset, or not a valid `owner/name` (a reserved owner, an invalid name, another shape), the landing page is unchanged. The page checks only the value's form: it does not check that the repository exists or is public, so a valid name for a missing repository still shows the link. Set it as in step 2, then deploy again. See [What a signed-out visitor gets](#what-a-signed-out-visitor-gets) for where the link leads today.

## Workers Free limits that matter for a demo

| Limit | Value | Kind |
|---|---|---|
| CPU time per request | 10 ms | Platform limit ([Workers limits](https://developers.cloudflare.com/workers/platform/limits/#cpu-time)) |
| Clones on Free | Served from packs stored in R2 and streamed with native pipes: 1 to 4 ms of CPU for 100 MiB to 1 GiB, where framing in Worker code cost 240 to 353 ms per 100 MiB | Measured on Workers Free, 2026-10-10 ([Free and Paid serving](../operations/limits.md#free-and-paid-serving)) |
| One `git push` | 100 MiB on `workers.dev` and on a Free or Pro zone; larger pushes need `fyrden push --chunked` | Platform limit, measured 2026-10-10 ([Request body limit](../operations/limits.md#request-body-limit)) |
| Calls to R2, D1, Durable Objects and Queues | 1,000 per invocation; 50 for `fetch` and the Cache API | Measured on Workers Free, 2026-10-10 ([Subrequest budgets](../operations/limits.md#subrequest-budgets)) |
| Requests a day, for the whole account | 100,000, reset at 00:00 UTC; past it, Cloudflare answers with error 1027 | Platform limit ([Daily requests](https://developers.cloudflare.com/workers/platform/limits/#daily-requests)) |
| Daily storage operations | D1 and SQLite Durable Objects: 5 million rows read and 100,000 written; KV: 100,000 reads and 1,000 writes; Queues: 10,000 operations. Past one, those operations fail until 00:00 UTC | Platform limits ([D1](https://developers.cloudflare.com/d1/platform/pricing/), [Durable Objects](https://developers.cloudflare.com/durable-objects/platform/pricing/), [KV](https://developers.cloudflare.com/kv/platform/pricing/), [Queues](https://developers.cloudflare.com/queues/platform/pricing/)) |
| Anonymous requests | 60 a minute per client address, REST, MCP, Markdown twins and git together, counted per Cloudflare location; past it, `429` with `Retry-After: 60` | Proposed ([Anonymous reads](../operations/limits.md#anonymous-reads)) |

Every page a visitor opens is a request to fyrden-web, and each of its calls to fyrden-api goes over the service binding. Cloudflare's Workers pricing bills a service-binding call as part of the calling request on Standard pricing ([Service bindings](https://developers.cloudflare.com/workers/platform/pricing/#service-bindings)). Whether those calls count separately against Free's daily limit is not stated there (unverified). The cron triggers and queue consumers run on the same account whether or not anyone visits.

The anonymous limit bounds one client's rate, not the deployment's spend. A crawler that spreads its requests over many addresses can still use up the day's requests. When that happens, everything on the account stops until 00:00 UTC, the administrator's pages included.

## The bindings on Workers Free

`fyrden deploy --plan free` drops fyrden-api's `tail_consumers`, because Tail Workers are for Workers Paid (`packages/cli/src/commands/deploy.ts`). Everything else is deployed as configured:

| Binding or setting | Worker | On Workers Free | Source |
|---|---|---|---|
| Durable Objects (eight SQLite-backed classes) | fyrden-api | Yes, SQLite-backed only | [Durable Objects pricing](https://developers.cloudflare.com/durable-objects/platform/pricing/) |
| D1 (`DIRECTORY`, `ORG_READ`) | fyrden-api | Yes, 10 databases | [D1 pricing](https://developers.cloudflare.com/d1/platform/pricing/) |
| R2 (`GIT`, `CI`, `SEARCH`, `ASSETS`) | fyrden-api | Free usage included; needs an R2 subscription added through the dashboard's checkout | [R2 pricing](https://developers.cloudflare.com/r2/pricing/), [R2 get started](https://developers.cloudflare.com/r2/get-started/) |
| Queues (8 producers, 8 consumers) | fyrden-api | Yes, 10,000 operations a day | [Queues pricing](https://developers.cloudflare.com/queues/platform/pricing/) |
| KV (`CACHE`) | fyrden-api | Yes | [KV pricing](https://developers.cloudflare.com/kv/platform/pricing/) |
| Rate Limiting (13 bindings) | fyrden-api | No plan restriction stated | [Rate Limiting](https://developers.cloudflare.com/workers/runtime-apis/bindings/rate-limit/) |
| Workers Analytics Engine (`METRICS`) | both | Yes: 100,000 data points written and 10,000 read queries a day | [Analytics Engine pricing](https://developers.cloudflare.com/analytics/analytics-engine/pricing/) |
| Analytics SQL (`ANALYTICS_SQL`) | fyrden-api | No plan restriction stated; its queries depend on the account's Analytics Engine | [Workers binding](https://developers.cloudflare.com/analytics/sql-api/workers-binding/) |
| Version metadata (`CF_VERSION_METADATA`) | fyrden-api | No plan restriction stated | [Version metadata](https://developers.cloudflare.com/workers/runtime-apis/bindings/version-metadata/) |
| Service binding (`API`) | fyrden-web | Yes | [Service bindings](https://developers.cloudflare.com/workers/runtime-apis/bindings/service-bindings/) |
| Cron triggers (4) | fyrden-api | Yes, 5 per account | [Workers limits](https://developers.cloudflare.com/workers/platform/limits/#account-plan-limits) |
| Tail consumer (`fyrden-web`) | fyrden-api | No: Workers Paid only. Dropped on Free | [Tail Workers](https://developers.cloudflare.com/workers/observability/logs/tail-workers/) |
| Workers Logs and traces (`observability`) | both | Yes, 0.5 GB ingested a day, kept seven days | [Observability pricing](https://developers.cloudflare.com/observability/pricing/) |
| Secrets (5 required) | fyrden-api | Yes, 64 variables and secrets per Worker | [Workers limits](https://developers.cloudflare.com/workers/platform/limits/#environment-variables) |

The Cloudflare pages above were read on 2026-12-26.
