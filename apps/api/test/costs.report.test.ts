import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { uniqueId } from "@fyrden/testing";
import { beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { monthWindow } from "../src/costs/report.js";
import {
  MEASURED_RESOURCES,
  readUsage,
  USAGE_ROW_LIMIT,
  type UsageSql,
} from "../src/costs/usage.js";
import { OperationError } from "../src/ops/execute.js";
import { api, json, user, type Who } from "./helpers/api.js";
import { ORIGIN } from "./helpers/git-http.js";
import { principalWithToken } from "./helpers/principals.js";

type Row = Record<string, string | number | null>;

function fakeSql(rows: Row[] | (() => never)) {
  const queries: { query: string; params: unknown }[] = [];
  const sql: UsageSql = {
    query: (request) => {
      queries.push({ query: request.query, params: request.params });
      if (typeof rows === "function") return rows();
      return Promise.resolve({
        data: rows,
        rows: rows.length,
        statistics: { elapsed_ms: 1, rows_read: rows.length, bytes_read: 0 },
      } as never);
    },
  };
  return { sql, queries };
}

const row = (metric: string, payer: [string, string, string], values: Partial<Row>): Row => ({
  metric,
  payer_kind: payer[0],
  payer: payer[1],
  agent: payer[2],
  units: 0,
  d1_rows_read: 0,
  d1_rows_written: 0,
  active_ms: 0,
  ...values,
});

const DEC_1 = Date.UTC(2026, 11, 1);
const DEC_10 = Date.UTC(2026, 11, 10, 12);

describe("readUsage", () => {
  it("reads each metric's payer blobs after its own dimensions, within the window", async () => {
    const { sql, queries } = fakeSql([]);
    await readUsage(sql, DEC_1, DEC_10);
    const [{ query, params } = { query: "", params: undefined }] = queries;
    expect(query).toContain(`if(index1 IN ('queue.send'), blob2,`);
    expect(query).toContain(`if(index1 IN ('http.request', 'invocation'), blob4,`);
    expect(query).toContain(`'r2.class_a', 'r2.class_b', 'do.request', 'do.rows_written'), blob3,`);
    expect(query).toContain(`blob5`);
    expect(query).toContain(`FROM events.analyticsEngine."fyrden_metrics"`);
    expect(query).not.toContain("d1.query");
    expect(query).toContain(`LIMIT ${USAGE_ROW_LIMIT + 1}`);
    expect(query).toContain("SUM(double1) AS units");
    expect(query).toContain("SUM(double4) AS d1_rows_read");
    expect(query).toContain("SUM(double5) AS d1_rows_written");
    expect(query).toContain("SUM(double6) AS active_ms");
    expect(query).toContain("timestamp >= $start AND timestamp < $end");
    expect(query).toContain("GROUP BY metric, payer_kind, payer, agent");
    expect(query).not.toContain("_sample_interval");
    expect(query).toContain(
      "AND NOT (index1 = 'r2.class_a' AND (blob2 LIKE '%delete%' OR blob2 LIKE 'abort%' OR blob2 = 'purge_retained'))",
    );
    expect(params).toEqual({ start: "2026-12-01T00:00:00.000Z", end: "2026-12-10T12:00:00.000Z" });
  });

  it.each([["NaN"], [""], [-1], [-0.4], ["1e400"], [Number.MAX_SAFE_INTEGER * 2], [null]])(
    "refuses a sum of %j rather than reading it as none",
    async (units) => {
      const { sql } = fakeSql([
        row("http.request", ["account", "org_a", ""], { units: units as number }),
      ]);
      await expect(readUsage(sql, DEC_1, DEC_10)).rejects.toThrow(RangeError);
    },
  );

  it("turns rows into usage by payer, estimated units marked provisional", async () => {
    const { sql } = fakeSql([
      row("http.request", ["account", "org_a", "agt_x"], { units: 120 }),
      row("invocation", ["account", "org_a", ""], {
        units: 7,
        d1_rows_read: 50,
        d1_rows_written: 4,
        active_ms: 900.4,
      }),
      row("queue.send", ["borrowed_pack", "net_1", ""], { units: 2 }),
      row("r2.class_b", ["deployment", "", ""], { units: 3 }),
      row("do.request", ["", "", ""], { units: 5 }),
      row("do.rows_written", ["account", "", ""], { units: "6" }),
      row("r2.class_a", ["account", "org_b", ""], { units: 0 }),
      row("d1.query", ["account", "org_a", ""], { units: 9 }),
    ]);
    const usage = await readUsage(sql, DEC_1, DEC_10);
    expect(usage.complete).toBe(true);
    const a = { kind: "account", account: "org_a" } as const;
    expect(usage.records).toEqual([
      {
        resource: "worker_requests",
        units: 120,
        source: { ...a, agent: "agt_x" },
        basis: "measured",
      },
      { resource: "d1_rows_read", units: 50, source: { ...a, agent: null }, basis: "measured" },
      { resource: "d1_rows_written", units: 4, source: { ...a, agent: null }, basis: "measured" },
      {
        resource: "do_duration_ms",
        units: 900,
        source: { ...a, agent: null },
        basis: "provisional",
      },
      {
        resource: "queue_ops",
        units: 6,
        source: { kind: "borrowed_pack", network: "net_1" },
        basis: "provisional",
      },
      { resource: "r2_class_b", units: 3, source: { kind: "deployment" }, basis: "measured" },
      { resource: "do_requests", units: 5, source: { kind: "unknown" }, basis: "measured" },
      { resource: "do_rows_written", units: 6, source: { kind: "unknown" }, basis: "measured" },
    ]);
  });

  it("refuses payers' sums of one resource that together pass a safe count", async () => {
    const half = Math.ceil(Number.MAX_SAFE_INTEGER / 2);
    const { sql } = fakeSql([
      row("http.request", ["account", "org_a", ""], { units: half }),
      row("http.request", ["account", "org_b", ""], { units: half }),
    ]);
    await expect(readUsage(sql, DEC_1, DEC_10)).rejects.toThrow(RangeError);
  });

  it("reads past its row limit as incomplete, keeping the rows within it", async () => {
    const rows = Array.from({ length: USAGE_ROW_LIMIT + 1 }, (_, i) =>
      row("http.request", ["account", `org_${i}`, ""], { units: 1 }),
    );
    const usage = await readUsage(fakeSql(rows).sql, DEC_1, DEC_10);
    expect(usage.complete).toBe(false);
    expect(usage.records).toHaveLength(USAGE_ROW_LIMIT);
  });
});

describe("monthWindow", () => {
  it("runs the current month to now, in whole seconds, and a past one to its end", () => {
    expect(monthWindow(undefined, DEC_10 + 999)).toEqual({
      month: "2026-12",
      start: DEC_1,
      end: DEC_10,
    });
    expect(monthWindow("2026-11", DEC_10)).toEqual({
      month: "2026-11",
      start: Date.UTC(2026, 10, 1),
      end: DEC_1,
    });
  });

  it("refuses a month that has not started", () => {
    expect(() => monthWindow("2027-01", DEC_10)).toThrow(OperationError);
  });
});

let admin: Who;
let owner: Who;
let member: Who;
let org: { id: string; login: string };

beforeAll(async () => {
  admin = await user(true);
  owner = await user();
  member = await user();
  const made = await json<{ id: string; login: string }>(
    api("POST", "/admin/organizations", admin.token, {
      login: uniqueId("costs").slice(0, 39),
      admin: owner.handle,
    }),
  );
  expect(made.status).toBe(201);
  org = made.body;
  expect(
    (
      await api("PUT", `/orgs/${org.login}/memberships/${member.handle}`, owner.token, {
        role: "member",
      })
    ).status,
  ).toBe(200);
});

async function call(path: string, token: string, sql: UsageSql, plan = "paid") {
  const ctx = createExecutionContext();
  const response = await createApp().fetch(
    new Request(`${ORIGIN}/api${path}`, { headers: { Authorization: `Bearer ${token}` } }),
    { ...env, ANALYTICS_SQL: sql, FYRDEN_PLAN: plan } as Env,
    ctx,
  );
  const body = await response.json<Record<string, unknown>>();
  await waitOnExecutionContext(ctx);
  return { status: response.status, body };
}

const usageRows = () => [
  row("invocation", ["account", org.id, ""], { d1_rows_written: 60_000_000 }),
  row("invocation", ["account", org.id, "agt_bot"], { d1_rows_written: 20_000_000 }),
  row("invocation", ["deployment", "", ""], { d1_rows_written: 10_000_000 }),
  row("invocation", ["unknown", "", ""], { d1_rows_written: 10_000_000 }),
  row("queue.send", ["borrowed_pack", "net_1", ""], { units: 1 }),
];

describe("cost report operations", () => {
  it("keeps the test pool disconnected from remote Analytics SQL", async () => {
    await expect(readUsage(env.ANALYTICS_SQL, DEC_1, DEC_10)).rejects.toThrow(
      "Binding ANALYTICS_SQL needs to be run remotely",
    );
    const result = await json(api("GET", "/admin/costs", admin.token));
    expect(result).toMatchObject({ status: 503, body: { code: "cost_data_unavailable" } });
  });

  it("splits the deployment's month into accounts, shared lines, overhead and unattributed", async () => {
    const res = await call("/admin/costs?month=2025-06", admin.token, fakeSql(usageRows()).sql);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      month: "2025-06",
      through: "2025-07-01T00:00:00.000Z",
      plan: "paid",
      resources: [...MEASURED_RESOURCES],
      complete: true,
      total_usd: "50",
      projected_usd: "50",
      overhead: { total_usd: "5" },
      unattributed: { total_usd: "5" },
      shared: [{ network: "net_1", total_usd: "0" }],
    });
    expect((res.body.usage as Record<string, number>).d1_rows_written).toBe(100_000_000);
    const [line] = res.body.accounts as { account: string; total_usd: string; agents: unknown }[];
    expect(line).toMatchObject({ account: org.id, total_usd: "40" });
    expect(line?.agents).toEqual([
      expect.objectContaining({ agent: null, total_usd: "30" }),
      expect.objectContaining({ agent: "agt_bot", total_usd: "10" }),
    ]);
  });

  it("gives an organization's owner its own line, with no usage a zero line", async () => {
    const res = await call(
      `/orgs/${org.login}/costs?month=2025-06`,
      owner.token,
      fakeSql(usageRows()).sql,
    );
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      month: "2025-06",
      cost: { account: org.id, total_usd: "40" },
    });
    expect(res.body).not.toHaveProperty("accounts");
    expect(res.body).not.toHaveProperty("usage");
    const empty = await call(
      `/orgs/${org.login}/costs?month=2025-06`,
      owner.token,
      fakeSql([]).sql,
    );
    expect(empty.body).toMatchObject({
      cost: { account: org.id, total_usd: "0", by_resource: {}, agents: [] },
    });
  });

  it("shows an organization's owner only the organization's own agents, folding others into no agent", async () => {
    const made = await json<{ id: string }>(
      api("POST", "/agents", owner.token, { handle: uniqueId("bot").slice(0, 39), org: org.login }),
    );
    expect(made.status).toBe(201);
    const rows = [
      row("invocation", ["account", org.id, ""], { d1_rows_written: 40_000_000 }),
      row("invocation", ["account", org.id, made.body.id], { d1_rows_written: 20_000_000 }),
      row("invocation", ["account", org.id, "agt_elsewhere"], { d1_rows_written: 20_000_000 }),
      row("invocation", ["deployment", "", ""], { d1_rows_written: 20_000_000 }),
    ];
    const res = await call(
      `/orgs/${org.login}/costs?month=2025-06`,
      owner.token,
      fakeSql(rows).sql,
    );
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ cost: { total_usd: "40" } });
    expect((res.body.cost as { agents: unknown }).agents).toEqual([
      expect.objectContaining({ agent: null, total_usd: "30" }),
      expect.objectContaining({ agent: made.body.id, total_usd: "10" }),
    ]);
    const all = await call("/admin/costs?month=2025-06", admin.token, fakeSql(rows).sql);
    const [line] = all.body.accounts as { agents: { agent: string | null }[] }[];
    expect(line?.agents.map((a) => a.agent)).toContain("agt_elsewhere");
  });

  it("refuses an organization's member who is no owner, and a stranger", async () => {
    const { sql, queries } = fakeSql(usageRows());
    expect((await call(`/orgs/${org.login}/costs`, member.token, sql)).body).toMatchObject({
      code: "forbidden",
    });
    const stranger = await user();
    expect((await call(`/orgs/${org.login}/costs`, stranger.token, sql)).status).toBe(404);
    expect(queries).toEqual([]);
  });

  it("refuses an agent, even its owner's", async () => {
    const agent = await principalWithToken("agent", "pat", { owner: owner.principalId });
    const res = await call(`/orgs/${org.login}/costs`, agent.token, fakeSql([]).sql);
    expect(res.status).toBe(403);
  });

  it("answers 503 when the metrics cannot be read, or return a sum that is no count", async () => {
    const failing = fakeSql(() => {
      throw new Error("analytics unavailable");
    });
    const res = await call("/admin/costs", admin.token, failing.sql);
    expect(res).toMatchObject({ status: 503, body: { code: "cost_data_unavailable" } });
    const garbled = fakeSql([row("http.request", ["account", org.id, ""], { units: "NaN" })]);
    expect(await call("/admin/costs", admin.token, garbled.sql)).toMatchObject({
      status: 503,
      body: { code: "cost_data_unavailable" },
    });
  });

  it("prices Workers Free's daily-limited resources at 0 and R2 past its free tier at its rate", async () => {
    const rows = [
      row("invocation", ["account", org.id, ""], { d1_rows_written: 60_000_000 }),
      row("r2.class_a", ["account", org.id, ""], { units: 2_000_000 }),
    ];
    const res = await call("/admin/costs?month=2025-06", admin.token, fakeSql(rows).sql, "free");
    expect(res.body).toMatchObject({
      plan: "free",
      total_usd: "4.5",
      accounts: [{ account: org.id, by_resource: { d1_rows_written: "0", r2_class_a: "4.5" } }],
    });
  });
});
