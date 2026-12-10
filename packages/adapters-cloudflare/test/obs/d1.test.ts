import { describe, expect, it } from "vitest";
import { createFakeDataset } from "../../src/obs/fake-dataset.js";
import {
  countedD1,
  currentInvocation,
  d1RowsRun,
  d1StatementsRun,
  measureInvocation,
} from "../../src/obs/index.js";
import { createMetrics, METRIC_VALUES } from "../../src/obs/metrics.js";

/** The `invocation` points' blobs, each with the named values asked for. */
function invocationValues(
  points: { name: string; blobs: string[]; doubles: number[] }[],
  names: readonly (typeof METRIC_VALUES)["invocation"][number][],
) {
  return points
    .filter((p) => p.name === "invocation")
    .map((p) => [p.blobs, names.map((n) => p.doubles[METRIC_VALUES.invocation.indexOf(n)])]);
}

/** A D1 binding that answers every statement with no rows. */
function fakeD1(): D1Database {
  const statement = (): D1PreparedStatement =>
    ({
      bind: () => statement(),
      first: async () => null,
      all: async () => ({ results: [], success: true, meta: {} }),
      run: async () => ({ results: [], success: true, meta: {} }),
      raw: async () => [],
    }) as unknown as D1PreparedStatement;
  const db = {
    prepare: () => statement(),
    batch: async (statements: D1PreparedStatement[]) => statements.map(() => ({ results: [] })),
    exec: async () => ({ count: 1, duration: 0 }),
    withSession: () => ({
      prepare: () => statement(),
      batch: async (statements: D1PreparedStatement[]) => statements.map(() => ({ results: [] })),
      getBookmark: () => null,
    }),
  };
  return db as unknown as D1Database;
}

describe("a counted D1 binding", () => {
  it("counts every statement the invocation runs, through sessions, bound statements and batches", async () => {
    const db = countedD1(fakeD1());
    const metrics = createMetrics(createFakeDataset().dataset);
    const seen = await measureInvocation(metrics, { where: "do", op: "test" }, async () => {
      await db.prepare("SELECT 1").first();
      await db.prepare("SELECT ?").bind(1).all();
      const session = db.withSession("first-primary");
      await session.prepare("SELECT ?").bind(2).run();
      await session.batch([session.prepare("SELECT 1"), session.prepare("SELECT 2")]);
      await db.exec("SELECT 1");
      db.prepare("SELECT 3").bind(3);
      return d1StatementsRun();
    });
    expect(seen).toBe(6);
    await db.prepare("SELECT 1").first();
    expect(d1StatementsRun()).toBe(0);
  });

  it("writes one point of the platform invocation's statements when it ends", async () => {
    const db = countedD1(fakeD1());
    const { dataset, points } = createFakeDataset();
    const metrics = createMetrics(dataset);
    await measureInvocation(metrics, { where: "do", op: "outer" }, async () => {
      await db.prepare("SELECT 1").first();
      await measureInvocation(metrics, { where: "do", op: "inner" }, () =>
        db.prepare("SELECT 2").first(),
      );
    });
    expect(invocationValues(points, ["d1_statements"])).toEqual([
      [["do", "outer", "", "unknown", "", ""], [2]],
    ]);
  });

  it("writes the rows D1 reported its statements read and wrote, once, for the whole invocation", async () => {
    const meta = { rows_read: 3, rows_written: 1 };
    const statement = (): D1PreparedStatement =>
      ({
        bind: () => statement(),
        all: async () => ({ results: [{ x: 7 }], success: true, meta }),
        run: async () => ({ results: [], success: true, meta }),
      }) as unknown as D1PreparedStatement;
    const db = countedD1({
      prepare: () => statement(),
      batch: async (s: D1PreparedStatement[]) =>
        s.map(() => ({ results: [], success: true, meta })),
    } as unknown as D1Database);
    const { dataset, points } = createFakeDataset();
    const metrics = createMetrics(dataset);
    const first = await measureInvocation(metrics, { where: "worker", op: "rows" }, async () => {
      // `first` answers as D1 does (its first row, or a column of it), its rows counted too.
      const row = await db.prepare("SELECT x").first();
      const column = await db.prepare("SELECT x").first("x");
      await db.prepare("UPDATE t").run();
      const sofar = d1RowsRun();
      await db.batch([db.prepare("A"), db.prepare("B")]);
      return [row, column, sofar, d1RowsRun()];
    });
    expect(first).toEqual([{ x: 7 }, 7, { read: 9, written: 3 }, { read: 15, written: 5 }]);
    expect(d1RowsRun()).toEqual({ read: 0, written: 0 });
    expect(invocationValues(points, ["d1_rows_read", "d1_rows_written"])).toEqual([
      [
        ["worker", "rows", "", "unknown", "", ""],
        [15, 5],
      ],
    ]);
  });

  it("shares the count with an invocation measured inside another", async () => {
    const db = countedD1(fakeD1());
    const metrics = createMetrics(createFakeDataset().dataset);
    const seen = await measureInvocation(metrics, { where: "do", op: "outer" }, async () => {
      await db.prepare("SELECT 1").first();
      await measureInvocation(metrics, { where: "do", op: "inner" }, () =>
        db.prepare("SELECT 2").first(),
      );
      return d1StatementsRun();
    });
    expect(seen).toBe(2);
  });
});

describe("an invocation counting D1 by its bindings", () => {
  const tallyAfter = (
    work: (db: D1Database, metrics: ReturnType<typeof createMetrics>) => Promise<unknown>,
    d1Counting?: "binding",
  ) => {
    const db = countedD1(fakeD1());
    const metrics = createMetrics(createFakeDataset().dataset);
    return measureInvocation(
      metrics,
      { where: "do", op: "test", ...(d1Counting && { d1Counting }) },
      async () => {
        await work(db, metrics).catch(() => {});
        const tally = currentInvocation()?.tally;
        return { d1: tally?.d1, internal: tally?.internal };
      },
    );
  };

  it("counts a batch as its statements and one internal call, whatever the metric says", async () => {
    expect(
      await tallyAfter(async (db, metrics) => {
        await db.batch([1, 2, 3, 4, 5].map(() => db.prepare("SELECT 1")));
        // The caller's own metric of the same batch adds no internal call.
        metrics.count("d1.query", { db: "directory", op: "test" }, 5);
      }, "binding"),
    ).toEqual({ d1: 5, internal: 1 });
  });

  it("counts one statement as one statement and one internal call", async () => {
    expect(await tallyAfter((db) => db.prepare("SELECT 1").first(), "binding")).toEqual({
      d1: 1,
      internal: 1,
    });
  });

  it("counts an execution that throws, and one made by a helper with no metric", async () => {
    const throwing = {
      prepare: () => ({
        first: async () => {
          throw new Error("D1 unavailable");
        },
      }),
    } as unknown as D1Database;
    const db = countedD1(throwing);
    const metrics = createMetrics(createFakeDataset().dataset);
    const seen = await measureInvocation(
      metrics,
      { where: "do", op: "t", d1Counting: "binding" },
      async () => {
        await db
          .prepare("SELECT 1")
          .first()
          .catch(() => {});
        const tally = currentInvocation()?.tally;
        return { d1: tally?.d1, internal: tally?.internal };
      },
    );
    expect(seen).toEqual({ d1: 1, internal: 1 });
  });

  it("counts each execution once through bindings, sessions and statements wrapped twice", async () => {
    expect(
      await tallyAfter(async (db) => {
        const twice = countedD1(db);
        await twice.prepare("SELECT 1").first();
        const session = countedD1(twice.withSession("first-primary"));
        await session.batch([session.prepare("SELECT 1"), session.prepare("SELECT 2")]);
      }, "binding"),
    ).toEqual({ d1: 3, internal: 2 });
  });

  it("leaves an invocation counting by metrics as it was, and a nested one takes the outer one's way", async () => {
    // By metrics: the binding counts statements only, the metric the internal calls.
    expect(
      await tallyAfter(async (db, metrics) => {
        await db.batch([db.prepare("SELECT 1"), db.prepare("SELECT 2")]);
        metrics.count("d1.query", { db: "directory", op: "test" }, 2);
      }),
    ).toEqual({ d1: 2, internal: 2 });
    const db = countedD1(fakeD1());
    const metrics = createMetrics(createFakeDataset().dataset);
    const nested = await measureInvocation(
      metrics,
      { where: "do", op: "outer", d1Counting: "binding" },
      () =>
        measureInvocation(metrics, { where: "do", op: "inner" }, async () => {
          await db.prepare("SELECT 1").first();
          metrics.count("d1.query", { db: "directory", op: "test" });
          const invocation = currentInvocation();
          return { mode: invocation?.d1Counting, internal: invocation?.tally.internal };
        }),
    );
    expect(nested).toEqual({ mode: "binding", internal: 1 });
  });
});
