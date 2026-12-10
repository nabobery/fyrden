import type { Logger, Metrics } from "@fyrden/adapters-cloudflare/obs";
import {
  attributeCost,
  type BudgetAlert,
  type Budgets,
  type BudgetThreshold,
  budgetAlerts,
  budgetScopeKey,
  formatUsd,
  parseUsd,
} from "@fyrden/domain/cost";
import { workersPlan } from "../git/fetch/mode.js";
import { monthWindow } from "./report.js";
import { readUsage, type UsageSql } from "./usage.js";

export const BUDGETS_CRON = "1 * * * *";

const BUDGET_VARS = {
  deployment: "FYRDEN_COST_BUDGET_USD",
  account: "FYRDEN_ACCOUNT_COST_BUDGET_USD",
} as const;

const alertedKey = (scopeKey: string) => `budget:alerted:${scopeKey}`;

/**
 * The most keys one storage `get` or `put` takes
 * (https://developers.cloudflare.com/durable-objects/api/sqlite-storage-api/#asynchronous-kv-api,
 * read 2026-12-11).
 */
const STORAGE_BATCH = 128;

interface Alerted {
  readonly month: string;
  readonly threshold: BudgetThreshold;
  readonly budget: string;
}

const varOf = (env: object, name: string): unknown => (env as Record<string, unknown>)[name];

const unset = (value: unknown) => value === undefined || value === "";

export function hasBudgets(env: object): boolean {
  return Object.values(BUDGET_VARS).some((name) => !unset(varOf(env, name)));
}

export function configuredBudgets(env: object, log: Logger): Budgets {
  const read = (name: string) => {
    const value = varOf(env, name);
    if (unset(value)) return null;
    let amount = 0n;
    if (typeof value === "string")
      try {
        amount = parseUsd(value);
      } catch {
        amount = 0n;
      }
    if (amount > 0n) return amount;
    log.warn("cost_budget_invalid", { var: name });
    return null;
  };
  return { deployment: read(BUDGET_VARS.deployment), account: read(BUDGET_VARS.account) };
}

export interface BudgetCheck {
  readonly sql: UsageSql;
  readonly storage: DurableObjectStorage;
  readonly env: object;
  readonly log: Logger;
  readonly metrics: Metrics;
  readonly now: number;
}

/**
 * Checks the month so far against the budgets and logs each threshold a
 * scope reaches (`alert` `cost_budget`) once a month, and again only at a
 * budget other than the one it was last alerted at. A read that fails, or
 * returns sums that cannot be trusted, changes nothing; the next check
 * tries again.
 */
export async function checkBudgets(check: BudgetCheck): Promise<void> {
  const budgets = configuredBudgets(check.env, check.log);
  if (budgets.deployment === null && budgets.account === null) return;
  const window = monthWindow(undefined, check.now);
  let usage: Awaited<ReturnType<typeof readUsage>>;
  try {
    usage = await readUsage(check.sql, window.start, window.end);
  } catch (error) {
    check.log.warn("cost_usage_unavailable", {
      error: error instanceof Error ? error.name : "unknown",
    });
    return;
  }
  const report = attributeCost(workersPlan(check.env), usage.records);
  const reached = budgetAlerts(report, budgets, new Map());
  const alerted = new Map<string, BudgetThreshold>();
  for (let i = 0; i < reached.length; i += STORAGE_BATCH) {
    const batch = reached.slice(i, i + STORAGE_BATCH);
    const stored = await check.storage.get<Alerted>(
      batch.map((alert) => alertedKey(budgetScopeKey(alert.scope))),
    );
    for (const alert of batch) {
      const key = budgetScopeKey(alert.scope);
      const threshold = alreadyAlerted(stored.get(alertedKey(key)), window.month, alert.budget);
      if (threshold !== undefined) alerted.set(key, threshold);
    }
  }
  const alerts = budgetAlerts(report, budgets, alerted);
  for (const alert of alerts) logAlert(check.log, alert, window.month, usage.complete);
  for (let i = 0; i < alerts.length; i += STORAGE_BATCH) {
    const batch = alerts.slice(i, i + STORAGE_BATCH);
    await check.storage.put(
      Object.fromEntries(
        batch.map((alert): [string, Alerted] => [
          alertedKey(budgetScopeKey(alert.scope)),
          { month: window.month, threshold: alert.threshold, budget: formatUsd(alert.budget) },
        ]),
      ),
    );
    check.metrics.count(
      "do.rows_written",
      { class: "MaintenanceDO", op: "checkBudgets" },
      batch.length,
    );
  }
}

/**
 * The threshold `record` already alerted for `month` at `budget`. A record
 * of a later month counts as every threshold, so a check that runs late
 * never overwrites it.
 */
function alreadyAlerted(
  record: Alerted | undefined,
  month: string,
  budget: bigint,
): BudgetThreshold | undefined {
  if (record === undefined || record.month < month) return undefined;
  if (record.month > month) return 100;
  return record.budget === formatUsd(budget) ? record.threshold : undefined;
}

function logAlert(log: Logger, alert: BudgetAlert, month: string, complete: boolean): void {
  log.warn("alert", {
    alert: "cost_budget",
    scope: alert.scope.kind,
    ...(alert.scope.kind === "account" && { account: alert.scope.account }),
    month,
    threshold: alert.threshold,
    spent_usd: formatUsd(alert.spent),
    budget_usd: formatUsd(alert.budget),
    complete,
  });
}
