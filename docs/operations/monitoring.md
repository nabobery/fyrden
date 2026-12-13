# Monitoring a deployment

Fyrden itself sends no notifications on either plan. On Workers Free its
only alert lines are cost budget alerts. What an operator can watch:

- **`GET /healthz` on `fyrden-api`**, polled by an external monitor. A
  deployment whose effects or deletions are late still answers 200, so only
  a monitor that reads the body catches it.
- **Alert log lines**, on Workers Paid only. Each one marks a `fyrden-api`
  invocation that ended as `exception`, `exceededCpu`, `exceededMemory` or
  `canceled`, or that recorded an exception. An HTTP 5xx answer alone, such
  as a `/healthz` 503, writes none.
- **Workers Issues**, an optional Cloudflare feature for the whole account:
  it records uncaught exceptions and 5xx answers, and can notify you.
- **Workers Logs and traces** of both Workers.
- **Workers Analytics Engine metrics** ([Metrics](metrics.md)), and the
  cost reports built from them.
- **Cost budget alerts**, on either plan once a budget is set: a `warn`
  line in `fyrden-api`'s logs when the month's estimated cost reaches 50, 80
  or 100% of a budget.

## `GET /healthz`

The route is unauthenticated and answers with `Cache-Control: no-store`
(`apps/api/src/app.ts`). Each call that the rate limit admits runs five
checks (`checkHealth` in `apps/api/src/health.ts`):

| Check | What it does | Counts toward `ok` and the status code |
|---|---|---|
| `checks.d1` | Reads `SELECT 1` from the directory database | Yes |
| `checks.durableObject` | Writes a value to a Durable Object's storage and reads it back | Yes |
| `checks.r2` | Puts, gets and deletes one object in `fyrden-assets` | Yes |
| `checks.effects` | Effects of every sink together: webhook deliveries, activity feed entries and references between repositories (`apps/api/src/effects/sinks.ts`). How long the oldest pending one has been due (`overdueS`, in seconds), and whether one failed for good in the last hour (`failed`) | No |
| `checks.deletions` | User deletions: whether one is `blocked` on an organization it solely owns, whether one's last run is `failing`, and how long the longest due one has waited (`overdueS`) | No |

Each check also reports `ms`, its duration. A check that threw reports
`ok: false`, `ms` and `error`, the error's name, and leaves out `overdueS`,
`failed`, `blocked` and `failing`. The answer also carries `release` (see
[Upgrading a deployment](upgrades.md)), `readModel` and `requestId`.

| Status | Meaning |
|---|---|
| 200 | D1, the Durable Object and R2 work. Effects and deletions may still be late: read their checks |
| 503 | At least one of D1, the Durable Object or R2 failed |
| 429 | The health check's rate limit refused the call. It ran no checks, so the answer says nothing about health. The body has `ok: false`, `error: "rate_limited"`, `release` and `readModel` |
| 500 | The health check itself failed before it could report (the app's error handler in `apps/api/src/app.ts`). The body is a problem document (`application/problem+json`, `code: "internal_error"`) with no `checks` |

Treat a 500, and any answer without `checks` other than a 429, as a failed
probe.

### Effects and deletions

The top-level `ok` and the status code leave effects and deletions out: the
API serves without them, so their failures make the deployment degraded,
not down (`HealthReport` in `packages/api-contract/src/rpc.ts`). A monitor
must read `checks.effects.ok` and `checks.deletions.ok` itself. Use the
`ok` flags as the alert condition, and the other fields as the reason: the
fields are absent when the check itself failed.

`checks.effects.ok` is false when any of these holds (`checkEffects`). Its
queries do not filter by sink, so one late or failed effect of any sink
counts:

- the oldest pending effect has been due for more than 15 minutes
  (`EFFECTS_OVERDUE_MS`);
- an effect failed for good in the last hour (`EFFECTS_FAILED_MS`). An
  effect ended because its source repository went does not count;
- the check's query failed.

`checks.deletions.ok` is false when any of these holds (`checkDeletions`):

- a user deletion is blocked on an organization the user solely owns, until
  an administrator gives it another owner ([Limits](limits.md), User
  deletion);
- a deletion's last run failed;
- a due deletion that no run holds has waited for more than an hour
  (`DELETIONS_OVERDUE_MS`);
- the check's query failed.

All three thresholds are marked Proposed in `apps/api/src/health.ts`.

`failed` clears itself an hour after the failure. Poll well inside that
hour, or a failed effect can come and go between two polls.

### The rate limit

Every caller of the health check takes from one rate-limit key, `healthz`,
on the `RATE_LIMIT_HEALTHZ` binding: 10 calls per 60 seconds
(`apps/api/wrangler.jsonc`, `deepHealth` in `apps/api/src/health.ts`). The
callers are your monitor, `fyrden-web`'s `/healthz`, `fyrden upgrade`,
which reads `release` from it, and `fyrden deploy`, which reads `readModel`
(`packages/cli/src/commands/upgrade.ts`, `deploy.ts`).

Cloudflare counts a rate limit separately in each Cloudflare location, and
only approximately: calls can pass the limit before the counts catch up
(verified:
[Rate Limiting](https://developers.cloudflare.com/workers/runtime-apis/bindings/rate-limit/),
read 2026-12-04). So the limit does not cap probes from a monitor that
checks from several regions.

Keep to one monitor that polls once a minute or less often. That leaves the
limit for upgrades and for a person checking by hand. A single 429 means
no answer this time: try again at the next interval. The route is
unauthenticated, so anyone can keep the key spent. Treat 429s that last for
several intervals as unknown health, and alert on them.

### What to poll

Poll `fyrden-api`'s `/healthz`. `fyrden-web` also has a `/healthz`
(`apps/web/app/routes/healthz.ts`). It returns the same checks through the
service binding, plus `binding: "ok"`. When the call to the API fails, it
answers 503 with `ok: false`, `binding: "failed"` and `error`, and no
`checks`: treat that as a failed probe. Its answers carry no `release`, its
429 carries no `readModel`, and it sets no `Cache-Control` header. It takes
from the same rate-limit key as the API's. Poll it instead of the API's
only if you want the binding checked, never both.

A check with `curl` and `jq`, which exits 0 when healthy, 1 when not, and 2
when rate limited. `API` is `fyrden-api`'s origin:

```sh
#!/bin/sh
body=$(mktemp) || exit 1
trap 'rm -f "$body"' EXIT
status=$(curl -sS --max-time 10 -o "$body" -w '%{http_code}' "$API/healthz") || exit 1
case "$status" in
  200)
    jq -es 'length == 1 and (.[0] | .ok == true and .checks.effects.ok == true
      and .checks.deletions.ok == true)' "$body" > /dev/null || exit 1
    ;;
  429) exit 2 ;;
  *) exit 1 ;;
esac
```

A 503 fails whatever its body says. A 200 passes only when its body is a
single JSON document whose three `ok` flags are all `true`. A transport
failure or any other status fails.

A cache rule on a custom domain can still cache `/healthz`: an Edge TTL of
"Ignore cache-control header and use this TTL" caches responses whatever
their `Cache-Control` (verified:
[Cache Rules settings](https://developers.cloudflare.com/cache/how-to/cache-rules/settings/),
read 2026-12-05). Exclude `/healthz` from every cache rule
([Upgrading a deployment](upgrades.md), Caches).

### What polling costs

This section covers the probe's direct operations. A probe that succeeds
makes, in the account's usage (`checkHealth`):

- one Worker request, which the API's request middleware also counts as an
  `http.request` metric (`apps/api/src/middleware/obs.ts`);
- one Durable Object request (`RepoDO.healthProbe`), with one row written
  and one read;
- in R2, a put (Class A), a get (Class B) and a delete (free). When the put
  fails, the get and the delete are skipped;
- four D1 statements: `SELECT 1` on the directory, two on the read model
  for `checks.effects`, and one on the directory for `checks.deletions`;
- cost-counter points in Workers Analytics Engine ([Metrics](metrics.md),
  Cost counters).

D1 bills rows read and written, not statements (verified:
[Workers pricing](https://developers.cloudflare.com/workers/platform/pricing/),
read 2026-12-04). The effects statements each read one row through an
index (`health.ts`). The deletions statement reads the unfinished deletion
jobs, so its rows read grow with the jobs waiting.

A refused call (429) skips every probe operation. Its Worker request still
counts, and the request middleware still records its `http.request` point.

Each call also produces observability data that the table below leaves out:
its log lines and, for about one call in ten, a trace, which count toward
log and trace ingestion and storage ([Logs and traces](#logs-and-traces)).
On Workers Paid, `fyrden-web`'s Tail Worker also runs for each `fyrden-api`
invocation, billed by CPU time (verified:
[Tail Workers](https://developers.cloudflare.com/workers/observability/logs/tail-workers/),
read 2026-12-05).

A month of 30 days has 2,592,000 seconds, so a monitor that polls every
*N* seconds makes 2,592,000 / *N* calls a month. The costs below are
unrounded estimates, proportional to the calls:

| Interval | Calls a month | Share of the Class A free tier | Class A cost once the free tier is spent | Class B cost once the free tier is spent |
|---|---|---|---|---|
| 60 s | 43,200 | 4.3% | $0.19 | $0.016 |
| 300 s | 8,640 | 0.9% | $0.039 | $0.003 |

R2 prices (verified:
[R2 pricing](https://developers.cloudflare.com/r2/pricing/), read
2026-12-04): 1 million Class A and 10 million Class B operations a month
free, then $4.50 per million Class A and $0.36 per million Class B, on
Standard storage. The free tier is the account's, shared with every other
use of R2: pushes, clones, CI logs and the rest.

R2 rounds usage up to the next billing unit: one million and one operations
are billed as two million (verified, same page, read 2026-12-05). So polling
that takes the account past the free million Class A operations in a month
costs a whole unit, about $4.50, however few operations it adds.

On Workers Free, the daily allowances are 100,000 Worker requests,
100,000 Durable Object requests and 100,000 Durable Object rows written
(verified:
[Workers pricing](https://developers.cloudflare.com/workers/platform/pricing/),
read 2026-12-04). Polling once a minute uses 1,440 of each a day, about
1.4%.

## Alert log lines (Workers Paid)

On Workers Paid, `fyrden-web` is `fyrden-api`'s Tail Worker
(`tail_consumers` in `apps/api/wrangler.jsonc`). Its `tail` handler
(`apps/web/workers/tail.ts`) writes a `warn` line with message `alert` to
`fyrden-web`'s logs for each `fyrden-api` invocation whose outcome is
`exception`, `exceededCpu`, `exceededMemory` or `canceled`, or that recorded
an exception (`reportTailAlerts` in
`packages/adapters-cloudflare/src/obs/alerts.ts`). An invocation that
answers with an HTTP 5xx and throws nothing, such as a `/healthz` 503, writes
no alert line.

```json
{"level":"warn","msg":"alert","alert":"worker_error","script":"fyrden-api","outcome":"exception","exceptions":["TypeError"]}
```

`alert` is `cpu_limit` for `exceededCpu` and `worker_error` otherwise.
`exceptions` lists exception names only. To find the lines, query
`fyrden-web`'s Workers Logs for `msg` `alert`. Fyrden writes each line as a
JSON string. Cloudflare's examples show fields extracted from logged
objects, so whether `msg` is a queryable field for these lines is
unverified
([Workers Logs](https://developers.cloudflare.com/workers/observability/logs/workers-logs/#logging-structured-json-objects),
read 2026-12-05). A text search for `"msg":"alert"` does not depend on it.

Fyrden sets no thresholds on these lines and sends no notification
(`alerts.ts`: "Alert metrics and thresholds are not built yet").
Cloudflare documents alerts on Workers Logs queries
([Workers Logs](https://developers.cloudflare.com/workers/observability/logs/workers-logs/#alert-on-application-events),
read 2026-12-04). Whether they are available on each plan, and how they
match these lines, is unverified.

Tail Workers are available on the Workers Paid and Enterprise plans
(verified:
[Tail Workers](https://developers.cloudflare.com/workers/observability/logs/tail-workers/),
read 2026-12-05). On Workers Free, `fyrden deploy` removes `tail_consumers`
before deploying (`PAID_ONLY_KEYS` in `packages/cli/src/commands/deploy.ts`),
so a Free deployment writes none of these alert lines. It still writes
[budget alerts](#budget-alerts).

## Workers Issues (optional)

Cloudflare's Workers Issues records each uncaught exception, failed
invocation, 5xx answer and logged error of a Worker, and groups them into
issues. An automation sends an issue to a webhook, a chat service or an
incident-management tool when its occurrences cross a threshold, or when it
comes back after a quiet period (verified:
[Issues](https://developers.cloudflare.com/workers/observability/issues/)
and
[Set up an automation](https://developers.cloudflare.com/workers/observability/issues/automations/),
read 2026-12-05).

Cloudflare publishes two sets of terms for its cost, both read 2026-12-05.
The Issues page says Issues is in open beta for all Workers accounts and
free during the beta. The
[Observability pricing](https://developers.cloudflare.com/observability/pricing/)
and
[Datasets](https://developers.cloudflare.com/observability/logs/datasets/#pricing)
pages list Issues among the logs and traces that share the account's
ingestion and storage allowances from 2026-12-01. How Issues data is
charged past those allowances is unverified.

Fyrden's `wrangler.jsonc` files do not turn Issues on. Turning it on in the
dashboard does not last: a Wrangler deploy turns Issues off unless the
Worker's configuration sets `observability.issues.enabled` to `true`
(verified: [Enable Issues](https://developers.cloudflare.com/workers/observability/issues/#enable-issues),
read 2026-12-05). `fyrden deploy` deploys with Wrangler, so the next deploy
or upgrade turns off Issues that was enabled in the dashboard. Fyrden's
shipped configuration does not set the key yet. Issues sees a `/healthz` 503, which is a
5xx, but not late effects or deletions, which answer 200. Keep polling
`/healthz` for those.

## Cost reports

`fyrden-api` reads its own metrics back through the Analytics SQL binding
(`ANALYTICS_SQL` in `apps/api/wrangler.jsonc`; no API token, scoped to the
Worker's account; verified:
[Workers binding](https://developers.cloudflare.com/analytics/sql-api/workers-binding/),
read 2026-12-11) and prices a month of them:

- `GET /api/admin/costs?month=YYYY-MM`, for instance administrators: the
  deployment's month split into each account's line (with its agents),
  each fork network's shared line, the deployment's own overhead, and
  usage no payer was recorded for.
- `GET /api/orgs/{org}/costs?month=YYYY-MM`, for an organization's owners:
  its own line. The MCP tool is `get_org_costs`. Its agents breakdown names
  only agents the organization owns; any other agent's cost is in the
  no-agent part.

Who each line is charged for, and why, is in
[Metrics: who pays](metrics.md#who-pays). A resource's monthly included
amount is shared among the lines by their usage of it
(`attributeCost` in `packages/domain/src/cost/attribution.ts`). Amounts are
US dollars as exact decimal strings. On Workers Free, Workers, Durable
Objects, D1 and Queues have daily limits and no price, so they cost `0`;
R2 past its monthly free tier is billed on either plan. The administrator's
report also gives `usage`, the units used across the deployment; an
organization's report gives only its own line.

A report covers what the metrics count: Worker HTTP requests, D1 rows read
and written, Durable Object requests, rows written and duration, R2 Class A
and B operations, and Queues operations (`resources` in the answer). R2
deletes and multipart aborts are free
([R2 pricing](https://developers.cloudflare.com/r2/pricing/#free-operations),
verified, read 2026-12-11), so `r2.class_a` points whose `op` contains
`delete` or starts with `abort` are left out, as is release assets' batch
delete, `purge_retained`. A new free R2 call counted as `r2.class_a` must be
named that way.
CPU time, storage, Durable Object rows read, Workers Logs and Analytics
Engine itself are not in it, so its total is a floor. Durable Object
duration is invocations' wall time and a queue message counts as three
operations, so those lines are `provisional`.

These are estimates: Analytics Engine samples points, and the binding's SQL
API weights each kept point in `SUM` itself (it is the SQL API's dialect, not
the Workers Analytics Engine SQL API's, so it has no `_sample_interval`
column; verified:
[Datasets](https://developers.cloudflare.com/analytics/sql-api/datasets/#workers-analytics-engine-datasets),
read 2026-12-13). Quotas and admission use exact counts from their own stores.

The local API runs without a remote Analytics SQL connection. Both cost
routes return 503 `cost_data_unavailable` for authorized requests that need
the dataset. To check the query on a deployment, request `GET /api/admin/costs`
as an instance administrator and compare the report with known activity in
the same UTC month. These details remain unverified on a deployed Worker:

- The dataset's name through the binding (`events.analyticsEngine."fyrden_metrics"`,
  `METRICS_TABLE` in `apps/api/src/costs/usage.ts`).
- How far sampling moves a month's totals.
- Whether a binding query counts toward Analytics Engine's read allowance
  (10,000 a day on Free, 1 million a month on Paid; `ae_reads` in
  `packages/domain/src/cost/prices.ts`).

A report whose usage grouped into more than 10,000 rows (one per metric,
payer and agent) answers `complete: false` and leaves the rest out. Sums are
rounded to whole units. When the metrics cannot be read, a sum is not a
finite, non-negative number, or a resource's units add up past a safe
integer, the operation answers 503
`cost_data_unavailable` and logs `cost_usage_unavailable` with the error's
name. Analytics Engine keeps data
for three months (verified:
[Limits](https://developers.cloudflare.com/analytics/analytics-engine/limits/#data-retention),
read 2026-12-11), so older months come back empty.

## Budget alerts

`fyrden deploy --cost-budget USD` sets a monthly budget for the
deployment's whole estimated cost (`FYRDEN_COST_BUDGET_USD`), and
`--account-cost-budget USD` one that each account's own line is held to
(`FYRDEN_ACCOUNT_COST_BUDGET_USD`). Each is a decimal dollar amount above
zero, written as the API reads it: digits, and at most 12 after a point.
Each deploy sets them from its flags, so a deploy without a flag removes
that budget, unless the configuration sets `keep_vars`.

A cron trigger at minute 1 of every hour (`1 * * * *`) asks the maintenance
object to check them (`checkBudgets` in `apps/api/src/costs/budgets.ts`).
With no budget set, the trigger returns without calling the object. The
object prices the month so far the way `GET /api/admin/costs` does, and for
each budget logs the highest threshold (50, 80 or 100%) the current charges
reached, once a month:

```json
{"level":"warn","msg":"alert","do":"MaintenanceDO","alert":"cost_budget","scope":"account","account":"org_…","month":"2026-12","threshold":80,"spent_usd":"8.5","budget_usd":"10","complete":true}
```

`scope` is `deployment` or `account`. The line has the same `msg` as the
Tail Worker's [alert lines](#alert-log-lines-workers-paid), but it is
written to `fyrden-api`'s own logs, on either plan. A text search for
`"alert":"cost_budget"` finds them.

- The check logs an alert first and then records it, so a check that
  stops in between can repeat an alert rather than lose it.
- A threshold alerts again in the same month only at a budget other than
  the one it last alerted at. Each scope is kept on its own, so changing
  the account budget leaves the deployment's alerts as they were.
- A new month starts every threshold afresh. A month's last check is at
  minute 1 of its last hour, so usage after it is never checked against
  that month's budget.
- A check that cannot read the metrics, or reads sums it cannot trust,
  logs `cost_usage_unavailable` and changes nothing. The next hour tries
  again.
- A budget that is not a string holding a decimal amount above zero logs
  `cost_budget_invalid` with the variable's name, and is skipped. Only the
  deploy flags set these variables; a value in `apps/api/wrangler.jsonc` is
  dropped at deploy.
- Alerts carry the report's limits: they are estimates from sampled
  points, covering only what the metrics count, and `complete: false`
  means some usage was left out. Nothing is enforced from them.

The object keeps, in its storage, one key for each scope that has alerted:
the month, the threshold and the budget of its last alert. It reads only the
keys of scopes that reached a threshold, and overwrites a key at its next
alert. Each write counts under `do.rows_written` `op` `checkBudgets`.

## Logs and traces

Both Workers turn on Workers observability in their `wrangler.jsonc`
(`apps/api/wrangler.jsonc`, `apps/web/wrangler.jsonc`):

- **Logs** of every invocation (`logs.head_sampling_rate: 1`). Fyrden's own
  lines are one redacted JSON object each, written as a string
  (`createLogger` in `packages/adapters-cloudflare/src/obs/logger.ts`).
  Failures are logged at level `error` or `warn`: many caught failures a
  retry or the client recovers from are `warn` (for example a release
  asset part R2 did not store, in `apps/api/src/rest/release-assets.ts`).
  Filter on both levels.
- **Traces** of about one invocation in ten (`traces.head_sampling_rate:
  0.1`). Sampling is decided per request, at its start (verified:
  [Traces](https://developers.cloudflare.com/workers/observability/traces/#sampling)
  and
  [Workers Logs](https://developers.cloudflare.com/workers/observability/logs/workers-logs/#head-based-sampling),
  read 2026-12-05).
- **Query strings removed from request URLs** in logs and traces
  (`redact_query_string`), since they can carry tokens (verified:
  [Worker script settings API](https://developers.cloudflare.com/api/resources/workers/subresources/scripts/subresources/settings/methods/get/),
  read 2026-12-05). It does not change the lines Fyrden writes, which go
  through Fyrden's redacting logger.
