import { describe, expect, it } from "vitest";
import { dayLimitExcess, listCost, monthCost } from "../../src/cost/price.js";

const usd = (dollars: number): bigint => BigInt(Math.round(dollars * 1e6)) * 1_000_000n;
const GB = 1_000_000_000;
const SECOND_MS = 1_000;

describe("monthCost on Workers Paid, against the pricing pages' examples", () => {
  it("prices Workers requests and CPU past the included amounts", () => {
    const cost = monthCost("paid", { worker_requests: 15_000_000, worker_cpu_ms: 7 * 15_000_000 });
    expect(cost.byResource.worker_requests.cost).toBe(usd(1.5));
    expect(cost.byResource.worker_cpu_ms.cost).toBe(usd(1.5));
    expect(cost.total).toBe(usd(3));

    const busy = monthCost("paid", { worker_requests: 100_000_000, worker_cpu_ms: 700_000_000 });
    expect(busy.byResource.worker_requests.cost).toBe(usd(27));
    expect(busy.byResource.worker_cpu_ms.cost).toBe(usd(13.4));
  });

  it("prices Workers Logs and Traces past the shared allowances, as the Observability page's example", () => {
    // 75 GB ingested at a steady rate over a cycle, kept seven days: 17.5 GB-month stored.
    const cost = monthCost("paid", {
      observability_ingest_bytes: 75 * GB,
      observability_storage_byte_months: 17.5 * GB,
    });
    expect(cost.byResource.observability_ingest_bytes.cost).toBe(usd(6.25));
    expect(cost.byResource.observability_storage_byte_months.cost).toBe(usd(0.75));
    expect(cost.total).toBe(usd(7));
  });

  it("rounds Durable Object requests and duration up to the next million", () => {
    const one = monthCost("paid", {
      do_requests: 1_500_000,
      do_duration_ms: 1_000_000 * SECOND_MS,
    });
    expect(one.byResource.do_requests).toMatchObject({ billableUnits: 1_000_000, cost: usd(0.15) });
    expect(one.byResource.do_duration_ms.cost).toBe(0n);

    const two = monthCost("paid", {
      do_requests: 3_750_000,
      do_duration_ms: 86_400_000 * SECOND_MS,
    });
    expect(two.byResource.do_requests.cost).toBe(usd(0.45));
    expect(two.byResource.do_duration_ms.cost).toBe(usd(137.5));
  });

  it("prices R2 storage and operations, rounding up to the billing unit", () => {
    const standard = monthCost("paid", {
      r2_storage_byte_days: 1_000 * GB * 30,
      r2_class_b: 1_000_000,
    });
    expect(standard.byResource.r2_storage_byte_days.cost).toBe(usd(14.85));
    expect(standard.byResource.r2_class_b.cost).toBe(0n);

    const assets = monthCost("paid", { r2_class_b: 300_000_000 });
    expect(assets.byResource.r2_class_b.cost).toBe(usd(104.4));

    const justOver = monthCost("paid", {
      r2_class_a: 2_000_001,
      r2_storage_byte_days: 11 * GB * 30 + 1,
    });
    expect(justOver.byResource.r2_class_a).toMatchObject({
      billableUnits: 2_000_000,
      cost: usd(9),
    });
    expect(justOver.byResource.r2_storage_byte_days.cost).toBe(usd(0.03));
  });

  it("bills R2 storage on the sum of daily peaks, a byte-day past the free tier costing a whole GB-month", () => {
    expect(monthCost("paid", { r2_storage_byte_days: 300_000_000_000 }).total).toBe(0n);
    const past = monthCost("paid", { r2_storage_byte_days: 300_000_000_001 });
    expect(past.byResource.r2_storage_byte_days).toMatchObject({
      billableUnits: 30_000_000_000,
      cost: usd(0.015),
    });
  });

  it("prices Queues operations without rounding", () => {
    expect(monthCost("paid", { queue_ops: 90_000_000 }).total).toBe(usd(35.6));
    expect(monthCost("paid", { queue_ops: 600_000_000 }).total).toBe(usd(239.6));
  });

  it("prices D1 and Durable Object rows and storage", () => {
    const cost = monthCost("paid", {
      d1_rows_written: 51_000_000,
      d1_rows_read: 26_000_000_000,
      d1_storage_byte_months: 6 * GB,
      do_rows_written: 50_500_000,
      do_storage_byte_months: 7 * GB,
    });
    expect(cost.byResource.d1_rows_written.cost).toBe(usd(1));
    expect(cost.byResource.d1_rows_read.cost).toBe(usd(1));
    expect(cost.byResource.d1_storage_byte_months.cost).toBe(usd(0.75));
    expect(cost.byResource.do_rows_written.cost).toBe(usd(0.5));
    expect(cost.byResource.do_storage_byte_months.cost).toBe(usd(0.4));
  });

  it("prices Analytics Engine as announced, in the projection but not in current charges", () => {
    const cost = monthCost("paid", { ae_points: 11_000_000, ae_reads: 2_000_000 });
    expect(cost.byResource.ae_points).toMatchObject({ cost: usd(0.25), billing: "not_yet_billed" });
    expect(cost.byResource.ae_reads).toMatchObject({ cost: usd(1), billing: "not_yet_billed" });
    expect(cost.byResource.worker_requests.billing).toBe("active");
    expect(cost.total).toBe(0n);
    expect(cost.projected).toBe(usd(1.25));
  });

  it("prices Cloudflare Email Service sends past 3,000 a month", () => {
    expect(monthCost("paid", { cloudflare_email_quota_sends: 5_000 }).total).toBe(usd(0.7));
  });

  it("refuses usage that is not a whole, non-negative, safe number", () => {
    for (const bad of [
      -1,
      0.5,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.MAX_SAFE_INTEGER + 1,
    ]) {
      expect(() => monthCost("paid", { worker_requests: bad })).toThrow(RangeError);
    }
  });
});

describe("monthCost on Workers Free", () => {
  it("charges nothing for limited resources, whatever the usage", () => {
    const cost = monthCost("free", {
      worker_requests: 10_000_000,
      do_rows_written: 9_000_000,
      d1_rows_read: 900_000_000,
      queue_ops: 1_000_000,
      ae_points: 9_000_000,
    });
    expect(cost.total).toBe(0n);
    expect(cost.byResource.do_rows_written.billing).toBe("none");
  });

  it("still prices R2 past its free tier", () => {
    expect(monthCost("free", { r2_class_b: 300_000_000 }).total).toBe(usd(104.4));
  });
});

describe("dayLimitExcess", () => {
  it("names each Free daily limit a day's usage passes, by how much", () => {
    expect(
      dayLimitExcess("free", {
        do_rows_written: 150_000,
        d1_rows_written: 100_000,
        worker_requests: 100_001,
      }),
    ).toEqual({ do_rows_written: 50_000, worker_requests: 1 });
  });

  it("finds a Free day past Observability's daily ingestion, where Cloudflare stops ingesting", () => {
    expect(dayLimitExcess("free", { observability_ingest_bytes: 0.5 * GB + 1 })).toEqual({
      observability_ingest_bytes: 1,
    });
    expect(dayLimitExcess("free", { observability_ingest_bytes: 0.5 * GB })).toEqual({});
  });

  it("finds none on Paid, which has no daily limits", () => {
    expect(dayLimitExcess("paid", { do_rows_written: 10_000_000 })).toEqual({});
  });
});

describe("listCost against the activity feed's reference points (list prices, no included usage)", () => {
  const feedEvents = (
    events: number,
    recipients: number,
    rowsPerItem: number,
    eventsPerItem: number,
  ) => ({
    do_requests: events * recipients,
    do_rows_written: events * recipients * (rowsPerItem + 2 / eventsPerItem),
  });

  it("costs about $12.5 per million events at 3 recipients", () => {
    expect(listCost("paid", feedEvents(1_000_000, 3, 3, 2))).toBe(usd(12.45));
  });

  it("costs about $52 per million events at 10 recipients", () => {
    expect(listCost("paid", feedEvents(1_000_000, 10, 3, 1))).toBe(usd(51.5));
  });

  it("costs about $900 a month for a busy repository pushed naively, about $9 with digests", () => {
    const naiveRowsPerDay = 10_000 * 1_000 * 3;
    expect(listCost("paid", { do_rows_written: naiveRowsPerDay * 30 })).toBe(usd(900));
    const digestRowsPerDay = 96 * 1_000 * 3;
    const digest = listCost("paid", { do_rows_written: digestRowsPerDay * 30 });
    expect(digest).toBe(usd(8.64));
  });
});
