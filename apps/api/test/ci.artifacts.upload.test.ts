// A CI artifact's upload and download through the run object's calls, as the
// Twirp and blob routes make them: the bytes that come back are the bytes
// sent, and every refusal leaves the row as it was. R2 calls are counted at
// the binding; held calls wait on hooks, never on time.
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { EMPTY_DIGEST } from "../src/do/run/artifacts.js";
import {
  artifactRow,
  artifactRun,
  at,
  blockList,
  bytes,
  callerOf,
  concat,
  countR2,
  EMPTY_LIST,
  holdOnce,
  inRun,
  MIB,
  objectAt,
  ops,
  putBlock,
  runStub,
  sealed,
  setHooks,
  sha256,
  storageOf,
  uploaded,
  uploadPart,
} from "./helpers/artifacts.js";
import { job, workflow } from "./helpers/runs.js";

async function download(runId: string, id: number): Promise<Uint8Array> {
  const begun = await runStub(runId).artifactDownloadBegin({ id });
  if (!begun.ok) throw new Error(`download: ${begun.code}`);
  if (begun.size === 0) return new Uint8Array();
  const object = await env.CI.get(begun.r2Key);
  if (!object) throw new Error("no object");
  return new Uint8Array(await object.arrayBuffer());
}

describe("an artifact upload", () => {
  it("of one block lists, signs and downloads as the bytes sent, with their SHA-256", async () => {
    const { runId, caller } = await artifactRun();
    const r2 = await countR2(runId);
    const data = bytes(1_000, 3);
    const id = await sealed(runId, caller, "one", [data]);
    expect(ops(r2.calls)).toEqual(["create", "complete", "get"]);
    const listed = await runStub(runId).artifactList(caller, { name: "one" });
    expect(listed).toMatchObject({
      ok: true,
      artifacts: [
        { id, name: "one", size: 1_000, digest: await sha256(data), jobId: caller.jobId },
      ],
    });
    expect(await runStub(runId).artifactList(caller, { id })).toMatchObject({
      artifacts: [{ id }],
    });
    expect(await runStub(runId).artifactSign(caller, { name: "one", jobId: caller.jobId })).toEqual(
      {
        ok: true,
        id,
      },
    );
    const got = await download(runId, id);
    expect(await sha256(got)).toBe(await sha256(data));
    expect(got).toEqual(data);
    const row = await artifactRow(runId, id);
    expect(row).toMatchObject({ state: "sealed", upload_id: null, counted: 1, cleanup: null });
    const object = await objectAt(row?.r2_key as string);
    expect(object?.customMetadata).toEqual({ upload: row?.upload_nonce });
    expect(row?.upload_nonce).toMatch(/^[0-9a-f]{32}$/);
  });

  it("of twelve blocks, the last short, assembles in order and downloads as sent", async () => {
    const { runId, caller } = await artifactRun();
    const blocks = [
      ...Array.from({ length: 11 }, (_, i) => bytes(5 * MIB, i + 1)),
      bytes(12_345, 99),
    ];
    const id = await sealed(runId, caller, "twelve", blocks);
    const row = await artifactRow(runId, id);
    expect(row).toMatchObject({ state: "sealed", parts: 12, size: 11 * 5 * MIB + 12_345 });
    const got = await download(runId, id);
    expect(await sha256(got)).toBe(await sha256(concat(blocks)));
  });

  it("of an empty raw file writes no object and serves an empty body", async () => {
    const { runId, caller } = await artifactRun();
    const r2 = await countR2(runId);
    const up = await uploaded(runId, caller, "empty.zip", [], { mimeType: "application/zip" });
    const done = await runStub(runId).artifactFinalize(caller, {
      name: "empty.zip",
      size: 0,
      hash: EMPTY_DIGEST,
    });
    expect(done).toEqual({ ok: true, id: up.id });
    expect(ops(r2.calls)).toEqual(["create", "abort"]);
    const row = await artifactRow(runId, up.id);
    expect(row).toMatchObject({ state: "sealed", size: 0, parts: 0, digest: EMPTY_DIGEST });
    expect(await objectAt(row?.r2_key as string)).toBeNull();
    const begun = await runStub(runId).artifactDownloadBegin({ id: up.id });
    expect(begun).toMatchObject({ ok: true, size: 0, mimeType: "application/zip" });
  });

  it("refuses an empty list once a block was begun, changing nothing", async () => {
    const { runId, caller } = await artifactRun();
    const created = await runStub(runId).artifactCreate(caller, { name: "x", version: 7 });
    if (!created.ok) throw new Error(created.code);
    await putBlock(runId, { ...created, task: caller.task }, crypto.randomUUID(), 0, bytes(10));
    expect(
      await runStub(runId).artifactAssemble({ id: created.id, task: caller.task, xml: EMPTY_LIST }),
    ).toEqual({ ok: false, code: "invalid_block_list" });
    expect((await artifactRow(runId, created.id))?.state).toBe("uploading");
  });
});

describe("a resent call", () => {
  it("of a Put Block with other bytes after the first succeeded: the second bytes win, and the hash decides", async () => {
    const { runId, caller } = await artifactRun();
    const run = runStub(runId);
    const created = await run.artifactCreate(caller, { name: "r", version: 7 });
    if (!created.ok) throw new Error(created.code);
    const artifact = { ...created, task: caller.task };
    const uuid = crypto.randomUUID();
    expect(await putBlock(runId, artifact, uuid, 0, bytes(100, 1))).toEqual({
      began: true,
      applied: true,
    });
    const second = bytes(100, 2);
    expect(await putBlock(runId, artifact, uuid, 0, second)).toEqual({
      began: true,
      applied: true,
    });
    expect(
      await run.artifactAssemble({ id: created.id, task: caller.task, xml: blockList(uuid, 1) }),
    ).toEqual({
      ok: true,
    });
    const object = await env.CI.get((await artifactRow(runId, created.id))?.r2_key as string);
    expect(new Uint8Array((await object?.arrayBuffer()) ?? new ArrayBuffer(0))).toEqual(second);
    expect(
      await run.artifactFinalize(caller, {
        name: "r",
        size: 100,
        hash: await sha256(bytes(100, 1)),
      }),
    ).toEqual({ ok: false, code: "hash_mismatch" });
    expect((await artifactRow(runId, created.id))?.state).toBe("failed");
  });

  it("of a Put Block whose replacement began before the first committed: the stale commit applies nothing", async () => {
    const { runId, caller } = await artifactRun();
    const run = runStub(runId);
    const created = await run.artifactCreate(caller, { name: "p", version: 7 });
    if (!created.ok) throw new Error(created.code);
    const uuid = crypto.randomUUID();
    const begin = () =>
      run.artifactBlockBegin({
        id: created.id,
        uploadId: created.uploadId,
        task: caller.task,
        part: 1,
        uuid,
        length: 100,
      });
    const first = await begin();
    const second = await begin();
    if (!first.ok || !second.ok) throw new Error("not begun");
    const etag = await uploadPart(first.r2Key, created.uploadId, 1, bytes(100, 5));
    const commit = (seq: number) =>
      run.artifactBlockCommit({
        id: created.id,
        task: caller.task,
        part: 1,
        seq,
        etag,
        length: 100,
      });
    expect(await commit(first.seq)).toEqual({ applied: false });
    const assemble = () =>
      run.artifactAssemble({ id: created.id, task: caller.task, xml: blockList(uuid, 1) });
    expect(await assemble()).toEqual({ ok: false, code: "invalid_block_list" });
    expect(await commit(second.seq)).toEqual({ applied: true });
    expect(await commit(second.seq)).toEqual({ applied: false });
    expect(await assemble()).toEqual({ ok: true });
  });

  it("of a Put Block List after success answers it again with no R2 call; a different list is refused", async () => {
    const { runId, caller } = await artifactRun();
    const up = await uploaded(runId, caller, "l", [bytes(10)]);
    const r2 = await countR2(runId);
    const before = await artifactRow(runId, up.id);
    expect(
      await runStub(runId).artifactAssemble({
        id: up.id,
        task: caller.task,
        xml: blockList(up.uuid, 1),
      }),
    ).toEqual({ ok: true });
    expect(
      await runStub(runId).artifactAssemble({
        id: up.id,
        task: caller.task,
        xml: blockList(up.uuid, 2),
      }),
    ).toEqual({ ok: false, code: "invalid_block_list" });
    expect(
      await runStub(runId).artifactAssemble({
        id: up.id,
        task: caller.task,
        xml: blockList(crypto.randomUUID(), 1),
      }),
    ).toEqual({ ok: false, code: "invalid_block_list" });
    expect(r2.calls).toEqual([]);
    expect(await artifactRow(runId, up.id)).toEqual(before);
  });

  it("of a Finalize, after success and while one hashes, answers the same artifact with one read", async () => {
    const { runId, caller } = await artifactRun();
    const data = bytes(64, 4);
    const up = await uploaded(runId, caller, "f", [data]);
    const r2 = await countR2(runId);
    const held = holdOnce();
    let joined!: () => void;
    const join = new Promise<void>((resolve) => {
      joined = resolve;
    });
    await setHooks(runId, {
      beforeArtifactHashCommit: () => held.hold(),
      onArtifactHashJoin: () => joined(),
    });
    const finalize = () =>
      runStub(runId).artifactFinalize(caller, { name: "f", size: 64, hash: null });
    const first = finalize();
    await held.started;
    const second = finalize();
    await join;
    held.release();
    expect(await first).toEqual({ ok: true, id: up.id });
    expect(await second).toEqual({ ok: true, id: up.id });
    expect(await finalize()).toEqual({ ok: true, id: up.id });
    expect(ops(r2.calls)).toEqual(["get"]);
    expect((await artifactRow(runId, up.id))?.digest).toBe(await sha256(data));
  });

  it("of a Create by the same task answers the same upload", async () => {
    const { runId, caller } = await artifactRun();
    const r2 = await countR2(runId);
    const first = await runStub(runId).artifactCreate(caller, { name: "c", version: 7 });
    const again = await runStub(runId).artifactCreate(caller, { name: "c", version: 7 });
    expect(again).toEqual(first);
    expect(ops(r2.calls)).toEqual(["create"]);
  });

  it("of a Create by the same task after its upload expired starts a new upload and fails the old", async () => {
    const { runId, caller } = await artifactRun();
    const first = await runStub(runId).artifactCreate(caller, { name: "c", version: 7 });
    if (!first.ok) throw new Error(first.code);
    await at(runId, first.expiresAt);
    const r2 = await countR2(runId);
    const again = await runStub(runId).artifactCreate(caller, { name: "c", version: 7 });
    if (!again.ok) throw new Error(again.code);
    expect(again.id).toBe(first.id + 1);
    expect(again.uploadId).not.toBe(first.uploadId);
    expect(await artifactRow(runId, first.id)).toMatchObject({
      state: "failed",
      upload_id: null,
      cleanup: null,
    });
    expect(ops(r2.calls)).toEqual(["abort", "delete", "create"]);
  });

  it("of a Create while the first Create's reclaim cleans up joins it: one multipart upload", async () => {
    const { runId, caller } = await artifactRun(workflow(`${job("a")}\n${job("b")}`));
    const other = await callerOf(runId, "b");
    // Five open uploads of the live task fill what a Create's owed work looks at for a dead task's.
    for (let i = 0; i < 5; i++)
      expect(
        (await runStub(runId).artifactCreate(caller, { name: `open-${i}`, version: 7 })).ok,
      ).toBe(true);
    await uploaded(runId, other, "same", [bytes(10)]);
    expect(
      (
        await runStub(runId).completeTask(
          { jobId: other.jobId, task: other.task },
          { result: "success", logComplete: true },
        )
      ).ok,
    ).toBe(true);
    const r2 = await countR2(runId);
    const held = holdOnce();
    let decided!: () => void;
    const replayDecided = new Promise<void>((resolve) => {
      decided = resolve;
    });
    // Held, the first Create has made no R2 create: one now is the replay's own.
    r2.faults.create = () => decided();
    await setHooks(runId, {
      beforeArtifactCleanup: () => held.hold(),
      onArtifactCreateJoin: () => decided(),
    });
    const first = runStub(runId).artifactCreate(caller, { name: "same", version: 7 });
    await held.started;
    const replay = runStub(runId).artifactCreate(caller, { name: "same", version: 7 });
    await replayDecided;
    held.release();
    const answer = await first;
    expect(answer).toMatchObject({ ok: true });
    expect(await replay).toEqual(answer);
    expect(ops(r2.calls).filter((op) => op === "create")).toEqual(["create"]);
  });
});

describe("a refused upload", () => {
  it("with a size or hash that does not match fails before its object is deleted", async () => {
    const { runId, caller } = await artifactRun();
    const data = bytes(50);
    const up = await uploaded(runId, caller, "m", [data]);
    const r2 = await countR2(runId);
    let stateAtDelete: unknown;
    await inRun(runId, (r) => {
      r.hooks = {
        beforeArtifactCleanup: (id, phase) => {
          if (phase === "delete")
            stateAtDelete = storageOf(r)
              .sql.exec("SELECT state FROM ci_artifacts WHERE id = ?", id)
              .one().state;
        },
      };
    });
    expect(
      await runStub(runId).artifactFinalize(caller, {
        name: "m",
        size: 51,
        hash: await sha256(data),
      }),
    ).toEqual({ ok: false, code: "hash_mismatch" });
    expect(stateAtDelete).toBe("failed");
    expect(ops(r2.calls)).toEqual(["get", "delete"]);
    const row = await artifactRow(runId, up.id);
    expect(row).toMatchObject({ state: "failed", cleanup: null, counted: 0 });
    expect(await objectAt(row?.r2_key as string)).toBeNull();
  });

  it("refuses a block of another upload's UUID, past the part cap, of no bytes, and after assembly", async () => {
    const { runId, caller } = await artifactRun();
    const run = runStub(runId);
    const created = await run.artifactCreate(caller, { name: "b", version: 7 });
    if (!created.ok) throw new Error(created.code);
    const uuid = crypto.randomUUID();
    const artifact = { ...created, task: caller.task };
    await putBlock(runId, artifact, uuid, 0, bytes(10));
    const begin = (over: Partial<{ part: number; uuid: string; length: number }>) =>
      run.artifactBlockBegin({
        id: created.id,
        uploadId: created.uploadId,
        task: caller.task,
        part: 2,
        uuid,
        length: 10,
        ...over,
      });
    expect(await begin({ uuid: crypto.randomUUID() })).toEqual({
      ok: false,
      code: "invalid_block_id",
    });
    expect(await begin({ part: 1_281 })).toEqual({ ok: false, code: "invalid_block_id" });
    expect(await begin({ length: 0 })).toEqual({ ok: false, code: "bad_length" });
    expect(await begin({ length: 8 * MIB + 1 })).toEqual({ ok: false, code: "bad_length" });
    expect(
      await run.artifactAssemble({ id: created.id, task: caller.task, xml: blockList(uuid, 1) }),
    ).toEqual({
      ok: true,
    });
    expect(await begin({})).toEqual({ ok: false, code: "not_uploading" });
  });

  it("refuses a list naming a missing part, or parts of unequal lengths", async () => {
    const { runId, caller } = await artifactRun();
    const run = runStub(runId);
    const created = await run.artifactCreate(caller, { name: "u", version: 7 });
    if (!created.ok) throw new Error(created.code);
    const uuid = crypto.randomUUID();
    const artifact = { ...created, task: caller.task };
    await putBlock(runId, artifact, uuid, 0, bytes(5 * MIB));
    const assemble = (n: number) =>
      run.artifactAssemble({ id: created.id, task: caller.task, xml: blockList(uuid, n) });
    expect(await assemble(2)).toEqual({ ok: false, code: "invalid_block_list" });
    expect(await putBlock(runId, artifact, uuid, 1, bytes(5 * MIB + 1))).toEqual({
      began: true,
      applied: true,
    });
    expect(await assemble(2)).toEqual({ ok: false, code: "invalid_block_list" });
    expect(await assemble(1)).toEqual({ ok: false, code: "invalid_block_list" });
    expect((await artifactRow(runId, created.id))?.state).toBe("uploading");
  });

  it("refuses a name the client refuses, and one held by another task's live artifact", async () => {
    const { runId, caller } = await artifactRun(
      `name: ci\non: push\njobs:\n  a:\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo a\n  b:\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo b`,
    );
    const other = await callerOf(runId, "b");
    for (const name of ["", "a/b", 'q"', "x".repeat(257), "a\nb"])
      expect(await runStub(runId).artifactCreate(caller, { name, version: 7 })).toEqual({
        ok: false,
        code: "invalid_argument",
      });
    await runStub(runId).artifactCreate(caller, { name: "shared", version: 7 });
    expect(await runStub(runId).artifactCreate(other, { name: "shared", version: 7 })).toEqual({
      ok: false,
      code: "already_exists",
    });
  });
});
