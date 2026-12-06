import { describe, expect, it } from "vitest";
import { attributeCost, sharedKey, type UsageRecord } from "../../src/cost/attribution.js";
import { ciMinuteUsage } from "../../src/cost/ci.js";

const usd = (dollars: number): bigint => BigInt(Math.round(dollars * 1e6)) * 1_000_000n;

const owned = (
  account: string,
  agent: string | null,
  resource: UsageRecord["resource"],
  units: number,
): UsageRecord => ({
  resource,
  units,
  source: { kind: "account", account, agent },
  basis: "measured",
});

describe("attributeCost", () => {
  it("charges the owning account, with its agents as a breakdown that sums to it", () => {
    const report = attributeCost("paid", [
      owned("org_a", null, "d1_rows_written", 30_000_000),
      owned("org_a", "agt_x", "d1_rows_written", 20_000_000),
      owned("org_a", "agt_x", "d1_rows_written", 10_000_000),
      owned("org_b", "agt_x", "d1_rows_written", 40_000_000),
    ]);
    expect(report.total).toBe(usd(50));
    const a = report.accounts.get("org_a");
    expect(a?.total).toBe(usd(30));
    expect(a?.agents.get(null)?.total).toBe(usd(15));
    expect(a?.agents.get("agt_x")?.total).toBe(usd(15));
    expect(report.accounts.get("org_b")?.byResource.d1_rows_written).toBe(usd(20));
  });

  it("shares each resource's included amount by usage share, so overhead usage raises an account's line", () => {
    const alone = attributeCost("paid", [owned("org_a", null, "d1_rows_written", 60_000_000)]);
    expect(alone.accounts.get("org_a")?.total).toBe(usd(10));
    const report = attributeCost("paid", [
      owned("org_a", null, "d1_rows_written", 60_000_000),
      {
        resource: "d1_rows_written",
        units: 40_000_000,
        source: { kind: "deployment" },
        basis: "measured",
      },
    ]);
    expect(report.accounts.get("org_a")?.total).toBe(usd(30));
    expect(report.overhead.total).toBe(usd(20));
    expect(report.unattributed.total).toBe(0n);
  });

  it("puts usage with no known account in unattributed", () => {
    const report = attributeCost("paid", [
      { resource: "queue_ops", units: 3_000_000, source: { kind: "unknown" }, basis: "measured" },
    ]);
    expect(report.unattributed.total).toBe(usd(0.8));
    expect(report.accounts.size).toBe(0);
  });

  it("puts borrowed packs in shared, per fork network", () => {
    const tenGbMonthsInByteDays = 300_000_000_000;
    const report = attributeCost("paid", [
      owned("org_a", null, "r2_storage_byte_days", tenGbMonthsInByteDays),
      {
        resource: "r2_storage_byte_days",
        units: tenGbMonthsInByteDays,
        source: { kind: "borrowed_pack", network: "net_1" },
        basis: "measured",
      },
    ]);
    expect(report.total).toBe(usd(0.15));
    expect(report.shared.get(sharedKey({ kind: "fork_network", network: "net_1" }))).toMatchObject({
      scope: { kind: "fork_network", network: "net_1" },
      total: usd(0.075),
    });
    expect(report.accounts.get("org_a")?.total).toBe(usd(0.075));
  });

  it("puts work spanning accounts in shared, and work acting on one account in that account", () => {
    const report = attributeCost("paid", [
      {
        resource: "do_requests",
        units: 2_000_000,
        source: { kind: "joint", accounts: ["org_b", "org_a", "org_b"] },
        basis: "measured",
      },
      {
        resource: "do_requests",
        units: 1_000_000,
        source: { kind: "joint", accounts: ["org_c", "org_c"] },
        basis: "measured",
      },
    ]);
    expect(
      report.shared.get(sharedKey({ kind: "accounts", accounts: ["org_a", "org_b"] })),
    ).toMatchObject({
      scope: { kind: "accounts", accounts: ["org_a", "org_b"] },
      total: usd(0.2),
    });
    expect(report.accounts.get("org_c")?.agents.get(null)?.total).toBe(usd(0.1));
    expect(() =>
      attributeCost("paid", [
        {
          resource: "do_requests",
          units: 1,
          source: { kind: "joint", accounts: [] },
          basis: "measured",
        },
      ]),
    ).toThrow(RangeError);
  });

  it("keeps tuples of accounts apart however their ids read, and one tuple whatever its order", () => {
    const joint = (accounts: string[]): UsageRecord => ({
      resource: "do_requests",
      units: 1_000_000,
      source: { kind: "joint", accounts },
      basis: "measured",
    });
    const report = attributeCost("paid", [
      joint(["a,b", "c"]),
      joint(["a", "b,c"]),
      joint(["c", "a,b", "c"]),
    ]);
    expect(report.shared.size).toBe(2);
    expect(report.shared.get(sharedKey({ kind: "accounts", accounts: ["a,b", "c"] }))?.total).toBe(
      usd(0.2),
    );
    expect(report.shared.get(sharedKey({ kind: "accounts", accounts: ["a", "b,c"] }))?.total).toBe(
      usd(0.1),
    );
  });

  it("splits an account's share among its agents only after the account's share is fixed", () => {
    const whole = attributeCost("paid", [
      owned("org_a", null, "d1_rows_read", 16_666_666_666),
      owned("org_b", null, "d1_rows_read", 8_333_333_335),
    ]);
    const split = attributeCost("paid", [
      owned("org_a", "agt_x", "d1_rows_read", 8_333_333_333),
      owned("org_a", "agt_y", "d1_rows_read", 8_333_333_333),
      owned("org_b", null, "d1_rows_read", 8_333_333_335),
    ]);
    for (const report of [whole, split]) {
      expect(report.total).toBe(1_000n);
      expect(report.accounts.get("org_a")?.total).toBe(667n);
      expect(report.accounts.get("org_b")?.total).toBe(333n);
    }
  });

  it("orders the no-agent line before any named agent, an empty name included, whatever the record order", () => {
    const records = [
      owned("org_a", null, "d1_rows_read", 8_333_333_333),
      owned("org_a", "", "d1_rows_read", 8_333_333_333),
      owned("org_b", null, "d1_rows_read", 8_333_333_335),
    ];
    for (const order of [records, [...records].reverse()]) {
      const a = attributeCost("paid", order).accounts.get("org_a");
      expect(a?.total).toBe(667n);
      expect(a?.agents.get(null)?.total).toBe(334n);
      expect(a?.agents.get("")?.total).toBe(333n);
    }
  });

  it("keeps not-yet-billed prices out of current charges, in the projection only", () => {
    const report = attributeCost("paid", [
      owned("org_a", "agt_x", "ae_points", 11_000_000),
      owned("org_a", "agt_x", "worker_requests", 20_000_000),
    ]);
    expect(report.total).toBe(usd(3));
    expect(report.projected).toBe(usd(3.25));
    const a = report.accounts.get("org_a");
    expect(a).toMatchObject({ total: usd(3), projected: usd(3.25) });
    expect(a?.agents.get("agt_x")).toMatchObject({ total: usd(3), projected: usd(3.25) });
    expect(a?.byResource.ae_points).toBe(usd(0.25));
  });

  it("splits a cost that does not divide evenly to the picodollar, losing none", () => {
    const report = attributeCost("paid", [
      owned("org_a", null, "do_rows_read", 10_000_000_000),
      owned("org_b", null, "do_rows_read", 10_000_000_000),
      owned("org_c", null, "do_rows_read", 10_000_000_000),
    ]);
    expect(report.total % 3n).not.toBe(0n);
    const lines = [...report.accounts.values()].map((line) => line.total);
    expect(lines.reduce((sum, x) => sum + x, 0n)).toBe(report.total);
    expect(Math.max(...lines.map(Number)) - Math.min(...lines.map(Number))).toBeLessThanOrEqual(1);
  });

  it("marks lines whose usage rests on a provisional CI profile", () => {
    const profile = {
      basis: "provisional",
      perMinute: { worker_requests: 45, do_requests: 45, do_duration_ms: 60_000 },
    } as const;
    const report = attributeCost("paid", [
      ...ciMinuteUsage({ account: "org_a", agent: "agt_x", minutes: 1_000_000 }, profile),
      owned("org_a", null, "worker_requests", 1),
      owned("org_b", null, "worker_requests", 1),
    ]);
    const a = report.accounts.get("org_a");
    expect(a?.provisional).toBe(true);
    expect(a?.agents.get("agt_x")?.provisional).toBe(true);
    expect(a?.agents.get(null)?.provisional).toBe(false);
    expect(report.accounts.get("org_b")?.provisional).toBe(false);
    expect([...report.provisionalResources].sort()).toEqual([
      "do_duration_ms",
      "do_requests",
      "worker_requests",
    ]);
    expect(report.resources.do_requests.units).toBe(45_000_000);
  });

  it("charges nothing on Free outside R2, and still reports the deployment's usage", () => {
    const report = attributeCost("free", [owned("org_a", "agt_x", "do_rows_written", 5_000_000)]);
    expect(report.total).toBe(0n);
    expect(report.accounts.get("org_a")?.agents.get("agt_x")?.total).toBe(0n);
    expect(report.resources.do_rows_written.units).toBe(5_000_000);
  });
});

describe("ciMinuteUsage", () => {
  it("scales the per-minute profile by settled minutes, carrying its basis", () => {
    const records = ciMinuteUsage(
      { account: "org_a", agent: null, minutes: 3 },
      { basis: "measured", perMinute: { do_rows_written: 10, worker_requests: 0 } },
    );
    expect(records).toEqual([
      {
        resource: "do_rows_written",
        units: 30,
        source: { kind: "account", account: "org_a", agent: null },
        basis: "measured",
      },
    ]);
    expect(() =>
      ciMinuteUsage(
        { account: "org_a", agent: null, minutes: -1 },
        { basis: "measured", perMinute: {} },
      ),
    ).toThrow(RangeError);
  });
});
