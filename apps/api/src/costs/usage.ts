import { METRICS, type MetricName } from "@fyrden/adapters-cloudflare/obs";
import type { CostResource, UsageBasis, UsageRecord, UsageSource } from "@fyrden/domain/cost";

/**
 * The `METRICS` dataset as the Analytics SQL binding names it. The binding
 * speaks the SQL API's dialect, not the Workers Analytics Engine SQL API's:
 * `SUM` applies each point's sample weight itself, and there is no
 * `_sample_interval` column
 * (https://developers.cloudflare.com/analytics/sql-api/datasets/#workers-analytics-engine-datasets,
 * read 2026-12-11; local workerd refuses `_sample_interval`). Unverified
 * against a deployed Worker.
 */
export const METRICS_TABLE = 'events.analyticsEngine."fyrden_metrics"';

export const USAGE_ROW_LIMIT = 10_000;

type Column = "units" | "d1_rows_read" | "d1_rows_written" | "active_ms";

interface Measure {
  readonly resource: CostResource;
  readonly column: Column;
  readonly factor: number;
  readonly basis: UsageBasis;
}

const measured = (resource: CostResource, column: Column = "units"): Measure => ({
  resource,
  column,
  factor: 1,
  basis: "measured",
});

/**
 * The billed units each metric carries (docs/operations/metrics.md).
 * Durable Object duration is the invocations' wall time, a proxy for
 * active time; a queue message is three operations (write, read, delete)
 * when it is at most 64 KB and delivered once
 * (https://developers.cloudflare.com/queues/platform/pricing/, read
 * 2026-12-11). Both are provisional.
 */
const MEASURES = {
  "http.request": [measured("worker_requests")],
  invocation: [
    measured("d1_rows_read", "d1_rows_read"),
    measured("d1_rows_written", "d1_rows_written"),
    { resource: "do_duration_ms", column: "active_ms", factor: 1, basis: "provisional" },
  ],
  "r2.class_a": [measured("r2_class_a")],
  "r2.class_b": [measured("r2_class_b")],
  "do.request": [measured("do_requests")],
  "do.rows_written": [measured("do_rows_written")],
  "queue.send": [{ resource: "queue_ops", column: "units", factor: 3, basis: "provisional" }],
} as const satisfies Partial<Record<MetricName, readonly Measure[]>>;

type UsageMetric = keyof typeof MEASURES;
const USAGE_METRICS = Object.keys(MEASURES) as UsageMetric[];

/** The resources a usage read measures; a report leaves every other resource out. */
export const MEASURED_RESOURCES: readonly CostResource[] = [
  ...new Set(Object.values(MEASURES).flatMap((m) => m.map((x: Measure) => x.resource))),
];

const quoted = (name: string) => `'${name}'`;

/** The payer blob `offset` past each metric's own dimensions (0: `payer_kind`). */
function payerBlob(offset: number): string {
  const byDimensions = new Map<number, string[]>();
  for (const name of USAGE_METRICS) {
    const count = METRICS[name].length;
    byDimensions.set(count, [...(byDimensions.get(count) ?? []), name]);
  }
  let expression = "''";
  for (const [count, names] of byDimensions)
    expression = `if(index1 IN (${names.map(quoted).join(", ")}), blob${count + 1 + offset}, ${expression})`;
  return expression;
}

/**
 * R2 Class A points that cost nothing: deletes and multipart aborts are free
 * (https://developers.cloudflare.com/r2/pricing/#free-operations, read
 * 2026-12-11) but are counted as `r2.class_a` for the subrequest budget. An
 * op so counted names itself `delete…`, `…_delete…` or `abort…`; release
 * assets' batch delete is `purge_retained`.
 */
const FREE_R2_OPS = "(blob2 LIKE '%delete%' OR blob2 LIKE 'abort%' OR blob2 = 'purge_retained')";

const USAGE_QUERY = `SELECT index1 AS metric,
  ${payerBlob(0)} AS payer_kind,
  ${payerBlob(1)} AS payer,
  ${payerBlob(2)} AS agent,
  SUM(double1) AS units,
  SUM(double4) AS d1_rows_read,
  SUM(double5) AS d1_rows_written,
  SUM(double6) AS active_ms
FROM ${METRICS_TABLE}
WHERE index1 IN (${USAGE_METRICS.map(quoted).join(", ")})
  AND NOT (index1 = 'r2.class_a' AND ${FREE_R2_OPS})
  AND timestamp >= $start AND timestamp < $end
GROUP BY metric, payer_kind, payer, agent
LIMIT ${USAGE_ROW_LIMIT + 1}`;

export type UsageSql = Pick<AnalyticsSQLBinding, "query">;

export interface UsageRead {
  readonly records: UsageRecord[];
  /** False when the usage grouped into more than `USAGE_ROW_LIMIT` rows and some were left out. */
  readonly complete: boolean;
}

function sourceOf(kind: unknown, payer: unknown, agent: unknown): UsageSource {
  const id = typeof payer === "string" && payer !== "" ? payer : undefined;
  if (kind === "account" && id !== undefined)
    return {
      kind: "account",
      account: id,
      agent: typeof agent === "string" && agent !== "" ? agent : null,
    };
  if (kind === "borrowed_pack" && id !== undefined) return { kind: "borrowed_pack", network: id };
  if (kind === "deployment") return { kind: "deployment" };
  return { kind: "unknown" };
}

/**
 * A sum the query returned, rounded to whole units: sampled sums are
 * estimates. Anything but a finite, non-negative number means the read
 * cannot be trusted.
 */
function unitsOf(value: unknown, factor: number): number {
  const n =
    typeof value === "number"
      ? value
      : typeof value === "string" && value.trim() !== ""
        ? Number(value)
        : Number.NaN;
  const units = Math.round(n * factor);
  if (!Number.isFinite(n) || n < 0 || !Number.isSafeInteger(units))
    throw new RangeError(`not a usage sum: ${JSON.stringify(value)}`);
  return units;
}

/**
 * The billed usage the metrics recorded in `[start, end)`, by payer.
 * Analytics Engine samples points, so these are estimates; they never
 * decide what an account may do. Throws when the query fails, returns a
 * sum that is not a count, or a resource's units sum past a safe integer.
 */
export async function readUsage(sql: UsageSql, start: number, end: number): Promise<UsageRead> {
  const result = await sql.query({
    query: USAGE_QUERY,
    params: { start: new Date(start).toISOString(), end: new Date(end).toISOString() },
  });
  const rows = result.data.slice(0, USAGE_ROW_LIMIT);
  const records: UsageRecord[] = [];
  const totals = new Map<CostResource, number>();
  for (const row of rows) {
    const measures: readonly Measure[] | undefined = MEASURES[row.metric as UsageMetric];
    if (measures === undefined) continue;
    const source = sourceOf(row.payer_kind, row.payer, row.agent);
    for (const { resource, column, factor, basis } of measures) {
      const units = unitsOf(row[column], factor);
      if (units === 0) continue;
      const total = (totals.get(resource) ?? 0) + units;
      if (!Number.isSafeInteger(total)) throw new RangeError(`${resource} sums past a safe count`);
      totals.set(resource, total);
      records.push({ resource, units, source, basis });
    }
  }
  return { records, complete: result.data.length <= USAGE_ROW_LIMIT };
}
