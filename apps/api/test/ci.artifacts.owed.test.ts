import { env } from "cloudflare:workers";
import { uniqueId } from "@fyrden/testing";
import { describe, expect, it } from "vitest";
import { sendArtifactStorage } from "../src/ci/artifact-credit.js";
import { ciVariableOverrides } from "../src/ci/budget.js";
import { LOG_LATE_MS } from "../src/do/run/logs.js";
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
  MIB,
  onFree,
  ops,
  putBlock,
  queuedJobs,
  runStub,
  sealed,
  setHooks,
  storageOf,
  storageRow,
  storageTotal,
  syncRow,
  testDay,
  uploaded,
} from "./helpers/artifacts.js";
import { advance, drain, job, workflow } from "./helpers/runs.js";

const two = workflow(`${job("a")}\n${job("b")}`);
const alarmOf = (runId: string) => inRun(runId, (r) => storageOf(r).getAlarm());

async function endTask(runId: string, caller: { jobId: number; task: number }) {
  const done = await runStub(runId).completeTask(
    { jobId: caller.jobId, task: caller.task },
    { result: "success", logComplete: true },
  );
  expect(done.ok).toBe(true);
}

async function padTotalTo(bytes: number) {
  const missing = bytes - (await storageTotal());
  expect(missing).toBeGreaterThanOrEqual(0);
  await env.DIRECTORY.prepare(
    "INSERT INTO ci_artifact_storage (run_id, bytes, rev, updated_at) VALUES (?, ?, 1, 0)",
  )
    .bind(uniqueId("pad-run"), missing)
    .run();
}

describe("a failed cleanup", () => {
  it("answers the delete, stays owed with its bytes counted and no job or alarm, and the next Create takes it", async () => {
    const { runId, caller } = await artifactRun();
    const id = await sealed(runId, caller, "d", [bytes(300)]);
    expect(await storageRow(runId)).toMatchObject({ bytes: 300 });
    const jobs = await queuedJobs(runId);
    const alarm = await alarmOf(runId);
    const r2 = await countR2(runId);
    let fail = true;
    r2.faults.delete = () => {
      if (fail) throw new Error("R2 is unavailable");
    };
    expect(await runStub(runId).artifactDelete({ caller, name: "d", jobId: caller.jobId })).toEqual(
      { ok: true, id },
    );
    expect(await artifactRow(runId, id)).toMatchObject({
      state: "deleted",
      cleanup: "delete",
      cleanup_tried: 1,
      counted: 1,
    });
    expect(await queuedJobs(runId)).toEqual(jobs);
    expect(await alarmOf(runId)).toBe(alarm);
    expect(await storageRow(runId)).toMatchObject({ bytes: 300 });
    fail = false;
    expect((await runStub(runId).artifactCreate(caller, { name: "next", version: 7 })).ok).toBe(
      true,
    );
    expect(await artifactRow(runId, id)).toMatchObject({ cleanup: null, counted: 0 });
    expect(await storageRow(runId)).toMatchObject({ bytes: 0 });
    expect(await queuedJobs(runId)).toEqual(jobs);
  });

  it("taken by a Create whose R2 call fails again leaves it owed and still admits the Create", async () => {
    const { runId, caller } = await artifactRun();
    const id = await sealed(runId, caller, "d", [bytes(30)]);
    const r2 = await countR2(runId);
    r2.faults.delete = () => {
      throw new Error("R2 is unavailable");
    };
    await runStub(runId).artifactDelete({ caller, name: "d", jobId: caller.jobId });
    expect((await runStub(runId).artifactCreate(caller, { name: "n", version: 7 })).ok).toBe(true);
    expect(ops(r2.calls)).toEqual(["delete", "delete", "create"]);
    expect(await artifactRow(runId, id)).toMatchObject({ cleanup: "delete", counted: 1 });
  });

  it("held at its R2 step while a Create takes the same row: the bytes come off once", async () => {
    const { runId, caller } = await artifactRun();
    const id = await sealed(runId, caller, "d", [bytes(500)]);
    const r2 = await countR2(runId);
    let fail = true;
    r2.faults.delete = () => {
      if (fail) throw new Error("R2 is unavailable");
    };
    await runStub(runId).artifactDelete({ caller, name: "d", jobId: caller.jobId });
    fail = false;
    const held = holdOnce();
    await setHooks(runId, { beforeArtifactCleanup: () => held.hold() });
    const replay = runStub(runId).artifactDelete({ repoId: await repoOf(runId), id });
    await held.started;
    await setHooks(runId, {});
    expect((await runStub(runId).artifactCreate(caller, { name: "n", version: 7 })).ok).toBe(true);
    expect(await syncRow(runId)).toMatchObject({ bytes: 0 });
    held.release();
    expect(await replay).toEqual({ ok: true, id });
    const sync = await syncRow(runId);
    expect(sync).toMatchObject({ bytes: 0 });
    expect(ops(r2.calls).filter((op) => op === "delete")).toEqual(["delete", "delete"]);
    expect(await storageRow(runId)).toMatchObject({ bytes: 0, rev: sync?.rev });
  });

  it("held at its abort while a Create takes the same row: the replay's fenced step changes nothing", async () => {
    const { runId, caller } = await artifactRun(two);
    const other = await callerOf(runId, "b");
    const up = await runStub(runId).artifactCreate(other, { name: "open", version: 7 });
    if (!up.ok) throw new Error(up.code);
    await endTask(runId, other);
    const r2 = await countR2(runId);
    const held = holdOnce();
    await setHooks(runId, {
      beforeArtifactCleanup: (_, phase) => (phase === "abort" ? held.hold() : undefined),
    });
    const reclaiming = runStub(runId).artifactCreate(caller, { name: "open", version: 7 });
    await held.started;
    await setHooks(runId, {});
    expect((await runStub(runId).artifactCreate(caller, { name: "x", version: 7 })).ok).toBe(true);
    expect(await artifactRow(runId, up.id)).toMatchObject({ cleanup: null, upload_id: null });
    held.release();
    expect((await reclaiming).ok).toBe(true);
    const key = (await artifactRow(runId, up.id))?.r2_key;
    expect(r2.calls.filter((c) => c.key === key).map((c) => c.op)).toEqual(["abort", "delete"]);
  });
});

async function repoOf(runId: string): Promise<string> {
  return inRun(runId, (r) => r.engine.run()?.repo_id as string);
}

describe("owed items", () => {
  it("are taken one a Create: a pending sync, then a cleanup, then a dead task's row", async () => {
    const { runId, caller } = await artifactRun(two);
    const other = await callerOf(runId, "b");
    const cleanupId = await sealed(runId, caller, "c", [bytes(10)]);
    const down = await directoryDown(runId, /ci_artifact_storage/);
    await uploaded(runId, caller, "s", [bytes(20)]);
    const owedSync = await syncRow(runId);
    expect(owedSync?.rev).toBeGreaterThan(owedSync?.synced_rev as number);
    const r2 = await countR2(runId);
    r2.faults.delete = () => {
      throw new Error("R2 is unavailable");
    };
    await runStub(runId).artifactDelete({ caller, name: "c", jobId: caller.jobId });
    delete r2.faults.delete;
    const dead = await runStub(runId).artifactCreate(other, { name: "dead", version: 7 });
    if (!dead.ok) throw new Error(dead.code);
    await endTask(runId, other);
    down.on = false;

    const create = (name: string) => runStub(runId).artifactCreate(caller, { name, version: 7 });
    expect((await create("one")).ok).toBe(true);
    expect(await syncRow(runId)).toMatchObject({ synced_rev: owedSync?.rev });
    expect((await artifactRow(runId, cleanupId))?.cleanup).toBe("delete");
    expect((await artifactRow(runId, dead.id))?.state).toBe("uploading");

    expect((await create("two")).ok).toBe(true);
    expect((await artifactRow(runId, cleanupId))?.cleanup).toBeNull();
    expect((await artifactRow(runId, dead.id))?.state).toBe("uploading");

    expect((await create("three")).ok).toBe(true);
    expect(await artifactRow(runId, dead.id)).toMatchObject({ state: "failed", cleanup: null });
  });

  it("look at no more than five unfinished rows for a dead task's, which the erasure then aborts", async () => {
    const { runId, caller } = await artifactRun(two);
    const other = await callerOf(runId, "b");
    for (let i = 0; i < 5; i++)
      expect(
        (await runStub(runId).artifactCreate(caller, { name: `live${i}`, version: 7 })).ok,
      ).toBe(true);
    const dead = await runStub(runId).artifactCreate(other, { name: "dead", version: 7 });
    if (!dead.ok) throw new Error(dead.code);
    await endTask(runId, other);
    expect((await runStub(runId).artifactCreate(caller, { name: "more", version: 7 })).ok).toBe(
      true,
    );
    expect((await artifactRow(runId, dead.id))?.state).toBe("uploading");
    expect(await runStub(runId).erase(await repoOf(runId))).toBe(true);
    const aborts = await inRun(runId, (r) =>
      storageOf(r).sql.exec("SELECT upload_id FROM ci_artifact_aborts").toArray(),
    );
    expect(aborts).toContainEqual({ upload_id: dead.uploadId });
    expect(aborts).toHaveLength(7);
  });

  it("include a negative sync that keeps the total at Free's cap: the next Create sends it first and is admitted", async () => {
    const { runId, caller } = await artifactRun();
    onFree();
    await clocks(runId, testDay(1) * 86_400_000 + 3_600_000);
    await sealed(runId, caller, "big", [bytes(1_000)]);
    const capMib = Math.ceil((await storageTotal()) / MIB) + 1;
    await padTotalTo(capMib * MIB);
    ciVariableOverrides.FYRDEN_CI_ARTIFACT_STORAGE_MIB = String(capMib);
    expect(await runStub(runId).artifactCreate(caller, { name: "refused", version: 7 })).toEqual({
      ok: false,
      code: "storage_full",
    });
    const down = await directoryDown(runId, /INSERT INTO ci_artifact_storage /);
    expect(
      (await runStub(runId).artifactDelete({ caller, name: "big", jobId: caller.jobId })).ok,
    ).toBe(true);
    expect(await storageTotal()).toBe(capMib * MIB);
    down.on = false;
    expect((await runStub(runId).artifactCreate(caller, { name: "fits", version: 7 })).ok).toBe(
      true,
    );
    expect(await storageTotal()).toBe(capMib * MIB - 1_000);
  });
});

describe("a run retired with artifact work owed", () => {
  it("counts it as owed, and its erasure ends it", async () => {
    const { runId, caller } = await artifactRun();
    await inRun(runId, (run) => {
      run.policy = { ...run.policy, retentionMs: 2 * 86_400_000 };
    });
    await sealed(runId, caller, "d", [bytes(10)]);
    const r2 = await countR2(runId);
    r2.faults.delete = () => {
      throw new Error("R2 is unavailable");
    };
    await runStub(runId).artifactDelete({ caller, name: "d", jobId: caller.jobId });
    await endTask(runId, caller);
    await drain(runId);
    const retiredAt = await inRun(runId, (run) => {
      const [latest] = run.engine.rows<{ completed_at: number }>(
        "SELECT completed_at FROM run_attempts ORDER BY attempt DESC LIMIT 1",
      );
      return (latest?.completed_at as number) + run.policy.retentionMs;
    });
    const seen = await inRun(runId, async (run) => {
      const metrics = run.context.metrics as { count: (...args: unknown[]) => void };
      const original = metrics.count;
      const counted: unknown[] = [];
      metrics.count = (...args: unknown[]) => {
        if (args[0] === "ci.run_retired_owed") counted.push(args[1]);
        return original.apply(metrics, args);
      };
      (run.context as { now: () => number }).now = () => retiredAt;
      try {
        await run.alarm();
      } finally {
        metrics.count = original;
      }
      return counted;
    });
    expect(seen).toContainEqual({ owed: "artifacts" });
    expect(await inRun(runId, (r) => r.engine.rows("SELECT 1 FROM run_erasure"))).toHaveLength(1);
  });
});

describe("the run's storage count", () => {
  it("held in two sends released newest first keeps the newer revision", async () => {
    const { runId, caller } = await artifactRun();
    const first = await sealed(runId, caller, "one", [bytes(100)]);
    const base = (await syncRow(runId))?.rev as number;
    const older = holdOnce();
    const newer = holdOnce();
    await setHooks(runId, {
      beforeArtifactStorageSync: (rev) =>
        rev === base + 1 ? older.hold() : rev === base + 2 ? newer.hold() : undefined,
    });
    const deleting = runStub(runId).artifactDelete({ caller, name: "one", jobId: caller.jobId });
    await older.started;
    const assembling = uploaded(runId, caller, "two", [bytes(40)]);
    await newer.started;
    newer.release();
    await assembling;
    expect(await storageRow(runId)).toMatchObject({ rev: base + 2, bytes: 40 });
    older.release();
    expect(await deleting).toEqual({ ok: true, id: first });
    expect(await storageRow(runId)).toMatchObject({ rev: base + 2, bytes: 40 });
    expect(await syncRow(runId)).toMatchObject({ rev: base + 2, synced_rev: base + 2, bytes: 40 });
  });

  it("whose answer was lost is sent again, acknowledged by the stored revision and changing nothing", async () => {
    const { runId, caller } = await artifactRun();
    let lose = true;
    await setHooks(runId, {
      afterArtifactStorageSync: () => {
        if (lose) {
          lose = false;
          throw new Error("the answer was lost");
        }
      },
    });
    await uploaded(runId, caller, "x", [bytes(70)]);
    const sync = await syncRow(runId);
    expect(sync?.synced_rev).toBeLessThan(sync?.rev as number);
    const stored = await storageRow(runId);
    expect(stored).toMatchObject({ rev: sync?.rev, bytes: 70 });
    const total = await storageTotal();
    expect((await runStub(runId).artifactCreate(caller, { name: "y", version: 7 })).ok).toBe(true);
    expect(await syncRow(runId)).toMatchObject({ synced_rev: sync?.rev });
    expect(await storageRow(runId)).toEqual(stored);
    expect(await storageTotal()).toBe(total);
  });

  it("failing while the directory is down stays owed, and the next send carries the current revision", async () => {
    const { runId, caller } = await artifactRun();
    const down = await directoryDown(runId, /ci_artifact_storage/);
    await uploaded(runId, caller, "a1", [bytes(10)]);
    await uploaded(runId, caller, "a2", [bytes(20)]);
    expect(await storageRow(runId)).toBeNull();
    down.on = false;
    expect((await runStub(runId).artifactCreate(caller, { name: "b", version: 7 })).ok).toBe(true);
    const sync = await syncRow(runId);
    expect(await storageRow(runId)).toMatchObject({ bytes: 30, rev: sync?.rev });
  });

  it("refuses an older revision, and an erased row never changes again", async () => {
    const runId = uniqueId("run");
    const db = env.DIRECTORY;
    const send = (rev: number, bytes: number, erased = false) =>
      sendArtifactStorage(db, { runId, rev, bytes, erased, at: 1 });
    const before = await storageTotal();
    expect(await send(2, 50)).toBe(true);
    expect(await send(1, 999)).toBe(true);
    expect(await storageRow(runId)).toMatchObject({ rev: 2, bytes: 50 });
    expect(await send(3, 0, true)).toBe(true);
    expect(await send(9, 77)).toBe(true);
    expect(await storageRow(runId)).toEqual({ rev: 3, bytes: 0, erased: 1 });
    expect(await storageTotal()).toBe(before);
  });

  it("is a tombstone after a run retires with a positive revision owed, and the total drops by its bytes", async () => {
    const { f, runId, caller } = await artifactRun();
    await sealed(runId, caller, "kept", [bytes(400)]);
    const down = await directoryDown(runId, /ci_artifact_storage/);
    await uploaded(runId, caller, "owed", [bytes(25)]);
    down.on = false;
    const total = await storageTotal();
    expect(await runStub(runId).erase(f.repo.id)).toBe(true);
    await advance(runId, LOG_LATE_MS);
    expect(await storageRow(runId)).toMatchObject({ bytes: 0, erased: 1 });
    expect(await storageTotal()).toBe(total - 400);
    const sums = await env.DIRECTORY.prepare(
      "SELECT (SELECT coalesce(sum(bytes), 0) FROM ci_artifact_storage) AS rows, (SELECT bytes FROM ci_artifact_storage_total) AS total",
    ).first<{ rows: number; total: number }>();
    expect(sums?.rows).toBe(sums?.total);
  });
});

describe("an erased run", () => {
  it("with the directory down still empties its R2 prefix, keeps its purge pending, and ends it once the tombstone lands", async () => {
    const { f, runId, caller } = await artifactRun();
    await sealed(runId, caller, "kept", [bytes(200)]);
    const runPrefix = `runs/${runId}/`;
    expect((await env.CI.list({ prefix: runPrefix })).objects).not.toEqual([]);
    const total = await storageTotal();
    expect(await runStub(runId).erase(f.repo.id)).toBe(true);
    const down = await directoryDown(runId, /ci_artifact_storage/);
    await advance(runId, LOG_LATE_MS);
    expect((await env.CI.list({ prefix: runPrefix })).objects).toEqual([]);
    expect(await queuedJobs(runId)).toEqual([{ kind: "run_log_purge" }]);
    expect(await storageRow(runId)).toMatchObject({ bytes: 200, erased: 0 });
    const sync = await syncRow(runId);
    expect(sync?.synced_rev).toBeLessThan(sync?.rev as number);
    down.on = false;
    await advance(runId, await inRun(runId, (r) => r.policy.sweepMs));
    expect(await storageRow(runId)).toMatchObject({ bytes: 0, erased: 1 });
    expect(await storageTotal()).toBe(total - 200);
    expect(await queuedJobs(runId)).toEqual([]);
  });

  it("aborts its open uploads before its purge lists, a failed abort keeping the job, then sends its tombstone", async () => {
    const { f, runId, caller } = await artifactRun();
    await sealed(runId, caller, "kept", [bytes(200)]);
    const open = await runStub(runId).artifactCreate(caller, { name: "open", version: 7 });
    if (!open.ok) throw new Error(open.code);
    const up = await runStub(runId).artifactCreate(caller, { name: "asm", version: 7 });
    if (!up.ok) throw new Error(up.code);
    const uuid = crypto.randomUUID();
    await putBlock(runId, { ...up, task: caller.task }, uuid, 0, bytes(30));
    const held = holdOnce();
    await setHooks(runId, { beforeArtifactComplete: () => held.hold() });
    const assembling = runStub(runId).artifactAssemble({
      id: up.id,
      task: caller.task,
      xml: blockList(uuid, 1),
    });
    await held.started;
    const total = await storageTotal();
    expect(await runStub(runId).erase(f.repo.id)).toBe(true);
    expect(
      await inRun(runId, (r) =>
        storageOf(r)
          .sql.exec("SELECT upload_id FROM ci_artifact_aborts ORDER BY upload_id")
          .toArray(),
      ),
    ).toEqual(
      [{ upload_id: open.uploadId }, { upload_id: up.uploadId }].sort((a, b) =>
        a.upload_id < b.upload_id ? -1 : 1,
      ),
    );
    const r2 = await countR2(runId);
    let failOnce = true;
    r2.faults.abort = () => {
      if (failOnce) {
        failOnce = false;
        throw new Error("R2 is unavailable");
      }
    };
    await inRun(runId, (r) => {
      r.logPurgeCalls = 2;
    });
    await advance(runId, LOG_LATE_MS);
    expect(ops(r2.calls)).toEqual(["abort"]);
    expect(await queuedJobs(runId)).toEqual([{ kind: "run_log_purge" }]);
    await advance(runId, 30 * 60_000);
    expect(ops(r2.calls).slice(0, 3)).toEqual(["abort", "abort", "abort"]);
    expect(ops(r2.calls)).toContain("list");
    expect(ops(r2.calls).indexOf("list")).toBe(3);
    expect(await storageRow(runId)).toMatchObject({ bytes: 0, erased: 1 });
    expect(await storageTotal()).toBe(total - 200);
    expect(await queuedJobs(runId)).toEqual([]);
    held.release();
    expect(await assembling).toEqual({ ok: false, code: "upload_gone" });
    const runPrefix = `runs/${runId}/`;
    expect((await env.CI.list({ prefix: runPrefix })).objects).toEqual([]);
  });
});
