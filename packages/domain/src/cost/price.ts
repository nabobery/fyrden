import { PLAN_TERMS, rateCost, type WorkersPlan } from "./prices.js";
import {
  COST_RESOURCES,
  type CostResource,
  checkUnits,
  type Picodollars,
  type Usage,
} from "./resources.js";

export interface ResourceCost {
  readonly units: number;
  /** Units charged for: past the included amount, rounded where the plan rounds. */
  readonly billableUnits: number;
  /** At the listed rate, whether or not it is charged yet (`billing`). */
  readonly cost: Picodollars;
  readonly billing: "active" | "not_yet_billed" | "none";
}

export interface MonthCost {
  readonly byResource: Readonly<Record<CostResource, ResourceCost>>;
  /** Current charges: resources billed now. */
  readonly total: Picodollars;
  /** `total` plus prices announced but not yet billed. */
  readonly projected: Picodollars;
}

/**
 * The cost of one billing month's usage, the plan's monthly included amounts
 * applied. Included amounts belong to the Cloudflare billing account, and
 * D1 storage is the sum of the account's databases, so `usage` must be the
 * whole account's; for a deployment sharing its account with other
 * workloads the result is an estimate that gives the deployment the
 * account's included amounts to itself. Workers Free's daily limits carry
 * no price, so their usage costs nothing here; `dayLimitExcess` checks them
 * a day at a time.
 */
export function monthCost(plan: WorkersPlan, usage: Usage): MonthCost {
  const byResource = {} as Record<CostResource, ResourceCost>;
  let total = 0n;
  let projected = 0n;
  for (const resource of COST_RESOURCES) {
    const units = usage[resource] ?? 0;
    checkUnits(units, resource);
    const terms = PLAN_TERMS[plan][resource];
    if (terms.kind !== "metered") {
      byResource[resource] = { units, billableUnits: 0, cost: 0n, billing: "none" };
      continue;
    }
    const past = BigInt(Math.max(0, units - terms.includedPerMonth));
    const unit = BigInt(terms.rate.perUnits);
    const billable =
      terms.rounding === "up_to_billing_unit" ? ((past + unit - 1n) / unit) * unit : past;
    const cost = rateCost(terms.rate, billable);
    byResource[resource] = { units, billableUnits: Number(billable), cost, billing: terms.billing };
    projected += cost;
    if (terms.billing === "active") total += cost;
  }
  return { byResource, total, projected };
}

/**
 * Usage at the plan's listed rates, with no included amount and no rounding
 * to billing units; each resource's cost is rounded up to a whole picodollar.
 */
export function listCost(plan: WorkersPlan, usage: Usage): Picodollars {
  let total = 0n;
  for (const resource of COST_RESOURCES) {
    const units = usage[resource] ?? 0;
    checkUnits(units, resource);
    const terms = PLAN_TERMS[plan][resource];
    if (terms.kind === "metered") total += rateCost(terms.rate, BigInt(units));
  }
  return total;
}

/** For one UTC day's usage: each daily limit it passes, and by how many units. */
export function dayLimitExcess(
  plan: WorkersPlan,
  dayUsage: Usage,
): Partial<Record<CostResource, number>> {
  const excess: Partial<Record<CostResource, number>> = {};
  for (const resource of COST_RESOURCES) {
    const units = dayUsage[resource] ?? 0;
    checkUnits(units, resource);
    const terms = PLAN_TERMS[plan][resource];
    if (terms.kind === "daily_limit" && units > terms.limit) excess[resource] = units - terms.limit;
  }
  return excess;
}
