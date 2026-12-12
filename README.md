# Fyrden

Fyrden is an open-source, self-hostable code forge built on Cloudflare Workers, designed for both humans and AI agents.

> **Status:** early development, with no 1.0 release yet. Built: git over
> HTTPS, the REST API, the MCP server, agents with delegated access, pull
> requests with code review, issues, webhooks, releases, issue and
> repository search, CI that runs GitHub Actions workflows on self-hosted
> runners ([what it accepts](docs/ci/compatibility.md)), and a web UI. Not
> built: code search, git over SSH, Git LFS and hosted CI runners. Expect
> breaking changes.

## Goals

- **Cheap to run:** serverless on Cloudflare, so you pay for usage rather than idle servers.
- **Fast and scalable:** each repository is served by its own Durable Object, with git packs stored in R2.
- **Agents first:** agents are first-class principals with scoped tokens, an MCP server and an activity feed.
- **Familiar:** git over HTTPS, pull requests, code review, issues, and GitHub Actions-compatible CI.

## Deploying

Deploying needs a Cloudflare account with R2 and Workers Analytics Engine
enabled (each is switched on once in the dashboard) and `wrangler login`.

```sh
pnpm install
node packages/cli/src/index.ts doctor
node packages/cli/src/index.ts deploy --plan free   # or --plan paid [--internal-calls N]
```

`deploy` creates the D1 databases, R2 buckets, queues and KV namespace if they
are missing, applies migrations and checks each D1 database against its
expected schema (see [D1 schema drift](docs/operations/d1-schema.md)),
deploys `fyrden-api` (pausing the `fyrden-events` queue's delivery meanwhile,
so no Worker of the version before reads an event the new one makes; a manual
`wrangler deploy` should do the same with `wrangler queues pause-delivery` and
`resume-delivery`) and then `fyrden-web`,
and prints a one-time bootstrap secret for creating the first admin. A
Deploy to Cloudflare button follows once a deployment is usable end to end.

For unattended setup, set `FYRDEN_BOOTSTRAP_SECRET` to a randomly generated
value of at least 32 UTF-8 bytes. Use a generator such as `openssl rand -hex 32`
and store the result as a secret. The CLI checks length only. It cannot tell
whether a value is random. Local deploys generate a secret from 32 random
bytes by default. Both `deploy` and `upgrade` reject a short preset even when
the Worker already has a bootstrap secret. Updating the preset in CI leaves
the stored secret unchanged.

To move an existing deployment to a newer release, use `upgrade` instead: it
refuses to skip a release or go back to an older one
([Upgrading a deployment](docs/operations/upgrades.md)).

### First run

```sh
# Create the instance admin; the response holds its token (shown once).
curl -X POST "$API/v0/admin/bootstrap" \
  -H "X-Fyrden-Bootstrap-Secret: $BOOTSTRAP_SECRET" \
  -H "Content-Type: application/json" -d '{"handle": "admin"}'

# As the admin, create a user, then a token for it.
curl -X POST "$API/api/admin/users" -H "Authorization: Bearer $ADMIN_TOKEN" \
  -H "Content-Type: application/json" -d '{"handle": "alice"}'
curl -X POST "$API/api/admin/users/$USER_ID/tokens" -H "Authorization: Bearer $ADMIN_TOKEN" \
  -H "Content-Type: application/json" -d '{"expires_in_days": 30}'
```

The API is described at `$API/api/openapi.json`; MCP clients connect to `$API/mcp`.

To use the web UI, open the `fyrden-web` Worker's URL and sign in with a
personal access token (from the commands above); it then offers to add a
passkey for later sign-ins.

### Uninstalling

```sh
node packages/cli/src/index.ts destroy         # lists what it would delete
node packages/cli/src/index.ts destroy --yes   # deletes it, with all data
```

`destroy` deletes what `deploy` created: both Workers, the queues, R2
buckets, D1 databases and KV namespace. It cannot be undone. R2 deletes only
empty buckets, and a bucket also counts as not empty while it has incomplete
multipart uploads (left by interrupted pushes and imports), which no listing
shows and wrangler cannot abort. Such a bucket is left in place: `destroy`
adds a lifecycle rule (`fyrden-destroy-abort`) that has R2 abort the
incomplete uploads, typically within a day, and prints how to delete the
objects. Rerun `destroy --yes` once both are gone. Wrangler cannot delete the
Workers Analytics Engine dataset, so it stays.

### Limits and metrics

- [Limits](docs/operations/limits.md): push and clone limits, what differs
  between the Free and Paid plans, `fyrden push --chunked` for large pushes,
  retention, and the Worker variables that tune them.
- [Metrics](docs/operations/metrics.md): what Fyrden writes to Workers
  Analytics Engine, with example queries for push and clone dashboards.
- [Monitoring](docs/operations/monitoring.md): polling `GET /healthz`, what
  it costs, and the alerting each plan has.

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md). Contributions are accepted under the [Developer Certificate of Origin](https://developercertificate.org/); sign off each commit with `git commit -s`.

## Licence

[Apache License 2.0](LICENSE)
