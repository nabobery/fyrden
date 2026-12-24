# Self-hosting and upgrades

Deploy Fyrden into your own Cloudflare account, keep it up to date, monitor it, back it up and remove it.

Fyrden runs only in the account you deploy it to. [ADR-0002](decisions/0002-self-hosting-and-portability.md) says what "self-hostable" means for Fyrden, and [ADR-0003](decisions/0003-cloudflare-plan-and-cost-efficiency.md) covers plans and cost.

## Requirements

- A Cloudflare account on Workers Free or Workers Paid, with R2 and Workers Analytics Engine switched on. Each is enabled once in the dashboard.
- `wrangler login` on the machine you deploy from.
- Node 24 or later and pnpm, with a checkout of the Fyrden repository.

## Deploying

```sh
pnpm install
node packages/cli/src/index.ts doctor
node packages/cli/src/index.ts deploy --plan free   # or --plan paid [--internal-calls N]
```

`deploy`:

1. creates the D1 databases, R2 buckets, queues and KV namespace if they are missing;
2. applies migrations and checks each D1 database against its expected schema ([D1 schema drift](../operations/d1-schema.md));
3. deploys `fyrden-api`, pausing delivery on the `fyrden-events` queue meanwhile, then deploys `fyrden-web`;
4. prints a one-time bootstrap secret for creating the first admin.

Then follow the [Quickstart](quickstart.md) from step 2.

`node packages/cli/src/index.ts --help` lists every `deploy` flag: email delivery, CI runners and their daily allowances, live hints, cost budgets and more. Give the same flags on every deploy and upgrade; they are not remembered.

### Unattended setup

Set `FYRDEN_BOOTSTRAP_SECRET` to a random value of at least 32 UTF-8 bytes, for example from `openssl rand -hex 32`, and keep it as a secret. The CLI checks only the length. `deploy` and `upgrade` both refuse a shorter preset. Without a preset, a local deploy generates one from 32 random bytes.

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

- `upgrade` refuses to skip a release or go back to an older one. It deploys only when this checkout's release is the one the API serves, or the one after it.
- `--check` reports without changing anything.
- `--url` is the `fyrden-api` origin, not the `fyrden-web` URL.
- Install dependencies after every checkout: the CLI uses the wrangler pinned in that checkout.
- Wait at least 5 minutes between two upgrades. Durable Objects can run the previous release's code for up to that long.

Once release tags exist, you will install release N from `refs/tags/release-N`, one release at a time. [Upgrading a deployment](../operations/upgrades.md) has the full procedure, including retries, traffic splits and deployments made before release tags.

## Operating a deployment

| Topic | Page |
|---|---|
| Health checks, alerts, cost reports, budgets and logs | [Monitoring](../operations/monitoring.md) |
| What Fyrden writes to Workers Analytics Engine, with example queries | [Metrics](../operations/metrics.md) |
| Push, clone and API limits, and the variables that tune them | [Limits](../operations/limits.md) |
| Backing up the read model | [Backup](../operations/backup.md) |
| Restoring repositories and other objects | [Restore](../operations/restore.md) |
| Detecting and repairing D1 schema drift | [D1 schema drift](../operations/d1-schema.md) |
| Webhook delivery and redelivery | [Webhooks](../operations/webhooks.md) |
| CI secrets and their keys | [CI secrets](../operations/ci-secrets.md) |
| A fork detach that stopped | [A blocked detach](../operations/detach.md) |
| Registering CI runners | [Self-hosted runners](../ci/runners.md) |

`GET /healthz` on `fyrden-api` reports its checks with the release and Worker version. It answers `200` when the D1, Durable Object and R2 checks pass and `503` when one fails. The effects and deletions checks are reported but do not change the status, so read them too. A probe past its rate limit gets `429`. See [Monitoring](../operations/monitoring.md#get-healthz).

## Removing a deployment

```sh
node packages/cli/src/index.ts destroy         # lists what it would delete
node packages/cli/src/index.ts destroy --yes   # deletes it, with all data
```

`destroy` deletes what `deploy` created: both Workers, the queues, R2 buckets, D1 databases and KV namespace. It cannot be undone.

R2 deletes only empty buckets, and a bucket with incomplete multipart uploads (left by interrupted pushes and imports) counts as not empty. `destroy` then leaves the bucket, adds a lifecycle rule (`fyrden-destroy-abort`) so R2 aborts those uploads, and prints how to delete the objects. Run `destroy --yes` again once both are gone. Wrangler cannot delete the Workers Analytics Engine dataset, so it stays.
