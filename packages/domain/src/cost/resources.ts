/**
 * The billed resources the cost model prices, each in one unit:
 * - `*_ms`: milliseconds; `do_duration_ms` is an object's active wall time,
 *   billed at 128 MB.
 * - `do_storage_byte_months` and `d1_storage_byte_months`: bytes stored,
 *   averaged over the billing month.
 * - `r2_storage_byte_days`: R2 Standard storage as the sum, over the billing
 *   period's days, of each day's peak stored bytes; R2 bills the average of
 *   daily peaks over 30 days (https://developers.cloudflare.com/r2/pricing/#storage-usage,
 *   fetched 2026-12-04). Records split across lines must sum to the
 *   deployment's own daily peaks, not to each line's peaks summed apart.
 * - `cloudflare_email_quota_sends`: Cloudflare Email Service sends that
 *   count toward its quota: accepted sends, those that later bounce
 *   included; not sends to verified destination addresses, nor sends
 *   rejected at the API (https://developers.cloudflare.com/email-service/platform/pricing/,
 *   fetched 2026-12-04).
 * - `do_requests`: billed requests, incoming WebSocket messages counted at
 *   Cloudflare's 20:1 ratio (https://developers.cloudflare.com/durable-objects/platform/pricing/#compute-billing,
 *   fetched 2026-12-04).
 * - `observability_ingest_bytes`: Workers Logs and Traces received, as
 *   uncompressed bytes. For `observability_storage_byte_months`, sum each
 *   day's maximum queryable bytes across the account for the billing cycle
 *   and divide by 30. Logs and traces share both allowances
 *   (https://developers.cloudflare.com/observability/pricing/, fetched 2026-12-13).
 * - everything else: operations, rows, requests, points or messages.
 * Names shared with CI's admission ledger mean the same units.
 */
export const COST_RESOURCES = [
  "worker_requests",
  "worker_cpu_ms",
  "do_requests",
  "do_duration_ms",
  "do_rows_read",
  "do_rows_written",
  "do_storage_byte_months",
  "d1_rows_read",
  "d1_rows_written",
  "d1_storage_byte_months",
  "r2_class_a",
  "r2_class_b",
  "r2_storage_byte_days",
  "queue_ops",
  "ae_points",
  "ae_reads",
  "cloudflare_email_quota_sends",
  "observability_ingest_bytes",
  "observability_storage_byte_months",
] as const;
export type CostResource = (typeof COST_RESOURCES)[number];

/** Units used of each resource; a resource left out was not used. */
export type Usage = Readonly<Partial<Record<CostResource, number>>>;

/** Money as a whole number of 10^-12 USD. */
export type Picodollars = bigint;
export const PICODOLLARS_PER_USD = 1_000_000_000_000n;

export function checkUnits(units: number, what: string): void {
  if (!Number.isSafeInteger(units) || units < 0) throw new RangeError(`${what}: ${units}`);
}
