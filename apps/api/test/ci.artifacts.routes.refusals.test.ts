// What the artifact service refuses, and how each refusal reaches the
// stock client: Twirp codes and statuses for the job's calls (401 for any
// token that is not this run's live task's, never 404), Azure error codes
// for the blob URLs, expiry on every read path, Free's admission, and no
// runtime token or URL signature in any log line.
import { env } from "cloudflare:workers";
import { registerSecretValue } from "@fyrden/testing/log-capture";
import { describe, expect, it } from "vitest";
import { runtimeToken } from "../src/ci/artifacts/runtime-token.js";
import { UPLOADS_NOT_ENABLED } from "../src/ci/artifacts/twirp.js";
import { ciVariableOverrides } from "../src/ci/budget.js";
import { ciSigningKeys } from "../src/ci/envelope.js";
import {
  azureCode,
  getAt,
  ids,
  listed,
  putBlockAt,
  putBlockListAt,
  stockDownload,
  stockUpload,
  tokenFor,
  twirp,
  twirpError,
  twirpOk,
} from "./helpers/artifact-routes.js";
import {
  artifactRun,
  at,
  blockList,
  bytes,
  callerOf,
  clocks,
  countR2,
  inRun,
  MIB,
  onFree,
  runStub,
  sha256,
  storageOf,
  T0,
  testDay,
} from "./helpers/artifacts.js";
import { call } from "./helpers/runners.js";
import { job, workflow } from "./helpers/runs.js";
import { logs } from "./setup/log-capture.js";

const DAY = 86_400_000;
const two = workflow(`${job("a")}\n${job("b")}`);

const created = async (runId: string, caller: { jobId: number }, token: string, name: string) =>
  (
    await twirpOk<{ signed_upload_url: string }>(
      await twirp("CreateArtifact", token, { ...ids(runId, caller.jobId), name, version: 7 }),
    )
  ).signed_upload_url;

const fillDay = (day: number, upload: number, reads: number) =>
  env.DIRECTORY.prepare(
    `INSERT INTO ci_artifact_days (day, upload, reads) VALUES (?1, ?2, ?3)
     ON CONFLICT (day) DO UPDATE SET upload = ?2, reads = ?3`,
  )
    .bind(day, upload, reads)
    .run();

const FULL = 1_000_000;

describe("the Twirp surface", () => {
  it("answers bad_route for an unknown method, another HTTP method or a body that is not JSON", async () => {
    const { runId, caller } = await artifactRun();
    const token = await tokenFor(runId, caller);
    const body = { ...ids(runId, caller.jobId) };
    await twirpError(await twirp("MigrateArtifact", token, body), "bad_route", 404);
    // A deeper path is not a method: it is left to the rest of the app.
    const deeper = await twirp("ListArtifacts/x", token, body);
    expect(deeper.status).toBe(404);
    expect(await deeper.text()).not.toContain("bad_route");
    await twirpError(
      await twirp("ListArtifacts", token, body, {}, { method: "GET" }),
      "bad_route",
      404,
    );
    await twirpError(
      await twirp("ListArtifacts", token, body, {}, { contentType: "application/protobuf" }),
      "bad_route",
      404,
    );
    const broken = await call(
      "/twirp/github.actions.results.api.v1.ArtifactService/ListArtifacts",
      {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
        body: "{not json",
      },
      {},
    );
    await twirpError(broken, "malformed", 400);
  });

  it("ignores fields it does not know", async () => {
    const { runId, caller } = await artifactRun();
    const token = await tokenFor(runId, caller);
    const res = await twirp("CreateArtifact", token, {
      ...ids(runId, caller.jobId),
      name: "extra",
      version: 7,
      mime_type: "application/zip",
      future_field: { nested: [1, 2] },
      another: "x",
    });
    expect(await twirpOk(res)).toMatchObject({ ok: true });
    const list = await twirp("ListArtifacts", token, {
      ...ids(runId, caller.jobId),
      name_filter: "extra",
      unknown: true,
    });
    expect(await twirpOk(list)).toEqual({ artifacts: [] });
  });

  it("takes expires_at only as an RFC 3339 time, refusing any other before the run object", async () => {
    const { runId, caller } = await artifactRun();
    const token = await tokenFor(runId, caller);
    const runCalls: string[] = [];
    const recordingRun = {
      getByName: (name: string) => {
        runCalls.push(name);
        throw new Error("a refused Create reached the run object");
      },
    } as unknown as Env["RUN"];
    for (const expires_at of [
      "2030-01-10",
      "2030-01-10T00:00:00",
      "2030-01-10 00:00:00Z",
      "2030-01-10T00:00Z",
      "2030-01-10T00:00:00+0530",
      "2030-01-10T00:00:00.Z",
      "2030-02-30T00:00:00Z",
      "2030-01-10T24:00:00Z",
      "2030-13-01T00:00:00Z",
      "2030-01-10T00:60:00Z",
      "2030-01-10T00:00:00+24:00",
      1_900_000_000_000,
    ])
      await twirpError(
        await twirp(
          "CreateArtifact",
          token,
          { ...ids(runId, caller.jobId), name: "when", version: 7, expires_at },
          { RUN: recordingRun },
        ),
        "invalid_argument",
        400,
      );
    expect(runCalls).toEqual([]);

    const expiry = (name: string) =>
      inRun(runId, (r) =>
        storageOf(r).sql.exec("SELECT expires_at FROM ci_artifacts WHERE name = ?", name).one(),
      );
    for (const [name, expires_at, ms] of [
      ["zulu", "2030-01-10T00:00:00Z", T0 + 9 * DAY],
      ["offset", "2030-01-10T05:30:00+05:30", T0 + 9 * DAY],
      ["behind", "2030-01-09T19:00:00-05:00", T0 + 9 * DAY],
      ["fraction", "2030-01-10T00:00:00.123456789Z", T0 + 9 * DAY + 123],
    ] as const) {
      expect(
        await twirpOk(
          await twirp("CreateArtifact", token, {
            ...ids(runId, caller.jobId),
            name,
            version: 7,
            expires_at,
          }),
        ),
        name,
      ).toMatchObject({ ok: true });
      expect(await expiry(name), name).toEqual({ expires_at: ms });
    }
  });
});

describe("runtime tokens", () => {
  it("are 401 when missing, forged, expired or not yet valid", async () => {
    const { runId, caller } = await artifactRun();
    const body = { ...ids(runId, caller.jobId) };
    await twirpError(await twirp("ListArtifacts", undefined, body), "unauthenticated", 401);
    await twirpError(await twirp("ListArtifacts", "not.a-jwt", body), "unauthenticated", 401);
    const foreignKeys = await ciSigningKeys({
      CI_SECRETS_KEY: btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32)))),
    });
    if (!foreignKeys.current) throw new Error("no key");
    const iat = Math.floor(Date.now() / 1000) - 60;
    const forged = registerSecretValue(
      await runtimeToken({ run: runId, ...caller, iat, exp: iat + 3_600 }, foreignKeys.current),
    );
    await twirpError(await twirp("ListArtifacts", forged, body), "unauthenticated", 401);
    const expired = await tokenFor(runId, caller, { iat: iat - 7_200, exp: iat - 3_600 });
    await twirpError(await twirp("ListArtifacts", expired, body), "unauthenticated", 401);
    const early = await tokenFor(runId, caller, { iat: iat + 3_600, exp: iat + 7_200 });
    await twirpError(await twirp("ListArtifacts", early, body), "unauthenticated", 401);
  });

  it("are read after a Bearer scheme in any case", async () => {
    const { runId, caller } = await artifactRun();
    const token = await tokenFor(runId, caller);
    for (const scheme of ["bearer", "BEARER"]) {
      const res = await call(
        "/twirp/github.actions.results.api.v1.ArtifactService/ListArtifacts",
        {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: `${scheme} ${token}` },
          body: JSON.stringify(ids(runId, caller.jobId)),
        },
        {},
      );
      expect(await twirpOk(res), scheme).toEqual({ artifacts: [] });
    }
    await twirpError(
      await call(
        "/twirp/github.actions.results.api.v1.ArtifactService/ListArtifacts",
        {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: `bearer ${token}x.y` },
          body: JSON.stringify(ids(runId, caller.jobId)),
        },
        {},
      ),
      "unauthenticated",
      401,
    );
  });

  it("of another run reach nothing of this run: its body run id is 401", async () => {
    const mine = await artifactRun();
    const other = await artifactRun();
    const token = await tokenFor(mine.runId, mine.caller);
    await stockUpload(mine.runId, mine.caller, token, "private", [bytes(10, 1)]);
    const theirs = await tokenFor(other.runId, other.caller);
    for (const [method, extra] of [
      ["ListArtifacts", {}],
      ["GetSignedArtifactURL", { name: "private" }],
      ["DeleteArtifact", { name: "private" }],
      ["CreateArtifact", { name: "private", version: 7 }],
      ["FinalizeArtifact", { name: "private", size: "10" }],
    ] as const)
      await twirpError(
        await twirp(method, theirs, { ...ids(mine.runId, mine.caller.jobId), ...extra }),
        "unauthenticated",
        401,
      );
    // Its own run has nothing of that name.
    expect(await listed(other.runId, other.caller, theirs, { name_filter: "private" })).toEqual([]);
    expect(await listed(mine.runId, mine.caller, token, { name_filter: "private" })).toHaveLength(
      1,
    );
  });

  it("of a task that ended are 401, though still unexpired", async () => {
    const { runId, caller } = await artifactRun();
    const token = await tokenFor(runId, caller);
    await stockUpload(runId, caller, token, "kept", [bytes(10, 1)]);
    const done = await runStub(runId).completeTask(
      { jobId: caller.jobId, task: caller.task },
      { result: "success", logComplete: true },
    );
    expect(done.ok).toBe(true);
    await twirpError(
      await twirp("ListArtifacts", token, { ...ids(runId, caller.jobId) }),
      "unauthenticated",
      401,
    );
    await twirpError(
      await twirp("CreateArtifact", token, { ...ids(runId, caller.jobId), name: "n", version: 7 }),
      "unauthenticated",
      401,
    );
  });

  it("act for their own job only on Create and Finalize, and need an int64 job id on List", async () => {
    const { runId, caller: a } = await artifactRun(two);
    const b = await callerOf(runId, "b");
    const tokenA = await tokenFor(runId, a);
    await twirpError(
      await twirp("CreateArtifact", tokenA, { ...ids(runId, b.jobId), name: "n", version: 7 }),
      "unauthenticated",
      401,
    );
    await twirpError(
      await twirp("FinalizeArtifact", tokenA, { ...ids(runId, b.jobId), name: "n", size: "1" }),
      "unauthenticated",
      401,
    );
    await twirpError(
      await twirp("ListArtifacts", tokenA, {
        workflow_run_backend_id: runId,
        workflow_job_run_backend_id: "job-a",
      }),
      "invalid_argument",
      400,
    );
    // List's job id filters nothing: B's id from A's token lists the attempt.
    expect(await twirpOk(await twirp("ListArtifacts", tokenA, { ...ids(runId, b.jobId) }))).toEqual(
      { artifacts: [] },
    );
  });
});

describe("Twirp refusals", () => {
  it("map each refusal to its code and status", async () => {
    const { runId, caller: a } = await artifactRun(two);
    const b = await callerOf(runId, "b");
    const tokenA = await tokenFor(runId, a);
    const tokenB = await tokenFor(runId, b);
    await created(runId, a, tokenA, "taken");
    await twirpError(
      await twirp("CreateArtifact", tokenB, { ...ids(runId, b.jobId), name: "taken", version: 7 }),
      "already_exists",
      409,
    );
    await twirpError(
      await twirp("CreateArtifact", tokenA, { ...ids(runId, a.jobId), name: "a/b", version: 7 }),
      "invalid_argument",
      400,
    );
    await twirpError(
      await twirp("FinalizeArtifact", tokenA, { ...ids(runId, a.jobId), name: "taken", size: "0" }),
      "failed_precondition",
      412,
    );
    await twirpError(
      await twirp("DeleteArtifact", tokenA, { ...ids(runId, a.jobId), name: "nothing" }),
      "not_found",
      404,
    );
    await twirpError(
      await twirp("CreateArtifact", tokenA, {
        ...ids(runId, a.jobId),
        name: "when",
        version: 7,
        expires_at: "soon",
      }),
      "invalid_argument",
      400,
    );

    const url = await created(runId, a, tokenA, "mismatch");
    const uuid = crypto.randomUUID();
    expect((await putBlockAt(url, uuid, 0, bytes(100, 1))).status).toBe(201);
    expect((await putBlockListAt(url, blockList(uuid, 1))).status).toBe(201);
    const msg = await twirpError(
      await twirp("FinalizeArtifact", tokenA, {
        ...ids(runId, a.jobId),
        name: "mismatch",
        size: "100",
        hash: await sha256(bytes(100, 2)),
      }),
      "invalid_argument",
      400,
    );
    expect(msg).toContain("do not match");
  });

  it("answer unavailable (503) for a transient failure, which the client retries", async () => {
    const { runId, caller } = await artifactRun();
    const token = await tokenFor(runId, caller);
    const r2 = await countR2(runId);
    r2.faults.create = () => {
      throw new Error("R2 is unavailable");
    };
    await twirpError(
      await twirp("CreateArtifact", token, { ...ids(runId, caller.jobId), name: "x", version: 7 }),
      "unavailable",
      503,
    );
    delete r2.faults.create;
    expect(
      await twirpOk(
        await twirp("CreateArtifact", token, {
          ...ids(runId, caller.jobId),
          name: "x",
          version: 7,
        }),
      ),
    ).toMatchObject({ ok: true });
  });
});

describe("blob URL refusals", () => {
  it("map to Azure codes", async () => {
    const { runId, caller } = await artifactRun();
    const token = await tokenFor(runId, caller);
    const url = await created(runId, caller, token, "blobs");
    const uuid = crypto.randomUUID();
    const tampered = url.replace(/([?&]t=)\d+/, "$19");
    await azureCode(await putBlockAt(tampered, uuid, 0, bytes(10, 1)), "AuthenticationFailed", 403);
    await azureCode(await getAt(url), "AuthenticationFailed", 403);
    const badId = await call(
      `${new URL(url).pathname}${new URL(url).search}&comp=block&blockid=${encodeURIComponent(btoa("nope"))}`,
      { method: "PUT", headers: { "Content-Length": "1" }, body: new Uint8Array(1) },
      {},
    );
    await azureCode(badId, "InvalidBlockId", 400);
    await azureCode(
      await putBlockAt(url, uuid, 0, bytes(10, 1), {}, {}),
      "MissingContentLengthHeader",
      411,
    );
    await azureCode(
      await putBlockAt(url, uuid, 0, new Uint8Array(0), {}, { "Content-Length": "0" }),
      "InvalidHeaderValue",
      400,
    );
    await azureCode(
      await putBlockAt(url, uuid, 0, bytes(8 * MIB + 1, 1)),
      "RequestBodyTooLarge",
      413,
    );
    expect((await putBlockAt(url, uuid, 0, bytes(5 * MIB, 1))).status).toBe(201);
    await azureCode(
      await putBlockAt(url, crypto.randomUUID(), 1, bytes(10, 1)),
      "InvalidBlockId",
      400,
    );
    await azureCode(await putBlockListAt(url, blockList(uuid, 2)), "InvalidBlockList", 400);
    const noComp = await call(
      `${new URL(url).pathname}${new URL(url).search}`,
      { method: "PUT", headers: { "Content-Length": "1" }, body: new Uint8Array(1) },
      {},
    );
    await azureCode(noComp, "InvalidQueryParameterValue", 400);
    await azureCode(
      await call(`${new URL(url).pathname}${new URL(url).search}`, { method: "DELETE" }, {}),
      "UnsupportedHttpVerb",
      405,
    );
    expect((await putBlockListAt(url, blockList(uuid, 1))).status).toBe(201);
    await azureCode(await putBlockAt(url, uuid, 1, bytes(10, 1)), "InvalidOperation", 409);
  });

  it("answer ServerBusy when a part is not stored, and the resent block then lands", async () => {
    const { runId, caller } = await artifactRun();
    const token = await tokenFor(runId, caller);
    const url = await created(runId, caller, token, "busy");
    const uuid = crypto.randomUUID();
    const failing = new Proxy(env.CI, {
      get(target, prop) {
        if (prop === "resumeMultipartUpload")
          return () => ({
            uploadPart: async () => {
              throw new Error("R2 is unavailable");
            },
          });
        const value = Reflect.get(target, prop);
        return typeof value === "function" ? value.bind(target) : value;
      },
    }) as R2Bucket;
    await azureCode(
      await putBlockAt(url, uuid, 0, bytes(10, 1), { CI: failing }),
      "ServerBusy",
      503,
    );
    expect((await putBlockAt(url, uuid, 0, bytes(10, 1))).status).toBe(201);
    expect((await putBlockListAt(url, blockList(uuid, 1))).status).toBe(201);
  });
});

describe("expiry on the read paths", () => {
  it("omits an expired artifact from List, refuses its sign and its GET, and logs no secret", async () => {
    const { runId, caller } = await artifactRun();
    const token = await tokenFor(runId, caller);
    await stockUpload(runId, caller, token, "old", [bytes(10, 1)]);
    const { res, url } = await stockDownload(runId, caller, token, "old");
    await res.arrayBuffer();
    await at(runId, T0 + 91 * DAY);
    expect(await listed(runId, caller, token, { name_filter: "old" })).toEqual([]);
    expect(await listed(runId, caller, token)).toEqual([]);
    await twirpError(
      await twirp("GetSignedArtifactURL", token, { ...ids(runId, caller.jobId), name: "old" }),
      "not_found",
      404,
    );
    await azureCode(await getAt(url), "BlobExpired", 410);
    const refusal = logs
      .entries()
      .find((line) => line.msg === "an artifact blob call was refused" && line.code === "expired");
    expect(refusal).toMatchObject({ run: runId, task: caller.task, op: "get" });
    expect(typeof refusal?.artifact).toBe("number");
  });
});

describe("Free admission at the routes", () => {
  it("refuses Create with the switch's own message while reads of kept artifacts work", async () => {
    const { runId, caller } = await artifactRun();
    const token = await tokenFor(runId, caller);
    await clocks(runId, testDay(1) * DAY + 1_000);
    await stockUpload(runId, caller, token, "kept", [bytes(10, 1)]);
    onFree(false);
    const msg = await twirpError(
      await twirp("CreateArtifact", token, {
        ...ids(runId, caller.jobId),
        name: "new",
        version: 7,
      }),
      "failed_precondition",
      412,
    );
    expect(msg).toBe(UPLOADS_NOT_ENABLED);
    expect(msg).not.toContain("insufficient usage");
    const { res } = await stockDownload(runId, caller, token, "kept");
    expect(await res.arrayBuffer()).toEqual(bytes(10, 1).buffer);
  });

  it("answers insufficient usage for a spent upload pool and for the storage cap", async () => {
    const { runId, caller } = await artifactRun();
    const token = await tokenFor(runId, caller);
    const day = testDay(2);
    await clocks(runId, day * DAY + 1_000);
    onFree();
    ciVariableOverrides.FYRDEN_CI_ARTIFACT_STORAGE_MIB = "0";
    const full = await twirpError(
      await twirp("CreateArtifact", token, { ...ids(runId, caller.jobId), name: "a", version: 7 }),
      "failed_precondition",
      412,
    );
    expect(full).toContain("insufficient usage");
    delete ciVariableOverrides.FYRDEN_CI_ARTIFACT_STORAGE_MIB;
    await fillDay(day, FULL, 0);
    await inRun(runId, (r) =>
      storageOf(r).sql.exec("UPDATE ci_artifact_credit SET units = 0 WHERE pool = 'upload'"),
    );
    const spent = await twirpError(
      await twirp("CreateArtifact", token, { ...ids(runId, caller.jobId), name: "b", version: 7 }),
      "failed_precondition",
      412,
    );
    expect(spent).toContain("insufficient usage");
  });

  it("refuses a Put Block with 403 QuotaExceeded once the upload pool is spent", async () => {
    const { runId, caller } = await artifactRun();
    const token = await tokenFor(runId, caller);
    const day = testDay(3);
    await clocks(runId, day * DAY + 1_000);
    onFree();
    const url = await created(runId, caller, token, "q");
    await fillDay(day, FULL, 0);
    await inRun(runId, (r) =>
      storageOf(r).sql.exec("UPDATE ci_artifact_credit SET units = 0 WHERE pool = 'upload'"),
    );
    await azureCode(
      await putBlockAt(url, crypto.randomUUID(), 0, bytes(10, 1)),
      "QuotaExceeded",
      403,
    );
  });

  it("refuses List with insufficient usage and the blob GET with 403 once the read pool is spent", async () => {
    const { runId, caller } = await artifactRun();
    const token = await tokenFor(runId, caller);
    const day = testDay(4);
    await clocks(runId, day * DAY + 1_000);
    await stockUpload(runId, caller, token, "r", [bytes(10, 1)]);
    const { res, url } = await stockDownload(runId, caller, token, "r");
    await res.arrayBuffer();
    onFree();
    await fillDay(day, 0, FULL);
    const msg = await twirpError(
      await twirp("ListArtifacts", token, { ...ids(runId, caller.jobId), name_filter: "r" }),
      "failed_precondition",
      412,
    );
    expect(msg).toContain("insufficient usage");
    await azureCode(await getAt(url), "QuotaExceeded", 403);
  });
});
