import {
  countSubrequests,
  currentInvocation,
  type MetricAggregation,
  type SubrequestBudget,
  writeOutsideInvocation,
} from "./invocation.js";
import { type CostPayer, payerBlobs, resolvePayer } from "./payer.js";

/**
 * Typed product and cost counters written to Analytics Engine. Every feature
 * counts the billable operations it makes (D1, R2, Durable Object, queue), so
 * per-deployment cost can be reported.
 *
 * Data point layout: index = metric name; blobs = dimensions in a fixed order;
 * doubles[0] = value, or, for a metric with several values (`METRIC_VALUES`),
 * one double per value in that order. The index is always the metric name, never a value from
 * a request. Sampling is by index (verified:
 * https://developers.cloudflare.com/analytics/analytics-engine/sampling/); ids such as
 * a repository id go in blobs. Public reference: docs/operations/metrics.md.
 *
 * Inside a measured invocation (`Invocation`), points are combined per
 * metric and dimensions and written once when it ends, within a budget
 * below Analytics Engine's per-invocation limit (`METRIC_AGGREGATION`,
 * `METRIC_POINT_BUDGET`). A metrics write never throws into the caller.
 */
export const METRICS = {
  "http.request": ["route", "method", "status"],
  // Blame runs: event = lost (its slices kept dying at one point) |
  // start_given_up (its start kept dying) | replaced (its checkpoint
  // couldn't be read, so the run started over) | prune_failed (cleanup
  // met an R2 failure and backed off).
  "blame.run": ["event"],
  // Lines blame settled as unresolved (the value is the amount), by reason =
  // one of git-core's UNRESOLVED_REASONS: counted once, when the publish
  // that settled them moved the run's row; never for delivering them.
  "blame.refused": ["reason"],
  // A CI trigger event decided without a run for some of its workflows, by
  // outcome = too_many_refs | not_a_directory | directory_too_large |
  // too_many_workflows | unreadable | too_large | evaluation_failed |
  // retries_exhausted | ...
  "ci.trigger_outcome": ["outcome"],
  // A schedule refresh whose evaluation failed, dropped by a later refresh
  // because its commit still could not be read (its files go to the next
  // pusher who changes them).
  "ci.schedule_refresh_dropped": [],
  // A CI run retired at the end of its retention with work still owed outside
  // it, one point per kind dropped: owed = checks | dispatch | concurrency |
  // task_end | reservations | artifacts.
  "ci.run_retired_owed": ["owed"],
  // CI artifact calls on Free admitted, and refused, by pool = upload | read and reason =
  // spent | storage_full | unavailable | contended | grant_discarded (a grant charged and lost).
  "ci.artifact_admitted": ["pool"],
  "ci.artifact_refused": ["pool", "reason"],
  // A run's artifact storage count not acknowledged by the directory, left owed.
  "ci.artifact_sync_owed": [],
  // An artifact's R2 abort or delete that failed, left owed.
  "ci.artifact_cleanup_failed": [],
  // Owed artifact work a CreateArtifact took, by kind = sync | cleanup | dead_task.
  "ci.artifact_owed_taken": ["kind"],
  // An artifact created to expire before its run can retire: its bytes stay counted until then.
  "ci.artifact_short_retention": [],
  // Runs a runner's registration or wider access asked to check their waiting jobs again, by
  // outcome = woken | idle (nothing waited) | gone (no run; taken off the list) | failed.
  "ci.runs_woken": ["outcome"],
  // A repository object's operations started on its memory pool, one point
  // each: the wait in ms (0 when granted at once) and the bytes asked for, by
  // consumer = blame | fetch_plan | push_index, outcome = granted | timed_out
  // | cancelled, queued = true (it waited: the bytes weren't free, or others
  // were waiting first) | false.
  "memory.share_wait_ms": ["consumer", "outcome", "queued"],
  "memory.share_bytes": ["consumer", "outcome", "queued"],
  "r2.class_a": ["bucket", "op"],
  "r2.class_b": ["bucket", "op"],
  "do.rows_written": ["class", "op"],
  // A background job taken over at maxAttempts failed attempts in a row
  // (its last slice lost with its lease): kind, outcome = cleaned (its
  // handler's cleanup ran; the job fails unless asked for again meanwhile) |
  // hook_failed (that cleanup threw; tried again later) | retry (no cleanup:
  // queued again after the longest back-off).
  "jobs.exhausted": ["class", "kind", "outcome"],
  // A job claim that could not be made durable before its slice: the slice
  // did not run.
  "jobs.claim_unsynced": ["class"],
  "do.request": ["class", "method"],
  "d1.query": ["db", "op"],
  // Queue sends; billing is per 64 KB operation (verified:
  // https://developers.cloudflare.com/queues/platform/pricing/).
  "queue.send": ["queue"],
  "auth.token": ["type", "outcome"],
  // ACL snapshots in a repository object: purpose = read | write; outcome
  // = cached | pulled | denied.
  "acl.snapshot": ["purpose", "outcome"],
  // Age of the snapshot an access decision used, in milliseconds.
  "acl.snapshot_age_ms": ["purpose"],
  // Orphan reaper: what = upload | pack | scratch | object | abort_failed.
  "git.reaped": ["what"],
  // Fetch responses: request = clone | fetch | negotiate | refused; plan =
  // as-is | stitched | regenerated | none; mode = stored | transport.
  "git.fetch": ["request", "plan", "mode", "cached"],
  "git.fetch.bytes_out": ["mode"],
  // Calls one fetch request made, by where (worker | do) and kind (r2 | cache_api),
  // for the per-invocation subrequest budgets.
  "git.fetch.calls": ["where", "kind"],
  // Pack block reads of one fetch plan, by the tier that answered them
  // (memory | cache_api | miss: read from R2).
  "git.fetch.blocks": ["tier"],
  // Pushes: outcome = committed | partial | rejected | refused | failed;
  // what = pushes | objects | bytes | refs (the value is the amount).
  "git.push": ["outcome", "what"],
  // A push's commit tried again because another push (to any branch) committed first.
  "push.version_retry": ["class"],
  // Repack and garbage collection: job = repack | gc | reachability | retire;
  // what = bytes_in | bytes_out | objects | packs_in | packs_out | garbage_objects |
  // garbage_bytes | condemned | deleted | deleted_bytes | expired_fetch | stale_output |
  // all_reachable | slices | restarts (the value is the amount).
  "git.maintenance": ["job", "what"],
  // The pack-count cap at a commit: outcome = within | merged | refused_budget | refused_leased.
  "git.pack_cap": ["outcome"],
  // Per repository, written after every commit and every alarm run, one point:
  // packs and their bytes (.pack files only) of every group (see
  // METRIC_VALUES), zeros too, so the latest point holds each group's value.
  "git.repo.storage": ["repo"],
  // The effects pipeline, one point per run by outcome = ok | error: the
  // effects cron's recovery of overdue effects and its webhook
  // reconciliation, an events consumer message's sending and inline
  // delivery of the effects it journaled, and an effects queue message.
  "effects.recover": ["outcome"],
  "webhooks.reconcile": ["outcome"],
  "effects.dispatch": ["outcome"],
  "effects.consume": ["sink", "outcome"],
  // Effects by sink (the value is the amount): sent again by the cron as
  // overdue; ended because their source was deleted, restored or
  // transferred since; failed for good (attempts spent, or no such sink).
  "effects.recovered": ["sink"],
  "effects.invalidated": ["sink"],
  "effects.failed": ["sink"],
  // Retried past its attempts at the longest back-off, until its sink's horizon.
  "effects.parked": ["sink"],
  // Discretionary effects (watched entries) the day's allowance did not admit: never journaled.
  "effects.refused": ["sink"],
  // Envelopes the events consumer gave up on, stored from its dead-letter queue, by the
  // source's kind = repository | account | malformed.
  "events.failed": ["kind"],
  // Activity feeds (the value is the amount): recipients an event named
  // past what it carries, and joins a thread refused at its cap of
  // participants.
  "feed.audience_dropped": [],
  "feed.participants_overflow": [],
  // Events whose preference audience (`kind` = watchers or subscribers) had more than it may
  // tell, after a repository restore (counted once an event).
  "feed.preference_overflow": ["kind"],
  "code_owners.request_skipped": ["reason"],
  // Emails handed to the provider (`kind` = confirmation | notification), and those not sent or
  // not accepted (`status`: a confirmation's allowance | suppressed | gone, held back before the
  // call; a notification's expired | off | no_unsubscribe_key | attempts (the day's spent) |
  // denied | unknown (access) | forgotten | delivered (sent already) | ineligible; either's
  // refused | unknown, the provider's answer).
  "email.send": ["kind"],
  "email.not_sent": ["kind", "status"],
  // The provider's callbacks applied (`type` = suppression.added | suppression.removed, or
  // ignored), and suppression rechecks (`status` = found | absent | invalid | failed).
  "email.event": ["type"],
  "email.suppression_check": ["status"],
  // One grant or owned run refused (`unit` = the ledger's kind, `gate` = which check refused).
  "live.grant_refusal": ["unit", "gate"],
  // A feed's turn left with no successor while it had sockets: no hints until one next renews.
  "live.turn_no_successor": ["gate"],
  // One live opening refused, whichever step refused it (`unit` = ticket | listen | upgrade), and
  // the D1 rows its whole Worker invocation had read by then.
  "live.refusal": ["unit", "gate"],
  "live.refused_rows": ["unit"],
  // An `::add-mask::` value a job log registered past the task's caps, so not masked by the
  // server (reason = values | bytes); the value is never recorded.
  "ci.mask_dropped": ["run", "task", "reason"],
  // Live job log sockets opened, and closed by reason (done, life, protocol, unavailable, broken,
  // credential, access, erased, slow, client).
  "live.log_socket": ["event", "reason"],
  // Wall time of one stage of making webhook deliveries, in ms: an event's
  // rows, body, claim and hooks once per event; post and record once per
  // attempt the event's effect makes. The clock advances only on I/O.
  // Verified for deployed Workers:
  // https://developers.cloudflare.com/workers/runtime-apis/performance/.
  "webhooks.stage_ms": ["stage"],
  "feed.stage_ms": ["stage"],
  // One measured invocation, written once when it ends (values in
  // METRIC_VALUES): where = worker | do; op = the route pattern (Worker) or
  // method (Durable Object); class = the Durable Object's class (empty for
  // the Worker).
  invocation: ["where", "op", "class"],
  // CPU and wall time of one invocation, in ms, from Tail events (the only
  // place the platform reports CPU): script, entrypoint (Durable Object
  // class or empty), event = fetch | rpc | alarm | queue | scheduled | other,
  // method (RPC method or empty), outcome.
  "worker.cpu_ms": ["script", "entrypoint", "event", "method", "outcome"],
  "worker.wall_ms": ["script", "entrypoint", "event", "method", "outcome"],
  // Data points one invocation dropped over its budget. Written once, by the
  // invocation (where, op as for `invocation`), when it ends, unless
  // Analytics Engine refused a write: then a `metrics refused` log line
  // reports the counts instead.
  "metrics.dropped": ["where", "op"],
} as const satisfies Record<string, readonly string[]>;

export type MetricName = keyof typeof METRICS;

/**
 * Metrics that carry several values in one point, one double each in this
 * order (Analytics Engine allows 20 a point); every other metric carries one.
 */
export const METRIC_VALUES = {
  "git.repo.storage": [
    "live_own_packs",
    "live_borrowed_packs",
    "pending_packs",
    "superseded_packs",
    "garbage_packs",
    "condemned_packs",
    "discarded_packs",
    "fetch_packs",
    "live_own_bytes",
    "live_borrowed_bytes",
    "pending_bytes",
    "superseded_bytes",
    "garbage_bytes",
    "condemned_bytes",
    "discarded_bytes",
    "fetch_bytes",
  ],
  // internal = calls to R2, D1 and Durable Objects; external = outbound fetch and Cache API calls
  // (the two subrequest budgets). The D1 statements the platform invocation ran, and the rows D1
  // reported them reading and writing, carried by its outermost measured invocation only (0 on
  // one measured inside another). active_ms = a Durable Object invocation's wall time (a proxy
  // for billed active time; the clock advances only on I/O), 0 for the Worker.
  // Verified for deployed Workers:
  // https://developers.cloudflare.com/workers/runtime-apis/performance/.
  invocation: [
    "internal",
    "external",
    "d1_statements",
    "d1_rows_read",
    "d1_rows_written",
    "active_ms",
  ],
} as const satisfies Partial<Record<MetricName, readonly string[]>>;

type MultiValueMetric = keyof typeof METRIC_VALUES;

/**
 * The value of one point: a number (1 when not given), or each named value of
 * a metric in `METRIC_VALUES` (a point of one called without them is not written).
 */
export type MetricValue<N extends MetricName> = N extends MultiValueMetric
  ? Record<(typeof METRIC_VALUES)[N][number], number>
  : number;

/**
 * Metrics whose points do not add up within an invocation (every other
 * metric is a counter: `sum`). Gauges keep their latest value; samples keep
 * one point per event, as their quantiles are queried. The Worker's request
 * count is written as its response is ready, not when a streamed body ends.
 */
export const METRIC_AGGREGATION: Partial<Record<MetricName, MetricAggregation>> = {
  "http.request": "now",
  "git.repo.storage": "last",
  invocation: "each",
  "webhooks.stage_ms": "each",
  "feed.stage_ms": "each",
  "acl.snapshot_age_ms": "each",
  "memory.share_wait_ms": "each",
  "memory.share_bytes": "each",
  "worker.cpu_ms": "each",
  "worker.wall_ms": "each",
  "metrics.dropped": "each",
};
export type MetricDimensions<N extends MetricName> = Record<(typeof METRICS)[N][number], string>;

/**
 * Metrics whose units Cloudflare bills, or that carry them (`invocation`'s D1
 * rows and active time, `http.request`'s Worker requests). Each point also
 * carries its payer, `COST_PAYER_DIMENSIONS`, after its own dimensions.
 */
export const ATTRIBUTED_METRICS: ReadonlySet<MetricName> = new Set<MetricName>([
  "http.request",
  "invocation",
  "r2.class_a",
  "r2.class_b",
  "do.request",
  "do.rows_written",
  "d1.query",
  "queue.send",
]);

export interface Metrics {
  count<N extends MetricName>(
    name: N,
    dimensions: MetricDimensions<N>,
    value?: MetricValue<N>,
  ): void;
  /** Who pays for billed points not charged otherwise (see `Invocation.payer`). */
  readonly payer?: () => CostPayer | undefined;
}

export interface MetricsOptions {
  readonly payer?: () => CostPayer | undefined;
}

/**
 * The cost counters that are also subrequests, by the per-invocation budget
 * they count against (measured on Workers Free, 2026-10-10: R2, D1 and
 * Durable Object calls share the 1,000 calls to internal services; outbound
 * fetch and the Cache API share the 50). External calls are counted where
 * they are made (`countSubrequests`), as they have no cost counter.
 */
export const SUBREQUEST_BUDGETS: Partial<Record<MetricName, SubrequestBudget>> = {
  "r2.class_a": "internal",
  "r2.class_b": "internal",
  "d1.query": "internal",
  "do.request": "internal",
};

/**
 * Metrics written to `dataset`: held and combined in the current invocation
 * (written at once there if aggregated `now`), or written at once outside
 * any. A failed write is counted, never thrown.
 */
export function createMetrics(
  dataset: AnalyticsEngineDataset,
  options: MetricsOptions = {},
): Metrics {
  const { payer } = options;
  return {
    ...(payer !== undefined && { payer }),
    count(name, dimensions, given) {
      const blobs = METRICS[name].map((key) => (dimensions as Record<string, string>)[key] ?? "");
      const doubles = doublesOf(name, given);
      if (doubles === undefined) return;
      const billed = ATTRIBUTED_METRICS.has(name);
      const invocation = currentInvocation();
      if (invocation === undefined)
        writeOutsideInvocation(dataset, {
          name,
          blobs: billed ? [...blobs, ...payerBlobs(resolvePayer(payer))] : blobs,
          doubles,
        });
      else
        invocation.record(
          dataset,
          { name, blobs, doubles, billed },
          METRIC_AGGREGATION[name] ?? "sum",
        );
      const budget = SUBREQUEST_BUDGETS[name];
      // D1's calls are counted by the bindings themselves where they count them.
      if (name === "d1.query" && invocation?.d1Counting === "binding") return;
      if (budget !== undefined) countSubrequests(budget, doubles[0]);
    },
  };
}

function doublesOf(
  name: MetricName,
  given: number | Record<string, number> | undefined,
): number[] | undefined {
  const names: readonly string[] | undefined = (
    METRIC_VALUES as Partial<Record<MetricName, readonly string[]>>
  )[name];
  if (names === undefined) return [typeof given === "number" ? given : 1];
  if (typeof given !== "object" || given === null) return undefined;
  return names.map((key) => given[key] ?? 0);
}
