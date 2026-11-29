import { describe, expect, it } from "vitest";
import type { RunDO } from "../src/do/RunDO.js";
import {
  artifactRow,
  artifactRun,
  blockList,
  bytes,
  callerOf,
  clocks,
  countR2,
  directoryDown,
  holdOnce,
  inRun,
  onFree,
  putBlock,
  runStub,
  sealed,
  setHooks,
  storageOf,
  syncRow,
  testDay,
  uploaded,
} from "./helpers/artifacts.js";
import { drain, job, workflow } from "./helpers/runs.js";

const DAY = 86_400_000;

async function populate(
  runId: string,
  caller: { jobId: number; task: number },
  live: number,
  ended: number,
) {
  await inRun(runId, (run) => {
    const sql = storageOf(run).sql;
    const now = run.context.now();
    const insert = (id: number, name: string, state: string) =>
      sql.exec(
        `INSERT INTO ci_artifacts (id, attempt, job_id, task, name, state, r2_key, version,
           size, digest, created_at, expires_at)
         VALUES (?, 1, ?, ?, ?, ?, ?, 7, 1, 'sha256:x', ?, ?)`,
        id,
        caller.jobId,
        caller.task,
        name,
        state,
        `k/${id}`,
        now,
        now + 30 * DAY,
      );
    let id = 1_000;
    for (let i = 0; i < ended; i++) insert(id++, `ended-${i}`, i % 2 === 0 ? "deleted" : "failed");
    for (let i = 0; i < live; i++) insert(id++, `live-${i}`, "sealed");
    sql.exec("UPDATE runs SET next_artifact = ?", id);
    sql.exec(
      `INSERT INTO ci_artifact_attempts (attempt, live) VALUES (1, ?)
       ON CONFLICT (attempt) DO UPDATE SET live = excluded.live`,
      live,
    );
  });
}

const measured = new WeakMap<
  RunDO,
  { cursors: SqlStorageCursor<Record<string, SqlStorageValue>>[]; restore: () => void }
>();

interface Rows {
  readonly read: number;
  readonly written: number;
}

async function rowsUsed<F extends () => Promise<unknown>>(
  runId: string,
  call: F,
): Promise<Rows & { result: Awaited<ReturnType<F>> }> {
  await inRun(runId, (run) => {
    const sql = storageOf(run).sql;
    const exec = sql.exec;
    const cursors: SqlStorageCursor<Record<string, SqlStorageValue>>[] = [];
    sql.exec = ((query: string, ...bindings: unknown[]) => {
      const cursor = exec.call(sql, query, ...bindings);
      cursors.push(cursor);
      return cursor;
    }) as typeof sql.exec;
    measured.set(run, {
      cursors,
      restore: () => {
        sql.exec = exec;
      },
    });
  });
  const result = (await call()) as Awaited<ReturnType<F>>;
  const rows = await inRun(runId, (run) => {
    const m = measured.get(run);
    if (!m) throw new Error("not measured");
    m.restore();
    expect(m.cursors.length).toBeGreaterThan(0);
    return {
      read: m.cursors.reduce((n, cursor) => n + cursor.rowsRead, 0),
      written: m.cursors.reduce((n, cursor) => n + cursor.rowsWritten, 0),
    };
  });
  return { ...rows, result };
}

const UPLOAD_UNIT = { read: 10, written: 8 };
const READ_UNIT = { read: 100, written: 2 };
const CREATE_UNITS = 5;

function withinUnits(rows: Rows, units: number, unit: { read: number; written: number }) {
  expect(rows.read).toBeLessThanOrEqual(units * unit.read);
  expect(rows.written).toBeLessThanOrEqual(units * unit.written);
}

describe("an artifact call's rows read", () => {
  it("stays within its price beside 499 sealed and 3,000 ended artifacts", async () => {
    const { runId, caller } = await artifactRun();
    await populate(runId, caller, 499, 3_000);
    const run = () => runStub(runId);

    const created = await run().artifactCreate(caller, { name: "fresh", version: 7 });
    if (!created.ok) throw new Error(created.code);
    const refused = await rowsUsed(runId, () =>
      run().artifactCreate(caller, { name: "refused", version: 7 }),
    );
    expect(refused.result).toEqual({ ok: false, code: "too_many" });
    withinUnits(refused, CREATE_UNITS, UPLOAD_UNIT);

    const uuid = crypto.randomUUID();
    const artifact = { ...created, task: caller.task };
    const put = await rowsUsed(runId, () => putBlock(runId, artifact, uuid, 0, bytes(10)));
    expect(put.result).toEqual({ began: true, applied: true });
    withinUnits(put, 2, UPLOAD_UNIT);
    const assembled = await rowsUsed(runId, () =>
      run().artifactAssemble({ id: created.id, task: caller.task, xml: blockList(uuid, 1) }),
    );
    expect(assembled.result).toEqual({ ok: true });
    withinUnits(assembled, 2, UPLOAD_UNIT);
    const finalized = await rowsUsed(runId, () =>
      run().artifactFinalize(caller, { name: "fresh", size: 10 }),
    );
    expect(finalized.result).toEqual({ ok: true, id: created.id });
    withinUnits(finalized, 2, UPLOAD_UNIT);

    const sealedId = 1_000 + 3_000 + 7;
    const byName = await rowsUsed(runId, () => run().artifactList(caller, { name: "live-7" }));
    expect(byName.result).toMatchObject({ ok: true, artifacts: [{ id: sealedId }] });
    withinUnits(byName, 1, READ_UNIT);
    const byId = await rowsUsed(runId, () => run().artifactList(caller, { id: sealedId }));
    expect(byId.result).toMatchObject({ ok: true, artifacts: [{ id: sealedId }] });
    withinUnits(byId, 1, READ_UNIT);
    const all = await rowsUsed(runId, () => run().artifactList(caller));
    expect(all.result).toMatchObject({ ok: true });
    expect(all.result.ok && all.result.artifacts).toHaveLength(500);
    withinUnits(all, 6, READ_UNIT);
    const signed = await rowsUsed(runId, () =>
      run().artifactSign(caller, { name: "live-7", jobId: caller.jobId }),
    );
    expect(signed.result).toEqual({ ok: true, id: sealedId });
    withinUnits(signed, 1, READ_UNIT);
    const download = await rowsUsed(runId, () => run().artifactDownloadBegin({ id: sealedId }));
    expect(download.result).toMatchObject({ ok: true, id: sealedId });
    withinUnits(download, 1, READ_UNIT);
    const deleted = await rowsUsed(runId, () =>
      run().artifactDelete({ caller, name: "live-8", jobId: caller.jobId }),
    );
    expect(deleted.result).toEqual({ ok: true, id: sealedId + 1 });
    withinUnits(deleted, 2, UPLOAD_UNIT);
  });
});

const MODES = ["Paid", "Free with a grant taken in the call", "Free with credit held"] as const;
type Mode = (typeof MODES)[number];
let freeDays = 40;

describe.each(MODES)("a successful Create on %s", (mode: Mode) => {
  const two = workflow(`${job("a")}\n${job("b")}`);
  const six = workflow(["a", "b", "c", "d", "e", "f"].map((name) => job(name)).join("\n"));

  async function planned(source: string, names: readonly string[]) {
    const made = await artifactRun(source);
    const others = [];
    for (const name of names) others.push(await callerOf(made.runId, name));
    if (mode !== "Paid") {
      onFree();
      await clocks(made.runId, testDay(freeDays++) * DAY + 1_000);
    }
    return { ...made, others };
  }

  async function busyRun(open = 10) {
    const { runId, caller, others } = await planned(two, ["b"]);
    const other = others[0] as (typeof others)[number];
    for (let i = 0; i < open; i++)
      expect(
        (await runStub(runId).artifactCreate(caller, { name: `open-${i}`, version: 7 })).ok,
      ).toBe(true);
    return { runId, caller, other };
  }

  async function spreadRun() {
    const { runId, caller, others } = await planned(six, ["b", "c", "d", "e", "f"]);
    for (const [i, who] of others.entries()) {
      const name = ["b", "c", "d", "e", "f"][i];
      const created = await runStub(runId).artifactCreate(who, {
        name: `open-${name}`,
        version: 7,
      });
      expect(created.ok).toBe(true);
    }
    return { runId, caller, others };
  }

  const endTask = async (runId: string, who: { jobId: number; task: number }) =>
    expect(
      (
        await runStub(runId).completeTask(
          { jobId: who.jobId, task: who.task },
          { result: "success", logComplete: true },
        )
      ).ok,
    ).toBe(true);

  async function measuredCreate(
    runId: string,
    who: { jobId: number; task: number; attempt: number },
    name: string,
  ) {
    if (mode === "Free with a grant taken in the call")
      await inRun(runId, (r) => {
        storageOf(r).sql.exec("DELETE FROM ci_artifact_credit WHERE pool = 'upload'");
      });
    if (mode === "Free with credit held")
      await inRun(runId, (r) => {
        storageOf(r).sql.exec("UPDATE ci_artifact_credit SET units = 64 WHERE pool = 'upload'");
      });
    const rows = await rowsUsed(runId, () =>
      runStub(runId).artifactCreate(who, { name, version: 7 }),
    );
    expect(rows.result).toMatchObject({ ok: true });
    withinUnits(rows, CREATE_UNITS, UPLOAD_UNIT);
  }

  it("with ten unfinished uploads of live tasks and nothing owed", async () => {
    const { runId, caller } = await busyRun();
    await measuredCreate(runId, caller, "fresh");
  });

  it("taking a pending storage sync", async () => {
    const { runId, caller } = await busyRun();
    const down = await directoryDown(runId, /ci_artifact_storage /);
    await uploaded(runId, caller, "owed-sync", [bytes(10)]);
    down.on = false;
    const owed = await syncRow(runId);
    expect(owed?.synced_rev).toBeLessThan(owed?.rev as number);
    await measuredCreate(runId, caller, "fresh");
    const sent = await syncRow(runId);
    expect(sent?.synced_rev).toBe(sent?.rev);
  });

  it("taking a failed cleanup", async () => {
    const { runId, caller } = await busyRun();
    const doomed = await sealed(runId, caller, "doomed", [bytes(10)]);
    const r2 = await countR2(runId);
    let fail = true;
    r2.faults.delete = () => {
      if (fail) throw new Error("R2 is unavailable");
    };
    expect(
      await runStub(runId).artifactDelete({ caller, name: "doomed", jobId: caller.jobId }),
    ).toEqual({ ok: true, id: doomed });
    fail = false;
    expect((await artifactRow(runId, doomed))?.cleanup).toBe("delete");
    await measuredCreate(runId, caller, "fresh");
    expect((await artifactRow(runId, doomed))?.cleanup).toBeNull();
  });

  it("taking a dead task's unfinished row", async () => {
    const { runId, caller, other } = await busyRun(4);
    const dead = await runStub(runId).artifactCreate(other, { name: "dead", version: 7 });
    if (!dead.ok) throw new Error(dead.code);
    await endTask(runId, other);
    await measuredCreate(runId, caller, "fresh");
    expect((await artifactRow(runId, dead.id))?.state).toBe("failed");
  });

  it("with five unfinished uploads of five live jobs and nothing owed", async () => {
    const { runId, caller } = await spreadRun();
    await measuredCreate(runId, caller, "fresh");
  });

  it("taking a dead task's row behind four of other live jobs", async () => {
    const { runId, caller, others } = await spreadRun();
    await endTask(runId, others.at(-1) as (typeof others)[number]);
    await measuredCreate(runId, caller, "fresh");
    const [dead] = await inRun(runId, (r) =>
      storageOf(r).sql.exec("SELECT state FROM ci_artifacts WHERE name = 'open-f'").toArray(),
    );
    expect(dead).toEqual({ state: "failed" });
  });

  it("reclaiming a dead task's assembled row of the same name, with its cleanup", async () => {
    const { runId, caller, other } = await busyRun();
    await uploaded(runId, other, "same", [bytes(10)]);
    await endTask(runId, other);
    await measuredCreate(runId, caller, "same");
  });
});

describe("an attempt's 500 live artifacts", () => {
  it("are a hard cap: of two Creates held across admission at 499, exactly one is admitted", async () => {
    const { runId, caller } = await artifactRun();
    onFree();
    await clocks(runId, testDay(30) * DAY + 1_000);
    await sealed(runId, caller, "first", [bytes(10)]);
    await populate(runId, caller, 0, 0);
    await inRun(runId, (run) => {
      storageOf(run).sql.exec("UPDATE ci_artifact_attempts SET live = 499 WHERE attempt = 1");
      storageOf(run).sql.exec("DELETE FROM ci_artifact_credit");
    });
    const first = holdOnce();
    const second = holdOnce();
    let grants = 0;
    await setHooks(runId, {
      beforeArtifactGrant: () => (grants++ === 0 ? first.hold() : second.hold()),
    });
    const a = runStub(runId).artifactCreate(caller, { name: "a", version: 7 });
    await first.started;
    const b = runStub(runId).artifactCreate(caller, { name: "b", version: 7 });
    await second.started;
    first.release();
    second.release();
    const answers = [await a, await b].map((answer) => (answer.ok ? "ok" : answer.code)).sort();
    expect(answers).toEqual(["ok", "too_many"]);
    expect(
      await inRun(runId, (run) =>
        storageOf(run).sql.exec("SELECT live FROM ci_artifact_attempts WHERE attempt = 1").one(),
      ),
    ).toEqual({ live: 500 });
  });

  it("held by a dead task's unfinished uploads: a new name is admitted once a Create reclaims one", async () => {
    const { runId, caller } = await artifactRun(workflow(`${job("a")}\n${job("b")}`));
    const dead = await callerOf(runId, "b");
    await inRun(runId, (run) => {
      const sql = storageOf(run).sql;
      const now = run.context.now();
      for (let id = 1_000; id < 1_500; id++)
        sql.exec(
          `INSERT INTO ci_artifacts (id, attempt, job_id, task, name, state, r2_key, version,
             created_at, expires_at)
           VALUES (?, 1, ?, ?, ?, 'creating', ?, 7, ?, ?)`,
          id,
          dead.jobId,
          dead.task,
          `dead-${id}`,
          `runs/${runId}/artifacts/${id}`,
          now,
          now + 30 * DAY,
        );
      sql.exec("UPDATE runs SET next_artifact = 1500");
      sql.exec("INSERT INTO ci_artifact_attempts (attempt, live) VALUES (1, 500)");
    });
    expect(
      (
        await runStub(runId).completeTask(
          { jobId: dead.jobId, task: dead.task },
          { result: "success", logComplete: true },
        )
      ).ok,
    ).toBe(true);
    expect(
      await runStub(runId).artifactCreate(caller, { name: "fresh", version: 7 }),
    ).toMatchObject({ ok: true, id: 1_500 });
    const states = await inRun(runId, (run) =>
      storageOf(run)
        .sql.exec("SELECT state, count(*) AS n FROM ci_artifacts GROUP BY state ORDER BY state")
        .toArray(),
    );
    expect(states).toEqual([
      { state: "creating", n: 499 },
      { state: "failed", n: 1 },
      { state: "uploading", n: 1 },
    ]);
  });

  async function finishTask(runId: string, who: { jobId: number; task: number }) {
    const done = await runStub(runId).completeTask(
      { jobId: who.jobId, task: who.task },
      { result: "success", logComplete: true },
    );
    expect(done.ok).toBe(true);
  }

  async function unfinishedRows(
    runId: string,
    rows: readonly {
      readonly jobId: number;
      readonly task: number;
      readonly count: number;
      readonly attempt?: number;
    }[],
  ) {
    await inRun(runId, (run) => {
      const sql = storageOf(run).sql;
      const now = run.context.now();
      let id = 1_000;
      for (const { jobId, task, count, attempt = 1 } of rows) {
        for (let i = 0; i < count; i++, id++)
          sql.exec(
            `INSERT INTO ci_artifacts (id, attempt, job_id, task, name, state, r2_key, version,
               created_at, expires_at)
             VALUES (?, ?, ?, ?, ?, 'creating', ?, 7, ?, ?)`,
            id,
            attempt,
            jobId,
            task,
            `held-${id}`,
            `runs/${runId}/artifacts/${id}`,
            now,
            now + 30 * DAY,
          );
        sql.exec(
          `INSERT INTO ci_artifact_attempts (attempt, live) VALUES (?, ?)
           ON CONFLICT (attempt) DO UPDATE SET live = live + excluded.live`,
          attempt,
          count,
        );
      }
      sql.exec("UPDATE runs SET next_artifact = ?", id);
    });
  }

  async function secondAttempt() {
    const { f, runId, caller } = await artifactRun(workflow(`${job("a")}\n${job("b")}`));
    const first = { a: caller, b: await callerOf(runId, "b") };
    await finishTask(runId, first.a);
    await finishTask(runId, first.b);
    await drain(runId);
    expect(await runStub(runId).rerun(f.owner.principalId)).toMatchObject({ ok: true, attempt: 2 });
    await drain(runId);
    const second = { a: await callerOf(runId, "a", 2), b: await callerOf(runId, "b", 2) };
    expect(second.a.attempt).toBe(2);
    return { runId, first, second };
  }

  const stateCounts = (runId: string, attempt: number) =>
    inRun(runId, (run) =>
      storageOf(run)
        .sql.exec(
          "SELECT state, count(*) AS n FROM ci_artifacts WHERE attempt = ? GROUP BY state ORDER BY state",
          attempt,
        )
        .toArray(),
    );

  const liveOf = (runId: string, attempt: number) =>
    inRun(runId, (run) =>
      storageOf(run)
        .sql.exec("SELECT live FROM ci_artifact_attempts WHERE attempt = ?", attempt)
        .one(),
    );

  it("of a second attempt, held by its live uploads, refuse a Create without charge and leave the first attempt's dead uploads", async () => {
    const { runId, first, second } = await secondAttempt();
    await unfinishedRows(runId, [
      { jobId: first.b.jobId, task: first.b.task, count: 3, attempt: 1 },
      { jobId: second.b.jobId, task: second.b.task, count: 500, attempt: 2 },
    ]);
    onFree();
    await clocks(runId, testDay(33) * DAY + 1_000);
    await inRun(runId, (run) => storageOf(run).sql.exec("DELETE FROM ci_artifact_credit"));
    const refused = await rowsUsed(runId, () =>
      runStub(runId).artifactCreate(second.a, { name: "fresh", version: 7 }),
    );
    expect(refused.result).toEqual({ ok: false, code: "too_many" });
    expect(refused.read).toBeLessThanOrEqual(15);
    expect(refused.written).toBe(0);
    expect(
      await inRun(runId, (run) =>
        storageOf(run).sql.exec("SELECT count(*) AS n FROM ci_artifact_credit").one(),
      ),
    ).toEqual({ n: 0 });
    expect(await stateCounts(runId, 1)).toEqual([{ state: "creating", n: 3 }]);
    expect(await liveOf(runId, 1)).toEqual({ live: 3 });
  });

  it("of a second attempt, held by its own dead task's uploads, admit a Create past the first attempt's dead uploads", async () => {
    const { runId, first, second } = await secondAttempt();
    expect(first.b.task).toBeLessThan(second.b.task);
    await unfinishedRows(runId, [
      { jobId: first.b.jobId, task: first.b.task, count: 3, attempt: 1 },
      { jobId: second.b.jobId, task: second.b.task, count: 500, attempt: 2 },
    ]);
    await finishTask(runId, second.b);
    onFree();
    await clocks(runId, testDay(34) * DAY + 1_000);
    await inRun(runId, (run) => storageOf(run).sql.exec("DELETE FROM ci_artifact_credit"));
    const admitted = await rowsUsed(runId, () =>
      runStub(runId).artifactCreate(second.a, { name: "fresh", version: 7 }),
    );
    expect(admitted.result).toMatchObject({ ok: true });
    expect(admitted.read).toBeLessThanOrEqual(50);
    expect(admitted.written).toBeLessThanOrEqual(40);
    expect(await stateCounts(runId, 1)).toEqual([{ state: "creating", n: 3 }]);
    expect(await stateCounts(runId, 2)).toEqual([
      { state: "creating", n: 499 },
      { state: "failed", n: 1 },
      { state: "uploading", n: 1 },
    ]);
  });

  it("behind five live uploads, a Create at the cap is refused without charge until their task ends", async () => {
    const { runId, caller } = await artifactRun(workflow(`${job("a")}\n${job("b")}\n${job("c")}`));
    const live = await callerOf(runId, "c");
    const dead = await callerOf(runId, "b");
    expect(live.task).toBeLessThan(dead.task);
    await unfinishedRows(runId, [
      { jobId: live.jobId, task: live.task, count: 5 },
      { jobId: dead.jobId, task: dead.task, count: 495 },
    ]);
    await finishTask(runId, dead);
    onFree();
    await clocks(runId, testDay(31) * DAY + 1_000);
    await inRun(runId, (run) => storageOf(run).sql.exec("DELETE FROM ci_artifact_credit"));
    for (let attempt = 0; attempt < 2; attempt++) {
      const refused = await rowsUsed(runId, () =>
        runStub(runId).artifactCreate(caller, { name: "fresh", version: 7 }),
      );
      expect(refused.result).toEqual({ ok: false, code: "too_many" });
      expect(refused.read).toBeLessThanOrEqual(15);
      expect(refused.written).toBe(0);
    }
    expect(
      await inRun(runId, (run) =>
        storageOf(run).sql.exec("SELECT count(*) AS n FROM ci_artifact_credit").one(),
      ),
    ).toEqual({ n: 0 });
    await finishTask(runId, live);
    expect(
      await runStub(runId).artifactCreate(caller, { name: "fresh", version: 7 }),
    ).toMatchObject({ ok: true });
  });

  it("behind four live uploads, a Free Create at the cap reclaims the dead fifth within its price", async () => {
    const { runId, caller } = await artifactRun(workflow(`${job("a")}\n${job("b")}\n${job("c")}`));
    const live = await callerOf(runId, "c");
    const dead = await callerOf(runId, "b");
    await unfinishedRows(runId, [
      { jobId: live.jobId, task: live.task, count: 4 },
      { jobId: dead.jobId, task: dead.task, count: 496 },
    ]);
    const open = await runStub(runId).artifactCreate(dead, { name: "open-upload", version: 7 });
    expect(open).toMatchObject({ ok: false, code: "too_many" });
    await inRun(runId, (run) =>
      storageOf(run).sql.exec(
        "UPDATE ci_artifacts SET state = 'uploading', upload_id = 'gone-upload' WHERE task = ?",
        dead.task,
      ),
    );
    await finishTask(runId, dead);
    onFree();
    await clocks(runId, testDay(32) * DAY + 1_000);
    await inRun(runId, (run) => storageOf(run).sql.exec("DELETE FROM ci_artifact_credit"));
    const admitted = await rowsUsed(runId, () =>
      runStub(runId).artifactCreate(caller, { name: "fresh", version: 7 }),
    );
    expect(admitted.result).toMatchObject({ ok: true });
    expect(admitted.read).toBeLessThanOrEqual(50);
    expect(admitted.written).toBeLessThanOrEqual(40);
  });

  it("with a storage sync owed, a Create at the cap still reclaims a dead task's upload", async () => {
    const { runId, caller } = await artifactRun(workflow(`${job("a")}\n${job("b")}`));
    const dead = await callerOf(runId, "b");
    await unfinishedRows(runId, [{ jobId: dead.jobId, task: dead.task, count: 500 }]);
    await finishTask(runId, dead);
    await inRun(runId, (run) =>
      storageOf(run).sql.exec(
        `INSERT INTO ci_artifact_storage_sync (id, rev, synced_rev, bytes) VALUES (1, 2, 1, 0)
         ON CONFLICT (id) DO UPDATE SET rev = synced_rev + 1`,
      ),
    );
    expect(
      await runStub(runId).artifactCreate(caller, { name: "fresh", version: 7 }),
    ).toMatchObject({ ok: true });
    expect(
      await inRun(runId, (run) =>
        storageOf(run)
          .sql.exec("SELECT count(*) AS n FROM ci_artifacts WHERE state = 'failed'")
          .one(),
      ),
    ).toEqual({ n: 1 });
  });

  it("all sealed and valid refuse a new name", async () => {
    const { runId, caller } = await artifactRun();
    await populate(runId, caller, 500, 0);
    expect(await runStub(runId).artifactCreate(caller, { name: "fresh", version: 7 })).toEqual({
      ok: false,
      code: "too_many",
    });
    expect(
      await inRun(runId, (run) =>
        storageOf(run).sql.exec("SELECT live FROM ci_artifact_attempts WHERE attempt = 1").one(),
      ),
    ).toEqual({ live: 500 });
  });
});
