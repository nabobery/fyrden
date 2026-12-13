import { createScheduledController, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { createLogger, createMetrics } from "@fyrden/adapters-cloudflare/obs";
import { createFakeDataset } from "@fyrden/adapters-cloudflare/obs/testing";
import { uniqueId } from "@fyrden/testing";
import { describe, expect, it } from "vitest";
import { BUDGETS_CRON, checkBudgets, hasBudgets } from "../src/costs/budgets.js";
import type { UsageSql } from "../src/costs/usage.js";
import type { MaintenanceDO } from "../src/do/MaintenanceDO.js";
import worker from "../src/index.js";
import { logs } from "./setup/log-capture.js";

const NOV_15 = Date.UTC(2026, 10, 15, 9, 1);
const NOV_20 = Date.UTC(2026, 10, 20, 9, 1);
const DEC_1 = Date.UTC(2026, 11, 1, 0, 1);

/** Usage that costs the deployment's own line `dollars` on Paid, by month (`YYYY-MM`). */
function usageSql(dollars: Record<string, number> | (() => never)) {
  const months: string[] = [];
  const sql: UsageSql = {
    query: (request) => {
      if (typeof dollars === "function") return dollars();
      const month = String((request.params as { start: string }).start).slice(0, 7);
      months.push(month);
      const cost = dollars[month];
      const data =
        cost === undefined
          ? []
          : [
              {
                metric: "invocation",
                payer_kind: "deployment",
                payer: "",
                agent: "",
                units: 1,
                d1_rows_read: 0,
                d1_rows_written: 50_000_000 + cost * 1_000_000,
                active_ms: 0,
              },
            ];
      return Promise.resolve({ data, rows: data.length, statistics: {} } as never);
    },
  };
  return { sql, months };
}

function logged() {
  const lines: Record<string, unknown>[] = [];
  const log = createLogger({}, (_level, line) => lines.push(JSON.parse(line)));
  const alerts = () => lines.filter((line) => line.msg === "alert");
  return { log, lines, alerts };
}

const paid = (budgets: Record<string, unknown>) => ({ FYRDEN_PLAN: "paid", ...budgets });

function inObject<T>(run: (storage: DurableObjectStorage) => Promise<T>): Promise<T> {
  return runInDurableObject(env.MAINTENANCE.getByName(uniqueId("budgets")), (_object, state) =>
    run(state.storage),
  );
}

const check = (
  storage: DurableObjectStorage,
  sql: UsageSql,
  budgets: Record<string, unknown>,
  log: ReturnType<typeof logged>["log"],
  now: number,
) =>
  checkBudgets({
    sql,
    storage,
    env: paid(budgets),
    log,
    metrics: createMetrics(createFakeDataset().dataset),
    now,
  });

describe("cost budget alerts", () => {
  it("logs an alert at the highest threshold reached, once a month", async () => {
    await inObject(async (storage) => {
      const { log, alerts } = logged();
      const budget = { FYRDEN_COST_BUDGET_USD: "10" };
      await check(storage, usageSql({ "2026-11": 8.5 }).sql, budget, log, NOV_15);
      expect(alerts()).toEqual([
        expect.objectContaining({
          level: "warn",
          alert: "cost_budget",
          scope: "deployment",
          month: "2026-11",
          threshold: 80,
          spent_usd: "8.5",
          budget_usd: "10",
          complete: true,
        }),
      ]);
      await check(storage, usageSql({ "2026-11": 9 }).sql, budget, log, NOV_20);
      expect(alerts()).toHaveLength(1);
      await check(storage, usageSql({ "2026-11": 12 }).sql, budget, log, NOV_20);
      expect(alerts().map((line) => line.threshold)).toEqual([80, 100]);
    });
  });

  it("alerts each account on its own line", async () => {
    await inObject(async (storage) => {
      const { log, alerts } = logged();
      const sql: UsageSql = {
        query: () =>
          Promise.resolve({
            data: [
              {
                metric: "invocation",
                payer_kind: "account",
                payer: "org_a",
                agent: "",
                units: 1,
                d1_rows_read: 0,
                d1_rows_written: 56_000_000,
                active_ms: 0,
              },
            ],
            rows: 1,
            statistics: {},
          } as never),
      };
      await check(storage, sql, { FYRDEN_ACCOUNT_COST_BUDGET_USD: "10" }, log, NOV_15);
      expect(alerts()).toEqual([
        expect.objectContaining({ scope: "account", account: "org_a", threshold: 50 }),
      ]);
    });
  });

  it("starts every threshold afresh in a new month, and lets a late check leave a later month's alert be", async () => {
    await inObject(async (storage) => {
      const { log, alerts } = logged();
      const budget = { FYRDEN_COST_BUDGET_USD: "10" };
      await check(storage, usageSql({ "2026-11": 8.5 }).sql, budget, log, NOV_15);
      await check(storage, usageSql({ "2026-12": 5 }).sql, budget, log, DEC_1);
      await check(storage, usageSql({ "2026-11": 12 }).sql, budget, log, NOV_20);
      await check(storage, usageSql({ "2026-12": 5 }).sql, budget, log, DEC_1 + 3_600_000);
      expect(alerts().map((line) => [line.month, line.threshold])).toEqual([
        ["2026-11", 80],
        ["2026-12", 50],
      ]);
      expect(await storage.get("budget:alerted:deployment")).toEqual({
        month: "2026-12",
        threshold: 50,
        budget: "10",
      });
    });
  });

  describe("with more scopes than one storage call takes", () => {
    /** Usage that puts each of `count` accounts past a tiny account budget. */
    const accounts = (count: number): UsageSql => {
      const data = Array.from({ length: count }, (_, i) => ({
        metric: "invocation",
        payer_kind: "account",
        payer: `org_${String(i).padStart(3, "0")}`,
        agent: "",
        units: 1,
        d1_rows_read: 0,
        d1_rows_written: 1_000_000,
        active_ms: 0,
      }));
      return {
        query: () => Promise.resolve({ data, rows: data.length, statistics: {} } as never),
      };
    };

    function recordingStorage(failingPut?: number) {
      const data = new Map<string, unknown>();
      const gets: number[] = [];
      const puts: number[] = [];
      const storage = {
        get: (keys: string[]) => {
          gets.push(keys.length);
          return Promise.resolve(
            new Map(keys.filter((key) => data.has(key)).map((key) => [key, data.get(key)])),
          );
        },
        put: (entries: Record<string, unknown>) => {
          puts.push(Object.keys(entries).length);
          if (puts.length === failingPut) return Promise.reject(new Error("storage unavailable"));
          for (const [key, value] of Object.entries(entries)) data.set(key, value);
          return Promise.resolve();
        },
      } as unknown as DurableObjectStorage;
      return { storage, data, gets, puts };
    }

    const run = (storage: DurableObjectStorage, count: number) => {
      const dataset = createFakeDataset();
      const done = checkBudgets({
        sql: accounts(count),
        storage,
        env: paid({ FYRDEN_ACCOUNT_COST_BUDGET_USD: "0.000001" }),
        log: logged().log,
        metrics: createMetrics(dataset.dataset),
        now: NOV_15,
      });
      const written = () =>
        dataset.points
          .filter((point) => point.name === "do.rows_written")
          .reduce((sum, point) => sum + (point.doubles[0] ?? 0), 0);
      return { done, written };
    };

    it.each([
      [0, [], []],
      [128, [128], [128]],
      [129, [128, 1], [128, 1]],
    ])("reads and writes %i alerted scopes 128 keys a call", async (count, gets, puts) => {
      const recording = recordingStorage();
      const { done, written } = run(recording.storage, count);
      await done;
      expect(recording.gets).toEqual(gets);
      expect(recording.puts).toEqual(puts);
      expect(written()).toBe(count);
    });

    it("keeps and counts the writes made before a later one fails", async () => {
      const recording = recordingStorage(2);
      const { done, written } = run(recording.storage, 129);
      await expect(done).rejects.toThrow("storage unavailable");
      expect(recording.data.size).toBe(128);
      expect(written()).toBe(128);
    });
  });

  it("alerts again at a budget other than the one last alerted at, each scope on its own", async () => {
    await inObject(async (storage) => {
      const { log, alerts } = logged();
      const sql: UsageSql = {
        query: () =>
          Promise.resolve({
            data: [
              {
                metric: "invocation",
                payer_kind: "account",
                payer: "org_a",
                agent: "",
                units: 1,
                d1_rows_read: 0,
                d1_rows_written: 58_500_000,
                active_ms: 0,
              },
            ],
            rows: 1,
            statistics: {},
          } as never),
      };
      const both = (account: string) => ({
        FYRDEN_COST_BUDGET_USD: "10",
        FYRDEN_ACCOUNT_COST_BUDGET_USD: account,
      });
      await check(storage, sql, both("10"), log, NOV_15);
      await check(storage, sql, both("9"), log, NOV_20);
      await check(storage, sql, both("9"), log, NOV_20);
      expect(alerts().map((line) => [line.scope, line.budget_usd, line.threshold])).toEqual([
        ["deployment", "10", 80],
        ["account", "10", 80],
        ["account", "9", 80],
      ]);
    });
  });

  it("changes nothing when the usage cannot be read, and alerts at the next check", async () => {
    await inObject(async (storage) => {
      const { log, alerts, lines } = logged();
      const budget = { FYRDEN_COST_BUDGET_USD: "10" };
      const failing = usageSql(() => {
        throw new Error("analytics unavailable");
      });
      await check(storage, failing.sql, budget, log, NOV_15);
      expect(lines).toEqual([
        expect.objectContaining({ msg: "cost_usage_unavailable", error: "Error" }),
      ]);
      expect([...(await storage.list()).keys()]).toEqual([]);
      await check(storage, usageSql({ "2026-11": 6 }).sql, budget, log, NOV_20);
      expect(alerts().map((line) => line.threshold)).toEqual([50]);
    });
  });

  it("reads nothing without a budget, and warns of one that is not a string holding an amount above zero", async () => {
    await inObject(async (storage) => {
      const { log, lines } = logged();
      const { sql, months } = usageSql({ "2026-11": 100 });
      await check(storage, sql, {}, log, NOV_15);
      await check(
        storage,
        sql,
        { FYRDEN_COST_BUDGET_USD: "0", FYRDEN_ACCOUNT_COST_BUDGET_USD: " 5" },
        log,
        NOV_15,
      );
      await check(storage, sql, { FYRDEN_COST_BUDGET_USD: 25 }, log, NOV_15);
      expect(months).toEqual([]);
      expect(lines.map((line) => line.var)).toEqual([
        "FYRDEN_COST_BUDGET_USD",
        "FYRDEN_ACCOUNT_COST_BUDGET_USD",
        "FYRDEN_COST_BUDGET_USD",
      ]);
      expect(hasBudgets({ FYRDEN_COST_BUDGET_USD: 25 })).toBe(true);
    });
  });
});

describe("the budget cron", () => {
  function counting(budgets: Record<string, string>) {
    const calls: number[] = [];
    const traced = {
      ...env,
      ...budgets,
      MAINTENANCE: {
        getByName: () => ({
          checkBudgets: (now: number) => {
            calls.push(now);
            return Promise.resolve();
          },
        }),
      },
    } as unknown as Env;
    return { calls, traced };
  }

  it("asks the maintenance object to check, as of its scheduled time, only when a budget is set", async () => {
    const set = counting({ FYRDEN_COST_BUDGET_USD: "10" });
    await worker.scheduled?.(
      createScheduledController({ cron: BUDGETS_CRON, scheduledTime: NOV_15 }),
      set.traced,
    );
    expect(set.calls).toEqual([NOV_15]);
    const unset = counting({});
    await worker.scheduled?.(
      createScheduledController({ cron: BUDGETS_CRON, scheduledTime: NOV_15 }),
      unset.traced,
    );
    expect(unset.calls).toEqual([]);
    expect(hasBudgets({ FYRDEN_ACCOUNT_COST_BUDGET_USD: "" })).toBe(false);
  });

  it("fires an alert through the maintenance object, each check after the one before has recorded its alerts", async () => {
    const usage = usageSql({ "2026-11": 12, "2026-12": 9 });
    let releaseNovember = () => {};
    const novemberHeld = new Promise<void>((resolve) => {
      releaseNovember = resolve;
    });
    let novemberStarted = () => {};
    const novemberQueried = new Promise<void>((resolve) => {
      novemberStarted = resolve;
    });
    const seenByDecember: unknown[] = [];
    await runInDurableObject(
      env.MAINTENANCE.getByName(uniqueId("budgets")),
      async (object: MaintenanceDO, state) => {
        object.usageSql = {
          query: async (request) => {
            if (String((request.params as { start: string }).start).startsWith("2026-11")) {
              novemberStarted();
              await novemberHeld;
            } else seenByDecember.push(await state.storage.get("budget:alerted:deployment"));
            return usage.sql.query(request);
          },
        };
        Object.assign((object as unknown as { env: object }).env, {
          FYRDEN_PLAN: "paid",
          FYRDEN_COST_BUDGET_USD: "10",
        });
        const both = Promise.all([object.checkBudgets(NOV_15), object.checkBudgets(DEC_1)]);
        await novemberQueried;
        releaseNovember();
        await both;
      },
    );
    expect(seenByDecember).toEqual([{ month: "2026-11", threshold: 100, budget: "10" }]);
    expect(logs.entries().filter((line) => line.msg === "alert")).toEqual([
      expect.objectContaining({
        alert: "cost_budget",
        do: "MaintenanceDO",
        month: "2026-11",
        threshold: 100,
      }),
      expect.objectContaining({
        alert: "cost_budget",
        do: "MaintenanceDO",
        month: "2026-12",
        threshold: 80,
      }),
    ]);
  });
});
