import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  attributeCost,
  type CostLine,
  type CostReport,
  sharedKey,
  type UsageRecord,
  type UsageSource,
} from "../../src/cost/attribution.js";
import { monthCost } from "../../src/cost/price.js";
import { PLAN_TERMS, WORKERS_PLANS } from "../../src/cost/prices.js";
import { COST_RESOURCES, type CostResource, type Usage } from "../../src/cost/resources.js";

const plan = fc.constantFrom(...WORKERS_PLANS);
const resource = fc.constantFrom(...COST_RESOURCES);
const includedAmounts = WORKERS_PLANS.flatMap((p) =>
  COST_RESOURCES.flatMap((r) => {
    const terms = PLAN_TERMS[p][r];
    return terms.kind === "metered" ? [terms.includedPerMonth] : [];
  }),
);
const aroundIncluded = fc
  .constantFrom(...includedAmounts)
  .chain((included) =>
    fc.integer({ min: Math.max(0, included - 2_000_000_000), max: included + 2_000_000_000 }),
  );
const units = fc.oneof(
  fc.integer({ min: 0, max: 1_000 }),
  fc.integer({ min: 0, max: 100_000_000 }),
  fc.integer({ min: 0, max: 100_000_000_000 }),
  fc.integer({ min: 0, max: 1_000_000_000_000 }),
  aroundIncluded,
);
const id = (prefix: string) => fc.constantFrom(`${prefix}_1`, `${prefix}_2`, `${prefix}_3`);
const agent = fc.oneof(fc.constant(null), fc.constant(""), id("agt"));

const source: fc.Arbitrary<UsageSource> = fc.oneof(
  fc.record({
    kind: fc.constant("account" as const),
    account: id("org"),
    agent,
  }),
  fc.record({ kind: fc.constant("borrowed_pack" as const), network: id("net") }),
  fc.record({
    kind: fc.constant("joint" as const),
    accounts: fc.array(id("org"), { minLength: 1, maxLength: 3 }),
  }),
  fc.constant({ kind: "deployment" as const }),
  fc.constant({ kind: "unknown" as const }),
);

const record: fc.Arbitrary<UsageRecord> = fc.record({
  resource,
  units,
  source,
  basis: fc.constantFrom("measured" as const, "provisional" as const),
});
const records = fc.array(record, { maxLength: 30 });

const usage: fc.Arbitrary<Usage> = fc.dictionary(resource, units) as fc.Arbitrary<Usage>;

const linesOf = (report: CostReport): CostLine[] => [
  ...report.accounts.values(),
  ...report.shared.values(),
  report.unattributed,
  report.overhead,
];

const sum = (values: Iterable<bigint>): bigint => {
  let total = 0n;
  for (const v of values) total += v;
  return total;
};

describe("cost model invariants", () => {
  it("never yields a negative cost", () => {
    fc.assert(
      fc.property(plan, records, (p, rs) => {
        const report = attributeCost(p, rs);
        expect(report.total >= 0n).toBe(true);
        expect(report.projected >= report.total).toBe(true);
        for (const r of COST_RESOURCES) expect(report.resources[r].cost >= 0n).toBe(true);
        for (const line of linesOf(report)) {
          expect(line.total >= 0n).toBe(true);
          expect(line.projected >= line.total).toBe(true);
          for (const v of Object.values(line.byResource)) expect(v >= 0n).toBe(true);
        }
      }),
    );
  });

  it("splits the total exactly: accounts, shared, unattributed and overhead sum to it, and agents to their account", () => {
    fc.assert(
      fc.property(plan, records, (p, rs) => {
        const report = attributeCost(p, rs);
        const month = monthCost(p, usageOf(rs));
        expect(report.total).toBe(month.total);
        expect(report.projected).toBe(month.projected);
        expect(sum(linesOf(report).map((l) => l.total))).toBe(report.total);
        expect(sum(linesOf(report).map((l) => l.projected))).toBe(report.projected);
        for (const r of COST_RESOURCES) {
          expect(sum(linesOf(report).map((l) => l.byResource[r] ?? 0n))).toBe(
            report.resources[r].cost,
          );
        }
        const billed = (r: CostResource) => report.resources[r].billing === "active";
        for (const line of linesOf(report)) {
          const entries = Object.entries(line.byResource) as [CostResource, bigint][];
          expect(sum(entries.filter(([r]) => billed(r)).map(([, v]) => v))).toBe(line.total);
          expect(sum(entries.map(([, v]) => v))).toBe(line.projected);
        }
        for (const account of report.accounts.values()) {
          expect(sum([...account.agents.values()].map((a) => a.total))).toBe(account.total);
          expect(sum([...account.agents.values()].map((a) => a.projected))).toBe(account.projected);
        }
      }),
    );
  });

  it("charges nothing for usage within the included amounts of the plan that includes them", () => {
    const withinAllowance = plan.chain((p) =>
      fc.dictionary(resource, fc.double({ min: 0, max: 1, noNaN: true })).map((fractions) => {
        const u: Partial<Record<CostResource, number>> = {};
        for (const [r, f] of Object.entries(fractions) as [CostResource, number][]) {
          const terms = PLAN_TERMS[p][r];
          u[r] =
            terms.kind === "metered"
              ? Math.floor(terms.includedPerMonth * f)
              : Math.floor(f * 1e12);
        }
        return [p, u] as const;
      }),
    );
    fc.assert(
      fc.property(withinAllowance, ([p, u]) => {
        expect(monthCost(p, u).projected).toBe(0n);
      }),
    );
  });

  it("is monotonic in usage: more of any resource never costs less, in total or for that resource", () => {
    fc.assert(
      fc.property(plan, usage, resource, units, (p, u, r, extra) => {
        const more = { ...u, [r]: (u[r] ?? 0) + extra };
        const before = monthCost(p, u);
        const after = monthCost(p, more);
        expect(after.total >= before.total).toBe(true);
        expect(after.projected >= before.projected).toBe(true);
        for (const x of COST_RESOURCES) {
          expect(after.byResource[x].cost >= before.byResource[x].cost).toBe(true);
        }
      }),
    );
  });

  it("gives every line the same share whatever the order of the records", () => {
    fc.assert(
      fc.property(
        plan,
        records.chain((rs) =>
          fc.tuple(
            fc.constant(rs),
            fc.shuffledSubarray(rs, { minLength: rs.length, maxLength: rs.length }),
          ),
        ),
        (p, [rs, shuffled]) => {
          expect(sharesOf(attributeCost(p, shuffled))).toEqual(sharesOf(attributeCost(p, rs)));
        },
      ),
    );
  });

  it("marks each line, agents' included, provisional exactly when one of its own records is", () => {
    fc.assert(
      fc.property(records, (rs) => {
        const report = attributeCost("paid", rs);
        const expected = provisionalByLine(rs);
        for (const [account, line] of report.accounts) {
          for (const [agent, agentLine] of line.agents) {
            expect(agentLine.provisional).toBe(expected.get(agentKey(account, agent)) ?? false);
          }
          expect(line.provisional).toBe([...line.agents.values()].some((a) => a.provisional));
        }
        for (const [key, line] of report.shared) {
          expect(line.provisional).toBe(expected.get(key) ?? false);
        }
        expect(report.unattributed.provisional).toBe(expected.get("unattributed") ?? false);
        expect(report.overhead.provisional).toBe(expected.get("overhead") ?? false);
      }),
    );
  });
});

const money = (line: CostLine) => [line.total, line.projected, line.byResource] as const;

function sharesOf(report: CostReport) {
  const byKey = <K, V>(entries: Iterable<[K, V]>) =>
    [...entries].sort(([a], [b]) => (String(a) < String(b) ? -1 : String(a) > String(b) ? 1 : 0));
  return {
    accounts: byKey(report.accounts).map(([account, line]) => [
      account,
      money(line),
      byKey(
        [...line.agents].map(
          ([agent, l]) => [JSON.stringify(agent), money(l)] as [string, unknown],
        ),
      ),
    ]),
    shared: byKey(report.shared).map(([key, line]) => [key, money(line)]),
    unattributed: money(report.unattributed),
    overhead: money(report.overhead),
    total: [report.total, report.projected],
    provisionalResources: [...report.provisionalResources].sort(),
  };
}

const agentKey = (account: string, agent: string | null) => JSON.stringify([account, agent]);

function lineKeyOf(source: UsageSource): string {
  switch (source.kind) {
    case "account":
      return agentKey(source.account, source.agent);
    case "borrowed_pack":
      return sharedKey({ kind: "fork_network", network: source.network });
    case "joint": {
      const accounts = [...new Set(source.accounts)].sort();
      const [only] = accounts;
      return accounts.length === 1 && only !== undefined
        ? agentKey(only, null)
        : sharedKey({ kind: "accounts", accounts });
    }
    case "deployment":
      return "overhead";
    case "unknown":
      return "unattributed";
  }
}

function provisionalByLine(rs: readonly UsageRecord[]): Map<string, boolean> {
  const byLine = new Map<string, boolean>();
  for (const r of rs) {
    const key = lineKeyOf(r.source);
    byLine.set(key, (byLine.get(key) ?? false) || r.basis === "provisional");
  }
  return byLine;
}

function usageOf(rs: readonly UsageRecord[]): Usage {
  const u: Partial<Record<CostResource, number>> = {};
  for (const r of rs) u[r.resource] = (u[r.resource] ?? 0) + r.units;
  return u;
}
