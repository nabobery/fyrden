import { describe, expect, it } from "vitest";
import { ciVariableOverrides } from "../src/ci/budget.js";
import {
  artifactRow,
  artifactRun,
  at,
  blockList,
  bytes,
  callerOf,
  clocks,
  countR2,
  holdOnce,
  inRun,
  onFree,
  ops,
  putBlock,
  runStub,
  sealed,
  setHooks,
  sha256,
  storageOf,
  syncRow,
  T0,
  testDay,
  uploaded,
} from "./helpers/artifacts.js";
import { drain, job, workflow } from "./helpers/runs.js";

const DAY = 86_400_000;
const two = workflow(`${job("a")}\n${job("b")}`);

async function endTask(runId: string, caller: { jobId: number; task: number }) {
  const done = await runStub(runId).completeTask(
    { jobId: caller.jobId, task: caller.task },
    { result: "success", logComplete: true },
  );
  expect(done.ok).toBe(true);
}

describe("the repository check", () => {
  it("answers another repository's run as missing, before credit, R2 or any change", async () => {
    const theirs = await artifactRun();
    const mine = await artifactRun();
    await clocks(theirs.runId, testDay(20) * DAY + 1_000);
    const id = await sealed(theirs.runId, theirs.caller, "secret", [bytes(10)]);
    onFree();
    const r2 = await countR2(theirs.runId);
    const asked: string[] = [];
    await setHooks(theirs.runId, { beforeArtifactGrant: (pool) => void asked.push(pool) });
    const before = await artifactRow(theirs.runId, id);
    const run = runStub(theirs.runId);
    const wrong = mine.f.repo.id;
    expect(await run.artifactRead(wrong, { id })).toEqual({ ok: false, code: "run_not_found" });
    expect(await run.artifactRead(wrong, { limit: 10 })).toEqual({
      ok: false,
      code: "run_not_found",
    });
    expect(await run.artifactDelete({ repoId: wrong, id })).toEqual({
      ok: false,
      code: "run_not_found",
    });
    expect(await run.artifactDownloadBegin({ id, repoId: wrong })).toEqual({
      ok: false,
      code: "run_not_found",
    });
    expect(asked).toEqual([]);
    expect(r2.calls).toEqual([]);
    expect(await artifactRow(theirs.runId, id)).toEqual(before);
    expect(await run.artifactRead(theirs.f.repo.id, { id })).toMatchObject({
      ok: true,
      artifact: { id, name: "secret", expired: false },
    });
  });
});

describe("an artifact past its expiry", () => {
  it("is refused by every read path while its row stays sealed and counted", async () => {
    const { f, runId, caller } = await artifactRun();
    const id = await sealed(runId, caller, "old", [bytes(10)], { expiresAt: T0 + 3_600_000 });
    const row = await artifactRow(runId, id);
    expect(row?.expires_at).toBe(T0 + DAY);
    await at(runId, T0 + DAY);
    expect(await runStub(runId).artifactList(caller)).toEqual({ ok: true, artifacts: [] });
    expect(await runStub(runId).artifactSign(caller, { name: "old", jobId: caller.jobId })).toEqual(
      {
        ok: false,
        code: "not_found",
      },
    );
    expect(await runStub(runId).artifactDownloadBegin({ id })).toEqual({
      ok: false,
      code: "expired",
    });
    expect(await runStub(runId).artifactDownloadBegin({ id, repoId: f.repo.id })).toEqual({
      ok: false,
      code: "expired",
    });
    expect(await runStub(runId).artifactRead(f.repo.id, { id })).toMatchObject({
      artifact: { expired: true },
    });
    expect(await runStub(runId).artifactRead(f.repo.id, { limit: 10 })).toMatchObject({
      artifacts: [{ id, expired: true }],
      totalCount: 1,
    });
    expect(await artifactRow(runId, id)).toMatchObject({ state: "sealed", counted: 1 });
    expect(
      await runStub(runId).artifactDelete({ caller, name: "old", jobId: caller.jobId }),
    ).toEqual({
      ok: false,
      code: "not_found",
    });
    expect(await runStub(runId).artifactDelete({ repoId: f.repo.id, id })).toEqual({
      ok: true,
      id,
    });
    expect(await artifactRow(runId, id)).toMatchObject({ state: "deleted", counted: 0 });
    expect(await syncRow(runId)).toMatchObject({ bytes: 0 });
  });

  it("frees its name: a Create of it reclaims the sealed row in that call", async () => {
    const { runId, caller } = await artifactRun();
    const id = await sealed(runId, caller, "n", [bytes(10)], { expiresAt: T0 });
    await at(runId, T0 + DAY);
    const r2 = await countR2(runId);
    const created = await runStub(runId).artifactCreate(caller, { name: "n", version: 7 });
    expect(created.ok).toBe(true);
    expect(await artifactRow(runId, id)).toMatchObject({
      state: "deleted",
      cleanup: null,
      counted: 0,
    });
    expect(ops(r2.calls)).toEqual(["delete", "create"]);
  });

  it("is the earlier of its own expiry and the deployment's retention", async () => {
    const { runId, caller } = await artifactRun();
    const created = await runStub(runId).artifactCreate(caller, {
      name: "short",
      version: 7,
      expiresAt: T0 + 2 * DAY,
    });
    expect(created).toMatchObject({ ok: true, expiresAt: T0 + 2 * DAY });
    ciVariableOverrides.FYRDEN_CI_ARTIFACT_RETENTION_DAYS = "1";
    const capped = await runStub(runId).artifactCreate(caller, {
      name: "capped",
      version: 7,
      expiresAt: T0 + 5 * DAY,
    });
    expect(capped).toMatchObject({ ok: true, expiresAt: T0 + DAY });
  });

  it("is no later than its run's retention, under the deployment's artifact retention", async () => {
    const { runId, caller } = await artifactRun(undefined, undefined, { retentionDays: 7 });
    const created = await runStub(runId).artifactCreate(caller, {
      name: "kept",
      version: 7,
      expiresAt: T0 + 30 * DAY,
    });
    expect(created).toMatchObject({ ok: true, expiresAt: T0 + 7 * DAY });
    const unset = await runStub(runId).artifactCreate(caller, { name: "default", version: 7 });
    expect(unset).toMatchObject({ ok: true, expiresAt: T0 + 7 * DAY });
    const shorter = await runStub(runId).artifactCreate(caller, {
      name: "shorter",
      version: 7,
      expiresAt: T0 + 3 * DAY,
    });
    expect(shorter).toMatchObject({ ok: true, expiresAt: T0 + 3 * DAY });
    ciVariableOverrides.FYRDEN_CI_ARTIFACT_RETENTION_DAYS = "2";
    const capped = await runStub(runId).artifactCreate(caller, {
      name: "capped",
      version: 7,
      expiresAt: T0 + 5 * DAY,
    });
    expect(capped).toMatchObject({ ok: true, expiresAt: T0 + 2 * DAY });
  });

  it("reached while a sign or a GET waits for its grant is refused", async () => {
    const { runId, caller } = await artifactRun();
    const day = testDay(21);
    await clocks(runId, day * DAY);
    const id = await sealed(runId, caller, "e", [bytes(10)], {
      expiresAt: day * DAY + DAY + 3_600_000,
    });
    onFree();
    const expiry = (await artifactRow(runId, id))?.expires_at as number;
    const refusals: unknown[] = [];
    for (const call of [
      () => runStub(runId).artifactSign(caller, { name: "e", jobId: caller.jobId }),
      () => runStub(runId).artifactDownloadBegin({ id }),
    ]) {
      await clocks(runId, expiry - 1_000, expiry - 1_000);
      await inRun(runId, (r) => {
        storageOf(r).sql.exec("DELETE FROM ci_artifact_credit");
      });
      const held = holdOnce();
      await setHooks(runId, { beforeArtifactGrant: () => held.hold() });
      const waiting = call();
      await held.started;
      await at(runId, expiry);
      held.release();
      refusals.push(await waiting);
    }
    expect(refusals).toEqual([
      { ok: false, code: "not_found" },
      { ok: false, code: "expired" },
    ]);
  });
});

describe("a job's calls", () => {
  it("of an ended task, or naming another attempt, are refused as unauthenticated", async () => {
    const { runId, caller } = await artifactRun();
    await sealed(runId, caller, "x", [bytes(10)]);
    expect(await runStub(runId).artifactList({ ...caller, attempt: 2 })).toEqual({
      ok: false,
      code: "unauthenticated",
    });
    await endTask(runId, caller);
    expect(await runStub(runId).artifactList(caller)).toEqual({
      ok: false,
      code: "unauthenticated",
    });
    expect(await runStub(runId).artifactCreate(caller, { name: "y", version: 7 })).toEqual({
      ok: false,
      code: "unauthenticated",
    });
  });

  it("of another run see none of this run's artifacts", async () => {
    const one = await artifactRun();
    const other = await artifactRun();
    await sealed(one.runId, one.caller, "mine", [bytes(10)]);
    expect(await runStub(other.runId).artifactList(other.caller)).toEqual({
      ok: true,
      artifacts: [],
    });
  });

  it("let another job of the attempt list, sign with the artifact's own job and download it, and delete it", async () => {
    const { runId, caller } = await artifactRun(two);
    const b = await callerOf(runId, "b");
    const id = await sealed(runId, caller, "shared", [bytes(10)]);
    expect(await runStub(runId).artifactList(b, { name: "shared" })).toMatchObject({
      artifacts: [{ id, jobId: caller.jobId }],
    });
    expect(await runStub(runId).artifactList(b, { id })).toMatchObject({ artifacts: [{ id }] });
    expect(await runStub(runId).artifactSign(b, { name: "shared", jobId: b.jobId })).toEqual({
      ok: false,
      code: "not_found",
    });
    expect(await runStub(runId).artifactSign(b, { name: "shared", jobId: caller.jobId })).toEqual({
      ok: true,
      id,
    });
    expect((await runStub(runId).artifactDownloadBegin({ id })).ok).toBe(true);
    expect(
      await runStub(runId).artifactDelete({ caller: b, name: "shared", jobId: caller.jobId }),
    ).toEqual({ ok: true, id });
    expect((await runStub(runId).artifactCreate(b, { name: "shared", version: 7 })).ok).toBe(true);
  });

  it("refuse an upload call carrying another task than the one that created the artifact", async () => {
    const { runId, caller } = await artifactRun(two);
    const b = await callerOf(runId, "b");
    const created = await runStub(runId).artifactCreate(caller, { name: "t", version: 7 });
    if (!created.ok) throw new Error(created.code);
    const uuid = crypto.randomUUID();
    await putBlock(runId, { ...created, task: caller.task }, uuid, 0, bytes(10));
    const before = await artifactRow(runId, created.id);
    expect(
      await runStub(runId).artifactBlockBegin({
        id: created.id,
        uploadId: created.uploadId,
        task: b.task,
        part: 2,
        uuid,
        length: 10,
      }),
    ).toEqual({ ok: false, code: "unauthenticated" });
    expect(
      await runStub(runId).artifactAssemble({
        id: created.id,
        task: b.task,
        xml: blockList(uuid, 1),
      }),
    ).toEqual({ ok: false, code: "unauthenticated" });
    expect(await runStub(runId).artifactFinalize(b, { name: "t", size: 10 })).toEqual({
      ok: false,
      code: "unauthenticated",
    });
    expect(await artifactRow(runId, created.id)).toEqual(before);
  });
});

describe("attempts", () => {
  it("each have their own artifacts, and names repeat across them", async () => {
    const { f, runId, caller } = await artifactRun();
    await sealed(runId, caller, "same", [bytes(10)]);
    await endTask(runId, caller);
    await drain(runId);
    expect(await runStub(runId).rerun(f.owner.principalId)).toMatchObject({ ok: true, attempt: 2 });
    await drain(runId);
    const second = await callerOf(runId, "a", 2);
    expect(second.attempt).toBe(2);
    expect(await runStub(runId).artifactList(second)).toEqual({ ok: true, artifacts: [] });
    const id = await sealed(runId, second, "same", [bytes(20)]);
    expect(await runStub(runId).artifactList(second)).toMatchObject({
      artifacts: [{ id, attempt: 2, size: 20 }],
    });
    expect(await runStub(runId).artifactRead(f.repo.id, { attempt: 1, limit: 10 })).toMatchObject({
      artifacts: [{ attempt: 1, name: "same" }],
    });
  });
});

describe("a task's end", () => {
  for (const declared of ["matching", "mismatching"] as const)
    it(`while its Finalize hashes drops the ${declared} result, leaving the row assembled for a Create to reclaim`, async () => {
      const { runId, caller } = await artifactRun(two);
      const b = await callerOf(runId, "b");
      const data = bytes(10);
      const up = await uploaded(runId, caller, "h", [data]);
      const hashHeld = holdOnce();
      const endHeld = holdOnce();
      await setHooks(runId, {
        beforeArtifactHashCommit: () => hashHeld.hold(),
        beforeTaskEnd: () => endHeld.hold(),
      });
      const finalizing = runStub(runId).artifactFinalize(caller, {
        name: "h",
        size: 10,
        hash: declared === "matching" ? await sha256(data) : await sha256(bytes(10, 9)),
      });
      await hashHeld.started;
      await endTask(runId, caller);
      const draining = drain(runId);
      await endHeld.started;
      hashHeld.release();
      expect(await finalizing).toEqual({ ok: false, code: "unauthenticated" });
      expect(await artifactRow(runId, up.id)).toMatchObject({ state: "assembled", counted: 1 });
      endHeld.release();
      await draining;
      await setHooks(runId, {});
      expect((await artifactRow(runId, up.id))?.state).toBe("assembled");
      expect((await runStub(runId).artifactCreate(b, { name: "h", version: 7 })).ok).toBe(true);
      expect(await artifactRow(runId, up.id)).toMatchObject({
        state: "failed",
        counted: 0,
        cleanup: null,
      });
      expect(await runStub(runId).artifactList(b, { name: "h" })).toEqual({
        ok: true,
        artifacts: [],
      });
    });

  it("past the artifact's expiry while its Finalize hashes drops the result", async () => {
    const { runId, caller } = await artifactRun();
    const up = await uploaded(runId, caller, "x", [bytes(10)], { expiresAt: T0 });
    const held = holdOnce();
    await setHooks(runId, { beforeArtifactHashCommit: () => held.hold() });
    const finalizing = runStub(runId).artifactFinalize(caller, { name: "x", size: 10 });
    await held.started;
    await at(runId, T0 + DAY);
    held.release();
    expect(await finalizing).toEqual({ ok: false, code: "not_found" });
    expect((await artifactRow(runId, up.id))?.state).toBe("assembled");
  });
});

describe("a run finished by its jobs", () => {
  it("keeps its sealed artifacts readable to principals", async () => {
    const { f, runId, caller } = await artifactRun();
    const id = await sealed(runId, caller, "kept", [bytes(10)]);
    await endTask(runId, caller);
    await drain(runId);
    expect(
      await inRun(runId, (r) =>
        r.engine.rows("SELECT status, conclusion FROM run_attempts ORDER BY attempt DESC LIMIT 1"),
      ),
    ).toEqual([{ status: "completed", conclusion: "success" }]);
    expect(await runStub(runId).artifactRead(f.repo.id, { id })).toMatchObject({ ok: true });
  });
});
