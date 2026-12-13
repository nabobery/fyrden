# Load harness

Load scenarios for a Fyrden deployment: k6 scripts for hot REST paths
(`api/`) and Node scripts that drive stock git (`git/`). They are written
to run against a deployed staging Worker later. For now they run only
against a local `wrangler dev`, which proves the scripts work and measures
nothing about production.

The thresholds below were set before any run. Each one either has a source
or is marked as a **starting value to tune**. Tune a starting value from
staging runs, not from local runs.

## Requirements

- k6 (written against v2.1.0) for `api/`.
- Node 24 or later and git 2.32 or later for `git/`. git 2.31 added
  `GIT_CONFIG_COUNT` and 2.32 added `GIT_CONFIG_GLOBAL`
  ([git 2.31.0](https://github.com/git/git/blob/master/Documentation/RelNotes/2.31.0.adoc),
  [git 2.32.0](https://github.com/git/git/blob/master/Documentation/RelNotes/2.32.0.adoc)
  release notes); the scripts and push-load refuse to start with an older
  git. The scripts are TypeScript that Node runs directly. They add no
  dependencies, and use `tools/ci/src/push-load.ts` for the pushes.
- `pnpm install` at the repository root, for the local launcher's
  `wrangler`.

## Configuration

Every scenario reads its target from the environment:

| Variable | Used by | Meaning |
|---|---|---|
| `FYRDEN_LOADTEST_ORIGIN` | all | The API Worker's origin, such as `http://127.0.0.1:8787`. Only a loopback origin (`localhost`, `127.0.0.0/8` or `[::1]`) is accepted unless `FYRDEN_LOADTEST_ALLOW_REMOTE` is `1` |
| `FYRDEN_LOADTEST_ALLOW_REMOTE` | all | `1` allows a remote origin, for a staging run. Set it only on purpose: these scenarios open issues, create repositories and push. The local launcher never sets it |
| `FYRDEN_LOADTEST_TOKEN` | all but `api/healthz.js` | A personal access token that may create repositories and push |
| `FYRDEN_LOADTEST_TOKENS` | all but `api/healthz.js` | Several such tokens, separated by commas or whitespace, in place of `FYRDEN_LOADTEST_TOKEN` (see [Several tokens](#several-tokens)). Set one of the two, not both |
| `FYRDEN_LOADTEST_ADMIN_TOKEN` | `git/notify-fanout.ts`, `git/busy-feed.ts` | Optional instance administrator token for creating users, issuing their tokens and deleting them. Without it, each load token must have administrator rights for these two scenarios |
| `FYRDEN_LOADTEST_REPO` | `api/` reads, `api/issue-create.js` | `owner/name` of a repository with a tag, two branches and an open pull request. `node tools/loadtest/api/seed.ts [name]` makes one with the origin and first token above and prints the line to export |
| `FYRDEN_LOADTEST_KEEP` | `git/` | `1` keeps the repositories and users a run creates; by default each is deleted at the end |

The scripts never print a token. git gets it as an `http.extraHeader`
through `GIT_CONFIG_*` variables (`gitCredentialEnv` in
`tools/ci/src/push-load.ts`, which push-load uses too), so it is in no
process's arguments and no repository's config. Neither git nor k6 follows a
redirect or uses a proxy, so the token goes to no other host.

Some settings would write the token somewhere. The scripts handle them:

- git: `gitCredentialEnv` drops inherited `GIT_TRACE*`, `GIT_CURL_VERBOSE`,
  `GIT_CONFIG_PARAMETERS` and `GIT_CONFIG_COUNT`/`KEY`/`VALUE` variables,
  sets `GIT_TRACE2`, `GIT_TRACE2_EVENT` and `GIT_TRACE2_PERF` to `0`, and
  reads no system or user git configuration. It also drops the proxy
  variables (`HTTP_PROXY`, `HTTPS_PROXY`, `ALL_PROXY`, `NO_PROXY`, either
  case) and sets `http.proxy` to empty, which turns git's proxy off.
- Node: every request that carries the token or the bootstrap secret goes
  through `directRequest` (`git/lib/direct.ts`), which uses `node:http` on
  a connection of its own. It uses no proxy, whatever `NODE_USE_ENV_PROXY`,
  `NODE_OPTIONS` or a preloaded global `fetch` dispatcher says, and follows
  no redirect.
- Node's debug output (`NODE_DEBUG`) can print a credential. Measured on
  Node 26.15.0: `net` printed a request's Authorization header, and
  `child_process` printed a spawned process's environment from the parent,
  which for git holds the token's `http.extraHeader` and for a scenario the
  launcher starts holds `FYRDEN_LOADTEST_TOKENS`. `http`, `https`, `http2`
  and `tls` are refused too, as a precaution (unverified). While any of the
  six is on, as Node reads `NODE_DEBUG` at start (`util.debuglog(...).enabled`,
  so any case and `*` wildcards), `directRequest` refuses a request carrying a
  credential, `runGit` (push-load's and the scenarios' git) refuses to start
  git, and the launcher refuses to start (`credentialDebugOn` in
  `tools/ci/src/push-load.ts`). The launcher also passes scenarios no
  `NODE_DEBUG`.
- k6: every request sets `redirects: 0`, which a `--max-redirects` flag
  does not override. The scripts refuse to start with `K6_HTTP_DEBUG` set.
  The launcher is the supported way to run them: it passes k6 no inherited
  `K6_*` variable and no proxy variable, an empty `--config` file, and
  `K6_NO_USAGE_REPORT=true`.

k6 sends requests through the proxy that `HTTP_PROXY` or `HTTPS_PROXY`
names (measured on k6 v2.1.0: a request went to the proxy `HTTP_PROXY`
named, with `--include-system-env-vars=false`). The scripts also refuse to
start when they see a proxy variable, but with
`--include-system-env-vars=false` they cannot see one that k6 still uses
(measured on k6 v2.1.0: the script read `__ENV.HTTP_PROXY` as undefined; the
option passes the system's variables to the script,
[options](https://grafana.com/docs/k6/latest/using-k6/k6-options/reference/#include-system-env-vars),
verified). For a manual k6 run, unset every proxy variable (`HTTP_PROXY`,
`HTTPS_PROXY`, `ALL_PROXY`, `NO_PROXY`, either case) and every `K6_*`
variable, pass an empty config file, and never pass `--http-debug`, which
the scripts cannot see. By default it prints credential headers such as
Authorization in plain text, and `--http-debug=full` prints bodies too
([HTTP debugging](https://grafana.com/docs/k6/latest/using-k6/http-debugging/),
verified):

```sh
printf '{}\n' > /tmp/k6-empty.json
env -u HTTP_PROXY -u http_proxy -u HTTPS_PROXY -u https_proxy -u ALL_PROXY -u all_proxy \
  K6_NO_USAGE_REPORT=true k6 run --config /tmp/k6-empty.json tools/loadtest/api/repo-read.js
```

push-load also runs on its own:
`node tools/ci/src/push-load.ts <origin> - <owner>/<repo> [agents] [pushes]`.
The `-` keeps credentials out of the process's arguments. Set either
`FYRDEN_LOADTEST_TOKEN` or `FYRDEN_LOADTEST_TOKENS`. The CLI uses only the
first token in a list and refuses to run when both variables are set. If
you pass anything in place of `-`, the CLI prints usage without repeating
the argument.

Load settings are also variables, listed with each scenario below.

### Several tokens

To spread traffic across several budgets, supply independently issued
tokens in `FYRDEN_LOADTEST_TOKENS`. The scripts take them in turn:

- k6: by iteration (`scenario.iterationInTest` of `k6/execution`, unique
  per scenario, [data parameterization](https://grafana.com/docs/k6/latest/examples/data-parameterization/),
  verified), so each token gets an even share of the arrival rate whichever
  VU runs it.
- git: by client and by agent. Client or agent `n` uses token `n` modulo the
  number of tokens, for clones, fetches and push-load's pushes.
- user setup and cleanup in the fan-out and feed scenarios use
  `FYRDEN_LOADTEST_ADMIN_TOKEN` when supplied. Otherwise they take the run's
  tokens in turn.

Every load token must be able to push to repositories the first token
creates. The local launcher uses one repository owner and asks a separate
administrator to provision each of that owner's personal access tokens
through `POST /api/admin/users/{user_id}/tokens`. Each gets its own budget.

Tokens derived from a personal access token, including those created with
`POST /api/user/tokens`, share the root token's budget. See `mintAs` in
`apps/api/src/accounts/tokens.ts` and `rateLimitKey` in
`apps/api/src/ops/execute.ts`. Git requests use the same budgets
(`apps/api/src/git/auth.ts`). The harness rejects a repeated token. It
cannot tell whether distinct tokens share a root.

Measured locally with `local/run.ts api/issue-create.js` at 400 requests a
minute for one minute, four independently provisioned tokens saw no 429s
in 401 requests. Four tokens sharing a root saw 210 in 401 requests.
These counts describe the local runs only.

Several tokens don't raise `RATE_LIMIT_AUTH`. It allows 1,200
authenticated requests a minute from one client address, whatever the
token. A run from one machine stays under that however many tokens it has;
past it needs several client addresses, or the limit raised on staging.

Tokens stay secret as one token does. The variable is read from the
environment and never printed. Errors name the variable, not a value. git
gets each token through `gitCredentialEnv`, Node through `directRequest`.
Reports and error messages are redacted for every token of the run and every
token a scenario mints, in plain and in Basic form. A refused request's error
gives the status and, from a problem-details answer, its `code` whole, never
the rest of the body: a cut-short body could cut a token short, past what
redaction finds. A scenario, the launcher and `api/seed.ts` run on its own
each print errors redacted for every token they know.

## Scenarios

### API (k6)

Each script runs one `constant-arrival-rate` scenario. The arrival rate is
fixed, so a slow server can't lower the request rate the way a fixed number
of looping VUs would. Shared settings:

- `FYRDEN_LOADTEST_RATE`: iterations a minute (the default is per script).
- `FYRDEN_LOADTEST_DURATION`: how long to run (`1m`).
- `FYRDEN_LOADTEST_VUS`: VUs allocated up front (`2`).
- `FYRDEN_LOADTEST_MAX_VUS`: the most VUs k6 may add (`5 × VUS`).

Each request times out after 60 s, k6's default
([params](https://grafana.com/docs/k6/latest/javascript-api/k6-http/params/),
verified). A scenario's
[graceful stop](https://grafana.com/docs/k6/latest/using-k6/scenarios/concepts/graceful-stop/)
is its iteration's request timeouts plus 10 s, so an iteration still running
at the end records its answers instead of being cut off.

| Script | Measures | Default rate a minute |
|---|---|---|
| `api/healthz.js` | `GET /healthz`, the deep health check: one D1, Durable Object and R2 round trip each | 6 |
| `api/repo-read.js` | `GET /api/repos/{owner}/{repo}` | 300 |
| `api/refs-list.js` | `GET …/branches` then `GET …/tags`, one page each | 150 (300 requests) |
| `api/pulls.js` | `GET …/pulls`, then `GET …/pulls/{number}` of the first one listed | 150 (300 requests) |
| `api/issue-create.js` | `POST …/issues` with a fresh `Idempotency-Key` each time, so every request opens an issue | 60 |

The default rates stay below the limits of a single token, from
`apps/api/wrangler.jsonc`:

- `RATE_LIMIT_READ` allows 600 reads a minute and `RATE_LIMIT_WRITE` 120
  writes a minute. Both use the root token when a credential has one
  (`rateLimitKey` in `apps/api/src/ops/execute.ts`).
- `RATE_LIMIT_HEALTHZ` allows 10 checks a minute, shared by every caller.
- `RATE_LIMIT_AUTH` allows 1,200 authenticated requests a minute from one
  client address, before any token is looked up
  (`apps/api/src/middleware/auth.ts`).

One token caps a read scenario at about 10 requests a second. A heavier run
needs several tokens ([Several tokens](#several-tokens)) and a higher
`FYRDEN_LOADTEST_RATE`, and more than 1,200 requests a minute needs several
client addresses.

Git requests spend the same budgets (`apps/api/src/git/auth.ts`). A push
makes two requests that each spend a write: the receive-pack advertisement
(`apps/api/src/git/info-refs.ts`) and the push itself
(`apps/api/src/git/receive-pack.ts`). A clone or fetch spends reads. So one
token allows about 60 pushes a minute.

Every script declares four metrics and their thresholds in
`options.thresholds`:

- `fyrden_errors`: the share of answers that are neither the expected
  status nor a 429.
- `fyrden_cpu_limit_errors`: the share of answers that are Cloudflare error
  1102 (`api/classify.js`). In order, it checks for the `cf-error-type: 1102`
  header Cloudflare sets on its own error pages
  ([error headers](https://developers.cloudflare.com/support/troubleshooting/http-status-codes/cloudflare-error-headers/),
  verified), then Cloudflare's structured JSON error with
  `"cloudflare_error": true` and `"error_code": 1102`
  ([error responses](https://developers.cloudflare.com/fundamentals/reference/error-responses/),
  verified), then a 5xx page that reads `error code: 1102` or `Error 1102`,
  or marks 1102 as its `cf-error-code` element. That the page reads so is
  unverified.
- `fyrden_rate_limited`: the share of 429 answers.
- `http_req_duration{expected_response:true}`: latency of the expected
  answers only, so fast 429s can't pull the percentile down.

They also declare two of k6's own metrics, so that a run can't pass on a
partial sample: `dropped_iterations` must stay at 0, since k6 counts an
iteration it couldn't start for want of a free VU
([dropped iterations](https://grafana.com/docs/k6/latest/using-k6/scenarios/concepts/dropped-iterations/)),
and `http_reqs` must be above 0.

### Git (Node)

Each script creates its own repository, named
`loadtest-<scenario>-<run id>`, and prints a JSON report: its settings, the
values it measured, and a verdict for each threshold. It exits with 1 when a
threshold fails and 2 when the run couldn't finish, or when every threshold
passed but a repository or user it made could not be deleted. Run one with
`node tools/loadtest/git/<script>`.

| Script | Measures | Settings (default) |
|---|---|---|
| `git/clone-fetch-push.ts` | Concurrent clone, fetch and push. `CLIENTS` clients clone at once. Then push-load's `AGENTS` agents each push `PUSHES` commits to their own branch, and the clients start fetching, `FETCHES` times each, when the pushes start. Reports p50, p95 and max latency, and failures, for each operation | `CLIENTS` 2, `FETCHES` 2, `AGENTS` 2, `PUSHES` 2 |
| `git/many-refs.ts` | A repository with `REFS` branches, pushed atomically in batches of at most `REF_BATCH` (one push takes at most 10,000 ref updates, from [limits](../../docs/operations/limits.md#objects-and-packs)). Then `SAMPLES` of each advertisement: a protocol v2 `ls-refs` (what clone and fetch ask for first), and receive-pack's `info/refs` (what push reads first). Reports time to the whole answer, its size, and how many refs are missing from it. An answer that doesn't end with a flush packet was cut off, and fails the run. Bytes per ref counts only the ref lines. The service header, capabilities and flushes are reported apart, as `framing_bytes` | `REFS` 300, `REF_BATCH` 5000, `SAMPLES` 3 |
| `git/large-repo.ts` | `FILES` files of `FILE_KB` KiB of random, incompressible bytes, pushed over `COMMITS` pushes (at most `FILES`), spread evenly, then cloned by `CLIENTS` clients at once. One push per commit keeps each request under the plan's request body limit (100 MB on Free and Pro, [limits](../../docs/operations/limits.md#request-body-limit)). About 1 GB would be `FILES=1024 FILE_KB=1024 COMMITS=16`, not run yet. Its 1 GiB of file content alone fills the default storage quota of 1 GiB an account, so raise the account's quota first ([quotas](../../docs/operations/limits.md#quotas)). Its 16 pushes reach the default pack-count cap of 16 ([pack count](../../docs/operations/limits.md#pack-count)), so later pushes merge packs | `FILES` 200, `FILE_KB` 4, `COMMITS` 2, `CLIENTS` 2 |
| `git/push-burst.ts` | A burst of `AGENTS × PUSHES` pushes, all at once, through push-load. The full burst is 2,000 pushes, for example `AGENTS=100 PUSHES=20`. That is about 4,000 authenticated requests, all spending writes, plus each agent's clone. Within a minute, that needs about 34 tokens' write budgets (120 each) and at least 4 client addresses (1,200 each), or both limits raised on staging. Several tokens are supported ([Several tokens](#several-tokens)); several client addresses are not. With one token, the burst's pushes past about 60 in a minute are refused with 429 | `AGENTS` 4, `PUSHES` 3 |
| `git/pull-files.ts` | A REST traversal of a wide pull request. Pushes `main` with `PR_FILES` files, then a branch changing one line of each, and opens a pull request. Then traverses it `TRAVERSALS` times, one after another, each with the next token: `GET …/pulls/{number}`, `GET …/pulls/{number}/commits`, then every page of `GET …/pulls/{number}/files` at `PR_PAGE_SIZE` a page, following `next_cursor`. A cursor that comes back fails the traversal instead of looping. This is what an API client listing every file does, not what the web does: the web reads one files page and the pull request's review threads. Reports each traversal's total time and pages, the latency of each files page answered with JSON, files missing from the listing, whether the listing was cut off (`truncated`), files listed without a patch, and failed traversals. The full scenario is `PR_FILES=3000`, the most `pulls.files.list` lists | `PR_FILES` 300, `PR_PAGE_SIZE` 100, `TRAVERSALS` 3 |
| `git/notify-fanout.ts` | Notification fan-out. Creates `WATCHERS` users, each with a token of its own, gives each read access to a repository (`PUT …/collaborators/{user}`, `pull`) and has each watch it (`PUT …/subscription`). Then opens one issue and polls each watcher's `GET …/repos/{owner}/{repo}/notifications` until the issue shows, at most `POLL_RATE` requests a second in all, until `DEADLINE_S` after the issue opened. Reports the time from the issue's 201 to each watcher's first answer that shows it, watchers never told, and the poll latency. A watcher polls every `WATCHERS / POLL_RATE` seconds, reported as `notify.resolution_ms`: no latency is finer than that. The full scenario is `WATCHERS=100`; an event tells only its first 100 watchers at once (`watching.put`), so more are refused | `WATCHERS` 5, `POLL_RATE` 5, `DEADLINE_S` 120 |
| `git/busy-feed.ts` | Reading a busy repository's activity. Creates `READERS` users who can read and watch the repository, each starting from its own `GET /feed/sync`; at most 100, since an event tells only its first 100 watchers at once (`watching.put`). Then push-load pushes `AGENTS × PUSHES` commits a round, rounds paced to `PUSH_RATE` pushes a minute, until the writes end. Once the first round's pushes start, it makes `FEED_WRITES` writes at `WRITE_RATE` a minute, turn about opening an issue and commenting on the latest one. Meanwhile each reader polls `GET /feed?since=<cursor>`, at most `POLL_RATE` requests a second in all, until it has seen every write or `DEADLINE_S` has passed after the last write answered. An answer that arrives after that does not count. A write is seen when a feed item of the repository lists its member (`issue/7`, `comment/12`). Reports feed read latency, each write's freshness (from its 201 to a reader's first answer showing it, for every reader), writes never seen, the pushes, and how many pushes finished while it measured (`push.during_measure`). Fyrden has no per-repository events listing, so the feed of a watcher is what this reads. Pushes add no feed items; they load the repository. A client following `poll_after_ms` polls again at once after a full page (`poll_after_ms` is 0, as more may follow), but otherwise waits 30 s or more, so freshness here is the pipeline's delay, not what such a client sees | `READERS` 3, `FEED_WRITES` 10, `WRITE_RATE` 30, `AGENTS` 2, `PUSHES` 2, `PUSH_RATE` 20, `POLL_RATE` 5, `DEADLINE_S` 120 |
| `git/ci-matrix.ts` | A wide CI matrix on a busy repository. Pushes `main` with a README, then starts push-load pushing to other branches (rounds as in `git/busy-feed.ts`). Once the first round's pushes start, it pushes `.github/workflows/matrix.yml` to `main`: one job whose matrix has `MATRIX_JOBS` combinations, started only by pushes to `main`, that runs on `[self-hosted, fyrden-loadtest-<random>]`, a label no runner has, so no runner on the deployment takes a job. Then it polls `GET …/actions/runs?head_sha=<sha>` until the run is listed, then every page of `GET …/actions/runs/{id}/jobs` until all the jobs are, then reads both listings `LIST_READS` more times. The workflow commit is made before the pushes start; only its push waits for them. Jobs are counted by id. A jobs listing fails instead of counting when it gives a cursor again, a `next_cursor` that is not a string or null, a page without jobs and their ids, a job twice, more jobs than the matrix allows (even during expansion), or a last page without `next_cursor: null`. The run detail must identify the same run and list its workflow errors with a message for each one. Follow-up counts are separate. Each runs listing must include the run and each jobs traversal must list exactly `MATRIX_JOBS` jobs. The run detail has its own `run_get` metrics, separate from `runs_list`. `jobs.listed` is the fewest any complete listing gave from expansion on (before expansion, the most seen). Reports the time from the push to the run listed and to every job listed, listing latency, jobs listed and missing, follow-up reads that counted, the run's workflow errors, and how many pushes finished from the workflow push's start to the last measured read (`push.during_measure`). Once the run is listed, cancelling it is registered to happen before the repository is deleted: at the end, after a failure, or on SIGINT, SIGTERM or SIGHUP, unless `FYRDEN_LOADTEST_KEEP` is `1`. An answer other than 2xx or 409 `run_not_cancellable` (already completed) counts as `run.cancel_failed` and fails the cleanup. A signal before the run is listed cannot cancel it; deleting the repository then removes it. It measures run creation and job expansion only. No runner takes a job, so job pickup, running, logs, checks and the run finishing are not measured. The full scenario is `MATRIX_JOBS=200`; a matrix has at most 256 combinations, Fyrden's limit (`MAX_MATRIX_COMBINATIONS` in `packages/domain/src/ci/matrix.ts`), the same as GitHub's ([limits](https://docs.github.com/en/actions/reference/limits#existing-system-limits), verified) | `MATRIX_JOBS` 20, `AGENTS` 2, `PUSHES` 2, `PUSH_RATE` 20, `POLL_RATE` 5, `LIST_READS` 10, `DEADLINE_S` 120 |

Each setting is the variable `FYRDEN_LOADTEST_<NAME>`, for example
`FYRDEN_LOADTEST_REFS=10000`.

The last three need two deployment switches on: `FYRDEN_WATCH_AUDIENCES=on`
(watchers are told of events) for the fan-out and feed, and CI runs
recorded for the matrix (`FYRDEN_CI_RUNNERS=on`, or unset on a Worker with
`FYRDEN_PLAN=paid`; see [limits](../../docs/operations/limits.md)). The local
launcher turns both on. Their polls wait between requests to keep to
`POLL_RATE`. That pacing only spaces requests: a run passes on what it saw,
and the deadline only ends the polling, failing what was not seen by then.
Their REST calls go through `directRequest`, one connection each, so each
latency includes connecting. A read's latency counts only when it answered
200 with JSON; a 200 that is not JSON is a failure. With no such answer, a
measurement's p50, p95 and max are left out of the report, so a threshold on
one fails as not measured. Setup and cleanup calls (users, tokens,
collaborators, watching, deletes, the matrix run's cancel) wait out a 429 (its `Retry-After`, else
10 s) and try again, for at most five minutes; measured calls never do. Clones use `--no-checkout`, so a run times the
server and the transfer, not the local disk. A git failure whose message
names HTTP 429 or 503 is also counted as `<operation>.failed_429` or
`<operation>.failed_503`, failure by failure. git doesn't show the response body, so it can't
tell error 1102 apart from any other 503. The many-refs sizes are of the
raw response body as `node:http` receives it. The request sends no
`Accept-Encoding` and no `Content-Encoding` is undone, so a compressed
answer would fail to parse rather than be measured.

## Thresholds

| Scenario | Threshold | Why |
|---|---|---|
| all API scripts | `fyrden_cpu_limit_errors` `rate==0` | Error 1102 means a Worker went over its CPU or memory limit ([Error 1102](https://developers.cloudflare.com/support/troubleshooting/http-status-codes/cloudflare-1xxx-errors/error-1102/), verified). A Free Worker gets about 10 ms of CPU a request ([limits](../../docs/operations/limits.md#free-and-paid-serving), a platform limit), and [limits](../../docs/operations/limits.md#mcp-server) names a burst of new isolates as the likely place to hit it. Any 1102 is a request the user lost, so none is allowed |
| all API scripts | `fyrden_errors` `rate<0.01` | Starting value to tune |
| all API scripts | `dropped_iterations` `count==0`, `http_reqs` `count>0` | A run whose VUs couldn't keep up, or that made no request, measured less than it was asked to, so it can't pass |
| all API scripts | `fyrden_rate_limited` `rate<0.01` | The default rates stay below the token's limits (above), so a 429 means the limiter or the pacing is wrong. If you raise the rate past the limit on purpose, expect this one to fail |
| `api/healthz.js` | p95 < 1500 ms | Starting value to tune. The check writes to R2 and a Durable Object, and reads D1 |
| `api/repo-read.js`, `api/refs-list.js` | p95 < 500 ms | Starting value to tune |
| `api/pulls.js` | p95 < 800 ms | Starting value to tune |
| `api/issue-create.js` | p95 < 1000 ms | Starting value to tune. A write through the repository's Durable Object and D1 |
| `git/clone-fetch-push.ts` | `clone.failed`, `fetch.failed`, `push.failed` ≤ 0 | Each push is to a branch of its own and nothing else changes the repository, so every request should succeed |
| `git/clone-fetch-push.ts` | p95: clone < 5000 ms, fetch < 3000 ms, push < 5000 ms | Starting values to tune |
| `git/many-refs.ts` | `refs.push_failed`, `ls_refs.missing`, `receive_pack.missing` ≤ 0 | Every ref pushed must be advertised. A truncated answer would otherwise look fast |
| `git/many-refs.ts` | p95 < 2000 ms for `ls-refs` and for the receive-pack advertisement | Starting values to tune |
| `git/many-refs.ts` | ≤ 128 bytes per ref for each advertisement | One ref line is a 4-byte length, a 40-hex id, a space, the name (about 30 bytes here) and a newline: about 76 bytes. 128 leaves room for attributes such as `peeled:` and catches a format that grows with the ref count. The service header, capabilities and flushes are counted apart, so even one ref fits. Derived from the pkt-line format, not measured |
| `git/large-repo.ts` | `push.failed`, `clone.failed` ≤ 0 | Every request should succeed |
| `git/large-repo.ts` | p95 < 30,000 ms for push and for clone | Starting values to tune. Set with the default size in mind; raise them for a 1 GB run |
| `git/push-burst.ts` | `push.failed_share` ≤ 0.01 | Starting value to tune. A push that would go over the pack-count cap merges packs, and when no merge fits its budget the push is told to try again later ([pack count](../../docs/operations/limits.md#pack-count)), so a burst may lose a few |
| `git/push-burst.ts` | p95 < 10,000 ms | Starting value to tune |
| `git/pull-files.ts` | `traversal.failed`, `files.missing`, `files.truncated` ≤ 0 | Every request should succeed, and the listing holds up to 3,000 files whole (`pulls.files.list`), so every changed file is listed |
| `git/pull-files.ts` | p95 < 2000 ms a files page, < 30,000 ms a whole traversal | Starting values to tune |
| `git/notify-fanout.ts` | `notify.unseen` ≤ 0 | An event tells its first 100 watchers at once (`watching.put`), so every watcher is told |
| `git/notify-fanout.ts` | `issue.failed`, `poll.failed` ≤ 0 | Every request should succeed. A 429 counts apart, as `poll.rate_limited` |
| `git/notify-fanout.ts` | p95 < 60,000 ms to be told, p95 < 1000 ms a poll | Starting values to tune |
| `git/busy-feed.ts` | `feed.unseen`, `write.failed`, `read.failed` ≤ 0 | Every write reaches every reader watching the repository, and every request should succeed. A 429 counts apart, as `read.rate_limited` |
| `git/busy-feed.ts` | `push.failed_share` ≤ 0.01 | Starting value to tune, as for `git/push-burst.ts` |
| `git/busy-feed.ts`, `git/ci-matrix.ts` | `push.during_measure` ≥ 1 | The background pushes must overlap what is measured. A run that finished measuring before any push finished measured an idle repository |
| `git/busy-feed.ts` | p95 < 1000 ms a feed read, p95 < 60,000 ms freshness | Starting values to tune |
| `git/ci-matrix.ts` | `jobs.missing`, `run.errors`, `list.failed` ≤ 0, `jobs.listed` ≤ `MATRIX_JOBS` | The workflow is valid and its matrix expands to one job a combination, no fewer and no more (unique job ids). A 429 counts apart |
| `git/ci-matrix.ts` | `runs_list.repeats_ok`, `jobs_list.repeats_ok` ≥ `LIST_READS` | Every follow-up must show the run or every job exactly once, respectively. A 429 counts separately from `list.failed` but leaves that follow-up unverified, so its threshold fails |
| `git/ci-matrix.ts` | `run.cancel_failed` ≤ 0 | The run is cancelled before its repository is deleted |
| `git/ci-matrix.ts` | `push.failed_share` ≤ 0.01 | Starting value to tune, as for `git/push-burst.ts` |
| `git/ci-matrix.ts` | < 30,000 ms to the run listed, < 60,000 ms to every job listed, p95 < 1000 ms each listing | Starting values to tune |

The deployment's own metrics show the server side of a run. In
[metrics](../../docs/operations/metrics.md), `worker.cpu_ms` with outcome
`exceededCpu` counts invocations stopped for CPU, including those of
Durable Objects, which a client never sees as 1102. `git.push`,
`git.fetch`, `git.pack_cap` and `push.version_retry` cover the git
scenarios. The CPU queries there need Paid.

## Checking the harness

The Node helpers have unit tests, and the scripts a typecheck, as the
workspace package `@fyrden/loadtest`: `pnpm turbo run test` and
`pnpm turbo run typecheck` include it. CI runs the typecheck but not the
tests (its test job runs `test:coverage`, which this package doesn't have),
so run them after a change. CI runs no k6 check either. `k6 inspect` passes
the script no system environment, so it needs the origin given with `-e`:

```sh
pnpm --filter @fyrden/loadtest test
pnpm --filter @fyrden/loadtest typecheck
for f in tools/loadtest/api/*.js; do
  k6 inspect -e FYRDEN_LOADTEST_ORIGIN=http://127.0.0.1:1 "$f" > /dev/null || echo "$f"
done
```

## Running against local dev

`local/run.ts` makes a fresh local instance and runs scenarios against it.
It applies the `DIRECTORY` and `ORG_READ` D1 migrations to a temporary
state directory, then starts `fyrden-api` under `wrangler dev` through
`tools/ci/e2e/wrangler-dev.ts`, with secrets generated for the run and
`FYRDEN_WATCH_AUDIENCES` and `FYRDEN_CI_RUNNERS` set to `on` in a copy of its
configuration. `wrangler dev` reads only the listed secrets from an env
file: switches set there had no effect (measured, wrangler 4.156.1).

The launcher bootstraps an administrator, creates a separate repository
owner and provisions `FYRDEN_LOADTEST_TOKEN_COUNT` tokens for that owner
(2 by default). It passes the owner's tokens as `FYRDEN_LOADTEST_TOKENS`
and seeds `FYRDEN_LOADTEST_REPO`. Only the fan-out and feed scenarios
receive the administrator token for user setup and cleanup. The launcher
stops the Worker and removes the local state at the end.

The launcher watches the Worker's output for the bootstrap secret and
every token it minted, as is
and in the Basic form git sends (`x-access-token:<token>` in base64), in its
stdout and its stderr apart (a chunk of one could split a token in the
other), and fails the run if any shows. It keeps all the output until it knows the
tokens, since a token can be logged before the request minting it answers.
A scenario that mints tokens for its users appends each to the file
`FYRDEN_LOADTEST_MINTED_FILE` names, which the launcher sets and reads after
the scenario, so those are watched for too. A missing file means none were
minted; any other error reading it fails the run. Only the fan-out and feed scenarios
need the launcher to keep the Worker's full output while they run.

```sh
# every scenario once, at tiny settings (10 s, 1–2 VUs, a few pushes, 300 refs,
# 120 pull request files, 3 watchers, 2 readers, 10 matrix jobs)
node tools/loadtest/local/run.ts smoke

# chosen scenarios at their defaults
node tools/loadtest/local/run.ts api/pulls.js git/many-refs.ts

# start and seed, then run scripts by hand until Ctrl-C
node tools/loadtest/local/run.ts serve
```

`serve` writes the origin, the owner and administrator tokens and the repository to a file readable
only by you, and prints the file's path, not the tokens. Tokens a script
run by hand mints there are not watched for. Load the file with
`set -a; . <file>; set +a` in another shell, then run k6 as shown under
[Configuration](#configuration).

Ctrl-C, SIGTERM or SIGHUP (the terminal closing) stops a run at any point. The launcher ends the scenario
running, stops the Worker and removes the state and the env file. A git
scenario stopped this way, by the launcher or by SIGINT, SIGTERM or SIGHUP
sent to it directly, tries to delete the repositories and users it made, one
still being created included, unless `FYRDEN_LOADTEST_KEEP` is `1`, then
exits 130, 143 or 129. Under
this launcher the Worker may already be stopping when it tries; the
repositories then go with the local state it removes.

On a machine others share, run one heavy job at a time, holding a lock file
the other jobs also take:

```sh
/usr/bin/lockf -t 7200 <lock file> nice -n 10 node tools/loadtest/local/run.ts smoke
```
 Local numbers come from workerd on your machine.
Use them to check the scripts, not as a baseline. Whether local workerd
enforces the CPU limit, and so can produce a 1102, is unverified; expect
`fyrden_cpu_limit_errors` to read 0 locally.

## Why acceptance needs a deployed staging Worker

Acceptance runs need a staging Worker deployed with Fyrden's own Queues,
Cron Triggers, Durable Objects, D1 and R2. Neither local dev nor a Workers
Preview gives a real result:

- **Local dev** runs on one machine's workerd, with local simulations of
  storage and no Cloudflare network. Its latency, CPU and limits aren't the
  platform's.
- **Workers Previews** run no Queue consumer and no Cron Trigger: "Queue
  consumers cannot target a Preview" and "Cron Triggers target production"
  ([Previews](https://developers.cloudflare.com/workers/previews/), verified).
  Fyrden does work in both. Its effects, such as feed entries, webhooks and
  notifications, go through Queues, and its maintenance and catch-up jobs
  run from crons. A Preview would leave out that work and its load.

## Not built yet

- A CI workflow that runs these scenarios: **not built yet**.
- Several client addresses in one run, to go past `RATE_LIMIT_AUTH`:
  **not built yet**.
- CI jobs run by runners in `git/ci-matrix.ts`: **not built yet**. It
  measures run creation and job expansion with no runner registered.
