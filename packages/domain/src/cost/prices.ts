import { type CostResource, PICODOLLARS_PER_USD, type Picodollars } from "./resources.js";

export const WORKERS_PLANS = ["free", "paid"] as const;
export type WorkersPlan = (typeof WORKERS_PLANS)[number];

export interface PriceSource {
  readonly url: string;
  readonly fetched: string;
}

/** A listed price: `usd` for each `perUnits` units of the resource's own unit. */
export interface Rate {
  readonly usd: string;
  readonly perUnits: number;
}

/**
 * - `metered`: `includedPerMonth` free each billing month, then `rate`.
 *   `up_to_billing_unit` bills usage past the included amount in whole
 *   `rate.perUnits`. `not_yet_billed` is a price announced but not charged.
 * - `daily_limit`: no price; `limit` is the amount the plan includes a UTC day.
 * - `stored_bytes_cap`: no price; the bytes the plan lets the account store
 *   at once, a live limit, not a monthly unit.
 * - `not_metered`: no aggregate allowance or price on this plan.
 * - `unavailable`: the plan cannot use the resource as Fyrden would.
 */
export type ResourceTerms =
  | {
      readonly kind: "metered";
      readonly includedPerMonth: number;
      readonly rate: Rate;
      readonly rounding: "none" | "up_to_billing_unit";
      readonly billing: "active" | "not_yet_billed";
      readonly source: PriceSource;
    }
  | { readonly kind: "daily_limit"; readonly limit: number; readonly source: PriceSource }
  | {
      readonly kind: "stored_bytes_cap";
      readonly maxStoredBytes: number;
      readonly source: PriceSource;
    }
  | { readonly kind: "not_metered"; readonly source: PriceSource }
  | { readonly kind: "unavailable"; readonly source: PriceSource };

const FETCHED = "2026-12-04";
const WORKERS: PriceSource = {
  url: "https://developers.cloudflare.com/workers/platform/pricing/",
  fetched: FETCHED,
};
const DURABLE_OBJECTS: PriceSource = {
  url: "https://developers.cloudflare.com/durable-objects/platform/pricing/",
  fetched: FETCHED,
};
const R2: PriceSource = { url: "https://developers.cloudflare.com/r2/pricing/", fetched: FETCHED };
const QUEUES: PriceSource = {
  url: "https://developers.cloudflare.com/queues/platform/pricing/",
  fetched: FETCHED,
};
const ANALYTICS_ENGINE: PriceSource = {
  url: "https://developers.cloudflare.com/analytics/analytics-engine/pricing/",
  fetched: FETCHED,
};
const EMAIL_SERVICE: PriceSource = {
  url: "https://developers.cloudflare.com/email-service/platform/pricing/",
  fetched: FETCHED,
};

/**
 * Workers Logs and Traces, priced from 2026-12-01; Free stops ingesting at
 * its daily allowance until 00:00 UTC.
 */
const OBSERVABILITY: PriceSource = {
  url: "https://developers.cloudflare.com/observability/pricing/",
  fetched: "2026-12-10",
};

const MILLION = 1_000_000;
/** The pages do not define a GB; taken as 10^9 bytes (unverified). */
const GB = 1_000_000_000;
/**
 * An object's active time is billed at 128 MB, which the Durable Objects
 * page's examples convert as 0.128 GB (verified, DURABLE_OBJECTS): one GB-s
 * is 7,812.5 ms, a million GB-s 7,812,500,000 ms.
 */
const MS_PER_MILLION_GB_S = 7_812_500_000;

const metered = (
  includedPerMonth: number,
  usd: string,
  perUnits: number,
  source: PriceSource,
  rounding: "none" | "up_to_billing_unit" = "none",
  billing: "active" | "not_yet_billed" = "active",
): ResourceTerms => ({
  kind: "metered",
  includedPerMonth,
  rate: { usd, perUnits },
  rounding,
  billing,
  source,
});

const daily = (limit: number, source: PriceSource): ResourceTerms => ({
  kind: "daily_limit",
  limit,
  source,
});

/**
 * R2's free tier and rates do not depend on the Workers plan, and R2 rounds
 * usage past the free tier up to the next billing unit (R2 page). Durable
 * Objects round compute (requests, duration) up to the next billable unit
 * (DURABLE_OBJECTS); no other page states rounding.
 */
/** R2's GB-month averages daily peaks over a 30-day billing period (R2 page). */
const R2_BILLING_DAYS = 30;

const R2_TERMS = {
  r2_class_a: metered(MILLION, "4.50", MILLION, R2, "up_to_billing_unit"),
  r2_class_b: metered(10 * MILLION, "0.36", MILLION, R2, "up_to_billing_unit"),
  r2_storage_byte_days: metered(
    10 * GB * R2_BILLING_DAYS,
    "0.015",
    GB * R2_BILLING_DAYS,
    R2,
    "up_to_billing_unit",
  ),
} as const;

export const PLAN_TERMS: Readonly<
  Record<WorkersPlan, Readonly<Record<CostResource, ResourceTerms>>>
> = {
  paid: {
    worker_requests: metered(10 * MILLION, "0.30", MILLION, WORKERS),
    worker_cpu_ms: metered(30 * MILLION, "0.02", MILLION, WORKERS),
    do_requests: metered(MILLION, "0.15", MILLION, DURABLE_OBJECTS, "up_to_billing_unit"),
    do_duration_ms: metered(
      (MS_PER_MILLION_GB_S * 2) / 5,
      "12.50",
      MS_PER_MILLION_GB_S,
      DURABLE_OBJECTS,
      "up_to_billing_unit",
    ),
    do_rows_read: metered(25_000 * MILLION, "0.001", MILLION, DURABLE_OBJECTS),
    do_rows_written: metered(50 * MILLION, "1.00", MILLION, DURABLE_OBJECTS),
    do_storage_byte_months: metered(5 * GB, "0.20", GB, DURABLE_OBJECTS),
    d1_rows_read: metered(25_000 * MILLION, "0.001", MILLION, WORKERS),
    d1_rows_written: metered(50 * MILLION, "1.00", MILLION, WORKERS),
    d1_storage_byte_months: metered(5 * GB, "0.75", GB, WORKERS),
    ...R2_TERMS,
    queue_ops: metered(MILLION, "0.40", MILLION, QUEUES),
    ae_points: metered(10 * MILLION, "0.25", MILLION, ANALYTICS_ENGINE, "none", "not_yet_billed"),
    ae_reads: metered(MILLION, "1.00", MILLION, ANALYTICS_ENGINE, "none", "not_yet_billed"),
    cloudflare_email_quota_sends: metered(3_000, "0.35", 1_000, EMAIL_SERVICE),
    observability_ingest_bytes: metered(50 * GB, "0.25", GB, OBSERVABILITY),
    observability_storage_byte_months: metered(10 * GB, "0.10", GB, OBSERVABILITY),
  },
  free: {
    worker_requests: daily(100_000, WORKERS),
    /** Free limits CPU per invocation (10 ms), not in aggregate. */
    worker_cpu_ms: { kind: "not_metered", source: WORKERS },
    do_requests: daily(100_000, DURABLE_OBJECTS),
    do_duration_ms: daily((MS_PER_MILLION_GB_S * 13) / 1_000, DURABLE_OBJECTS),
    do_rows_read: daily(5 * MILLION, DURABLE_OBJECTS),
    do_rows_written: daily(100_000, DURABLE_OBJECTS),
    do_storage_byte_months: {
      kind: "stored_bytes_cap",
      maxStoredBytes: 5 * GB,
      source: DURABLE_OBJECTS,
    },
    d1_rows_read: daily(5 * MILLION, WORKERS),
    d1_rows_written: daily(100_000, WORKERS),
    d1_storage_byte_months: { kind: "stored_bytes_cap", maxStoredBytes: 5 * GB, source: WORKERS },
    ...R2_TERMS,
    queue_ops: daily(10_000, QUEUES),
    ae_points: daily(100_000, ANALYTICS_ENGINE),
    ae_reads: daily(10_000, ANALYTICS_ENGINE),
    /** Free sends only to the account's verified destination addresses. */
    cloudflare_email_quota_sends: { kind: "unavailable", source: EMAIL_SERVICE },
    observability_ingest_bytes: daily(GB / 2, OBSERVABILITY),
    /** Free keeps seven days of what it ingested, unpriced. */
    observability_storage_byte_months: { kind: "not_metered", source: OBSERVABILITY },
  },
};

const DECIMAL_USD = /^(0|[1-9][0-9]*)(?:\.([0-9]{1,12}))?$/;

/** A decimal dollar amount (`25`, `0.25`), to the picodollar at most. */
export function parseUsd(text: string): Picodollars {
  const match = DECIMAL_USD.exec(text);
  if (!match) throw new RangeError(`not a dollar amount: ${JSON.stringify(text)}`);
  const [, whole = "0", fraction = ""] = match;
  return BigInt(whole) * PICODOLLARS_PER_USD + BigInt(fraction.padEnd(12, "0"));
}

/** The shortest exact decimal dollar amount of `amount`, which `parseUsd` reads back; never below zero. */
export function formatUsd(amount: Picodollars): string {
  if (amount < 0n) throw new RangeError(`a negative amount: ${amount}`);
  const fraction = (amount % PICODOLLARS_PER_USD).toString().padStart(12, "0").replace(/0+$/, "");
  return `${amount / PICODOLLARS_PER_USD}${fraction ? `.${fraction}` : ""}`;
}

/** `units` at `rate`, rounded up to a whole picodollar. */
export function rateCost(rate: Rate, units: bigint): Picodollars {
  if (
    !DECIMAL_USD.test(rate.usd) ||
    !Number.isSafeInteger(rate.perUnits) ||
    rate.perUnits <= 0 ||
    units < 0n
  )
    throw new RangeError(`rate ${rate.usd} per ${rate.perUnits}`);
  const pico = parseUsd(rate.usd);
  const perUnits = BigInt(rate.perUnits);
  return (units * pico + perUnits - 1n) / perUnits;
}
