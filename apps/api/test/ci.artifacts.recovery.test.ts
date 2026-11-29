import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import {
  artifactRow,
  artifactRun,
  blockList,
  bytes,
  callerOf,
  countR2,
  EMPTY_LIST,
  holdOnce,
  objectAt,
  ops,
  putBlock,
  runStub,
  setHooks,
  syncRow,
} from "./helpers/artifacts.js";
import { at, job, workflow } from "./helpers/runs.js";

const noSuchUpload = () =>
  new Error("completeMultipartUpload: The specified multipart upload does not exist. (10024)");

async function ready(name = "r") {
  const { f, runId, caller } = await artifactRun(workflow(`${job("a")}\n${job("b")}`));
  const run = runStub(runId);
  const created = await run.artifactCreate(caller, { name, version: 7 });
  if (!created.ok) throw new Error(created.code);
  const uuid = crypto.randomUUID();
  await putBlock(runId, { ...created, task: caller.task }, uuid, 0, bytes(100, 7));
  // A fresh stub each call: a test resumed by a hook continues in the run object's context.
  const assemble = () =>
    runStub(runId).artifactAssemble({ id: created.id, task: caller.task, xml: blockList(uuid, 1) });
  return { f, runId, caller, id: created.id, uploadId: created.uploadId, uuid, assemble };
}

describe("an assembly whose complete", () => {
  it("throws with no code stays assembling and answers busy; the retry completes", async () => {
    const a = await ready();
    const r2 = await countR2(a.runId);
    let failures = 1;
    r2.faults.complete = () => {
      if (failures-- > 0) throw new Error("internal error");
    };
    expect(await a.assemble()).toEqual({ ok: false, code: "unavailable" });
    expect((await artifactRow(a.runId, a.id))?.state).toBe("assembling");
    expect(await a.assemble()).toEqual({ ok: true });
    expect(ops(r2.calls)).toEqual(["complete", "complete"]);
    expect(await artifactRow(a.runId, a.id)).toMatchObject({ state: "assembled", upload_id: null });
  });

  it("throws 'does not exist' with no code, or a code mid-message, stays assembling with no head", async () => {
    const a = await ready();
    const r2 = await countR2(a.runId);
    r2.faults.complete = () => {
      throw new Error("The specified multipart upload does not exist.");
    };
    expect(await a.assemble()).toEqual({ ok: false, code: "unavailable" });
    r2.faults.complete = () => {
      throw new Error("failed (10024) and retried");
    };
    expect(await a.assemble()).toEqual({ ok: false, code: "unavailable" });
    expect(ops(r2.calls)).toEqual(["complete", "complete"]);
    expect((await artifactRow(a.runId, a.id))?.state).toBe("assembling");
  });

  it("answers NoSuchUpload with an object of another upload under the key fails the artifact and deletes the key", async () => {
    const a = await ready();
    const row = await artifactRow(a.runId, a.id);
    await env.CI.put(row?.r2_key as string, "someone else's bytes");
    const r2 = await countR2(a.runId);
    r2.faults.complete = () => {
      throw noSuchUpload();
    };
    expect(await a.assemble()).toEqual({ ok: false, code: "upload_gone" });
    expect(ops(r2.calls)).toEqual(["complete", "head", "delete"]);
    expect(await artifactRow(a.runId, a.id)).toMatchObject({
      state: "failed",
      cleanup: null,
      upload_id: null,
    });
    expect(await objectAt(row?.r2_key as string)).toBeNull();
  });

  it("answers NoSuchUpload with an object of the same size but another upload's nonce fails the artifact", async () => {
    const a = await ready();
    const row = await artifactRow(a.runId, a.id);
    await env.CI.put(row?.r2_key as string, bytes(100, 7), {
      customMetadata: { upload: "another-upload" },
    });
    const r2 = await countR2(a.runId);
    r2.faults.complete = () => {
      throw noSuchUpload();
    };
    expect(await a.assemble()).toEqual({ ok: false, code: "upload_gone" });
    expect(ops(r2.calls)).toEqual(["complete", "head", "delete"]);
    expect((await artifactRow(a.runId, a.id))?.state).toBe("failed");
  });

  it("answers NoSuchUpload with an object of this upload's nonce but another size fails the artifact", async () => {
    const a = await ready();
    const row = await artifactRow(a.runId, a.id);
    await env.CI.put(row?.r2_key as string, bytes(101, 7), {
      customMetadata: { upload: row?.upload_nonce as string },
    });
    const r2 = await countR2(a.runId);
    r2.faults.complete = () => {
      throw noSuchUpload();
    };
    expect(await a.assemble()).toEqual({ ok: false, code: "upload_gone" });
    expect(ops(r2.calls)).toEqual(["complete", "head", "delete"]);
    expect((await artifactRow(a.runId, a.id))?.state).toBe("failed");
  });

  it("answers NoSuchUpload with an object of this upload's nonce and size: assembled whatever its bytes", async () => {
    const a = await ready();
    const row = await artifactRow(a.runId, a.id);
    await env.CI.put(row?.r2_key as string, bytes(100, 99), {
      customMetadata: { upload: row?.upload_nonce as string },
    });
    const r2 = await countR2(a.runId);
    r2.faults.complete = () => {
      throw noSuchUpload();
    };
    expect(await a.assemble()).toEqual({ ok: true });
    expect(ops(r2.calls)).toEqual(["complete", "head"]);
    expect(await artifactRow(a.runId, a.id)).toMatchObject({ state: "assembled", size: 100 });
  });

  it("commits in R2 but is not recorded: the retry's NoSuchUpload and the head's nonce and size assemble it", async () => {
    const a = await ready();
    const r2 = await countR2(a.runId);
    let lost = true;
    await setHooks(a.runId, {
      beforeArtifactRecord: () => {
        if (lost) {
          lost = false;
          throw new Error("storage reset");
        }
      },
    });
    expect(await a.assemble()).toEqual({ ok: false, code: "unavailable" });
    expect((await artifactRow(a.runId, a.id))?.state).toBe("assembling");
    expect(await a.assemble()).toEqual({ ok: true });
    expect(ops(r2.calls)).toEqual(["complete", "complete", "head"]);
    expect(await artifactRow(a.runId, a.id)).toMatchObject({ state: "assembled", counted: 1 });
  });

  it("finds its upload aborted: NoSuchUpload and no object fail the artifact", async () => {
    const a = await ready();
    const row = await artifactRow(a.runId, a.id);
    await env.CI.resumeMultipartUpload(row?.r2_key as string, a.uploadId).abort();
    const r2 = await countR2(a.runId);
    expect(await a.assemble()).toEqual({ ok: false, code: "upload_gone" });
    expect(ops(r2.calls)).toEqual(["complete", "head", "delete"]);
    expect((await artifactRow(a.runId, a.id))?.state).toBe("failed");
  });

  it("answers NoSuchUpload and its head throws stays assembling and answers busy", async () => {
    const a = await ready();
    const r2 = await countR2(a.runId);
    r2.faults.complete = () => {
      throw noSuchUpload();
    };
    r2.faults.head = () => {
      throw new Error("head timed out");
    };
    expect(await a.assemble()).toEqual({ ok: false, code: "unavailable" });
    expect((await artifactRow(a.runId, a.id))?.state).toBe("assembling");
  });

  it("answers InvalidPart fails the artifact, aborting its upload and then deleting its key", async () => {
    const a = await ready();
    const r2 = await countR2(a.runId);
    r2.faults.complete = () => {
      throw new Error(
        "completeMultipartUpload: One or more of the specified parts could not be found. (10025)",
      );
    };
    expect(await a.assemble()).toEqual({ ok: false, code: "invalid_block_list" });
    expect(ops(r2.calls)).toEqual(["complete", "abort", "delete"]);
    expect(await artifactRow(a.runId, a.id)).toMatchObject({
      state: "failed",
      cleanup: null,
      upload_id: null,
    });
  });
});

describe("an empty raw artifact's assembly", () => {
  it("lost after its abort repeats the abort and assembles, never completing or reading", async () => {
    const { runId, caller } = await artifactRun();
    const run = runStub(runId);
    const created = await run.artifactCreate(caller, { name: "empty", version: 7 });
    if (!created.ok) throw new Error(created.code);
    const r2 = await countR2(runId);
    let lost = true;
    await setHooks(runId, {
      beforeArtifactRecord: () => {
        if (lost) {
          lost = false;
          throw new Error("storage reset");
        }
      },
    });
    const assemble = () =>
      run.artifactAssemble({ id: created.id, task: caller.task, xml: EMPTY_LIST });
    expect(await assemble()).toEqual({ ok: false, code: "unavailable" });
    expect(await artifactRow(runId, created.id)).toMatchObject({ state: "assembling", parts: 0 });
    r2.faults.abort = () => {
      throw new Error("abortMultipartUpload: no such upload (10024)");
    };
    expect(await assemble()).toEqual({ ok: true });
    expect(ops(r2.calls)).toEqual(["abort", "abort"]);
    expect(await artifactRow(runId, created.id)).toMatchObject({
      state: "assembled",
      size: 0,
      upload_id: null,
    });
  });
});

describe("a held completion", () => {
  it("whose row a terminal path ended meanwhile finds it ended and deletes nothing more", async () => {
    const a = await ready("held");
    const r2 = await countR2(a.runId);
    const held = holdOnce();
    await setHooks(a.runId, { beforeArtifactComplete: () => held.hold() });
    const assembling = a.assemble();
    await held.started;
    expect(
      (
        await runStub(a.runId).completeTask(
          { jobId: a.caller.jobId, task: a.caller.task },
          { result: "success", logComplete: true },
        )
      ).ok,
    ).toBe(true);
    const other = await callerOf(a.runId, "b");
    expect((await runStub(a.runId).artifactCreate(other, { name: "held", version: 7 })).ok).toBe(
      true,
    );
    expect((await artifactRow(a.runId, a.id))?.state).toBe("failed");
    held.release();
    expect(await assembling).toEqual({ ok: false, code: "upload_gone" });
    const key = (await artifactRow(a.runId, a.id))?.r2_key as string;
    const onKey = r2.calls.filter((call) => call.key === key).map((call) => call.op);
    expect(onKey).toEqual(["abort", "delete", "complete", "head"]);
    expect(await objectAt(key)).toBeNull();
  });

  it("whose storage cannot be read once R2 answers does nothing and answers busy", async () => {
    const a = await ready();
    const held = holdOnce();
    await setHooks(a.runId, {
      beforeArtifactComplete: () => held.hold(),
      beforeArtifactRecord: () => {
        throw new Error("storage of a replaced instance");
      },
    });
    const assembling = a.assemble();
    await held.started;
    held.release();
    expect(await assembling).toEqual({ ok: false, code: "unavailable" });
    expect((await artifactRow(a.runId, a.id))?.state).toBe("assembling");
  });
});

describe("two assemblies of one artifact in one instance", () => {
  it("share one complete, and both answer it", async () => {
    const a = await ready();
    const r2 = await countR2(a.runId);
    const held = holdOnce();
    let joined!: () => void;
    const join = new Promise<void>((resolve) => {
      joined = resolve;
    });
    await setHooks(a.runId, {
      beforeArtifactComplete: () => held.hold(),
      onArtifactAssembleJoin: () => joined(),
    });
    const first = a.assemble();
    await held.started;
    const second = a.assemble();
    await join;
    held.release();
    expect(await first).toEqual({ ok: true });
    expect(await second).toEqual({ ok: true });
    expect(ops(r2.calls)).toEqual(["complete"]);
  });
});

describe("an assembly whose task ends or whose artifact expires while R2 answers", () => {
  for (const empty of [false, true])
    for (const ending of ["task end", "expiry"] as const)
      it(`of ${empty ? "an empty" : "a nonempty"} upload, after ${ending}, leaves the row assembling and uncounted`, async () => {
        const a = await ready();
        const xml = empty ? EMPTY_LIST : blockList(a.uuid, 1);
        if (empty) await runStub(a.runId).artifactCreate(a.caller, { name: "empty", version: 7 });
        const id = empty ? a.id + 1 : a.id;
        const held = holdOnce();
        await setHooks(a.runId, { beforeArtifactComplete: () => held.hold() });
        const assembling = runStub(a.runId).artifactAssemble({ id, task: a.caller.task, xml });
        await held.started;
        if (ending === "task end") {
          const done = await runStub(a.runId).completeTask(
            { jobId: a.caller.jobId, task: a.caller.task },
            { result: "success", logComplete: true },
          );
          expect(done.ok).toBe(true);
        } else await at(a.runId, (await artifactRow(a.runId, id))?.expires_at as number);
        held.release();
        expect(await assembling).toEqual({
          ok: false,
          code: ending === "task end" ? "unauthenticated" : "not_uploading",
        });
        expect(await artifactRow(a.runId, id)).toMatchObject({ state: "assembling", counted: 0 });
        expect((await syncRow(a.runId))?.bytes).toBe(0);
      });

  it("left by an ended task is failed by a later Create, which deletes what R2 completed", async () => {
    const a = await ready();
    const held = holdOnce();
    await setHooks(a.runId, { beforeArtifactComplete: () => held.hold() });
    const assembling = a.assemble();
    await held.started;
    await runStub(a.runId).completeTask(
      { jobId: a.caller.jobId, task: a.caller.task },
      { result: "success", logComplete: true },
    );
    held.release();
    expect(await assembling).toEqual({ ok: false, code: "unauthenticated" });
    const key = (await artifactRow(a.runId, a.id))?.r2_key as string;
    expect(await objectAt(key)).not.toBeNull();
    await setHooks(a.runId, {});
    const other = await callerOf(a.runId, "b");
    expect((await runStub(a.runId).artifactCreate(other, { name: "next", version: 7 })).ok).toBe(
      true,
    );
    expect(await artifactRow(a.runId, a.id)).toMatchObject({ state: "failed", cleanup: null });
    expect(await objectAt(key)).toBeNull();
  });
});
