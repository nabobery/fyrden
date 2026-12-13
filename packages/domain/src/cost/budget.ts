import type { CostReport } from "./attribution.js";
import type { Picodollars } from "./resources.js";

export const BUDGET_THRESHOLDS = [50, 80, 100] as const;
export type BudgetThreshold = (typeof BUDGET_THRESHOLDS)[number];

/** Monthly budgets; null for none. */
export interface Budgets {
  /** The deployment's whole month: `CostReport.total`. */
  readonly deployment: Picodollars | null;
  /** Each account's own line, its agents included. */
  readonly account: Picodollars | null;
}

export type BudgetScope =
  | { readonly kind: "deployment" }
  | { readonly kind: "account"; readonly account: string };

export interface BudgetAlert {
  readonly scope: BudgetScope;
  readonly threshold: BudgetThreshold;
  readonly spent: Picodollars;
  readonly budget: Picodollars;
}

export function budgetScopeKey(scope: BudgetScope): string {
  return scope.kind === "deployment" ? "deployment" : `account:${scope.account}`;
}

/**
 * The alerts a month's report raises: for each budgeted scope, the highest
 * threshold its current charges reached, when above the one already alerted
 * this month (`alerted`, keyed by `budgetScopeKey`). The deployment comes
 * first, then accounts by id.
 */
export function budgetAlerts(
  report: CostReport,
  budgets: Budgets,
  alerted: ReadonlyMap<string, BudgetThreshold>,
): BudgetAlert[] {
  for (const budget of [budgets.deployment, budgets.account])
    if (budget !== null && budget <= 0n) throw new RangeError("a budget must be above zero");
  const spending: { scope: BudgetScope; spent: Picodollars; budget: Picodollars }[] = [];
  if (budgets.deployment !== null)
    spending.push({
      scope: { kind: "deployment" },
      spent: report.total,
      budget: budgets.deployment,
    });
  if (budgets.account !== null) {
    const budget = budgets.account;
    const ids = [...report.accounts.keys()].sort();
    for (const account of ids)
      spending.push({
        scope: { kind: "account", account },
        spent: report.accounts.get(account)?.total ?? 0n,
        budget,
      });
  }
  const alerts: BudgetAlert[] = [];
  for (const { scope, spent, budget } of spending) {
    const reached = BUDGET_THRESHOLDS.filter((t) => spent * 100n >= budget * BigInt(t)).at(-1);
    const before = alerted.get(budgetScopeKey(scope)) ?? 0;
    if (reached !== undefined && reached > before)
      alerts.push({ scope, threshold: reached, spent, budget });
  }
  return alerts;
}
