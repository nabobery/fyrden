import { registerSecretValue } from "@fyrden/testing/log-capture";
import { beforeEach, describe, expect, it } from "vitest";
import {
  createFakeDataset,
  type RecordedPoint,
  WRITE_LIMIT_MESSAGE,
} from "../../src/obs/fake-dataset.js";
import {
  ANALYTICS_ENGINE_POINTS_PER_INVOCATION,
  ATTRIBUTED_METRICS,
  atInvocationEnd,
  COST_PAYER_DIMENSIONS,
  type CostPayer,
  chargeInvocation,
  createMetrics,
  currentInvocation,
  Invocation,
  METRIC_POINT_BUDGET,
  METRIC_VALUES,
  METRICS,
  type MetricName,
  measureInvocation,
  recordTailMetrics,
  SUBREQUEST_BUDGETS,
  settleInvocationPayer,
} from "../../src/obs/index.js";
import { logs } from "../setup/log-capture.js";

type Point = RecordedPoint;
const UNKNOWN = ["unknown", "", ""];

/**
 * The 250-point limit is verified
 * (https://developers.cloudflare.com/analytics/analytics-engine/limits/); the
 * fake throwing does not verify the platform error.
 */
function recording() {
  const { dataset, points } = createFakeDataset();
  return { metrics: createMetrics(dataset), points, dataset };
}

const named = (points: Point[], name: string) => points.filter((p) => p.name === name);

/** The `invocation` points, each with its values by name. */
const invocations = (points: Point[]) =>
  named(points, "invocation").map((p) => ({
    blobs: p.blobs,
    values: Object.fromEntries(METRIC_VALUES.invocation.map((name, i) => [name, p.doubles[i]])),
  }));
const STORAGE = { repo: "rep_1" };
/** The storage gauge's values, every group zero except those given. */
const storage = (values: Record<string, number>) =>
  Object.fromEntries(
    METRIC_VALUES["git.repo.storage"].map((name) => [name, values[name] ?? 0]),
  ) as Record<(typeof METRIC_VALUES)["git.repo.storage"][number], number>;

// A write refused outside any invocation is counted per isolate and reported
// by the next invocation that ends (by design). A test that leaves one behind
// would add it to another test's report: hand it to a throwaway invocation
// first.
beforeEach(async () => {
  await measureInvocation(recording().metrics, { where: "worker", op: "drain" }, () => {});
});

describe("metric catalogue", () => {
  const names = Object.keys(METRICS) as MetricName[];

  it("has short dotted names that fit an Analytics Engine index (96 bytes)", () => {
    for (const name of names) {
      expect(name).toMatch(/^[a-z0-9_]+(\.[a-z0-9_]+)*$/);
      expect(new TextEncoder().encode(name).length).toBeLessThanOrEqual(96);
    }
  });

  it("has at most 20 dimensions per metric (Analytics Engine's blob limit), each named once", () => {
    for (const name of names) {
      const dims = METRICS[name] as readonly string[];
      expect(dims.length).toBeLessThanOrEqual(20);
      expect(new Set(dims).size).toBe(dims.length);
    }
  });

  it("has no dimension that could carry a secret or free text from a request", () => {
    const forbidden =
      /token|secret|password|auth|cookie|email|url|path|query|header|message|address|^ip$/i;
    for (const name of names) {
      for (const dim of METRICS[name]) expect(dim, `${name}.${dim}`).not.toMatch(forbidden);
    }
  });

  it("names the engine metrics the operator docs describe", () => {
    expect(METRICS["git.repo.storage"]).toEqual(["repo"]);
    const groups = [
      "live_own",
      "live_borrowed",
      "pending",
      "superseded",
      "garbage",
      "condemned",
      "discarded",
      "fetch",
    ];
    expect(METRIC_VALUES["git.repo.storage"]).toEqual([
      ...groups.map((g) => `${g}_packs`),
      ...groups.map((g) => `${g}_bytes`),
    ]);
    expect(METRICS.invocation).toEqual(["where", "op", "class"]);
    expect(METRIC_VALUES.invocation).toEqual([
      "internal",
      "external",
      "d1_statements",
      "d1_rows_read",
      "d1_rows_written",
      "active_ms",
    ]);
    expect(METRICS["worker.cpu_ms"]).toEqual([
      "script",
      "entrypoint",
      "event",
      "method",
      "outcome",
    ]);
  });

  it("writes only the metric name as the index, whatever the dimensions hold", () => {
    const { metrics, points } = recording();
    metrics.count("git.reaped", { what: "pack" });
    metrics.count("do.request", { class: "RepoDO", method: "planFetch" }, 3);
    expect(points.map((p) => p.name)).toEqual(["git.reaped", "do.request"]);
    expect(points[0]?.blobs).toEqual(["pack"]);
    expect(points[1]?.doubles).toEqual([3]);
  });

  it("writes a metric's several values as the doubles of one point, in their listed order", () => {
    const { metrics, points } = recording();
    metrics.count("git.repo.storage", STORAGE, storage({ live_own_packs: 2, fetch_bytes: 9 }));
    expect(points.map((p) => [p.name, p.blobs])).toEqual([["git.repo.storage", ["rep_1"]]]);
    const doubles = points[0]?.doubles ?? [];
    expect(doubles).toHaveLength(16);
    expect(doubles[0]).toBe(2);
    expect(doubles[15]).toBe(9);
    expect(doubles.filter((d) => d !== 0)).toEqual([2, 9]);
  });

  it("writes nothing for a metric with several values called without them, rather than zeros", () => {
    const { metrics, points } = recording();
    const untyped = metrics as { count(name: string, dimensions: object, value?: unknown): void };
    untyped.count("git.repo.storage", STORAGE);
    untyped.count("git.repo.storage", STORAGE, 3);
    expect(points).toEqual([]);
  });

  it("assigns R2, D1 and Durable Object calls to the internal budget", () => {
    expect(SUBREQUEST_BUDGETS).toEqual({
      "r2.class_a": "internal",
      "r2.class_b": "internal",
      "d1.query": "internal",
      "do.request": "internal",
    });
  });
});

describe("invocations", () => {
  it("counts cost counters made inside an invocation, across awaits, and writes them at the end", async () => {
    const { metrics, points } = recording();
    let clock = 1_000;
    await measureInvocation(
      metrics,
      { where: "do", op: "planFetch", doClass: "RepoDO", now: () => clock },
      async () => {
        metrics.count("r2.class_b", { bucket: "fyrden-git", op: "get" }, 2);
        // biome-ignore lint/style/noRestrictedGlobals: an await inside the invocation (its clock is the injected one, not this wait).
        await new Promise((resolve) => setTimeout(resolve, 1));
        metrics.count("do.rows_written", { class: "RepoDO", op: "x" }, 7);
        metrics.count("r2.class_a", { bucket: "fyrden-git", op: "put" });
        currentInvocation()?.add("external", 4);
        clock = 1_250;
      },
    );
    expect(invocations(points)).toEqual([
      {
        blobs: ["do", "planFetch", "RepoDO", ...UNKNOWN],
        values: {
          internal: 3,
          external: 4,
          d1_statements: 0,
          d1_rows_read: 0,
          d1_rows_written: 0,
          active_ms: 250,
        },
      },
    ]);
  });

  it("keeps concurrent invocations apart", async () => {
    const { metrics, points } = recording();
    const one = (op: string, calls: number) =>
      measureInvocation(metrics, { where: "do", op }, async () => {
        for (let i = 0; i < calls; i++) {
          // biome-ignore lint/style/noRestrictedGlobals: interleaves two invocations across macrotasks; what is asserted does not depend on the wait's length.
          await new Promise((resolve) => setTimeout(resolve, 1));
          metrics.count("r2.class_b", { bucket: "b", op: "get" });
        }
      });
    await Promise.all([one("a", 3), one("b", 5)]);
    const totals = Object.fromEntries(
      invocations(points).map((p) => [p.blobs[1], p.values.internal]),
    );
    expect(totals).toEqual({ a: 3, b: 5 });
  });

  it("does not count calls made outside any invocation", () => {
    const { metrics, points } = recording();
    metrics.count("r2.class_b", { bucket: "b", op: "get" });
    expect(currentInvocation()).toBeUndefined();
    expect(named(points, "invocation")).toEqual([]);
  });

  it("records an object's wall time though it made no calls, and writes nothing for a Worker that made none", async () => {
    const { metrics, points } = recording();
    await measureInvocation(metrics, { where: "do", op: "alarm", doClass: "RepoDO" }, () => 1);
    await measureInvocation(metrics, { where: "worker", op: "GET /x" }, () => 1);
    expect(invocations(points).map((p) => [p.blobs, p.values.internal])).toEqual([
      [["do", "alarm", "RepoDO", ...UNKNOWN], 0],
    ]);
  });

  it("writes on the last release when background work holds it open, once", async () => {
    const { metrics, points } = recording();
    const invocation = new Invocation(metrics, { where: "worker", op: "unmatched" });
    let release: () => void = () => {};
    invocation.run(() => {
      metrics.count("do.request", { class: "RepoDO", method: "planFetch" });
      release = invocation.hold();
    });
    invocation.op = "/:owner/:repo/git-upload-pack";
    invocation.end();
    expect(named(points, "invocation")).toEqual([]);
    invocation.run(() => metrics.count("r2.class_b", { bucket: "b", op: "get" }, 2));
    release();
    release();
    invocation.end();
    expect(invocations(points).map((p) => [p.blobs, p.values.internal])).toEqual([
      [["worker", "/:owner/:repo/git-upload-pack", "", ...UNKNOWN], 3],
    ]);
    invocation.run(() => metrics.count("r2.class_b", { bucket: "b", op: "get" }));
    expect(named(points, "invocation")).toHaveLength(1);
  });

  it("writes its counts when the work throws", async () => {
    const { metrics, points } = recording();
    await expect(
      measureInvocation(metrics, { where: "do", op: "runPush" }, async () => {
        metrics.count("r2.class_b", { bucket: "b", op: "get" });
        throw new Error("boom");
      }),
    ).rejects.toThrow("boom");
    expect(invocations(points).map((p) => p.values.internal)).toEqual([1]);
  });
});

describe("the per-invocation data point limit", () => {
  const throwing: AnalyticsEngineDataset = {
    writeDataPoint() {
      throw new Error(WRITE_LIMIT_MESSAGE);
    },
  };

  it("the fake dataset throws past 250 points in one invocation, as the platform does", async () => {
    const { dataset, refused } = createFakeDataset();
    const write = (i: number) =>
      dataset.writeDataPoint({ indexes: ["x"], blobs: [String(i)], doubles: [1] });
    await measureInvocation(createMetrics(dataset), { where: "do", op: "a" }, () => {
      for (let i = 0; i < ANALYTICS_ENGINE_POINTS_PER_INVOCATION; i++) write(i);
      expect(() => write(250)).toThrow(WRITE_LIMIT_MESSAGE);
    });
    expect(refused).toEqual(["x"]);
    await measureInvocation(createMetrics(dataset), { where: "do", op: "b" }, () => write(0));
  });

  it("never throws into the operation when the dataset throws, inside or outside an invocation", async () => {
    const metrics = createMetrics(throwing);
    expect(() => metrics.count("do.request", { class: "RepoDO", method: "x" })).not.toThrow();
    await expect(
      measureInvocation(metrics, { where: "do", op: "alarm", doClass: "RepoDO" }, () => {
        metrics.count("r2.class_b", { bucket: "b", op: "get" });
        return 7;
      }),
    ).resolves.toBe(7);
  });

  it("sums a counter's points per name and dimensions, written once when the invocation ends", async () => {
    const { metrics, points } = recording();
    await measureInvocation(metrics, { where: "do", op: "lsRefs" }, async () => {
      for (let i = 0; i < 1_000; i++) {
        metrics.count("r2.class_b", { bucket: "fyrden-git", op: "get" });
        if (i % 100 === 0) await Promise.resolve();
      }
      metrics.count("r2.class_b", { bucket: "fyrden-git", op: "head" }, 2);
      expect(named(points, "r2.class_b")).toEqual([]);
    });
    expect(named(points, "r2.class_b").map((p) => [p.blobs, p.value])).toEqual([
      [["fyrden-git", "get", ...UNKNOWN], 1_000],
      [["fyrden-git", "head", ...UNKNOWN], 2],
    ]);
    expect(invocations(points).map((p) => p.values.internal)).toEqual([1_002]);
  });

  it("writes a gauge once per invocation with its last values, a value back to zero as zero", async () => {
    const { metrics, points } = recording();
    await measureInvocation(metrics, { where: "do", op: "finalizePush" }, () => {
      for (let commit = 1; commit <= 30; commit++) {
        const pending = commit < 30 ? 1 : 0;
        metrics.count(
          "git.repo.storage",
          STORAGE,
          storage({ live_own_packs: commit, pending_packs: pending, pending_bytes: pending * 7 }),
        );
      }
    });
    const written = named(points, "git.repo.storage");
    expect(written).toHaveLength(1);
    expect(written[0]?.doubles).toEqual(
      METRIC_VALUES["git.repo.storage"].map((name) => (name === "live_own_packs" ? 30 : 0)),
    );
  });

  it("keeps a budget below the platform's limit and counts the points it drops", async () => {
    const { metrics, points } = recording();
    await measureInvocation(metrics, { where: "do", op: "alarm", doClass: "RepoDO" }, () => {
      for (let i = 0; i < 600; i++) metrics.count("git.reaped", { what: `kind_${i}` });
    });
    expect(points.length).toBe(METRIC_POINT_BUDGET);
    expect(METRIC_POINT_BUDGET).toBeLessThan(ANALYTICS_ENGINE_POINTS_PER_INVOCATION);
    expect(named(points, "invocation")).toHaveLength(1);
    const dropped = named(points, "metrics.dropped");
    expect(dropped.map((p) => p.blobs)).toEqual([["do", "alarm"]]);
    const written = named(points, "git.reaped").length;
    expect(dropped[0]?.value).toBe(600 - written);
  });

  it("drops the rest once the platform refuses a write, and the invocation still ends cleanly", async () => {
    let calls = 0;
    const dataset: AnalyticsEngineDataset = {
      writeDataPoint() {
        if (++calls > 3) throw new Error(WRITE_LIMIT_MESSAGE);
      },
    };
    const metrics = createMetrics(dataset);
    await measureInvocation(metrics, { where: "worker", op: "x" }, () => {
      for (let i = 0; i < 10; i++) metrics.count("git.reaped", { what: `k${i}` });
    });
    expect(calls).toBe(4);
  });

  it("writes each per-invocation sample apart (Tail CPU times), within the budget", async () => {
    const { metrics, points } = recording();
    const events = Array.from(
      { length: 300 },
      (_, i) =>
        ({
          event: null,
          scriptName: "fyrden-api",
          outcome: "ok",
          cpuTime: i,
          wallTime: i,
        }) as unknown as TraceItem,
    );
    await measureInvocation(metrics, { where: "worker", op: "tail" }, () =>
      recordTailMetrics(events, metrics),
    );
    expect(points.length).toBe(METRIC_POINT_BUDGET);
    expect(
      named(points, "worker.cpu_ms")
        .slice(0, 3)
        .map((p) => p.value),
    ).toEqual([0, 1, 2]);
    expect(named(points, "metrics.dropped")[0]?.value).toBe(
      600 - named(points, "worker.cpu_ms").length - named(points, "worker.wall_ms").length,
    );
  });

  it("shares one budget between nested invocations", async () => {
    const { metrics, points } = recording();
    await measureInvocation(metrics, { where: "do", op: "outer" }, async () => {
      for (let i = 0; i < 150; i++) metrics.count("git.reaped", { what: `outer_${i}` });
      await measureInvocation(metrics, { where: "do", op: "inner" }, () => {
        for (let i = 0; i < 150; i++) metrics.count("git.reaped", { what: `inner_${i}` });
      });
    });
    expect(points.length).toBeLessThanOrEqual(METRIC_POINT_BUDGET);
    expect(named(points, "metrics.dropped")).toHaveLength(1);
  });

  it("runs work deferred to the end of the invocation once per key, and at once outside one", async () => {
    const { metrics, points } = recording();
    let runs = 0;
    const gauge = () => {
      runs++;
      metrics.count("git.repo.storage", STORAGE, storage({ live_own_packs: runs }));
    };
    await measureInvocation(metrics, { where: "do", op: "finalizePush" }, () => {
      for (let i = 0; i < 30; i++) atInvocationEnd("storage", gauge);
      atInvocationEnd("failing", () => {
        throw new Error("ignored");
      });
      expect(runs).toBe(0);
    });
    expect(runs).toBe(1);
    expect(named(points, "git.repo.storage").map((p) => p.doubles[0])).toEqual([1]);
    atInvocationEnd("storage", gauge);
    expect(runs).toBe(2);
  });

  it("writes a request's count at once, outside the budget, while its invocation is open", async () => {
    const { metrics, points } = recording();
    const invocation = new Invocation(metrics, { where: "worker", op: "GET /x" });
    const release = invocation.hold();
    invocation.run(() => {
      for (let i = 0; i < 300; i++) metrics.count("git.reaped", { what: `k${i}` });
      metrics.count("http.request", { route: "/x", method: "GET", status: "200" });
    });
    invocation.end();
    expect(named(points, "http.request")).toHaveLength(1);
    release();
    expect(named(points, "git.reaped")).toHaveLength(METRIC_POINT_BUDGET - 1);
    expect(named(points, "metrics.dropped")[0]?.value).toBe(300 - (METRIC_POINT_BUDGET - 1));
  });

  it("writes points counted after the end at once, still within the budget", async () => {
    const { metrics, points } = recording();
    const invocation = new Invocation(metrics, { where: "worker", op: "late" });
    invocation.end();
    for (let i = 0; i < 300; i++) {
      invocation.run(() => metrics.count("git.reaped", { what: `late_${i}` }));
    }
    expect(points.length).toBeLessThan(ANALYTICS_ENGINE_POINTS_PER_INVOCATION);
  });
});

describe("cost attribution", () => {
  const payerOf = (p: Point | undefined) => p?.blobs.slice(-COST_PAYER_DIMENSIONS.length);

  it("names the billed metrics, whose dimensions do not already use the payer's names", () => {
    expect([...ATTRIBUTED_METRICS].sort()).toEqual([
      "d1.query",
      "do.request",
      "do.rows_written",
      "http.request",
      "invocation",
      "queue.send",
      "r2.class_a",
      "r2.class_b",
    ]);
    expect(COST_PAYER_DIMENSIONS).toEqual(["payer_kind", "payer", "agent"]);
    for (const name of ATTRIBUTED_METRICS) {
      for (const dim of COST_PAYER_DIMENSIONS)
        expect(METRICS[name] as readonly string[]).not.toContain(dim);
    }
  });

  it("writes a billed point's payer after its own dimensions, unknown when none is set", () => {
    const { metrics, points } = recording();
    metrics.count("do.request", { class: "RepoDO", method: "planFetch" });
    metrics.count("git.reaped", { what: "pack" });
    expect(points[0]?.blobs).toEqual(["RepoDO", "planFetch", "unknown", "", ""]);
    expect(points[1]?.blobs).toEqual(["pack"]);
  });

  it("charges points outside any invocation to the metrics' own payer", () => {
    const { dataset, points } = createFakeDataset();
    const metrics = createMetrics(dataset, {
      payer: () => ({ kind: "borrowed_pack", network: "net_1" }),
    });
    metrics.count("r2.class_a", { bucket: "git", op: "put" });
    expect(payerOf(points[0])).toEqual(["borrowed_pack", "net_1", ""]);
  });

  it("charges an invocation's points to the payer it settles on, in one point per metric and dimensions", async () => {
    const { metrics, points } = recording();
    const invocation = new Invocation(metrics, { where: "worker", op: "GET /x" });
    invocation.run(() => {
      chargeInvocation({ kind: "deployment" });
      metrics.count("d1.query", { db: "directory", op: "token" });
      chargeInvocation({ kind: "account", account: "usr_1", agent: "agt_1" });
      metrics.count("d1.query", { db: "directory", op: "token" });
      metrics.count("http.request", { route: "/x", method: "GET", status: "200" });
    });
    invocation.end();
    const queries = named(points, "d1.query");
    expect(queries).toHaveLength(1);
    expect(queries[0]?.value).toBe(2);
    expect(payerOf(queries[0])).toEqual(["account", "usr_1", "agt_1"]);
    expect(payerOf(named(points, "http.request")[0])).toEqual(["account", "usr_1", "agt_1"]);
    expect(payerOf(named(points, "invocation")[0])).toEqual(["account", "usr_1", "agt_1"]);
  });

  it("prefers a payer charged to the invocation, then an outer one's, then its metrics' own", async () => {
    const { dataset, points } = createFakeDataset();
    const metrics = createMetrics(dataset, {
      payer: () => ({ kind: "account", account: "org_1", agent: null }),
    });
    await measureInvocation(metrics, { where: "do", op: "outer", doClass: "RepoDO" }, async () => {
      metrics.count("do.rows_written", { class: "RepoDO", op: "own" });
      await measureInvocation(metrics, { where: "do", op: "inner", doClass: "RepoDO" }, () => {
        chargeInvocation({ kind: "deployment" });
        metrics.count("do.rows_written", { class: "RepoDO", op: "inner" });
      });
    });
    const byOp = Object.fromEntries(
      named(points, "do.rows_written").map((p) => [p.blobs[1], payerOf(p)]),
    );
    expect(byOp).toEqual({
      own: ["account", "org_1", ""],
      inner: ["deployment", "", ""],
    });
    const outer = createFakeDataset();
    const plain = createMetrics(outer.dataset);
    const invocation = new Invocation(plain, { where: "worker", op: "outer" });
    invocation.run(() => chargeInvocation({ kind: "account", account: "usr_2", agent: null }));
    await invocation.run(() =>
      measureInvocation(plain, { where: "do", op: "nested", doClass: "RepoDO" }, () => {
        plain.count("do.request", { class: "RepoDO", method: "nested" });
      }),
    );
    invocation.end();
    expect(payerOf(named(outer.points, "do.request")[0])).toEqual(["account", "usr_2", ""]);
  });

  it("keeps the payer an invocation settled on, unknown included, when its metrics' payer changes", async () => {
    const { dataset, points } = createFakeDataset();
    let payer: CostPayer | undefined;
    const metrics = createMetrics(dataset, { payer: () => payer });
    let erase: () => void = () => {};
    const erased = new Promise<void>((resolve) => {
      erase = resolve;
    });
    const alarm = measureInvocation(
      metrics,
      { where: "do", op: "alarm", doClass: "RunDO" },
      async () => {
        settleInvocationPayer();
        await erased;
        metrics.count("do.rows_written", { class: "RunDO", op: "alarm" });
      },
    );
    payer = { kind: "deployment" };
    erase();
    await alarm;
    metrics.count("do.rows_written", { class: "RunDO", op: "erase" });
    const byOp = Object.fromEntries(
      named(points, "do.rows_written").map((p) => [p.blobs[1], payerOf(p)]),
    );
    expect(byOp).toEqual({ alarm: ["unknown", "", ""], erase: ["deployment", "", ""] });
  });

  it("writes unknown when the metrics' payer throws, and still writes the point", async () => {
    const { dataset, points } = createFakeDataset();
    const metrics = createMetrics(dataset, {
      payer: () => {
        throw new Error("no such table: repo_meta");
      },
    });
    await measureInvocation(metrics, { where: "do", op: "erase", doClass: "RepoDO" }, () => {
      metrics.count("do.request", { class: "RepoDO", method: "erase" });
    });
    metrics.count("queue.send", { queue: "events" });
    expect(points.map(payerOf)).toEqual([
      ["unknown", "", ""],
      ["unknown", "", ""],
      ["unknown", "", ""],
    ]);
  });

  it("writes as many points at the budget whether or not the payer changes, each with the last one charged", async () => {
    const run = async (changePayer: boolean) => {
      const { metrics, points } = recording();
      await measureInvocation(metrics, { where: "worker", op: "GET /many" }, () => {
        for (let i = 0; i < METRIC_POINT_BUDGET + 10; i++) {
          if (changePayer)
            chargeInvocation({ kind: "account", account: `usr_${i % 3}`, agent: null });
          metrics.count("d1.query", { db: "directory", op: `q${i}` });
          metrics.count("d1.query", { db: "directory", op: `q${i}` });
        }
      });
      return {
        queries: named(points, "d1.query").length,
        dropped: named(points, "metrics.dropped")[0]?.value,
        payers: new Set(named(points, "d1.query").map((p) => payerOf(p)?.join("|"))),
      };
    };
    const steady = await run(false);
    const changing = await run(true);
    expect(changing.queries).toBe(steady.queries);
    expect(changing.dropped).toBe(steady.dropped);
    expect(steady.queries).toBe(METRIC_POINT_BUDGET - 2);
    expect([...changing.payers]).toEqual([`account|usr_${(METRIC_POINT_BUDGET + 9) % 3}|`]);
  });
});

describe("a write Analytics Engine refuses", () => {
  /** A dataset that refuses every write once `refusing` holds, as past an account's allowance. */
  function refusable() {
    const { dataset: fake, points } = createFakeDataset();
    const state = { refusing: true, attempts: [] as string[] };
    const dataset: AnalyticsEngineDataset = {
      writeDataPoint(point) {
        state.attempts.push(String(point?.indexes?.[0] ?? ""));
        if (state.refusing) throw new Error("Analytics Engine refused the write.");
        fake.writeDataPoint(point);
      },
    };
    return { dataset, points, state, metrics: createMetrics(dataset) };
  }
  const refusals = () => logs.entries().filter((e) => e.msg === "metrics refused");

  it("is logged once per invocation with its counts, and no metrics.dropped write is tried", async () => {
    const { metrics, state } = refusable();
    await measureInvocation(metrics, { where: "do", op: "alarm" }, () => {
      for (let i = 0; i < 10; i++) metrics.count("git.reaped", { what: `k${i}` });
    });
    expect(state.attempts).toEqual(["git.reaped"]);
    expect(refusals()).toEqual([
      expect.objectContaining({
        level: "warn",
        where: "do",
        op: "alarm",
        refused: 1,
        dropped: 10,
        outside: 0,
      }),
    ]);
  });

  it("is logged once for nested invocations sharing a budget", async () => {
    const { metrics } = refusable();
    await measureInvocation(metrics, { where: "do", op: "outer" }, async () => {
      metrics.count("git.reaped", { what: "outer" });
      await measureInvocation(metrics, { where: "do", op: "inner" }, () => {
        metrics.count("git.reaped", { what: "inner" });
      });
    });
    expect(refusals()).toHaveLength(1);
    expect(refusals()[0]).toMatchObject({ op: "outer", refused: 1, dropped: 2 });
  });

  it("is logged when only the metrics.dropped point itself is refused", async () => {
    const { dataset: fake, points } = createFakeDataset();
    const dataset: AnalyticsEngineDataset = {
      writeDataPoint(point) {
        if (point?.indexes?.[0] === "metrics.dropped") throw new Error("refused");
        fake.writeDataPoint(point);
      },
    };
    const metrics = createMetrics(dataset);
    await measureInvocation(metrics, { where: "worker", op: "x" }, () => {
      for (let i = 0; i < 300; i++) metrics.count("git.reaped", { what: `k${i}` });
    });
    const written = named(points, "git.reaped").length;
    expect(refusals()).toEqual([
      expect.objectContaining({ where: "worker", op: "x", refused: 1, dropped: 300 - written + 1 }),
    ]);
  });

  it("is reported once: an accepting invocation after it carries no count over", async () => {
    const { metrics, points, state } = refusable();
    metrics.count("http.request", { route: "/x", method: "GET", status: "200" });
    await measureInvocation(metrics, { where: "worker", op: "GET /x" }, () => {
      metrics.count("git.reaped", { what: "a" });
    });
    state.refusing = false;
    await measureInvocation(metrics, { where: "worker", op: "GET /y" }, () => {
      metrics.count("git.reaped", { what: "b" });
    });
    expect(refusals()).toEqual([
      expect.objectContaining({ op: "GET /x", refused: 1, dropped: 1, outside: 1 }),
    ]);
    expect(named(points, "metrics.dropped")).toEqual([]);
  });

  it("outside any invocation is logged by the next invocation, even one that wrote nothing", async () => {
    const { metrics, state } = refusable();
    metrics.count("http.request", { route: "/x", method: "GET", status: "200" });
    state.refusing = false;
    await measureInvocation(metrics, { where: "worker", op: "GET /x" }, () => {});
    expect(state.attempts).toEqual(["http.request"]);
    expect(refusals()).toEqual([
      expect.objectContaining({
        where: "worker",
        op: "GET /x",
        refused: 0,
        dropped: 0,
        outside: 1,
      }),
    ]);
  });

  it("of a request's count is reported by its own request, not one that ends while it streams", async () => {
    const { metrics, state } = refusable();
    const streamed = new Invocation(metrics, { where: "worker", op: "GET /stream" });
    const releaseStream = streamed.hold();
    streamed.run(() =>
      metrics.count("http.request", { route: "/stream", method: "GET", status: "200" }),
    );
    streamed.end();
    expect(state.attempts).toEqual(["http.request"]);
    state.refusing = false;
    const other = new Invocation(metrics, { where: "worker", op: "GET /other" });
    other.end();
    expect(refusals()).toEqual([]);
    releaseStream();
    expect(refusals()).toEqual([
      expect.objectContaining({ op: "GET /stream", refused: 1, dropped: 1, outside: 0 }),
    ]);
  });

  it("over the budget without a refusal is written as metrics.dropped, and not logged", async () => {
    const { metrics, points } = recording();
    await measureInvocation(metrics, { where: "do", op: "alarm" }, () => {
      for (let i = 0; i < 300; i++) metrics.count("git.reaped", { what: `k${i}` });
    });
    expect(named(points, "metrics.dropped")).toHaveLength(1);
    expect(refusals()).toEqual([]);
  });

  it("logs neither the points' dimensions nor a token in the operation name", async () => {
    const { metrics } = refusable();
    const token = `fyrden_pat_${"A1b2C3d4E5".repeat(3)}x9Y8z7`;
    const repo = registerSecretValue(`rep_${crypto.randomUUID()}`);
    await measureInvocation(metrics, { where: "worker", op: `GET /x?t=${token}` }, () => {
      metrics.count("git.repo.storage", { repo }, storage({ live_own_packs: 1 }));
    });
    expect(refusals()).toHaveLength(1);
    expect(logs.lines.join("\n")).not.toContain(token);
  });
});

describe("recordTailMetrics", () => {
  const item = (overrides: Partial<TraceItem>): TraceItem =>
    ({
      event: null,
      eventTimestamp: 1,
      logs: [],
      exceptions: [],
      diagnosticsChannelEvents: [],
      scriptName: "fyrden-api",
      outcome: "ok",
      executionModel: "stateless",
      truncated: false,
      cpuTime: 0,
      wallTime: 0,
      ...overrides,
    }) as TraceItem;

  it("writes CPU and wall time by script, entrypoint, event kind, method and outcome", () => {
    const { metrics, points } = recording();
    recordTailMetrics(
      [
        item({
          event: {
            request: { url: "https://x.example/secret?token=abc", headers: {}, method: "POST" },
          } as unknown as TraceItemFetchEventInfo,
          cpuTime: 12,
          wallTime: 340,
        }),
        item({
          entrypoint: "RepoDO",
          event: { rpcMethod: "planFetch" } as TraceItemJsRpcEventInfo,
          cpuTime: 85,
          wallTime: 900,
        }),
        item({
          entrypoint: "RepoDO",
          event: { scheduledTime: new Date(0) } as TraceItemAlarmEventInfo,
          outcome: "exceededCpu",
          cpuTime: 30_001,
          wallTime: 31_000,
        }),
      ],
      metrics,
    );
    expect(named(points, "worker.cpu_ms").map((p) => [p.blobs, p.value])).toEqual([
      [["fyrden-api", "", "fetch", "", "ok"], 12],
      [["fyrden-api", "RepoDO", "rpc", "planFetch", "ok"], 85],
      [["fyrden-api", "RepoDO", "alarm", "", "exceededCpu"], 30_001],
    ]);
    expect(named(points, "worker.wall_ms").map((p) => p.value)).toEqual([340, 900, 31_000]);
    expect(JSON.stringify(points)).not.toMatch(/secret|token|x\.example/);
  });

  it("records names that are not plain code names as other", () => {
    const { metrics, points } = recording();
    recordTailMetrics(
      [
        item({
          scriptName: null,
          entrypoint: "Repo DO with spaces",
          event: { rpcMethod: "x".repeat(65) } as TraceItemJsRpcEventInfo,
        }),
      ],
      metrics,
    );
    expect(named(points, "worker.cpu_ms")[0]?.blobs).toEqual([
      "other",
      "other",
      "rpc",
      "other",
      "ok",
    ]);
  });
});
