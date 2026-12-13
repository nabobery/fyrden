import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { formatUsd, PLAN_TERMS, parseUsd, rateCost, WORKERS_PLANS } from "../../src/cost/prices.js";
import { COST_RESOURCES } from "../../src/cost/resources.js";

describe("plan terms", () => {
  it("names terms for every resource on every plan, each with a pricing page and fetch date", () => {
    for (const plan of WORKERS_PLANS) {
      for (const resource of COST_RESOURCES) {
        const terms = PLAN_TERMS[plan][resource];
        expect(terms.source.url).toMatch(/^https:\/\/developers\.cloudflare\.com\/.+\/$/);
        expect(terms.source.fetched).toMatch(/^2026-12-(04|10)$/);
      }
    }
  });

  it("prices each rate's own unit count at exactly its listed price", () => {
    for (const plan of WORKERS_PLANS) {
      for (const resource of COST_RESOURCES) {
        const terms = PLAN_TERMS[plan][resource];
        if (terms.kind !== "metered") continue;
        const listed = BigInt(Math.round(Number(terms.rate.usd) * 1e6)) * 1_000_000n;
        expect(rateCost(terms.rate, BigInt(terms.rate.perUnits)), `${plan} ${resource}`).toBe(
          listed,
        );
      }
    }
  });

  it("holds the Paid figures the pricing pages state", () => {
    const paid = PLAN_TERMS.paid;
    expect(paid.worker_requests).toMatchObject({
      kind: "metered",
      includedPerMonth: 10_000_000,
      rate: { usd: "0.30", perUnits: 1_000_000 },
    });
    expect(paid.do_duration_ms).toMatchObject({
      kind: "metered",
      includedPerMonth: 3_125_000_000,
      rounding: "up_to_billing_unit",
    });
    const duration = paid.do_duration_ms;
    expect(duration.kind === "metered" && rateCost(duration.rate, 1n)).toBe(1_600n);
    expect(paid.d1_rows_read).toMatchObject({ includedPerMonth: 25_000_000_000, rounding: "none" });
    expect(paid.r2_class_b).toMatchObject({
      includedPerMonth: 10_000_000,
      rounding: "up_to_billing_unit",
    });
    expect(paid.r2_storage_byte_days).toMatchObject({
      includedPerMonth: 300_000_000_000,
      rate: { usd: "0.015", perUnits: 30_000_000_000 },
      rounding: "up_to_billing_unit",
    });
    expect(paid.ae_points).toMatchObject({ kind: "metered", billing: "not_yet_billed" });
    expect(paid.cloudflare_email_quota_sends).toMatchObject({
      kind: "metered",
      includedPerMonth: 3_000,
      rate: { usd: "0.35", perUnits: 1_000 },
    });
  });

  it("prices Workers Logs and Traces as Cloudflare Observability's shared ingestion and storage", () => {
    const source = {
      url: "https://developers.cloudflare.com/observability/pricing/",
      fetched: "2026-12-10",
    };
    expect(PLAN_TERMS.paid.observability_ingest_bytes).toEqual({
      kind: "metered",
      includedPerMonth: 50_000_000_000,
      rate: { usd: "0.25", perUnits: 1_000_000_000 },
      rounding: "none",
      billing: "active",
      source,
    });
    expect(PLAN_TERMS.paid.observability_storage_byte_months).toEqual({
      kind: "metered",
      includedPerMonth: 10_000_000_000,
      rate: { usd: "0.10", perUnits: 1_000_000_000 },
      rounding: "none",
      billing: "active",
      source,
    });
    expect(PLAN_TERMS.free.observability_ingest_bytes).toEqual({
      kind: "daily_limit",
      limit: 500_000_000,
      source,
    });
    expect(PLAN_TERMS.free.observability_storage_byte_months).toEqual({
      kind: "not_metered",
      source,
    });
  });

  it("gives Workers Free limits, not prices, outside R2", () => {
    const free = PLAN_TERMS.free;
    expect(free.do_rows_written).toMatchObject({ kind: "daily_limit", limit: 100_000 });
    expect(free.do_duration_ms).toMatchObject({ kind: "daily_limit", limit: 101_562_500 });
    expect(free.d1_storage_byte_months).toEqual({
      kind: "stored_bytes_cap",
      maxStoredBytes: 5_000_000_000,
      source: PLAN_TERMS.free.d1_rows_read.source,
    });
    expect(free.do_storage_byte_months).toMatchObject({
      kind: "stored_bytes_cap",
      maxStoredBytes: 5_000_000_000,
    });
    expect(free.worker_cpu_ms.kind).toBe("not_metered");
    expect(free.cloudflare_email_quota_sends.kind).toBe("unavailable");
    expect(free.r2_class_a).toEqual(PLAN_TERMS.paid.r2_class_a);
  });
});

describe("parseUsd and formatUsd", () => {
  const usd = (dollars: number): bigint => BigInt(Math.round(dollars * 1e6)) * 1_000_000n;

  it("reads a decimal dollar amount to the picodollar", () => {
    expect(parseUsd("25")).toBe(usd(25));
    expect(parseUsd("0.5")).toBe(usd(0.5));
    expect(parseUsd("0.000000000001")).toBe(1n);
  });

  it.each(["", "-1", "1e3", "01", "1.", "1.0000000000001", " 5"])("refuses %j", (text) => {
    expect(() => parseUsd(text)).toThrow(RangeError);
  });

  it("writes the shortest exact decimal, which reads back the same", () => {
    expect(formatUsd(0n)).toBe("0");
    expect(formatUsd(usd(7))).toBe("7");
    expect(formatUsd(usd(6.25))).toBe("6.25");
    expect(formatUsd(1n)).toBe("0.000000000001");
    expect(parseUsd(formatUsd(parseUsd("1234.5678")))).toBe(parseUsd("1234.5678"));
  });

  it("reads back every amount it writes", () => {
    fc.assert(
      fc.property(fc.bigInt({ min: 0n, max: 10n ** 24n }), (amount) => {
        expect(parseUsd(formatUsd(amount))).toBe(amount);
      }),
    );
  });

  it("refuses to write a negative amount", () => {
    expect(() => formatUsd(-1n)).toThrow(RangeError);
  });
});
