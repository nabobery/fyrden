import { AsyncLocalStorage } from "node:async_hooks";
import { createLogger } from "./logger.js";
import type { Metrics } from "./metrics.js";
import { type CostPayer, payerBlobs, resolvePayer } from "./payer.js";

/**
 * The two per-invocation subrequest budgets (measured on Workers Free,
 * 2026-10-10): `internal` is calls to R2, D1, Durable Objects and other
 * bindings (1,000 on Free), `external` is outbound `fetch` and Cache API
 * calls (50 on Free). Paid allows 10,000 subrequests by default, but only
 * 1,000 Cache API calls a request (verified:
 * https://developers.cloudflare.com/workers/platform/limits/, read 2026-12-16).
 */
export type SubrequestBudget = "internal" | "external";

/**
 * Analytics Engine accepts at most 250 data points per Worker invocation;
 * every `writeDataPoint` call counts, and the next one throws (verified:
 * https://developers.cloudflare.com/analytics/analytics-engine/limits/;
 * the error, "Analytics Engine write limit exceeded.", measured on a
 * deployment 2026-10-11).
 */
export const ANALYTICS_ENGINE_POINTS_PER_INVOCATION = 250;

/**
 * The data points one invocation writes at most, its `metrics.dropped`
 * point included. Proposed: kept below the platform's limit so a write
 * made some other way still fits.
 */
export const METRIC_POINT_BUDGET = 200;

/**
 * How the points of one metric with the same dimensions combine within an
 * invocation: `sum` adds the values (counters), `last` keeps the latest
 * value (gauges), `each` keeps every point (one sample per event). `now`
 * writes each point at once, outside the budget, as a write outside any
 * invocation would be, while a refusal of it is still the invocation's to report.
 */
export type MetricAggregation = "sum" | "last" | "each" | "now";

/** A data point to write: its index (the metric name), dimensions and values (its doubles). */
export interface PendingPoint {
  readonly name: string;
  readonly blobs: readonly string[];
  readonly doubles: readonly number[];
  /** A billed metric's point: its payer's blobs are added when it is written. */
  readonly billed?: boolean;
}

function writePoint(dataset: AnalyticsEngineDataset, point: PendingPoint): void {
  dataset.writeDataPoint({
    indexes: [point.name],
    blobs: [...point.blobs],
    doubles: [...point.doubles],
  });
}

export interface InvocationOptions {
  /** A Worker request or a Durable Object invocation (RPC method or alarm). */
  readonly where: "worker" | "do";
  /** The route pattern or method name: a short name from code, never a value from a request. */
  op: string;
  /** For a Durable Object: its class, to record the invocation's wall time as `invocation`'s `active_ms`. */
  readonly doClass?: string;
  readonly now?: () => number;
  /**
   * How D1 counts against the internal calls: by the `d1.query` metric
   * (`metrics`, the default), or by the bindings themselves (`binding`: an
   * invocation whose D1 bindings are all counted, see `countedD1`, each
   * execution an internal call and a batch one, whatever its metrics say).
   * One measured inside another takes the outer one's.
   */
  readonly d1Counting?: D1Counting;
}

export type D1Counting = "metrics" | "binding";

const scope = new AsyncLocalStorage<Invocation>();

const log = createLogger();

/**
 * The data points one platform invocation may still write, shared by an
 * invocation and any invocation measured inside it.
 */
export class PointBudget {
  written = 0;
  dropped = 0;
  /** The platform refused a write: nothing more is tried in this invocation. */
  refused = false;
  /** Writes the platform refused that are not reported yet. */
  refusals = 0;
  /** Invocations using this budget that have not written their points yet. */
  open = 0;

  /** Writes one point if the budget allows; a refusal or failure is counted, never thrown. */
  write(dataset: AnalyticsEngineDataset, point: PendingPoint, reserve = 1): boolean {
    if (this.refused || this.written >= METRIC_POINT_BUDGET - reserve) {
      this.dropped++;
      return false;
    }
    try {
      writePoint(dataset, point);
      this.written++;
      return true;
    } catch {
      this.#refuse();
      return false;
    }
  }

  /** Writes one point at once, outside the budget; a refusal is counted, never thrown. */
  writeNow(dataset: AnalyticsEngineDataset, point: PendingPoint): void {
    if (this.refused) {
      this.dropped++;
      return;
    }
    try {
      writePoint(dataset, point);
    } catch {
      this.#refuse();
    }
  }

  #refuse(): void {
    this.refused = true;
    this.refusals++;
    this.dropped++;
  }
}

/**
 * The subrequests one platform invocation has made so far, shared by an
 * invocation and any invocation measured inside it (the platform's budgets
 * are per invocation, however the code inside measures itself).
 */
export class SubrequestTally {
  internal = 0;
  external = 0;
  /**
   * D1 statements run (each of a batch too, though the platform counts a
   * batch as one call), counted at the binding (see `countedD1`): work that
   * runs many directory queries checks its room by them. The platform's
   * limit is the internal calls' (D1 queries among them).
   */
  d1 = 0;
  /** D1's rows read and written by them, as D1 reports each result's (none: not reported). */
  d1RowsRead = 0;
  d1RowsWritten = 0;
}

/** Points written outside any invocation that the platform refused, reported by the next invocation to end. */
let droppedOutside = 0;

/** Writes one point outside any invocation, at once; a failure is counted, never thrown. */
export function writeOutsideInvocation(dataset: AnalyticsEngineDataset, point: PendingPoint): void {
  try {
    writePoint(dataset, point);
  } catch {
    droppedOutside++;
  }
}

/**
 * One invocation's metrics. Subrequests are counted as they are made and
 * written, with its D1 totals and wall time, as one `invocation` point when it ends.
 * Every other point counted inside it, except one aggregated `now`, is held
 * and combined by metric and dimensions (see `MetricAggregation`), and
 * written once at the end, within `METRIC_POINT_BUDGET`; points over the
 * budget are dropped and counted as `metrics.dropped`. Once Analytics Engine refuses a write, the invocation
 * reports what it dropped in a log line instead (see `#reportDropped`).
 * Nothing here ever throws into the caller.
 *
 * Calls are attributed through async context, so concurrent invocations of
 * one Durable Object are counted apart. Background work that outlives the
 * response (a streamed body, `waitUntil`) holds the invocation open.
 */
export class Invocation {
  internal = 0;
  external = 0;
  /** The point budget of the platform invocation this one runs in. */
  readonly pointBudget: PointBudget;
  /** The subrequests of the platform invocation this one runs in. */
  readonly tally: SubrequestTally;
  /** How its D1 calls are counted (the outermost invocation's). */
  readonly d1Counting: D1Counting;
  readonly #metrics: Metrics;
  readonly #options: InvocationOptions;
  readonly #now: () => number;
  readonly #startedAt: number;
  readonly #held = new Map<AnalyticsEngineDataset, Map<string, PendingPoint>>();
  #heldCount = 0;
  #samples = 0;
  #holds = 1;
  #reportingDropped = false;
  /** Whether this is the platform invocation's own (not one measured inside another). */
  readonly #outermost: boolean;
  readonly #outer: Invocation | undefined;
  #payer: CostPayer | undefined;
  #metricsPayer: { readonly payer: CostPayer | undefined } | undefined;
  readonly #atEnd = new Map<string, () => void>();

  constructor(metrics: Metrics, options: InvocationOptions) {
    this.#metrics = metrics;
    this.#options = { ...options };
    this.#now = options.now ?? Date.now;
    this.#startedAt = this.#now();
    const outer = scope.getStore();
    this.pointBudget = outer?.pointBudget ?? new PointBudget();
    this.tally = outer?.tally ?? new SubrequestTally();
    this.d1Counting = outer?.d1Counting ?? options.d1Counting ?? "metrics";
    this.#outermost = outer === undefined;
    this.#outer = outer;
    this.pointBudget.open++;
  }

  /**
   * Who pays for its billed points, read as each is written: the payer
   * charged to it, else the one of the invocation it runs in, else its
   * metrics' own (read once). Changing it adds no point: held points take
   * the payer it has when they are written.
   */
  get payer(): CostPayer | undefined {
    if (this.#payer !== undefined) return this.#payer;
    const outer = this.#outer?.payer;
    if (outer !== undefined) return outer;
    this.settlePayer();
    return this.#metricsPayer?.payer;
  }

  charge(payer: CostPayer): void {
    this.#payer = payer;
  }

  /** Reads its metrics' payer now, so a later change to that payer moves none of its points. */
  settlePayer(): void {
    this.#metricsPayer ??= { payer: resolvePayer(this.#metrics.payer) };
  }

  #withPayer(point: PendingPoint, payer = this.payer): PendingPoint {
    return point.billed ? { ...point, blobs: [...point.blobs, ...payerBlobs(payer)] } : point;
  }

  get op(): string {
    return this.#options.op;
  }

  /** Renames the invocation (the route is known only after routing). */
  set op(op: string) {
    this.#options.op = op;
  }

  add(budget: SubrequestBudget, n: number): void {
    if (!(n > 0)) return;
    // Background work after the end still spends the platform's budget.
    this.tally[budget] += n;
    if (this.#holds === 0) return;
    this[budget] += n;
  }

  /**
   * Records one data point: held and combined until the invocation ends,
   * or written at once (within the budget) once it has ended.
   */
  record(
    dataset: AnalyticsEngineDataset,
    point: PendingPoint,
    aggregation: MetricAggregation,
  ): void {
    if (aggregation === "now") {
      this.pointBudget.writeNow(dataset, this.#withPayer(point));
      return;
    }
    if (this.#holds === 0) {
      // The dropped count uses the slot the budget keeps for it.
      this.pointBudget.write(dataset, this.#withPayer(point), this.#reportingDropped ? 0 : 1);
      return;
    }
    let held = this.#held.get(dataset);
    if (held === undefined) {
      held = new Map();
      this.#held.set(dataset, held);
    }
    const key =
      aggregation === "each"
        ? `#${this.#samples++}`
        : `${point.name}\u0000${point.blobs.join("\u0000")}`;
    const existing = held.get(key);
    if (existing !== undefined) {
      held.set(key, {
        ...existing,
        doubles:
          aggregation === "sum"
            ? point.doubles.map((d, i) => (existing.doubles[i] ?? 0) + d)
            : point.doubles,
      });
      return;
    }
    // Held points are bounded: past the budget they could never be written.
    if (this.#heldCount >= METRIC_POINT_BUDGET) {
      this.pointBudget.dropped++;
      return;
    }
    this.#heldCount++;
    held.set(key, point);
  }

  /**
   * Runs `fn` once when the invocation ends, before its points are written
   * (a gauge measured once however often its subject changed). A second
   * call with the same key replaces the first; once ended, `fn` runs now.
   * Errors from `fn` are ignored: it must handle its own.
   */
  atEnd(key: string, fn: () => void): void {
    if (this.#holds === 0) runIgnoringErrors(fn);
    else this.#atEnd.set(key, fn);
  }

  /** Runs `fn` as part of this invocation: every call it makes is counted here. */
  run<R>(fn: () => R): R {
    return scope.run(this, fn);
  }

  /** Keeps the invocation open until the returned function is called (once). */
  hold(): () => void {
    if (this.#holds === 0) return () => {};
    this.#holds++;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.#release();
    };
  }

  /** The invocation's own work is done; it is written once no hold remains. */
  end(): void {
    this.#release();
  }

  #release(): void {
    if (this.#holds === 0) return;
    if (--this.#holds > 0) return;
    // Written inside the invocation's own context, so a dataset can tell
    // which invocation a point belongs to.
    scope.run(this, () => this.#flush());
  }

  #flush(): void {
    const { where, op, doClass } = this.#options;
    const atEnd = [...this.#atEnd.values()];
    this.#atEnd.clear();
    for (const fn of atEnd) runIgnoringErrors(fn);
    // The invocation's own point first: it is written at once now. The D1
    // totals are the platform invocation's, so only its outermost one carries them.
    const values = {
      internal: this.internal,
      external: this.external,
      d1_statements: this.#outermost ? this.tally.d1 : 0,
      d1_rows_read: this.#outermost ? this.tally.d1RowsRead : 0,
      d1_rows_written: this.#outermost ? this.tally.d1RowsWritten : 0,
      active_ms: doClass === undefined ? 0 : Math.max(0, this.#now() - this.#startedAt),
    };
    if (doClass !== undefined || Object.values(values).some((v) => v > 0))
      this.#metrics.count("invocation", { where, op, class: doClass ?? "" }, values);
    const budget = this.pointBudget;
    const payer = this.payer;
    for (const [dataset, held] of this.#held) {
      for (const point of held.values()) budget.write(dataset, this.#withPayer(point, payer));
    }
    this.#held.clear();
    this.#heldCount = 0;
    // The last invocation of the budget to finish reports what was dropped.
    if (--budget.open > 0) return;
    this.#reportDropped(where, op);
  }

  /**
   * Reports the points not written: as a `metrics.dropped` point while
   * Analytics Engine accepts writes, or, once it has refused one (here, or
   * outside any invocation since the last report), as one log line, since
   * the dataset that refused would likely refuse the report too.
   */
  #reportDropped(where: InvocationOptions["where"], op: string): void {
    const budget = this.pointBudget;
    const report = { refused: budget.refusals, dropped: budget.dropped, outside: droppedOutside };
    if (report.dropped + report.outside === 0) return;
    budget.dropped = 0;
    budget.refusals = 0;
    droppedOutside = 0;
    if (report.refused === 0 && report.outside === 0) {
      this.#reportingDropped = true;
      try {
        this.#metrics.count("metrics.dropped", { where, op }, report.dropped);
      } finally {
        this.#reportingDropped = false;
      }
      if (budget.refusals === 0) return;
      report.refused += budget.refusals;
      report.dropped += budget.dropped;
      budget.dropped = 0;
      budget.refusals = 0;
    }
    log.warn("metrics refused", { where, op, ...report });
  }
}

function runIgnoringErrors(fn: () => void): void {
  try {
    fn();
  } catch {
    // The caller's work is done; a failure here must not fail it.
  }
}

/** Runs `fn` when the current invocation ends (see `Invocation.atEnd`), or now outside one. */
export function atInvocationEnd(key: string, fn: () => void): void {
  const invocation = scope.getStore();
  if (invocation === undefined) runIgnoringErrors(fn);
  else invocation.atEnd(key, fn);
}

export function currentInvocation(): Invocation | undefined {
  return scope.getStore();
}

/** Charges the current invocation's billed points to `payer` (see `Invocation.payer`); none outside one. */
export function chargeInvocation(payer: CostPayer): void {
  scope.getStore()?.charge(payer);
}

/** Settles the current invocation's payer (see `Invocation.settlePayer`); nothing outside one. */
export function settleInvocationPayer(): void {
  scope.getStore()?.settlePayer();
}

/** D1's reported rows the invocation the caller runs in has read and written so far (none outside any). */
export function d1RowsRun(): { readonly read: number; readonly written: number } {
  const tally = scope.getStore()?.tally;
  return { read: tally?.d1RowsRead ?? 0, written: tally?.d1RowsWritten ?? 0 };
}

/** D1 statements the platform invocation the caller runs in has run (0 outside any). */
export function d1StatementsRun(): number {
  return scope.getStore()?.tally.d1 ?? 0;
}

/** Adds D1's reported rows of a result (`meta.rows_read`, `meta.rows_written`) to the tally. */
export function countD1Rows(
  meta: { rows_read?: unknown; rows_written?: unknown } | undefined,
): void {
  const invocation = scope.getStore();
  if (!invocation || !meta) return;
  if (typeof meta.rows_read === "number") invocation.tally.d1RowsRead += meta.rows_read;
  if (typeof meta.rows_written === "number") invocation.tally.d1RowsWritten += meta.rows_written;
}

/**
 * Counts one D1 execution of `n` statements (a batch, or one statement) in
 * the current invocation (none: not counted): its statements, and, where
 * the bindings count (`binding`), its internal call.
 */
export function countD1Statements(n = 1): void {
  const invocation = scope.getStore();
  if (!invocation) return;
  invocation.tally.d1 += n;
  if (invocation.d1Counting === "binding") invocation.add("internal", 1);
}

/** Counts `n` calls against `budget` in the current invocation (none: not counted). */
export function countSubrequests(budget: SubrequestBudget, n = 1): void {
  scope.getStore()?.add(budget, n);
}

/**
 * Admits one optional external call (a Cache API match or put) while the
 * platform invocation the caller runs in has made fewer than `limit`
 * external calls, whoever made them (other cache tiers, outbound fetches),
 * and counts it. A fresh cache tier per phase or job therefore cannot reset
 * the allowance within one invocation. Outside any invocation the caller's
 * own count, `ownCalls`, stands in.
 */
export function admitExternalCall(limit: number, ownCalls: number): boolean {
  const made = scope.getStore()?.tally.external ?? ownCalls;
  if (made >= limit) return false;
  countSubrequests("external");
  return true;
}

/** Runs `fn` as a new invocation and writes its counts when it settles. */
export async function measureInvocation<R>(
  metrics: Metrics,
  options: InvocationOptions,
  fn: () => R | Promise<R>,
): Promise<R> {
  const invocation = new Invocation(metrics, options);
  try {
    return await invocation.run(fn);
  } finally {
    invocation.end();
  }
}
