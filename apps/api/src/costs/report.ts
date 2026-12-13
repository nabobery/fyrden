import type { getCostReport, getOrgCosts, Input, Output } from "@fyrden/api-contract";
import {
  type AccountCost,
  attributeCost,
  type CostLine,
  type CostReport,
  type CostResource,
  formatUsd,
  type Picodollars,
} from "@fyrden/domain/cost";
import { orgFor } from "../accounts/account.js";
import { workersPlan } from "../git/fetch/mode.js";
import { type OpContext, OperationError } from "../ops/execute.js";
import { clock } from "../services.js";
import { MEASURED_RESOURCES, readUsage } from "./usage.js";

interface MonthWindow {
  readonly month: string;
  readonly start: number;
  readonly end: number;
}

/** `month` (`YYYY-MM`, else the current one) from its first instant to its end or `now`, whichever is first. */
export function monthWindow(month: string | undefined, now: number): MonthWindow {
  const current = new Date(now).toISOString().slice(0, 7);
  const chosen = month ?? current;
  if (chosen > current)
    throw new OperationError(422, "month_in_future", `${chosen} has not started yet.`);
  const [year = 0, index = 1] = chosen.split("-").map(Number);
  return {
    month: chosen,
    start: Date.UTC(year, index - 1, 1),
    end: Math.min(Date.UTC(year, index, 1), Math.floor(now / 1000) * 1000),
  };
}

async function monthReport(ctx: OpContext, month: string | undefined) {
  const window = monthWindow(month, ctx.receivedAt ?? clock());
  let usage: Awaited<ReturnType<typeof readUsage>>;
  try {
    usage = await readUsage(ctx.env.ANALYTICS_SQL, window.start, window.end);
  } catch (error) {
    ctx.log.warn("cost_usage_unavailable", {
      error: error instanceof Error ? error.name : "unknown",
    });
    throw new OperationError(
      503,
      "cost_data_unavailable",
      "The metrics could not be read; try again later.",
    );
  }
  const report = attributeCost(workersPlan(ctx.env), usage.records);
  return {
    report,
    basis: {
      month: window.month,
      through: new Date(window.end).toISOString(),
      plan: report.plan,
      resources: [...MEASURED_RESOURCES],
      complete: usage.complete,
    },
  };
}

function lineOutput(line: CostLine) {
  return {
    total_usd: formatUsd(line.total),
    projected_usd: formatUsd(line.projected),
    by_resource: Object.fromEntries(
      Object.entries(line.byResource).map(([resource, cost]) => [resource, formatUsd(cost)]),
    ),
    provisional: line.provisional,
  };
}

const byCost =
  <T extends { readonly projected: bigint }>(key: (line: T) => string) =>
  (a: T, b: T) =>
    a.projected === b.projected ? key(a).localeCompare(key(b)) : a.projected > b.projected ? -1 : 1;

function accountOutput(line: AccountCost) {
  return {
    account: line.account,
    ...lineOutput(line),
    agents: [...line.agents]
      .map(([agent, part]) => ({ agent, ...lineOutput(part) }))
      .sort((a, b) => (a.agent ?? "").localeCompare(b.agent ?? "")),
  };
}

const NO_COST: CostLine = { byResource: {}, total: 0n, projected: 0n, provisional: false };

function addLines(a: CostLine, b: CostLine): CostLine {
  const byResource: Partial<Record<CostResource, Picodollars>> = { ...a.byResource };
  for (const [resource, cost] of Object.entries(b.byResource) as [CostResource, Picodollars][])
    byResource[resource] = (byResource[resource] ?? 0n) + cost;
  return {
    byResource,
    total: a.total + b.total,
    projected: a.projected + b.projected,
    provisional: a.provisional || b.provisional,
  };
}

/** The agents among `ids` that `account` owns. */
async function agentsOwnedBy(
  ctx: OpContext,
  account: string,
  ids: readonly string[],
): Promise<ReadonlySet<string>> {
  if (ids.length === 0) return new Set();
  ctx.metrics.count("d1.query", { db: "directory", op: "cost_agents" });
  const { results } = await ctx.env.DIRECTORY.prepare(
    `SELECT id FROM principals
     WHERE type = 'agent' AND owner_id = ? AND id IN (SELECT value FROM json_each(?))`,
  )
    .bind(account, JSON.stringify(ids))
    .all<{ id: string }>();
  return new Set(results.map((row) => row.id));
}

/**
 * `line` with every agent its account does not own folded into its
 * no-agent part: points can name another account's agent, so an account
 * sees only its own.
 */
async function ownAgentsOnly(ctx: OpContext, line: AccountCost): Promise<AccountCost> {
  const named = [...line.agents.keys()].filter((agent) => agent !== null);
  const own = await agentsOwnedBy(ctx, line.account, named);
  const agents = new Map<string | null, CostLine>();
  for (const [agent, part] of line.agents) {
    const key = agent !== null && own.has(agent) ? agent : null;
    const held = agents.get(key);
    agents.set(key, held === undefined ? part : addLines(held, part));
  }
  return { ...line, agents };
}

export async function getCostReportOperation(
  ctx: OpContext,
  input: Input<typeof getCostReport>,
): Promise<Output<typeof getCostReport>> {
  const { report, basis } = await monthReport(ctx, input.month);
  return {
    ...basis,
    usage: Object.fromEntries(MEASURED_RESOURCES.map((r) => [r, report.resources[r].units])),
    total_usd: formatUsd(report.total),
    projected_usd: formatUsd(report.projected),
    accounts: [...report.accounts.values()].sort(byCost((line) => line.account)).map(accountOutput),
    shared: sharedOutput(report),
    overhead: lineOutput(report.overhead),
    unattributed: lineOutput(report.unattributed),
  };
}

function sharedOutput(report: CostReport) {
  return [...report.shared.values()]
    .flatMap((line) =>
      line.scope.kind === "fork_network" ? [{ ...line, network: line.scope.network }] : [],
    )
    .sort(byCost((line) => line.network))
    .map((line) => ({ network: line.network, ...lineOutput(line) }));
}

export async function getOrgCostsOperation(
  ctx: OpContext,
  input: Input<typeof getOrgCosts>,
): Promise<Output<typeof getOrgCosts>> {
  const org = await orgFor(ctx, input.org, "costs:read");
  const { report, basis } = await monthReport(ctx, input.month);
  const line = report.accounts.get(org.id) ?? { ...NO_COST, account: org.id, agents: new Map() };
  return { ...basis, cost: accountOutput(await ownAgentsOnly(ctx, line)) };
}
