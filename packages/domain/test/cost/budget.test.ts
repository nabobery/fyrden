import { describe, expect, it } from "vitest";
import { attributeCost, type UsageRecord } from "../../src/cost/attribution.js";
import { type BudgetThreshold, budgetAlerts, budgetScopeKey } from "../../src/cost/budget.js";

const usd = (dollars: number): bigint => BigInt(Math.round(dollars * 1e6)) * 1_000_000n;

const rowsCosting = (dollars: number) => 50_000_000 + dollars * 1_000_000;

const owned = (account: string, units: number): UsageRecord => ({
  resource: "d1_rows_written",
  units,
  source: { kind: "account", account, agent: null },
  basis: "measured",
});

const none = new Map<string, BudgetThreshold>();

describe("budgetAlerts", () => {
  it("alerts the deployment at the highest threshold its month's charges reached", () => {
    const report = attributeCost("paid", [owned("org_a", rowsCosting(6))]);
    expect(budgetAlerts(report, { deployment: usd(10), account: null }, none)).toEqual([
      { scope: { kind: "deployment" }, threshold: 50, spent: usd(6), budget: usd(10) },
    ]);
  });

  it("counts reaching a threshold exactly, and nothing below the first", () => {
    const budgets = { deployment: usd(10), account: null };
    const at = attributeCost("paid", [owned("org_a", rowsCosting(5))]);
    expect(budgetAlerts(at, budgets, none).map((a) => a.threshold)).toEqual([50]);
    const below = attributeCost("paid", [owned("org_a", rowsCosting(4.99))]);
    expect(budgetAlerts(below, budgets, none)).toEqual([]);
  });

  it("raises one alert for a jump past several thresholds", () => {
    const report = attributeCost("paid", [owned("org_a", rowsCosting(12))]);
    expect(budgetAlerts(report, { deployment: usd(10), account: null }, none)).toEqual([
      { scope: { kind: "deployment" }, threshold: 100, spent: usd(12), budget: usd(10) },
    ]);
  });

  it("raises a threshold once: only one above the one already alerted", () => {
    const report = attributeCost("paid", [owned("org_a", rowsCosting(8.5))]);
    const budgets = { deployment: usd(10), account: null };
    const key = budgetScopeKey({ kind: "deployment" });
    expect(budgetAlerts(report, budgets, new Map([[key, 50]])).map((a) => a.threshold)).toEqual([
      80,
    ]);
    expect(budgetAlerts(report, budgets, new Map([[key, 80]]))).toEqual([]);
    expect(budgetAlerts(report, budgets, new Map([[key, 100]]))).toEqual([]);
  });

  it("holds each account's own line to the account budget, overhead and unattributed lines to none", () => {
    const report = attributeCost("paid", [
      owned("org_b", 30_000_000),
      owned("org_a", 30_000_000),
      { ...owned("x", 40_000_000), source: { kind: "deployment" } },
      { ...owned("x", 40_000_000), source: { kind: "unknown" } },
    ]);
    const alerts = budgetAlerts(report, { deployment: null, account: usd(20) }, none);
    expect(alerts.map((a) => [budgetScopeKey(a.scope), a.threshold])).toEqual([
      ["account:org_a", 80],
      ["account:org_b", 80],
    ]);
    expect(alerts[0]?.spent).toBe(report.accounts.get("org_a")?.total);
  });

  it("puts the deployment first, then accounts in id order", () => {
    const report = attributeCost("paid", [
      owned("org_b", rowsCosting(10)),
      owned("org_a", rowsCosting(10)),
    ]);
    const alerts = budgetAlerts(report, { deployment: usd(1), account: usd(1) }, none);
    expect(alerts.map((a) => budgetScopeKey(a.scope))).toEqual([
      "deployment",
      "account:org_a",
      "account:org_b",
    ]);
  });

  it("raises nothing without budgets", () => {
    const report = attributeCost("paid", [owned("org_a", rowsCosting(100))]);
    expect(budgetAlerts(report, { deployment: null, account: null }, none)).toEqual([]);
  });

  it("refuses a budget of zero or less", () => {
    const report = attributeCost("paid", []);
    expect(() => budgetAlerts(report, { deployment: 0n, account: null }, none)).toThrow(RangeError);
    expect(() => budgetAlerts(report, { deployment: null, account: -1n }, none)).toThrow(
      RangeError,
    );
  });
});
