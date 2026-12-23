# Metrics

Fyrden writes its metrics to [Workers Analytics Engine](https://developers.cloudflare.com/analytics/analytics-engine/),
in the dataset `fyrden_metrics` of the account it is deployed to. This page
lists every metric, how it is laid out in the dataset, and example queries for
push and clone dashboards. Limits referred to here are described in
[limits.md](limits.md).

## Layout

A data point has this layout:

| Column | Holds |
|---|---|
| `index1` | The metric name, for example `git.push`. Never a value from a request, so Analytics Engine samples each metric on its own |
| `blob1` … `blobN` | The metric's dimensions, in the order listed below (`blob1` is the first) |
| `double1` | The value: 1 for a plain count, otherwise the amount (bytes, calls, milliseconds) |
| `double1` … `doubleN` | For a metric with several values (`invocation`, `git.repo.storage`), each value in the order listed for it below |
| `timestamp` | When the point was written |
| `_sample_interval` | How many events the row stands for when Analytics Engine has sampled the data |

Analytics Engine may sample rows. Always weight by `_sample_interval`:
`SUM(_sample_interval * double1)` for totals, `SUM(_sample_interval)` for event
counts, and `quantileExactWeighted(q)(double1, _sample_interval)` for
quantiles ([sampling](https://developers.cloudflare.com/analytics/analytics-engine/sql-api/#sampling)).
Data is kept for three months, and one invocation can write at most 250 data
points ([platform limits](https://developers.cloudflare.com/analytics/analytics-engine/limits/)).

So that a large push or a ref listing of a repository with many tags stays
under that limit, Fyrden combines points within one invocation (a Worker
request, a Durable Object method or alarm, a Tail batch) and writes them when
it ends:

- **Counters** (most metrics): one point per metric and dimensions, whose
  `double1` is the sum. Count events with `SUM(_sample_interval * double1)`,
  not `SUM(_sample_interval)`.
- **Gauges** (`git.repo.storage`): one point per invocation with the latest
  values.
- **Samples** (`invocation`, `worker.cpu_ms`, `worker.wall_ms`): one point
  each, for quantiles.

Fyrden's budget is 200 points an invocation, the last of them kept for its
`metrics.dropped` point. Points past that are dropped and counted in
`metrics.dropped`; a metrics write never fails the operation. A Worker
request's `http.request` point is written at once, as its response is ready,
outside that budget: a request can write 201 points, all of them counted
against the platform's 250.

### Points a day on Free

Workers Free includes 100,000 Analytics Engine points written a day
(verified: [pricing](https://developers.cloudflare.com/analytics/analytics-engine/pricing/), read 2026-12-10).
In the local runtime (`apps/api/test/metrics.points-per-request.test.ts`,
which asserts the upper bounds), counting the Worker's and the repository
object's points for a repository created through the API:

| Request | Points |
|---|---|
| A REST read (repository, issues, pulls, commits, branches) | 7 to 9 (7.8 on average) |
| A push of two commits: its ref discovery and the receive-pack request | 62 |
| A repository alarm with no job and no event delivery due | 3 |

A quiet day of 3,000 REST reads and 50 pushes comes to about 27,000 points,
about a quarter of the allowance. Not counted there: the repository alarms
that follow a push (3 each, plus the points of the jobs they run), the
delivery of a push's events (the queue consumers' invocations), and scheduled
work. A busy day of 30,000 reads and 300 pushes comes to about 250,000, past
the allowance; what Analytics Engine does with writes past it is not
documented, so the metrics of such a day may be incomplete.

### Refused writes

Analytics Engine can refuse a write (it throws): past its per-invocation
limit, or for any other reason. Once it refuses one, the invocation tries no
more writes, and a `metrics.dropped` point would go to the dataset that
refused, so the invocation reports what it lost in Workers Logs instead, once,
when it ends. What is signalled where:

| What happened | Signal |
|---|---|
| Points over the 200 budget, every write accepted | One `metrics.dropped` point |
| A write refused, in the invocation or outside any invocation since the last report, or the `metrics.dropped` point itself refused | One log line, and no `metrics.dropped` point |

The log line is a `warn` JSON object with `msg` `metrics refused` and these
fields, never a point's dimensions:

| Field | Holds |
|---|---|
| `where`, `op` | The invocation, as for `invocation` |
| `refused` | Writes Analytics Engine refused in the invocation |
| `dropped` | The invocation's points not written: the refused ones, those not tried after a refusal, those over its budget, and a refused `metrics.dropped` point |
| `outside` | Points written outside any invocation that Analytics Engine refused since the last invocation in the same isolate reported |

To find refused writes, query the Workers Logs of `fyrden-api` and
`fyrden-web` (both enable Workers Logs in their `wrangler.jsonc`) for
`msg = "metrics refused"`, or follow `wrangler tail --format=json` for it. Any
such line means the metrics of that period are incomplete, whatever the
dashboards show. While Analytics Engine refuses writes, every invocation that
counts anything writes one such line. Not reported: a refused write outside
any invocation when no invocation ends after it in the same isolate, and a
point written after its invocation ended (to the same budget) that is refused.

## Engine metrics

### Per invocation

| Metric | Dimensions (`blob1`, `blob2`, …) | Value |
|---|---|---|
| `invocation` | `where` (`worker` or `do`), `op`, `class` | One measured invocation, written once when it ends, with the values below. For the Worker, `op` is the method and route pattern (`POST /:owner/:repo/git-receive-pack`) and `class` is empty; for a Durable Object, `op` is the method (`runPush`, `planFetch`, `alarm`, …) and `class` its class (`RepoDO`). A Durable Object invocation is always written; a Worker invocation whose values are all zero is not |
| `worker.cpu_ms` | `script`, `entrypoint`, `event`, `method`, `outcome` | CPU time of one invocation, in milliseconds, from the platform's Tail events. `entrypoint` is the Durable Object class (empty for the Worker itself); `event` is `fetch`, `rpc`, `alarm`, `queue`, `scheduled` or `other`; `method` is the RPC method name for `rpc`; `outcome` is the platform's (`ok`, `exceededCpu`, `exception`, …) |
| `worker.wall_ms` | as `worker.cpu_ms` | Wall time of the same invocation |
| `metrics.dropped` | `where`, `op` (as for `invocation`; `op` is `tail` for a Tail batch) | Data points the invocation dropped over its budget of 200 while Analytics Engine accepted its writes. Any point other than zero means the metrics of that invocation are incomplete. A refused write is reported in Workers Logs instead (see Refused writes) |

The values of `invocation`, zeros included:

| Double | Value | Holds |
|---|---|---|
| `double1` | `internal` | Calls to R2, D1 and Durable Objects (the internal subrequest budget). For the Worker it includes calls made while a response streams |
| `double2` | `external` | Outbound `fetch` and Cache API calls (the external subrequest budget) |
| `double3` | `d1_statements` | D1 statements the platform invocation ran in all (every binding the repository object counts): how near it came to D1's 50 queries an invocation |
| `double4` | `d1_rows_read` | D1's rows the platform invocation read in all, as D1 reported each result's: what live work's prices are measured by |
| `double5` | `d1_rows_written` | D1's rows it wrote in all, likewise |
| `double6` | `active_ms` | A Durable Object invocation's wall time, in milliseconds: a proxy for the object's billed active time. The runtime's clock advances only on I/O, so time spent computing after the last I/O is not included, and overlapping invocations of one object are each counted. 0 for the Worker |

Every invocation point carries every value, so a quantile over `double1` or
`double2` counts the invocations that made no such call as 0. Add
`AND double2 > 0` (or `double1 > 0`) to take only the invocations that made
one. A Worker invocation with no calls and no D1 work writes no point.

The three D1 values belong to the platform invocation, so only its outermost
measured invocation carries them; one measured inside another (the repository
alarm inside `alarm.epoch`) has 0 there.

Workers report CPU time in Tail events, not to the running code.
`fyrden-web` is `fyrden-api`'s Tail consumer and writes `worker.cpu_ms` and
`worker.wall_ms`. Tail Workers need the Workers Paid plan
([platform docs](https://developers.cloudflare.com/workers/observability/logs/tail-workers/)),
so on Free these two metrics stay empty. Whether Durable Object invocations
reach a Tail Worker alongside the Worker's has not been checked on a Paid
deployment yet.

On Free, `wrangler tail --format=json` still gives each invocation's CPU time
in whole milliseconds, in the event's `cpuTime` field, with Durable Object
invocations as events of their own (`executionModel` is `durableObject`):
**measured** on a Workers Free account, 2026-11-07 and 2026-11-08. The tail is
a live stream, so it has to run for the whole window being measured. Under
high traffic it samples, dropping some events, and at most 10 clients can
follow one Worker at once
([platform docs](https://developers.cloudflare.com/workers/observability/logs/real-time-logs/)).
Maxima read from it are the maxima observed, not the true ones.

### Per repository

| Metric | Dimensions | Value |
|---|---|---|
| `git.repo.storage` | `repo` (repository id) | The number of packs of each group, then their bytes (`.pack` files; their indexes are not included) |

It is a gauge: written once by each invocation that commits (push, import,
upload session) and by every alarm run (where maintenance happens), with every
group's values, zeros included, when the invocation ends. The latest point is
the repository's current storage, a group that has emptied reading 0.

| Group | Packs | Bytes | Packs in it |
|---|---|---|---|
| `live_own` | `double1` | `double9` | The repository's own live packs: the ones every fetch reads and the pack-count cap limits |
| `live_borrowed` | `double2` | `double10` | Live packs shared from the repository's fork network |
| `pending` | `double3` | `double11` | Pushes and uploads not committed yet |
| `superseded` | `double4` | `double12` | Replaced by a repack, kept for the retention period |
| `garbage` | `double5` | `double13` | Unreachable objects, kept until their time to live ends |
| `condemned` | `double6` | `double14` | Waiting for deletion |
| `discarded` | `double7` | `double15` | Failed or abandoned uploads, waiting for cleanup |
| `fetch` | `double8` | `double16` | Stored fetch responses (regenerated or framed packs) |

### Memory

A repository object has a 72 MiB pool of working memory, which it shares with
every other Durable Object in its isolate ([limits](limits.md)), so a share can
also wait for another repository's work. Three kinds of
work take a share of it before they start, waiting in arrival order when it
isn't free: a blame request (48 MiB), a fetch plan (its base plus the
estimated size of the live packs' indexes, at most the whole pool) and each
slice of a push's indexing (about 33 MiB). Blame waits at most 2 seconds, then
answers `503 blame_busy`; the others wait up to 60 seconds, then a fetch answers that
the repository is busy and an indexing slice is tried again later.

| Metric | Dimensions | Value |
|---|---|---|
| `memory.share_wait_ms` | `consumer` (`blame`, `fetch_plan`, `push_index`), `outcome` (`granted`, `timed_out`, `cancelled`), `queued` (`true`, `false`) | Milliseconds one start waited for its share: 0 when granted at once |
| `memory.share_bytes` | as `memory.share_wait_ms` | Bytes that start asked for |

Both are samples, one point each time work asks for its share, written by the
invocation that asked when its wait ends. `queued` is `true` when the share
couldn't be granted at once: the bytes weren't free, or other work was already
waiting. A `queued` point therefore shows that other work overlapped it,
though not which. Read `queued` rather than a non-zero wait as the sign of
contention: the runtime's clock advances only on I/O, so a short wait can read
0. `timed_out` is a wait that reached its limit; `cancelled` is one its caller
gave up on (no caller does so today). A retried request, a retried indexing
slice and the next slice of the same push each ask again and each count.
Points are lost when an object is reset while it waits.

### Git operations

| Metric | Dimensions | Value |
|---|---|---|
| `git.push` | `outcome` (`committed`, `partial`, `rejected`, `refused`, `failed`), `what` (`pushes`, `objects`, `bytes`, `refs`) | Per finished push: 1 for `pushes`, else the amount |
| `push.version_retry` | `class` | Per commit attempt of a push tried again because another push to the repository (any branch) committed first |
| `git.pack_cap` | `outcome` (`within`, `merged`, `refused_budget`, `refused_leased`) | Push commits checked against the pack-count cap (a push without `--atomic` commits once per ref) |
| `git.fetch` | `request` (`clone`, `fetch`, `negotiate`, `refused`), `plan` (`as-is`, `stitched`, `regenerated`, `none`), `mode` (`stored`: Free serving, `transport`: Paid serving), `cached` (`true`, `false`) | 1 per fetch request |
| `git.fetch.bytes_out` | `mode` | Response bytes sent for one fetch |
| `git.fetch.calls` | `where` (`worker`, `do`), `kind` (`r2`, `cache_api`) | R2 and Cache API calls one fetch made |
| `git.fetch.blocks` | `tier` (`memory`, `cache_api`, `miss`) | Pack block reads of one fetch plan, by the cache tier that answered (`miss`: read from R2) |
| `git.maintenance` | `job` (`repack`, `gc`, `reachability`, `retire`, `detach`), `what` | Amounts per maintenance step (`bytes_in`, `bytes_out`, `objects`, `packs_in`, `packs_out`, `garbage_objects`, `garbage_bytes`, `condemned`, `deleted`, `deleted_bytes`, `expired_fetch`, `stale_output`, `all_reachable`, `slices`, `restarts`, `damaged`: a run that stopped on damaged stored data). For `detach`: `swapped`, `blocked_<reason>` (see [detach.md](detach.md)), `block_retried`, `freeze_lapsed`, `notify_failed`, `resumed` |
| `git.reaped` | `what` (`upload`, `pack`, `scratch`, `object`, `abort_failed`) | Items the cleanup of abandoned uploads removed |
| `blame.run` | `event` (`lost`, `start_given_up`, `replaced`, `prune_failed`) | A blame run event, with an error log. `prune_failed`: their cleanup met an R2 failure and backs off, doubling up to an hour. `lost`: its slices kept dying at one point, so it answers `422 work_limit` until it expires. `start_given_up`: its start died three times. `replaced`: its checkpoint couldn't be read, so it started over |
| `blame.refused` | `reason` (one of blame's unresolved reasons: `parent_too_large`, `too_many_parents`, `diff_budget`, `slide_unsettled`, `object_limit`, `work_limit`, `history_unreadable`, `history_missing`, `history_limit`, `state_limit`, `commit_info_too_large`, `rename_possible`, `step_lost`) | Lines a blame run settled as unresolved. Counted once, when the slice that settled them published its checkpoint and moved the run's row: delivering them again (pages, windows, a finished run read again), a retried request and a slice that lost its row count nothing. A new run of the same file and commit (after its run expired or was replaced, a restore, or a new blame engine) counts its lines again. Refusals answered over HTTP (`422`, `503 blame_busy`) aren't here: they show in `http.request`, and a lost run in `blame.run`. An invocation that ends abnormally after publishing may lose its points, so the count can be low, never high |

### Effects

| Metric | Dimensions | Value |
|---|---|---|
| `effects.recover` | `outcome` (`ok`, `error`) | 1 per run of the effects cron's recovery (sending overdue effects to their queue again, and deleting effects past retention) |
| `webhooks.reconcile` | `outcome` (`ok`, `error`) | 1 per run of the effects cron's webhook reconciliation (late sends, dead claims, hooks to turn off, expired deliveries) |
| `effects.dispatch` | `outcome` (`ok`, `error`) | 1 per events consumer invocation that sent effects to their queues or delivered some itself |
| `effects.consume` | `sink`, `outcome` (`ok`, `error`) | 1 per effects queue invocation (`error`: an outcome could not be recorded, or what was left could not be sent back; its messages are retried) |
| `effects.recovered` | `sink` | Overdue effects the cron sent to their queue again (a message lost or never sent, or a claim that died) |
| `effects.invalidated` | `sink` | Effects ended without delivery because their source was deleted, restored to an earlier state, or transferred since (unless the effect stands across transfers: a settlement of review requests, or any of a sink whose effects all do) |
| `effects.failed` | `sink` | Effects that failed for good: their attempts spent (a claim counts as one), their sink gone, their payload not one their sink reads (an earlier build wrote it in another shape: it fails on its next claim, `payload does not match <sink>: <path>`), or ended by their sink (a feed page past its delivery deadline, gone, or not what its event names) |
| `effects.parked` | `sink` | Attempts at an effect past its attempts, whose sink has a horizon (feed entries: 7 days): it is tried again at the longest back-off (an hour) until the horizon passes, even when a claim dies; then it fails (`effects.failed`, `past its delivery horizon`) |
| `effects.refused` | `sink` | Discretionary effects (watched activity: one per event with watchers) the day's allowance did not admit: never journaled or delivered (see limits.md, Discretionary work). An event delivered again whose effect was journaled the first time counts too |
| `feed.audience_dropped` | — | Recipients an event named past the 100 it carries and its 128 pages (the value is the amount; the bounds keep every event within them) |
| `feed.participants_overflow` | — | Joins a thread refused at its cap of 1,000 participants, by principals not already participating |
| `live.log_socket` | `event` (`opened`, `closed`), `reason` | Live job log sockets: `opened` (`reason` `ticket`), and `closed` with why: `done` (the log ended and every stored row was sent), `life` (24 hours), `protocol` (a message that is not an ack, over 1 KiB, or past 20 controls a minute), `unavailable` (a stored chunk could not be read), `broken` (a frame could not be sent), `credential` (it no longer holds), `access` (the repository's), `erased` (the run), `slow` (a full window for 2 minutes) and `client` (closed or failed on the client's side) |
| `ci.mask_dropped` | `run` (run id), `task` (task number in the run), `reason` (`values`, `bytes`) | `::add-mask::` values a job log registered past its job's caps (256 values, 16 KiB of value text), so not masked by the server; counted when the row that registered it is stored. The value itself is never recorded |
| `ci.trigger_outcome` | `outcome` | CI trigger inbox events (pushes, pull requests, schedules, dispatches and schedule refreshes) closed with an outcome, whether or not some of their runs started first: a refusal of the event or of a workflow pass (such as `too_many_refs`, `not_a_directory`, `too_many_schedules`), `ci_off` (closed while CI was off or before its cutoff; the value is the number closed), `evaluation_failed` (a failure that repeated 20 times) or `retries_exhausted` (100 tries failed, temporary failures included; see limits.md, CI runners). An event closed without an outcome is not counted |
| `ci.schedule_refresh_dropped` | — | Schedule refreshes whose evaluation failed (`evaluation_failed`, `retries_exhausted`) that a later refresh could not apply, because their commit still could not be read: dropped, and the files they changed go to the next pusher who changes them, as before. A failed refresh it could read is applied with its own pusher, uncounted |
| `ci.run_retired_owed` | `owed` | CI runs retired at the end of their retention with work still owed outside them, one point per kind of work dropped: `checks` (check updates the repository never took), `reports` (run and job states the repository never took, which webhooks then were not told), `dispatch` (queue changes the directory never heard of), `concurrency` (scopes still being taken or given back), `task_end` (task ends not yet told), `reservations` (CI-minute reservations not yet settled), `artifacts` (artifact cleanups, storage updates or unfinished uploads, which the run's purge then ends). Each had the whole retention to succeed; see limits.md, CI run retention |
| `ci.artifact_admitted` | `pool` | CI artifact calls admitted on Free, by pool (`upload`, `read`); see limits.md, CI artifacts |
| `ci.artifact_refused` | `pool`, `reason` | CI artifact calls refused on Free or failed admission: `spent` (the day's pool), `storage_full`, `unavailable` (the directory did not answer a grant, or answered a day already past), `contended`; `grant_discarded` counts a grant charged and dropped because the run held a later day's |
| `ci.artifact_sync_owed` | — | A run's artifact storage count the directory did not acknowledge, left owed |
| `ci.artifact_cleanup_failed` | — | An artifact's R2 abort or delete that failed, left owed |
| `ci.artifact_owed_taken` | `kind` | Owed artifact work a CreateArtifact finished: `sync`, `cleanup`, `dead_task` |
| `ci.artifact_short_retention` | — | Artifacts created to expire before their run could retire, whose bytes stay counted until then |
| `ci.runs_woken` | `outcome` | Runs asked to check their waiting jobs again because a runner that may take them registered or was given wider access (see limits.md, CI runners): the run's reply, `woken`, `idle` (nothing waited any more) or `gone` (no run: the wake then deletes its row from the account's waiting runs, unless the row was listed again since; that delete can fail), or `failed` (no reply, or the directory read or the delete failed; a run not woken is checked at its resync) |
| `code_owners.request_skipped` | `reason` | Code owners not asked to review: `team_too_large` (a team with more members than one request asks; never asked), `reviewers` (more reviewers that can matter than one read covers; asked again once a review changes) |
| `live.grant_refusal` | `unit`, `gate` | One live grant or owned run refused: `unit` is the ledger's kind, `gate` the check that refused it (`daily_total`, `debt:d1_rows_written`, `owner:capacity` and so on; `unknown` means no check did, such as an answer lost). A turn's or cleanup's are here only. Diagnostic: names may change |
| `live.turn_no_successor` | `gate` | An attempt at a feed's turn that left it with open sockets and no turn that can still run, once a turn, whichever alarm finds it and whatever sockets open or close since (none counted when another turn took its place): its successor's grant refused (the check that refused it), its owner refused with no time left to retry (the owner's check), given up on (`given_up`), or failed (`unknown`). Its open sockets are told `paused` and reopen at that time; one that misses it closes `4401` at its next renewal, up to about two hours later. |
| `live.refusal` | `unit`, `gate` | One live opening refused, whichever step refused it, including after its grants were paid for (`allowance`, `feed_cap`). `unit` is `ticket`, `listen` or `upgrade`. A request refused by a rate limit first is not counted |
| `live.refused_rows` | `unit` | D1 rows the refused opening's Worker invocation had read by then, authentication included; a keyed ticket's idempotency answer comes after, its rows not counted. An upgrade's is funded by its ticket's transport, so read `ticket` and `listen` for what an unfunded refusal costs |
| `webhooks.stage_ms` | `stage` (`rows`, `body`, `claim`, `hooks`, `hook`, `body_read`, `post`, `record`) | Wall time of one stage of making webhook deliveries, in milliseconds, one point each. An event's effect writes `rows` (its deliveries' rows and which wait), `body` (storing it), `claim` (the tombstone and its first attempts' claims) and `hooks` (their hooks, in one call) once, then `post` (address lookup, request and the answer's excerpt) and `record` per first attempt; a queued attempt writes `claim`, `hook`, `body_read`, `post` and `record`. First attempts run side by side, so their stages overlap. The runtime's clock advances only on I/O. The effect also logs these times in one line (`webhooks.materialize`), with how long it took in all |
| `feed.stage_ms` | `stage` (`pages`, `calls`) | Wall time of one stage of a batch of feed deliveries, in milliseconds, one point each: `pages` (reading its audience pages from their repositories, when it has any) and `calls` (the calls to recipients' feeds, up to 32 under way at once). The batch also logs these times in one line (`feed.deliver`), with its effects, pages and calls |

Any `error` means effects are not being sent, claimed or delivered: the
failure is logged at error level (`op` `cron.effects`, `effects.dispatch`
or `effects.consume`), and the effects stay pending; the effects cron sends
them again once overdue. `GET /healthz` reports how late the oldest pending
effect is (`checks.effects.overdueS`), and whether one failed for good in
the last hour (`checks.effects.failed`); either makes `checks.effects.ok`
false.

### Cost counters

| Metric | Dimensions | Value |
|---|---|---|
| `r2.class_a` | `bucket`, `op` | R2 Class A operations (writes, multipart, deletes) |
| `r2.class_b` | `bucket`, `op` | R2 Class B operations (reads) |
| `do.request` | `class`, `method` | Calls to a Durable Object |
| `do.rows_written` | `class`, `op` | Durable Object SQLite rows written (the billed unit) |
| `jobs.exhausted` | `class`, `kind`, `outcome` (`cleaned`, `hook_failed`, `retry`) | A background job at its tenth failed attempt in a row, the last a slice cut short (its lease expired). `cleaned`: its cleanup ran and the job failed (or was queued again, if asked for meanwhile); `hook_failed`: the cleanup threw and runs again later; `retry`: the job has no cleanup and is queued again after the longest back-off (512 to 768 s) |
| `jobs.claim_unsynced` | `class` | A job claim that could not be made durable before its slice; the slice did not run and the job is queued again, when the storage takes that write: 5 s later, or sooner if it was asked for sooner |
| `d1.query` | `db`, `op` | D1 statements |
| `queue.send` | `queue` | Queue messages sent (an outbox drain sends one per batch of events) |
| `http.request` | `route`, `method`, `status` | One per HTTP request |
| `auth.token` | `type`, `outcome` | One per token check |
| `acl.snapshot` | `purpose` (`read` or `write`), `outcome` (`cached`, `pulled`, `denied`: no usable snapshot, and the pull failed or was refused) | One per access decision a repository object makes from its ACL snapshot |
| `acl.snapshot_age_ms` | `purpose` | Age of the snapshot that decision used, in milliseconds (one point per decision; its maximum is the snapshot staleness bound in practice: at most 60 s for writes, 5 minutes for reads) |

Job logs are in the `fyrden-ci` bucket: `r2.class_a` `op` `put_log_chunk`
(one stored chunk), and `r2.class_b` `op` `get_log_chunk` (one chunk read
for live log sockets catching up, shared by every socket that needs it).
Each recheck of a live log socket's credential counts `d1.query` `op`
`live_log_recheck`.

Release assets are in the `fyrden-assets` bucket. Their `r2.class_a` `op`
values are `create_multipart` (a session begun), `upload_part`,
`complete_multipart`, `abort_multipart`, `delete_unfinished` (an ended
session's object), `purge_retained` (one delete of up to 50 replaced or
deleted objects), `cleanup_list_assets` and `cleanup_delete_assets` (a
repository's deletion); their `r2.class_b` `op` values are `get_asset` (a
download; a 304, 412, 416 or `HEAD` reads nothing) and `head_asset` (a
completion R2 no longer knew). Their rows count under `do.rows_written`
`op` `release_assets.write`; a repository's export fences and asset holds
count under `op` `export_holds.write`. A download whose asset row names an object
that is gone, possible only after an early purge and a restore, logs
`release asset object missing` at error level and answers 404
`asset_missing`.

Organization exports write to the `fyrden-assets` bucket too, under
`org-exports/<org>/<export>/`. Their `r2.class_a` `op` is `put_export` (one
archive object: an entity file, a bundle, an asset's copy,
`principals.jsonl`, `repos.jsonl` or `manifest.json`); their `r2.class_b`
`op` values are `get_export_source` (a release asset's object read for its
copy), `head_export` (an archive object read back to check it still holds
what its put wrote: a repository's bundle and assets before its release,
each of its files as it is assembled,
every kept repository's objects again before publication, then
`principals.jsonl`, `repos.jsonl` and finally `manifest.json` as they are
published; HEAD is class B, verified:
[R2 pricing](https://developers.cloudflare.com/r2/pricing/), read
2026-12-12) and, in `fyrden-git`, `get_range` (a bundle's pack bytes, one per
stored pack, and one more when the bundle is planned, for the 12-byte
header of a pack sent as it is stored, to read its object count). Once
an export ends, its prefix is listed (`r2.class_a` `op` `list_export`, a
page of up to 1,000 keys) and every key its archive does not name, or
every key of an export that failed, is deleted; R2 deletes are free (verified:
[R2 pricing](https://developers.cloudflare.com/r2/pricing/), read
2026-12-12), so they are not counted as `r2.class_a`, only against the
invocation's `internal` budget. The account's `OrgDO` runs the export as
`org_export` and cleanup after publication or failure as `org_export_cleanup`.
For `jobs.exhausted`, filter by `class = OrgDO` and include both values of
`kind`. Query `jobs.claim_unsynced` separately by `class = OrgDO`. It has
no `kind` and covers all account jobs. The alarm's `invocation` points use
`op` `alarm` and `class` `OrgDO`.

A download of a published archive's file
(`GET /api/orgs/{org}/exports/{export_id}/archive/{path}`) counts
`r2.class_b` `op` `get_export` (a conditional read, even when it fails) or
`head_export_download` (a metadata check for `HEAD` or a planned 304, 412
or 416). Both paths count
`do.request` (`class` `OrgDO`, `method` `exportArchiveObject`); starting an
export and reading its status count `do.request` `method` `startExport` and
`exportStatus`. A file the archive names whose object is gone or no longer
the one published logs `an export's archive file is gone or changed` at
error level and answers 409 `archive_changed`. An export that stopped on an unexpected error
logs `an export stopped on an unexpected error` (`op` `org.export`) with the
error, and records only that it stopped so.
A start whose alarm could not be armed logs `arming an export's alarm
failed` (`op` `org.export`) with the export's id and the error; a new
export's start then answers 500 (its idempotency key's outcome unknown,
the export run by the account's next alarm), while a start refused because
another export runs still answers 409 `export_running`.

CI artifacts are in the `fyrden-ci` bucket too. Their `r2.class_a` `op`
values are `artifact_create` (a multipart upload begun), `artifact_part` (a
Put Block's part) and `artifact_complete`; their `r2.class_b` `op` values are
`artifact_hash` (the read the run hashes), `artifact_head` (a completion R2 no
longer knew) and `artifact_get` (a download through a blob URL).
Aborts and deletes are free. Their directory calls count `d1.query` `op`
`ci_artifact_grant`, `ci_artifact_storage` and `ci_artifact_storage_total`.

Job logs are in the `fyrden-ci` bucket: `r2.class_a` `op` `put_log_chunk`, one per stored chunk. A chunk whose write lost to another flush of the same rows, or whose run was erased meanwhile, is deleted; R2 deletes are free, so that delete counts only against the invocation's `internal` budget, not as `r2.class_a`.

`r2.*`, `do.request` and `d1.query` are also what the `internal` value of
`invocation` counts. A D1 batch is counted once per statement here, while the
platform counts it once, so the `internal` figure can be slightly higher than
the platform's count.

### Who pays

Eight metrics that count units Cloudflare bills, or carry them, also name
who pays for them: `http.request`, `invocation`, `r2.class_a`, `r2.class_b`,
`do.request`, `do.rows_written`, `d1.query` and `queue.send`. Other billed
metrics, such as `worker.cpu_ms`, do not name a payer yet. Each point of the
eight carries three more blobs after its own dimensions:

| Blob | Holds |
|---|---|
| `payer_kind` | `account`, `borrowed_pack`, `deployment` or `unknown` |
| `payer` | The account's id (`account`), the fork network's id (`borrowed_pack`), else empty |
| `agent` | For `account`, the id of the agent that acted, if one did; else empty |

So the payer starts at `blob4` for `http.request` and `invocation`, at
`blob3` for the metrics with two dimensions, and at `blob2` for `queue.send`.
Points written before this release have no payer blobs: read an empty
`payer_kind` as `unknown`.

Who pays, by where the work runs:

| Work | `payer_kind` | `payer` |
|---|---|---|
| A Worker request granted access to a repository | `account` | The repository's owner: the first repository the request is granted access to, whether or not the operation then succeeds. A cached answer can name the owner before a transfer for up to 30 seconds (Proposed). A CI job's checkout of its own or a granted action repository counts too |
| Other authenticated Worker requests, including live sockets, sign-in, logout of a live session, successful OAuth code redemption and refresh, agent token exchange and the consent page | `account` | The user a delegated token acts for, an agent's owner for the agent's own token, else the user. The caller also pays when access is refused after authentication. This includes listings across repositories and delegation grants, even when the grant checks access to a named repository |
| Unauthenticated Worker requests, including API requests that fail a required DPoP proof even if the token verifies, plus self-hosted runner calls and refused CI job token calls | `deployment` | |
| A repository object's work, its creation included | `account` | The repository's owner |
| A CI run object's work | `account` | The account that owned the repository when the run was created; `unknown` for a run created before runs recorded it |
| An account object's work | `account` | That account |
| A fork network object's work | `borrowed_pack` | The network |
| Erasing a deleted repository or run (an attempt that stops early included), and a run's purge after it | `deployment` | |
| Cron triggers, the maintenance object and health checks | `deployment` | |
| Queue consumers, feeds (user objects), concurrency and deletion objects | `unknown` | |

The acting agent is a breakdown of its account's cost and never pays. It is
recorded for Worker requests only: Durable Objects do not learn which agent
called them. A request charged to a repository's owner keeps its agent only
when that owner is the account its credential charges, so no account sees
another account's agent in its cost. `unknown` is cost nobody is charged
for yet, reported apart from the deployment's own.

A point takes the payer its invocation has when the point is written: a
counter held until the invocation ends takes the last payer charged, and a
point written at once (`http.request`, written as the response is ready, or
one counted after the invocation ended) takes the payer at that moment. A
CI run object's alarm settles its payer when it starts, so an erasure while
it runs does not move what it spent. Naming or changing a payer adds no
point to the per-invocation budget.

[Cost reports](monitoring.md#cost-reports) use sampled Analytics Engine
points to estimate costs. Quotas use exact counts from the store that owns
each limit. For example, the directory counts an owner's active repositories
in D1 when checking the repository quota.

R2 Class A operations by payer over the last 30 days:

```sql
SELECT if(blob3 = '', 'unknown', blob3) AS payer_kind, blob4 AS payer,
  SUM(_sample_interval * double1) AS operations
FROM fyrden_metrics
WHERE index1 = 'r2.class_a' AND timestamp > NOW() - INTERVAL '30' DAY
GROUP BY payer_kind, payer
ORDER BY operations DESC
```

Storage is not attributed here: `git.repo.storage` names the repository, and
its `live_own` and `live_borrowed` groups split its own packs from those it
borrows from its fork network.

## Querying

Queries go to the Analytics Engine SQL API with an API token that has
**Account Analytics: Read**
([SQL API](https://developers.cloudflare.com/analytics/analytics-engine/sql-api/)):

```sh
curl "https://api.cloudflare.com/client/v4/accounts/$ACCOUNT_ID/analytics_engine/sql" \
  -H "Authorization: Bearer $API_TOKEN" \
  --data-binary @query.sql
```

The queries below use the [SQL reference](https://developers.cloudflare.com/analytics/analytics-engine/sql-reference/)'s
functions (`toStartOfInterval`, `quantileExactWeighted`, `argMax`). Adjust the
time windows to taste. Analytics Engine may take a minute or so to show new
points.

### Points written under retired names

Releases before the `invocation` and `git.repo.storage` points wrote the same
values under other names: `subrequests`, `do.active_ms`,
`d1.invocation_statements` and `d1.invocation_rows` (now `invocation`), and
`git.repo.packs` and `git.repo.bytes` (now `git.repo.storage`). Those points
stay in the dataset until the three-month retention drops them. The queries
on this page read only the new names, so for that time a dashboard built from
them shows no invocation history from before the upgrade, and a repository
that has written no `git.repo.storage` point yet has no storage row. To cover
the window, query the retired names separately, with the layout their
release documented; this page has no query that reads both.

### Push dashboard

Pushes per hour by outcome:

```sql
SELECT
  toStartOfInterval(timestamp, INTERVAL '1' HOUR) AS hour,
  blob1 AS outcome,
  SUM(_sample_interval * double1) AS pushes
FROM fyrden_metrics
WHERE index1 = 'git.push' AND blob2 = 'pushes'
  AND timestamp > NOW() - INTERVAL '1' DAY
GROUP BY hour, outcome
ORDER BY hour
```

Bytes and objects received:

```sql
SELECT
  blob2 AS what,
  SUM(_sample_interval * double1) AS amount
FROM fyrden_metrics
WHERE index1 = 'git.push' AND blob1 = 'committed' AND blob2 IN ('bytes', 'objects', 'refs')
  AND timestamp > NOW() - INTERVAL '1' DAY
GROUP BY what
```

Subrequests per push request in the Worker, against the budgets (50 external
and 1,000 internal on Free; 10,000 on Paid, with at most 1,000 Cache API calls):

```sql
SELECT
  max(double1) AS max_internal,
  quantileExactWeighted(0.99)(double1, _sample_interval) AS p99_internal,
  max(double2) AS max_external,
  quantileExactWeighted(0.99)(double2, _sample_interval) AS p99_external,
  SUM(_sample_interval) AS invocations
FROM fyrden_metrics
WHERE index1 = 'invocation' AND blob1 = 'worker'
  AND blob2 = 'POST /:owner/:repo/git-receive-pack'
  AND timestamp > NOW() - INTERVAL '1' DAY
```

Durable Object time and calls per push step:

```sql
SELECT
  blob2 AS method,
  SUM(_sample_interval) AS invocations,
  SUM(_sample_interval * double6) AS total_ms,
  quantileExactWeighted(0.95)(double6, _sample_interval) AS p95_ms
FROM fyrden_metrics
WHERE index1 = 'invocation' AND blob1 = 'do' AND blob3 = 'RepoDO'
  AND blob2 IN ('runPush', 'pushStatus', 'finalizePush', 'completeChunked', 'alarm')
  AND timestamp > NOW() - INTERVAL '1' DAY
GROUP BY method
ORDER BY total_ms DESC
```

```sql
SELECT
  blob2 AS method,
  max(double1) AS max_internal,
  SUM(_sample_interval * double1) AS total_internal,
  max(double2) AS max_external,
  SUM(_sample_interval * double2) AS total_external
FROM fyrden_metrics
WHERE index1 = 'invocation' AND blob1 = 'do' AND blob3 = 'RepoDO'
  AND blob2 IN ('runPush', 'pushStatus', 'finalizePush', 'completeChunked', 'alarm')
  AND timestamp > NOW() - INTERVAL '1' DAY
GROUP BY method
ORDER BY max_internal DESC
```

R2 operations by kind:

```sql
SELECT
  index1 AS metric,
  blob2 AS op,
  SUM(_sample_interval * double1) AS operations
FROM fyrden_metrics
WHERE index1 IN ('r2.class_a', 'r2.class_b') AND blob1 = 'fyrden-git'
  AND timestamp > NOW() - INTERVAL '1' DAY
GROUP BY metric, op
ORDER BY operations DESC
```

Pack-count cap at push time:

```sql
SELECT
  blob1 AS outcome,
  SUM(_sample_interval * double1) AS commits
FROM fyrden_metrics
WHERE index1 = 'git.pack_cap' AND timestamp > NOW() - INTERVAL '7' DAY
GROUP BY outcome
```

### Clone dashboard

Fetches by kind, plan and serving mode:

```sql
SELECT
  blob1 AS request,
  blob2 AS plan,
  blob3 AS mode,
  SUM(_sample_interval * double1) AS fetches
FROM fyrden_metrics
WHERE index1 = 'git.fetch' AND timestamp > NOW() - INTERVAL '1' DAY
GROUP BY request, plan, mode
ORDER BY fetches DESC
```

Bytes served:

```sql
SELECT
  toStartOfInterval(timestamp, INTERVAL '1' HOUR) AS hour,
  SUM(_sample_interval * double1) AS bytes_out
FROM fyrden_metrics
WHERE index1 = 'git.fetch.bytes_out' AND timestamp > NOW() - INTERVAL '1' DAY
GROUP BY hour
ORDER BY hour
```

Subrequests per fetch request (Worker) and per fetch plan (Durable Object):

```sql
SELECT
  blob1 AS side,
  max(double1) AS max_internal,
  quantileExactWeighted(0.99)(double1, _sample_interval) AS p99_internal,
  max(double2) AS max_external,
  quantileExactWeighted(0.99)(double2, _sample_interval) AS p99_external
FROM fyrden_metrics
WHERE index1 = 'invocation'
  AND blob2 IN ('POST /:owner/:repo/git-upload-pack', 'planFetch', 'lsRefs')
  AND timestamp > NOW() - INTERVAL '1' DAY
GROUP BY side
```

Block cache effectiveness:

```sql
SELECT
  blob1 AS tier,
  SUM(_sample_interval * double1) AS blocks
FROM fyrden_metrics
WHERE index1 = 'git.fetch.blocks' AND timestamp > NOW() - INTERVAL '1' DAY
GROUP BY tier
```

### CPU (Paid only)

CPU per invocation of `fyrden-api` and its Durable Objects:

```sql
SELECT
  blob2 AS entrypoint,
  blob3 AS event,
  blob4 AS method,
  SUM(_sample_interval) AS invocations,
  quantileExactWeighted(0.5)(double1, _sample_interval) AS p50_cpu_ms,
  quantileExactWeighted(0.99)(double1, _sample_interval) AS p99_cpu_ms,
  max(double1) AS max_cpu_ms
FROM fyrden_metrics
WHERE index1 = 'worker.cpu_ms' AND blob1 = 'fyrden-api'
  AND timestamp > NOW() - INTERVAL '1' DAY
GROUP BY entrypoint, event, method
ORDER BY p99_cpu_ms DESC
```

Invocations stopped for CPU:

```sql
SELECT
  blob2 AS entrypoint,
  blob3 AS event,
  SUM(_sample_interval) AS invocations
FROM fyrden_metrics
WHERE index1 = 'worker.cpu_ms' AND blob5 = 'exceededCpu'
  AND timestamp > NOW() - INTERVAL '7' DAY
GROUP BY entrypoint, event
```

### Storage

Current own live pack count and storage of the largest repositories:

```sql
SELECT
  blob1 AS repo,
  argMax(double9, timestamp) AS live_bytes,
  max(timestamp) AS as_of
FROM fyrden_metrics
WHERE index1 = 'git.repo.storage'
  AND timestamp > NOW() - INTERVAL '30' DAY
GROUP BY repo
ORDER BY live_bytes DESC
LIMIT 20
```

```sql
SELECT
  blob1 AS repo,
  argMax(double1, timestamp) AS live_packs
FROM fyrden_metrics
WHERE index1 = 'git.repo.storage'
  AND timestamp > NOW() - INTERVAL '30' DAY
GROUP BY repo
ORDER BY live_packs DESC
LIMIT 20
```

A repository not written to in the window has no row; widen the window to
find it. Sampled rows can hide the newest point of a rarely written repository.
