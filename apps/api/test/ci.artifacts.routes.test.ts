// The artifact service through the Worker, as the stock actions call it:
// Twirp with the task's runtime token (Create, Finalize, List, sign,
// Delete), then Put Block, Put Block List and GET on the signed blob URL.
// Bytes go to R2 and back unchanged, ZIPs and raw files are served by
// their kind, re-sends are absorbed, and two jobs of one attempt share
// their artifacts the way the stock client asks for them.
import { describe, expect, it } from "vitest";
import { EMPTY_DIGEST } from "../src/do/run/artifacts.js";
import {
  azureCode,
  getAt,
  ids,
  listed,
  putBlockAt,
  putBlockListAt,
  recordingLimiter,
  stockDownload,
  stockUpload,
  tokenFor,
  twirp,
  twirpError,
  twirpOk,
} from "./helpers/artifact-routes.js";
import {
  artifactRow,
  artifactRun,
  blockList,
  bytes,
  callerOf,
  clocks,
  concat,
  creditRow,
  MIB,
  objectAt,
  onFree,
  sha256,
  testDay,
} from "./helpers/artifacts.js";
import { job, workflow } from "./helpers/runs.js";

const DAY = 86_400_000;
const two = workflow(`${job("a")}\n${job("b")}`);

async function body(res: Response): Promise<Uint8Array> {
  return new Uint8Array(await res.arrayBuffer());
}

function zipOfEmptyFile(name: string): Uint8Array {
  const file = new TextEncoder().encode(name);
  const local = new Uint8Array(30 + file.length);
  const lv = new DataView(local.buffer);
  lv.setUint32(0, 0x04034b50, true);
  lv.setUint16(4, 10, true);
  lv.setUint16(26, file.length, true);
  local.set(file, 30);
  const central = new Uint8Array(46 + file.length);
  const cv = new DataView(central.buffer);
  cv.setUint32(0, 0x02014b50, true);
  cv.setUint16(4, 20, true);
  cv.setUint16(6, 10, true);
  cv.setUint16(28, file.length, true);
  central.set(file, 46);
  const end = new Uint8Array(22);
  const ev = new DataView(end.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(8, 1, true);
  ev.setUint16(10, 1, true);
  ev.setUint32(12, central.length, true);
  ev.setUint32(16, local.length, true);
  return concat([local, central, end]);
}

describe("the artifact service's stock call sequence", () => {
  it("uploads one block and downloads the same bytes, with the digest the list reports", async () => {
    const { runId, caller } = await artifactRun();
    const token = await tokenFor(runId, caller);
    const data = bytes(3_000, 4);
    const up = await stockUpload(runId, caller, token, "one", [data]);
    const { res, artifact } = await stockDownload(runId, caller, token, "one");
    expect(artifact).toMatchObject({
      workflow_run_backend_id: runId,
      workflow_job_run_backend_id: String(caller.jobId),
      database_id: up.id,
      name: "one",
      size: "3000",
      digest: await sha256(data),
    });
    expect(Number.isNaN(Date.parse(artifact.created_at))).toBe(false);
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toBe("application/zip");
    expect(res.headers.get("Content-Length")).toBe("3000");
    expect(res.headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect(res.headers.get("Content-Security-Policy")).toBe("default-src 'none'; sandbox");
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    expect(res.headers.get("Content-Disposition")).toContain('filename="one.zip"');
    const got = await body(res);
    expect(got).toEqual(data);
    expect(await sha256(got)).toBe(artifact.digest);
  });

  it("uploads several 8 MiB blocks with a short last one, as the client splits them", async () => {
    const { runId, caller } = await artifactRun();
    const token = await tokenFor(runId, caller);
    const blocks = [bytes(8 * MIB, 1), bytes(8 * MIB, 2), bytes(MIB + 17, 3)];
    await stockUpload(runId, caller, token, "multi", blocks);
    const { res, artifact } = await stockDownload(runId, caller, token, "multi");
    const all = concat(blocks);
    expect(artifact.size).toBe(String(all.length));
    const got = await body(res);
    expect(got.length).toBe(all.length);
    expect(await sha256(got)).toBe(await sha256(all));
    expect(artifact.digest).toBe(await sha256(all));
  });

  it("keeps an empty raw file with no object, and serves it empty with its type", async () => {
    const { runId, caller } = await artifactRun();
    const token = await tokenFor(runId, caller);
    const up = await stockUpload(runId, caller, token, "empty.txt", [], { mimeType: "text/plain" });
    const row = await artifactRow(runId, Number(up.id));
    expect(row).toMatchObject({ state: "sealed", size: 0, digest: EMPTY_DIGEST });
    expect(await objectAt(row?.r2_key ?? "")).toBeNull();
    const { res, artifact } = await stockDownload(runId, caller, token, "empty.txt");
    expect(artifact).toMatchObject({ size: "0", digest: EMPTY_DIGEST });
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toBe("text/plain");
    expect(res.headers.get("Content-Length")).toBe("0");
    expect(res.headers.get("Content-Disposition")).toContain('filename="empty.txt"');
    expect((await body(res)).length).toBe(0);
  });

  it("round-trips a ZIP holding an empty file", async () => {
    const { runId, caller } = await artifactRun();
    const token = await tokenFor(runId, caller);
    const zip = zipOfEmptyFile("empty.txt");
    await stockUpload(runId, caller, token, "holds-empty", [zip]);
    const { res, artifact } = await stockDownload(runId, caller, token, "holds-empty");
    expect(res.headers.get("Content-Type")).toBe("application/zip");
    const got = await body(res);
    expect(got).toEqual(zip);
    expect(await sha256(got)).toBe(artifact.digest);
  });
});

describe("re-sends through the blob routes", () => {
  it("absorbs a Put Block, a Put Block List and a Finalize sent again", async () => {
    const { runId, caller } = await artifactRun();
    const token = await tokenFor(runId, caller);
    const created = await twirpOk<{ signed_upload_url: string }>(
      await twirp("CreateArtifact", token, {
        ...ids(runId, caller.jobId),
        name: "again",
        version: 7,
      }),
    );
    const url = created.signed_upload_url;
    const uuid = crypto.randomUUID();
    const first = bytes(5 * MIB, 1);
    const second = bytes(600, 2);
    expect((await putBlockAt(url, uuid, 0, bytes(5 * MIB, 9))).status).toBe(201);
    // The client resends a block with the same id after a failure: the later bytes win.
    expect((await putBlockAt(url, uuid, 0, first)).status).toBe(201);
    expect((await putBlockAt(url, uuid, 1, second)).status).toBe(201);
    expect((await putBlockListAt(url, blockList(uuid, 2))).status).toBe(201);
    expect((await putBlockListAt(url, blockList(uuid, 2))).status).toBe(201);
    const all = concat([first, second]);
    const hash = await sha256(all);
    const finalize = () =>
      twirp("FinalizeArtifact", token, {
        ...ids(runId, caller.jobId),
        name: "again",
        size: String(all.length),
        hash,
      });
    const done = await twirpOk<{ artifact_id: string }>(await finalize());
    expect(await twirpOk<{ artifact_id: string }>(await finalize())).toEqual(done);
    const { res } = await stockDownload(runId, caller, token, "again");
    expect(await body(res)).toEqual(all);
  });
});

describe("serving ZIPs and raw files", () => {
  it("names an archive once, keeps a raw file's type and serves an empty raw .zip empty", async () => {
    const { runId, caller } = await artifactRun();
    const token = await tokenFor(runId, caller);
    await stockUpload(runId, caller, token, "report.zip", [bytes(100, 1)]);
    await stockUpload(runId, caller, token, "notes.txt", [bytes(50, 2)], {
      mimeType: "text/plain",
    });
    await stockUpload(runId, caller, token, "empty.zip", [], { mimeType: "application/zip" });
    await stockUpload(runId, caller, token, "odd", [bytes(10, 3)], { mimeType: "not a type" });

    const report = (await stockDownload(runId, caller, token, "report.zip")).res;
    expect(report.headers.get("Content-Type")).toBe("application/zip");
    expect(report.headers.get("Content-Disposition")).toBe(
      "attachment; filename=\"report.zip\"; filename*=UTF-8''report.zip",
    );
    await report.arrayBuffer();
    const notes = (await stockDownload(runId, caller, token, "notes.txt")).res;
    expect(notes.headers.get("Content-Type")).toBe("text/plain");
    expect(notes.headers.get("Content-Disposition")).toContain('filename="notes.txt"');
    expect(await body(notes)).toEqual(bytes(50, 2));
    const empty = (await stockDownload(runId, caller, token, "empty.zip")).res;
    expect(empty.status).toBe(200);
    expect(empty.headers.get("Content-Type")).toBe("application/zip");
    expect(empty.headers.get("Content-Disposition")).toContain('filename="empty.zip"');
    expect((await body(empty)).length).toBe(0);
    const odd = (await stockDownload(runId, caller, token, "odd")).res;
    expect(odd.headers.get("Content-Type")).toBe("application/octet-stream");
    expect(odd.headers.get("Content-Disposition")).toContain('filename="odd"');
    await odd.arrayBuffer();
  });
});

describe("two jobs of one attempt", () => {
  it("let a downstream job run the stock download of an upstream job's artifact", async () => {
    const { runId, caller: a } = await artifactRun(two);
    const b = await callerOf(runId, "b");
    const tokenA = await tokenFor(runId, a);
    const tokenB = await tokenFor(runId, b);
    const data = bytes(4_096, 5);
    await stockUpload(runId, a, tokenA, "built", [data]);
    const { res, artifact } = await stockDownload(runId, b, tokenB, "built");
    expect(artifact.workflow_job_run_backend_id).toBe(String(a.jobId));
    expect(await body(res)).toEqual(data);
    // Signing with the caller's own job id instead of the artifact's finds nothing.
    await twirpError(
      await twirp("GetSignedArtifactURL", tokenB, { ...ids(runId, b.jobId), name: "built" }),
      "not_found",
      404,
    );
  });

  it("delete with the artifact's own job id from another job, as overwrite does", async () => {
    const { runId, caller: a } = await artifactRun(two);
    const b = await callerOf(runId, "b");
    const tokenA = await tokenFor(runId, a);
    const tokenB = await tokenFor(runId, b);
    await stockUpload(runId, a, tokenA, "shared", [bytes(64, 1)]);
    const [found] = await listed(runId, b, tokenB, { name_filter: "shared" });
    expect(found?.workflow_job_run_backend_id).toBe(String(a.jobId));
    await twirpError(
      await twirp("DeleteArtifact", tokenB, { ...ids(runId, b.jobId), name: "shared" }),
      "not_found",
      404,
    );
    const deleted = await twirpOk<{ ok: boolean; artifact_id: string }>(
      await twirp("DeleteArtifact", tokenB, {
        workflow_run_backend_id: runId,
        workflow_job_run_backend_id: found?.workflow_job_run_backend_id,
        name: "shared",
      }),
    );
    expect(deleted).toEqual({ ok: true, artifact_id: found?.database_id });
    expect(await listed(runId, a, tokenA, { name_filter: "shared" })).toEqual([]);
  });

  it("overwrite: List, Delete and Create of the same name, then the new bytes download", async () => {
    const { runId, caller } = await artifactRun();
    const token = await tokenFor(runId, caller);
    await stockUpload(runId, caller, token, "dist", [bytes(32, 1)]);
    const [old] = await listed(runId, caller, token, { name_filter: "dist" });
    await twirpOk(
      await twirp("DeleteArtifact", token, {
        workflow_run_backend_id: runId,
        workflow_job_run_backend_id: old?.workflow_job_run_backend_id,
        name: "dist",
      }),
    );
    const fresh = await stockUpload(runId, caller, token, "dist", [bytes(48, 2)]);
    expect(fresh.id).not.toBe(old?.database_id);
    const { res, artifact } = await stockDownload(runId, caller, token, "dist");
    expect(artifact.database_id).toBe(fresh.id);
    expect(await body(res)).toEqual(bytes(48, 2));
  });
});

describe("the rate limit", () => {
  it("keys every call by run and task, so the same task number in two runs has two buckets", async () => {
    const one = await artifactRun();
    const other = await artifactRun();
    expect(other.caller.task).toBe(one.caller.task);
    const { keys, limiter } = recordingLimiter();
    const overrides = { RATE_LIMIT_ARTIFACT: limiter };
    for (const r of [one, other]) {
      const token = await tokenFor(r.runId, r.caller);
      await stockUpload(r.runId, r.caller, token, "n", [bytes(10, 1)], { overrides });
      const { res } = await stockDownload(r.runId, r.caller, token, "n", overrides);
      await res.arrayBuffer();
    }
    const expected = (runId: string, task: number) => `${runId}:${task}`;
    // Create, Put Block, Put Block List, Finalize, List twice, sign, GET: five Twirp calls, three blob.
    expect(keys).toEqual([
      ...Array(8).fill(expected(one.runId, one.caller.task)),
      ...Array(8).fill(expected(other.runId, other.caller.task)),
    ]);
    expect(new Set(keys).size).toBe(2);
  });

  it("refuses an exhausted bucket before any run object call: Twirp 429, blob calls a retryable 503", async () => {
    const { runId, caller } = await artifactRun();
    const token = await tokenFor(runId, caller);
    const { state, limiter } = recordingLimiter();
    const admitted = { RATE_LIMIT_ARTIFACT: limiter };
    await stockUpload(runId, caller, token, "kept", [bytes(10, 1)], { overrides: admitted });
    const { res, url: download } = await stockDownload(runId, caller, token, "kept", admitted);
    await res.arrayBuffer();
    const pending = await twirpOk<{ signed_upload_url: string }>(
      await twirp(
        "CreateArtifact",
        token,
        { ...ids(runId, caller.jobId), name: "later", version: 7 },
        admitted,
      ),
    );
    const upload = pending.signed_upload_url;
    const uuid = crypto.randomUUID();

    const runCalls: string[] = [];
    const recordingRun = {
      getByName: (name: string) => {
        runCalls.push(`getByName ${name}`);
        throw new Error("a denied artifact call reached the run object");
      },
      idFromName: (name: string) => {
        runCalls.push(`idFromName ${name}`);
        throw new Error("a denied artifact call reached the run object");
      },
    } as unknown as Env["RUN"];
    const denied = { RATE_LIMIT_ARTIFACT: limiter, RUN: recordingRun };
    state.refuse = true;
    for (const method of [
      "CreateArtifact",
      "FinalizeArtifact",
      "ListArtifacts",
      "GetSignedArtifactURL",
      "DeleteArtifact",
    ])
      await twirpError(
        await twirp(
          method,
          token,
          { ...ids(runId, caller.jobId), name: "later", version: 7, size: "0" },
          denied,
        ),
        "resource_exhausted",
        429,
      );
    await azureCode(await putBlockAt(upload, uuid, 0, bytes(10, 2), denied), "ServerBusy", 503);
    await azureCode(await putBlockListAt(upload, blockList(uuid, 1), denied), "ServerBusy", 503);
    await azureCode(await getAt(download, denied), "ServerBusy", 503);
    expect(runCalls).toEqual([]);

    // The client's retry of the throttled block, once the bucket has room, lands.
    state.refuse = false;
    expect((await putBlockAt(upload, uuid, 0, bytes(10, 2), admitted)).status).toBe(201);
    expect((await putBlockListAt(upload, blockList(uuid, 1), admitted)).status).toBe(201);
    const again = await getAt(download, admitted);
    expect(again.status).toBe(200);
    expect(await body(again)).toEqual(bytes(10, 1));
  });
});

describe("downloads", () => {
  it("serve a URL again within its hour, charging each GET", async () => {
    const { runId, caller } = await artifactRun();
    const token = await tokenFor(runId, caller);
    const day = testDay(1);
    await clocks(runId, day * DAY + 1_000);
    onFree();
    await stockUpload(runId, caller, token, "twice", [bytes(20, 1)]);
    const { signed_url: url } = await twirpOk<{ signed_url: string }>(
      await twirp("GetSignedArtifactURL", token, { ...ids(runId, caller.jobId), name: "twice" }),
    );
    const units = (await creditRow(runId, "read"))?.units as number;
    for (const n of [1, 2]) {
      const res = await getAt(url);
      expect(res.status).toBe(200);
      expect(await body(res)).toEqual(bytes(20, 1));
      expect(await creditRow(runId, "read")).toEqual({ day, units: units - n, spent_until: null });
    }
  });
});
