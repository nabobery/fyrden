import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { ciVariableOverrides } from "../src/ci/budget.js";
import { ARTIFACT_PART_CAP } from "../src/do/run/artifacts.js";
import {
  artifactRow,
  artifactRun,
  blockList,
  bytes,
  callerOf,
  clocks,
  countR2,
  creditRow,
  directoryDown,
  holdOnce,
  inRun,
  onFree,
  ops,
  putBlock,
  runStub,
  sealed,
  setHooks,
  storageOf,
  storageTotal,
  syncRow,
  testDay,
  uploaded,
} from "./helpers/artifacts.js";
import { job, workflow } from "./helpers/runs.js";

const DAY = 86_400_000;
const two = workflow(`${job("a")}\n${job("b")}`);

const dayRow = (day: number) =>
  env.DIRECTORY.prepare("SELECT upload, reads FROM ci_artifact_days WHERE day = ?")
    .bind(day)
    .first<{ upload: number; reads: number }>();

const fillDay = (day: number, upload: number, reads: number) =>
  env.DIRECTORY.prepare("INSERT INTO ci_artifact_days (day, upload, reads) VALUES (?, ?, ?)")
    .bind(day, upload, reads)
    .run();

async function countGrants(runId: string) {
  const asked: string[] = [];
  await setHooks(runId, {
    beforeArtifactGrant: (pool) => {
      asked.push(pool);
    },
  });
  return asked;
}

describe("artifact uploads on Free", () => {
  it("are refused before admission while the switch is off, charging and writing nothing", async () => {
    const { runId, caller } = await artifactRun();
    const day = testDay(1);
    await clocks(runId, day * DAY + 1_000);
    const id = await sealed(runId, caller, "paid-made", [bytes(10)]);
    onFree(false);
    const r2 = await countR2(runId);
    expect(await runStub(runId).artifactCreate(caller, { name: "new", version: 7 })).toEqual({
      ok: false,
      code: "not_enabled",
    });
    expect(r2.calls).toEqual([]);
    expect(await creditRow(runId, "upload")).toBeUndefined();
    expect(await dayRow(day)).toBeNull();
    expect(
      await inRun(runId, (r) =>
        storageOf(r).sql.exec("SELECT count(*) AS n FROM ci_artifacts").one(),
      ),
    ).toEqual({ n: 1 });
    expect(await runStub(runId).artifactList(caller, { name: "paid-made" })).toMatchObject({
      ok: true,
      artifacts: [{ id }],
    });
    expect(
      (await runStub(runId).artifactSign(caller, { name: "paid-made", jobId: caller.jobId })).ok,
    ).toBe(true);
    expect((await runStub(runId).artifactDownloadBegin({ id })).ok).toBe(true);
    const repoId = await inRun(runId, (r) => r.engine.run()?.repo_id as string);
    expect(await runStub(runId).artifactRead(repoId, { id })).toMatchObject({ ok: true });
    expect(await runStub(runId).artifactDelete({ repoId, id })).toEqual({ ok: true, id });
    expect(await dayRow(day)).toEqual({ upload: 64, reads: 64 });
  });

  it("on Paid ignore the switch and take no credit", async () => {
    const { runId, caller } = await artifactRun();
    const day = testDay(2);
    await clocks(runId, day * DAY + 1_000);
    const asked = await countGrants(runId);
    await sealed(runId, caller, "p", [bytes(10)]);
    expect((await runStub(runId).artifactList(caller)).ok).toBe(true);
    expect(asked).toEqual([]);
    expect(await creditRow(runId, "upload")).toBeUndefined();
    expect(await dayRow(day)).toBeNull();
  });

  it("charge each call's units from whole grants of the directory's day", async () => {
    const { runId, caller } = await artifactRun();
    onFree();
    const day = testDay(3);
    await clocks(runId, day * DAY + 1_000);
    await sealed(runId, caller, "f", [bytes(10)]);
    expect(await creditRow(runId, "upload")).toEqual({ day, units: 64 - 10, spent_until: null });
    expect(await dayRow(day)).toEqual({ upload: 64, reads: 0 });
    await runStub(runId).artifactList(caller);
    await runStub(runId).artifactList(caller, { name: "f" });
    await runStub(runId).artifactSign(caller, { name: "f", jobId: caller.jobId });
    expect(await creditRow(runId, "read")).toMatchObject({ day, units: 64 - 8 });
  });
});

describe("a pool at its limit", () => {
  it("refuses the upload pool's calls until midnight, asking the directory once", async () => {
    const { runId, caller } = await artifactRun();
    onFree();
    const day = testDay(4);
    await fillDay(day, 800 - 63, 0);
    await clocks(runId, day * DAY + 1_000);
    const asked = await countGrants(runId);
    const create = () => runStub(runId).artifactCreate(caller, { name: "x", version: 7 });
    expect(await create()).toEqual({ ok: false, code: "quota_spent", retryAt: (day + 1) * DAY });
    expect(await create()).toEqual({ ok: false, code: "quota_spent", retryAt: (day + 1) * DAY });
    expect(asked).toEqual(["upload"]);
    expect(await creditRow(runId, "upload")).toEqual({
      day,
      units: 0,
      spent_until: (day + 1) * DAY,
    });
    await clocks(runId, (day + 1) * DAY + 1_000);
    expect((await create()).ok).toBe(true);
    expect(asked).toEqual(["upload", "upload"]);
  });

  it("refuses Put Block, Put Block List, Finalize and Delete once spent, while held units still spend", async () => {
    const { runId, caller } = await artifactRun();
    onFree();
    const day = testDay(5);
    await clocks(runId, day * DAY + 1_000);
    const id = await sealed(runId, caller, "s", [bytes(10)]);
    const created = await runStub(runId).artifactCreate(caller, { name: "u", version: 7 });
    if (!created.ok) throw new Error(created.code);
    await env.DIRECTORY.prepare("UPDATE ci_artifact_days SET upload = 800 WHERE day = ?")
      .bind(day)
      .run();
    await inRun(runId, (r) => {
      storageOf(r).sql.exec("UPDATE ci_artifact_credit SET units = 1 WHERE pool = 'upload'");
    });
    const uuid = crypto.randomUUID();
    expect(await putBlock(runId, { ...created, task: caller.task }, uuid, 0, bytes(10))).toEqual({
      began: true,
      applied: true,
    });
    const spent = { ok: false, code: "quota_spent", retryAt: (day + 1) * DAY };
    expect(
      await runStub(runId).artifactBlockBegin({
        id: created.id,
        uploadId: created.uploadId,
        task: caller.task,
        part: 1,
        uuid,
        length: 10,
      }),
    ).toEqual(spent);
    expect(
      await runStub(runId).artifactAssemble({
        id: created.id,
        task: caller.task,
        xml: blockList(uuid, 1),
      }),
    ).toEqual(spent);
    expect(await runStub(runId).artifactFinalize(caller, { name: "u", size: 10 })).toEqual(spent);
    expect(await runStub(runId).artifactDelete({ caller, name: "s", jobId: caller.jobId })).toEqual(
      spent,
    );
    const repoId = await inRun(runId, (r) => r.engine.run()?.repo_id as string);
    expect(await runStub(runId).artifactDelete({ repoId, id })).toEqual(spent);
    expect((await artifactRow(runId, id))?.state).toBe("sealed");
  });

  it("refuses the read pool's list, a sign whose GET would not be admitted, and the GET", async () => {
    const { runId, caller } = await artifactRun();
    const day = testDay(6);
    await clocks(runId, day * DAY + 1_000);
    const id = await sealed(runId, caller, "r", [bytes(10)]);
    onFree();
    await fillDay(day, 0, 1_000 - 63);
    const spent = { ok: false, code: "quota_spent", retryAt: (day + 1) * DAY };
    expect(await runStub(runId).artifactList(caller)).toEqual(spent);
    await inRun(runId, (r) => {
      storageOf(r).sql.exec("UPDATE ci_artifact_credit SET units = 1 WHERE pool = 'read'");
    });
    expect(await runStub(runId).artifactSign(caller, { name: "r", jobId: caller.jobId })).toEqual(
      spent,
    );
    expect((await runStub(runId).artifactDownloadBegin({ id })).ok).toBe(true);
    expect(await runStub(runId).artifactDownloadBegin({ id })).toEqual(spent);
  });

  it("refuses Create at the storage cap with its units spent", async () => {
    const { runId, caller } = await artifactRun();
    onFree();
    const day = testDay(7);
    await clocks(runId, day * DAY + 1_000);
    ciVariableOverrides.FYRDEN_CI_ARTIFACT_STORAGE_MIB = "0";
    expect(await runStub(runId).artifactCreate(caller, { name: "x", version: 7 })).toEqual({
      ok: false,
      code: "storage_full",
    });
    expect(await creditRow(runId, "upload")).toMatchObject({ units: 59 });
    expect(await storageTotal()).toBeGreaterThanOrEqual(0);
  });
});

describe("grants and the clocks", () => {
  it("charged by the directory a second after midnight spend before the run's midnight", async () => {
    const { runId, caller } = await artifactRun();
    onFree();
    const day = testDay(8);
    await clocks(runId, (day + 1) * DAY - 1_000, (day + 1) * DAY + 1_000);
    expect((await runStub(runId).artifactList(caller)).ok).toBe(true);
    expect(await creditRow(runId, "read")).toMatchObject({ day: day + 1, units: 58 });
  });

  it("charged by the directory a second before the run's midnight are dropped, never spent", async () => {
    const { runId, caller } = await artifactRun();
    onFree();
    const day = testDay(9);
    const d1 = await clocks(runId, (day + 1) * DAY + 1_000, (day + 1) * DAY - 1_000);
    expect(await runStub(runId).artifactList(caller)).toEqual({ ok: false, code: "unavailable" });
    expect(await creditRow(runId, "read")).toMatchObject({ day, units: 64 });
    expect(await dayRow(day)).toEqual({ upload: 0, reads: 64 });
    d1.now = (day + 1) * DAY + 2_000;
    expect((await runStub(runId).artifactList(caller)).ok).toBe(true);
    expect(await creditRow(runId, "read")).toMatchObject({ day: day + 1, units: 58 });
  });

  it("answered in reverse order across midnight keep the later day's grant and discard the earlier", async () => {
    const { runId, caller } = await artifactRun();
    onFree();
    const day = testDay(10);
    const d1 = await clocks(runId, (day + 1) * DAY - 500, (day + 1) * DAY - 1_000);
    const held = holdOnce();
    let first = true;
    await setHooks(runId, {
      afterArtifactGrant: async () => {
        if (first) {
          first = false;
          d1.now = (day + 1) * DAY + 500;
          await held.hold();
        }
      },
    });
    const earlier = runStub(runId).artifactList(caller, { name: "a" });
    await held.started;
    expect((await runStub(runId).artifactList(caller, { name: "b" })).ok).toBe(true);
    expect(await creditRow(runId, "read")).toMatchObject({ day: day + 1, units: 63 });
    held.release();
    expect((await earlier).ok).toBe(true);
    expect(await creditRow(runId, "read")).toMatchObject({ day: day + 1, units: 62 });
    expect(await dayRow(day)).toMatchObject({ reads: 64 });
    expect(await dayRow(day + 1)).toMatchObject({ reads: 64 });
  });

  it("answered after the run was erased is discarded", async () => {
    const { f, runId, caller } = await artifactRun();
    onFree();
    const day = testDay(11);
    await clocks(runId, day * DAY + 1_000);
    const held = holdOnce();
    await setHooks(runId, { afterArtifactGrant: () => held.hold() });
    const listing = runStub(runId).artifactList(caller);
    await held.started;
    expect(await runStub(runId).erase(f.repo.id)).toBe(true);
    held.release();
    expect(await listing).toEqual({ ok: false, code: "unavailable" });
    expect(await creditRow(runId, "read")).toBeUndefined();
    expect(await dayRow(day)).toEqual({ upload: 0, reads: 64 });
  });

  it("whose answer was lost was charged, and the next call asks again", async () => {
    const { runId, caller } = await artifactRun();
    onFree();
    const day = testDay(12);
    await clocks(runId, day * DAY + 1_000);
    let lose = true;
    await inRun(runId, (run) => {
      const db = run.artifactDb;
      run.artifactDb = new Proxy(db, {
        get(target, prop) {
          if (prop === "batch")
            return async (statements: D1PreparedStatement[]) => {
              const results = await target.batch(statements);
              if (lose) {
                lose = false;
                throw new Error("the answer was lost");
              }
              return results;
            };
          const value = Reflect.get(target, prop);
          return typeof value === "function" ? value.bind(target) : value;
        },
      }) as D1Database;
    });
    expect(await runStub(runId).artifactList(caller)).toEqual({ ok: false, code: "unavailable" });
    expect(await dayRow(day)).toEqual({ upload: 0, reads: 64 });
    expect(await creditRow(runId, "read")).toBeUndefined();
    expect((await runStub(runId).artifactList(caller)).ok).toBe(true);
    expect(await dayRow(day)).toEqual({ upload: 0, reads: 128 });
  });
});

describe("two Finalizes of one artifact", () => {
  it("started before either hashes, share one hash: one read, and the second pays only its unit", async () => {
    const { runId, caller } = await artifactRun();
    onFree();
    const day = testDay(14);
    await clocks(runId, day * DAY + 1_000);
    const data = bytes(10);
    await uploaded(runId, caller, "h", [data]);
    await inRun(runId, (r) => {
      storageOf(r).sql.exec("UPDATE ci_artifact_credit SET units = 1 WHERE pool = 'upload'");
    });
    const r2 = await countR2(runId);
    const held = holdOnce();
    let secondGranted!: () => void;
    const secondGrant = new Promise<void>((resolve) => {
      secondGranted = resolve;
    });
    await setHooks(runId, {
      beforeArtifactGrant: () => held.hold(),
      afterArtifactGrant: () => secondGranted(),
    });
    const finalize = () => runStub(runId).artifactFinalize(caller, { name: "h", size: 10 });
    const first = finalize();
    await held.started;
    const second = finalize();
    await secondGrant;
    held.release();
    expect(await first).toMatchObject({ ok: true });
    expect(await second).toMatchObject({ ok: true });
    expect(ops(r2.calls)).toEqual(["get"]);
    expect(await creditRow(runId, "upload")).toMatchObject({ units: 1 + 64 + 64 - 3 });
  });
});

describe("a Paid run turned Free", () => {
  it("refuses parts past Free's cap and the Finalize of a larger artifact, which a later Create then fails", async () => {
    const { runId, caller } = await artifactRun(two);
    const other = await callerOf(runId, "b");
    const day = testDay(13);
    await clocks(runId, day * DAY + 1_000);
    const created = await runStub(runId).artifactCreate(caller, { name: "big", version: 7 });
    if (!created.ok) throw new Error(created.code);
    const up = await uploaded(runId, caller, "large", [bytes(10)]);
    await inRun(runId, (r) => {
      storageOf(r).sql.exec("UPDATE ci_artifacts SET parts = ? WHERE id = ?", 300, up.id);
    });
    const down = await directoryDown(runId, /ci_artifact_storage/);
    await uploaded(runId, caller, "owed", [bytes(5)]);
    down.on = false;
    onFree();
    expect(
      await runStub(runId).artifactBlockBegin({
        id: created.id,
        uploadId: created.uploadId,
        task: caller.task,
        part: ARTIFACT_PART_CAP.free + 1,
        uuid: crypto.randomUUID(),
        length: 10,
      }),
    ).toEqual({ ok: false, code: "invalid_block_id" });
    expect(await runStub(runId).artifactFinalize(caller, { name: "large", size: 10 })).toEqual({
      ok: false,
      code: "over_part_cap",
    });
    const done = await runStub(runId).completeTask(
      { jobId: caller.jobId, task: caller.task },
      { result: "success", logComplete: true },
    );
    expect(done.ok).toBe(true);
    const sync = await syncRow(runId);
    expect(sync?.rev).toBeGreaterThan(sync?.synced_rev as number);
    const create = (name: string) => runStub(runId).artifactCreate(other, { name, version: 7 });
    expect((await create("n1")).ok).toBe(true);
    expect(await syncRow(runId)).toMatchObject({ synced_rev: sync?.rev });
    for (const name of ["n2", "n3", "n4"]) expect((await create(name)).ok).toBe(true);
    expect((await artifactRow(runId, up.id))?.state).toBe("failed");
  });
});

describe("two identical Creates on Free", () => {
  async function racing(slot: number) {
    const { runId, caller } = await artifactRun();
    onFree();
    await clocks(runId, testDay(slot) * DAY + 1_000);
    const r2 = await countR2(runId);
    const held = holdOnce();
    await setHooks(runId, { beforeArtifactStorageTotal: () => held.hold() });
    const create = () => runStub(runId).artifactCreate(caller, { name: "same", version: 7 });
    return { runId, r2, held, create };
  }

  it("the first held at its storage total until the second has its upload, answer the same upload", async () => {
    const { r2, held, create } = await racing(15);
    const first = create();
    await held.started;
    const second = await create();
    expect(second).toMatchObject({ ok: true });
    held.release();
    expect(await first).toEqual(second);
    expect(ops(r2.calls)).toEqual(["create"]);
  });

  it("the first held at its storage total while the second makes its upload, join it", async () => {
    const { runId, r2, held, create } = await racing(16);
    const making = holdOnce();
    r2.faults.create = () => making.hold();
    let joined!: () => void;
    const join = new Promise<void>((resolve) => {
      joined = resolve;
    });
    await setHooks(runId, {
      beforeArtifactStorageTotal: () => held.hold(),
      onArtifactCreateJoin: () => joined(),
    });
    const first = create();
    await held.started;
    const second = create();
    await making.started;
    held.release();
    await Promise.race([join, first]);
    making.release();
    const answer = await second;
    expect(answer).toMatchObject({ ok: true });
    expect(await first).toEqual(answer);
    expect(ops(r2.calls)).toEqual(["create"]);
  });
});
