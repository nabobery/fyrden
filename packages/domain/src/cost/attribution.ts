import { monthCost, type ResourceCost } from "./price.js";
import type { WorkersPlan } from "./prices.js";
import { COST_RESOURCES, type CostResource, checkUnits, type Picodollars } from "./resources.js";

/**
 * Where usage came from, as recorded:
 * - `account`: a resource the account owns, or a sub-operation acting on it;
 *   `agent` is the acting agent (null for none or unknown) and never pays.
 * - `borrowed_pack`: storage a fork borrows from its network.
 * - `joint`: one operation acting on several accounts.
 * - `deployment`: the deployment's own work (crons, sweeps, unauthenticated
 *   requests, the web Worker, logs).
 * - `unknown`: no account recorded.
 */
export type UsageSource =
  | { readonly kind: "account"; readonly account: string; readonly agent: string | null }
  | { readonly kind: "borrowed_pack"; readonly network: string }
  | { readonly kind: "joint"; readonly accounts: readonly string[] }
  | { readonly kind: "deployment" }
  | { readonly kind: "unknown" };

/** `provisional`: the units are estimated from proposed figures, not measured. */
export type UsageBasis = "measured" | "provisional";

export interface UsageRecord {
  readonly resource: CostResource;
  readonly units: number;
  readonly source: UsageSource;
  readonly basis: UsageBasis;
}

export type SharedScope =
  | { readonly kind: "fork_network"; readonly network: string }
  | { readonly kind: "accounts"; readonly accounts: readonly string[] };

export interface CostLine {
  /** Each resource's cost at its listed rate, not-yet-billed prices included. */
  readonly byResource: Readonly<Partial<Record<CostResource, Picodollars>>>;
  /** Current charges: `byResource` over resources billed now. */
  readonly total: Picodollars;
  /** All of `byResource`, prices announced but not yet billed included. */
  readonly projected: Picodollars;
  /** Some of the line's own usage is provisional; see `CostReport.provisionalResources`. */
  readonly provisional: boolean;
}

export interface AccountCost extends CostLine {
  readonly account: string;
  /** Sums to the account's line; the null key is usage with no agent recorded. */
  readonly agents: ReadonlyMap<string | null, CostLine>;
}

export interface SharedCost extends CostLine {
  readonly scope: SharedScope;
}

/**
 * The month's cost split into four disjoint lines that sum to `total` (and
 * to `projected`). The dashboard's overhead is `overhead` plus
 * `unattributed`. Each line carries the cost of its own usage only, but
 * under the usage-share rule (`attributeCost`) every line's share depends
 * on the total usage of each resource.
 */
export interface CostReport {
  readonly plan: WorkersPlan;
  readonly resources: Readonly<Record<CostResource, ResourceCost>>;
  readonly accounts: ReadonlyMap<string, AccountCost>;
  /** Keyed by `sharedKey(scope)`. */
  readonly shared: ReadonlyMap<string, SharedCost>;
  readonly unattributed: CostLine;
  readonly overhead: CostLine;
  readonly total: Picodollars;
  readonly projected: Picodollars;
  /** Resources whose total includes provisional units, so every line's cost of them rests on estimates. */
  readonly provisionalResources: ReadonlySet<CostResource>;
}

/** The key of a shared line, one per scope: an accounts scope's ids in any order and repeated give one key. */
export function sharedKey(scope: SharedScope): string {
  return scope.kind === "fork_network"
    ? JSON.stringify(["fork_network", scope.network])
    : JSON.stringify(["accounts", ...normalAccounts(scope.accounts)]);
}

const normalAccounts = (accounts: readonly string[]): string[] => [...new Set(accounts)].sort();

type Payer =
  | { readonly kind: "account"; readonly account: string; readonly agent: string | null }
  | { readonly kind: "shared"; readonly scope: SharedScope }
  | { readonly kind: "unattributed" }
  | { readonly kind: "overhead" };

function payerOf(source: UsageSource): Payer {
  switch (source.kind) {
    case "account":
      return source;
    case "borrowed_pack":
      return { kind: "shared", scope: { kind: "fork_network", network: source.network } };
    case "joint": {
      const accounts = normalAccounts(source.accounts);
      const [only] = accounts;
      if (only === undefined) throw new RangeError("joint usage names no account");
      if (accounts.length === 1) return { kind: "account", account: only, agent: null };
      return { kind: "shared", scope: { kind: "accounts", accounts } };
    }
    case "deployment":
      return { kind: "overhead" };
    case "unknown":
      return { kind: "unattributed" };
  }
}

const lineKey = (payer: Payer): string => {
  switch (payer.kind) {
    case "account":
      return JSON.stringify(["account", payer.account]);
    case "shared":
      return JSON.stringify(["shared", sharedKey(payer.scope)]);
    default:
      return JSON.stringify([payer.kind]);
  }
};

type Units = Partial<Record<CostResource, number>>;

interface Part {
  readonly units: Units;
  provisional: boolean;
}

/** A top-level line; an account's parts are its agents, every other line has one part. */
interface Bucket {
  readonly payer: Payer;
  readonly units: Units;
  readonly parts: Map<string | null, Part>;
}

const addUnits = (units: Units, resource: CostResource, n: number): void => {
  units[resource] = (units[resource] ?? 0) + n;
};

/**
 * Prices the month's usage as one account's (see `monthCost`'s
 * precondition), then splits each resource's cost by usage share: among the
 * account, shared, unattributed and overhead lines in proportion to their
 * units of it, then each account's fixed share among its agents the same
 * way. Every split is exact to the picodollar (largest remainder).
 */
export function attributeCost(plan: WorkersPlan, records: readonly UsageRecord[]): CostReport {
  const buckets = new Map<string, Bucket>();
  const usage: Units = {};
  const provisionalResources = new Set<CostResource>();
  for (const record of records) {
    checkUnits(record.units, record.resource);
    const payer = payerOf(record.source);
    const key = lineKey(payer);
    const bucket = buckets.get(key) ?? { payer, units: {}, parts: new Map() };
    buckets.set(key, bucket);
    const partKey = payer.kind === "account" ? payer.agent : null;
    const part = bucket.parts.get(partKey) ?? { units: {}, provisional: false };
    bucket.parts.set(partKey, part);
    addUnits(bucket.units, record.resource, record.units);
    addUnits(part.units, record.resource, record.units);
    part.provisional ||= record.basis === "provisional";
    addUnits(usage, record.resource, record.units);
    if (record.basis === "provisional" && record.units > 0)
      provisionalResources.add(record.resource);
  }

  const month = monthCost(plan, usage);
  const billedNow = (resource: CostResource) => month.byResource[resource].billing === "active";
  const ordered = [...buckets.entries()].sort(([a], [b]) => compare(a, b)).map(([, b]) => b);
  const bucketCosts = shareByUsage(
    ordered.map((b) => b.units),
    (resource) => month.byResource[resource].cost,
  );

  const accounts = new Map<string, AccountCost>();
  const shared = new Map<string, SharedCost>();
  const rest: { unattributed: CostLine[]; overhead: CostLine[] } = {
    unattributed: [],
    overhead: [],
  };
  ordered.forEach((bucket, i) => {
    const bucketCost = bucketCosts[i] ?? {};
    const parts = [...bucket.parts.entries()].sort(([a], [b]) => compareAgents(a, b));
    const partCosts = shareByUsage(
      parts.map(([, part]) => part.units),
      (resource) => bucketCost[resource] ?? 0n,
    );
    const lines = parts.map(
      ([agent, part], j) =>
        [agent, lineOf(partCosts[j] ?? {}, part.provisional, billedNow)] as const,
    );
    const line = sumLines(
      lines.map(([, l]) => l),
      billedNow,
    );
    const { payer } = bucket;
    switch (payer.kind) {
      case "account":
        accounts.set(payer.account, { ...line, account: payer.account, agents: new Map(lines) });
        break;
      case "shared":
        shared.set(sharedKey(payer.scope), { ...line, scope: payer.scope });
        break;
      default:
        rest[payer.kind].push(line);
    }
  });

  return {
    plan,
    resources: month.byResource,
    accounts,
    shared,
    unattributed: sumLines(rest.unattributed, billedNow),
    overhead: sumLines(rest.overhead, billedNow),
    total: month.total,
    projected: month.projected,
    provisionalResources,
  };
}

const compare = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

const compareAgents = (a: string | null, b: string | null): number =>
  a === null ? (b === null ? 0 : -1) : b === null ? 1 : compare(a, b);

/**
 * The usage-share rule: each resource's `costOf(resource)` split among
 * `holders` in proportion to their units of it.
 */
function shareByUsage(
  holders: readonly Units[],
  costOf: (resource: CostResource) => Picodollars,
): Partial<Record<CostResource, Picodollars>>[] {
  const shares = holders.map((): Partial<Record<CostResource, Picodollars>> => ({}));
  for (const resource of COST_RESOURCES) {
    const users = holders.flatMap((units, i) => (units[resource] === undefined ? [] : [i]));
    const parts = apportion(
      costOf(resource),
      users.map((i) => BigInt(holders[i]?.[resource] ?? 0)),
    );
    users.forEach((holder, j) => {
      const share = shares[holder];
      if (share) share[resource] = parts[j] ?? 0n;
    });
  }
  return shares;
}

function lineOf(
  byResource: Partial<Record<CostResource, Picodollars>>,
  provisional: boolean,
  billedNow: (resource: CostResource) => boolean,
): CostLine {
  let total = 0n;
  let projected = 0n;
  for (const [resource, cost] of Object.entries(byResource) as [CostResource, Picodollars][]) {
    projected += cost;
    if (billedNow(resource)) total += cost;
  }
  return { byResource, total, projected, provisional };
}

function sumLines(
  lines: readonly CostLine[],
  billedNow: (resource: CostResource) => boolean,
): CostLine {
  const byResource: Partial<Record<CostResource, Picodollars>> = {};
  for (const line of lines) {
    for (const [resource, cost] of Object.entries(line.byResource) as [
      CostResource,
      Picodollars,
    ][]) {
      byResource[resource] = (byResource[resource] ?? 0n) + cost;
    }
  }
  return lineOf(
    byResource,
    lines.some((l) => l.provisional),
    billedNow,
  );
}

/**
 * `amount` split in proportion to `weights` by largest remainder: the parts
 * sum to `amount`, and ties go to the earlier weight.
 */
function apportion(amount: Picodollars, weights: readonly bigint[]): Picodollars[] {
  const whole = weights.reduce((sum, w) => sum + w, 0n);
  if (whole === 0n) return weights.map(() => 0n);
  const parts = weights.map((w) => (amount * w) / whole);
  let left = amount - parts.reduce((sum, p) => sum + p, 0n);
  const byRemainder = weights
    .map((w, i) => ({ i, remainder: (amount * w) % whole }))
    .sort((a, b) => (a.remainder === b.remainder ? a.i - b.i : a.remainder > b.remainder ? -1 : 1));
  for (const { i } of byRemainder) {
    if (left === 0n) break;
    parts[i] = (parts[i] ?? 0n) + 1n;
    left -= 1n;
  }
  return parts;
}
