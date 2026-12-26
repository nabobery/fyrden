# Self-hosting and upgrades

Self-hosting Fyrden means deploying both Workers (`fyrden-api` and `fyrden-web`), D1 databases, R2 buckets, queues, and KV into your own Cloudflare account, and managing upgrades, monitoring, backups, and removal with the `fyrden` CLI.

Fyrden runs only in the account you deploy it to. [ADR-0002](decisions/0002-self-hosting-and-portability.md) explains what self-hostable means for Fyrden, and [ADR-0003](decisions/0003-cloudflare-plan-and-cost-efficiency.md) covers Cloudflare plans and cost.

## Requirements

- A Cloudflare account on Workers Free or Workers Paid, with R2 and Workers Analytics Engine switched on (each is enabled once in the Cloudflare dashboard).
- `wrangler login` on the machine you deploy from.
- Node 24 or later and pnpm, with a checkout of the Fyrden repository.

## Deploying

```sh
pnpm install
node packages/cli/src/index.ts doctor
node packages/cli/src/index.ts deploy --plan free   # or --plan paid [--internal-calls N]
```

`deploy`:

1. creates the D1 databases, R2 buckets, queues, and KV namespace if they are missing;
2. applies migrations and checks each D1 database against its expected schema ([D1 schema drift](../operations/d1-schema.md));
3. deploys `fyrden-api` while pausing delivery on the `fyrden-events` queue, so no Worker from the previous release reads an event produced by the new release (a manual `wrangler deploy` should do the same with `wrangler queues pause-delivery` and `wrangler queues resume-delivery`), then deploys `fyrden-web`;
4. prints a one-time bootstrap secret for creating the first administrator.

After `deploy` finishes, follow the [Quickstart](quickstart.md) from step 2 to bootstrap the administrator, create users and tokens, and sign in to the web UI (sign in the first time with a full-rights personal access token, then register a passkey for later sign-ins). The OpenAPI schema is served at `$API/api/openapi.json` and the MCP server at `$API/mcp`.

`node packages/cli/src/index.ts --help` lists every `deploy` flag: email delivery, CI runners and their daily allowances, live hints, cost budgets, and more. Pass the same flags on every deploy and upgrade, because they are not persisted between runs. To enable anonymous reads or anonymous git clones for public repositories, see [Public repositories](public-repositories.md#opt-in-anonymous-access-flags). To run a deployment that visitors can look at without an account, under a custom domain, see [Run a public demo instance](public-demo.md).

### Unattended setup

For unattended or CI setup, set `FYRDEN_BOOTSTRAP_SECRET` to a randomly generated value of at least 32 UTF-8 bytes, such as output from `openssl rand -hex 32`, and store it as a secret. The CLI checks length only; it cannot tell whether a value is random. Without a preset, local deploys generate a secret from 32 random bytes by default. Both `deploy` and `upgrade` reject a preset shorter than 32 bytes even when the Worker already has a bootstrap secret. Updating the preset in CI leaves the already-stored secret unchanged.

## Upgrading

Each release has a number, `FYRDEN_RELEASE`, which `fyrden-api` reports on `GET /healthz` as `release`. Releases will be tagged `release-N` in the repository. No release is tagged yet, so for now run upgrades from an up-to-date `main` checkout:

```sh
git checkout main
git pull --ff-only origin main
pnpm install --frozen-lockfile
API_URL='https://fyrden-api.example.workers.dev'   # your fyrden-api origin
node packages/cli/src/index.ts upgrade --url "$API_URL" --check --plan free
node packages/cli/src/index.ts upgrade --url "$API_URL" --plan free
```

- `upgrade` refuses to skip a release or roll back to an older one. It deploys only when the checkout's release matches the one the API serves or is the next release after it.
- `--check` reports status without changing anything.
- `--url` is the `fyrden-api` origin, not the `fyrden-web` URL.
- Install dependencies after every checkout, because the CLI wraps the pinned wrangler from that checkout.
- Wait at least 5 minutes between two upgrades. Durable Objects can run the previous release's code for up to that long.

Once release tags exist, you will install release N from `refs/tags/release-N`, one release at a time. [Upgrading a deployment](../operations/upgrades.md) has the full procedure, including retries, traffic splits, and deployments made before release tags.

## Operating a deployment

| Topic | Page |
|---|---|
| Health checks (`GET /healthz`), polling cost, alerting per plan, cost reports, budgets, and logs | [Monitoring](../operations/monitoring.md) |
| What Fyrden writes to Workers Analytics Engine, with example queries for push and clone dashboards | [Metrics](../operations/metrics.md) |
| Push and clone limits, Free vs Paid differences, `fyrden push --chunked`, retention, and Worker variables | [Limits](../operations/limits.md) |
| Backing up the read model | [Backup](../operations/backup.md) |
| Restoring repositories and other objects | [Restore](../operations/restore.md) |
| Detecting and repairing D1 schema drift | [D1 schema drift](../operations/d1-schema.md) |
| Webhook delivery and redelivery | [Webhooks](../operations/webhooks.md) |
| CI secrets and their keys | [CI secrets](../operations/ci-secrets.md) |
| A fork detach that stopped | [A blocked detach](../operations/detach.md) |
| Registering CI runners | [Self-hosted runners](../ci/runners.md) |

`GET /healthz` on `fyrden-api` reports its checks with the release and Worker version. It answers `200` when the D1, Durable Object, and R2 checks pass and `503` when one fails. The effects and deletions checks are reported without changing the HTTP status, so monitor them as well. A probe past its rate limit receives `429`. See [Monitoring](../operations/monitoring.md#get-healthz).

## Removing a deployment

```sh
node packages/cli/src/index.ts destroy         # lists what it would delete
node packages/cli/src/index.ts destroy --yes   # deletes it, with all data
```

`destroy` deletes what `deploy` created: both Workers, the queues, R2 buckets, D1 databases, and KV namespace. It cannot be undone.

R2 deletes only empty buckets, and a bucket also counts as not empty while it has incomplete multipart uploads (left by interrupted pushes and imports), which no object listing shows and wrangler cannot abort. When that happens, `destroy` leaves the bucket in place, adds a lifecycle rule (`fyrden-destroy-abort`) so R2 aborts the incomplete uploads (typically within a day, per [R2 object lifecycles](https://developers.cloudflare.com/r2/buckets/object-lifecycles/)), and prints how to delete the remaining objects. Rerun `destroy --yes` once both are gone. Wrangler cannot delete the Workers Analytics Engine dataset, so it stays.
