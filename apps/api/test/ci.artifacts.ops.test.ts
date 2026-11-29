// A run's artifacts as principals reach them: the list, get and delete
// operations over REST and MCP, and the zip route that serves the bytes
// (`archive_download_url`). The repository in the path must own the run,
// checked by the run before any credit, R2 call or change; an OAuth token
// issued for MCP is not taken at the REST route.
import { env, exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { SESSION_COOKIE } from "../src/oauth/session.js";
import { agentFor } from "./helpers/agents.js";
import { api, json } from "./helpers/api.js";
import {
  artifactRow,
  artifactRun,
  at,
  bytes,
  callerOf,
  clocks,
  countR2,
  creditRow,
  directoryDown,
  inRun,
  objectAt,
  onFree,
  runStub,
  sealed,
  setHooks,
  sha256,
  storageOf,
  T0,
  testDay,
  uploaded,
} from "./helpers/artifacts.js";
import { ORIGIN } from "./helpers/git-http.js";
import { callTool } from "./helpers/mcp.js";
import { code, form, REDIRECT, registered, testSession } from "./helpers/oauth.js";
import { scopedToken } from "./helpers/principals.js";
import { call, siblingRepo } from "./helpers/runners.js";
import { drain } from "./helpers/runs.js";

const DAY = 86_400_000;

interface Artifact {
  id: number;
  name: string;
  size_in_bytes: number;
  url: string;
  archive_download_url: string | null;
  expired: boolean;
  digest: string | null;
  created_at: number;
  updated_at: number;
  expires_at: number;
  workflow_run: { id: string; repository_id: string; head_sha: string };
  run_attempt: number;
  job_id: number;
}

interface Page {
  total_count: number;
  artifacts: Artifact[];
  next_cursor: string | null;
}

const artifactsOf = (path: string, runId: string) => `${path}/actions/runs/${runId}/artifacts`;

/**
 * The zip route through the app, with a `CI` bucket that records each read
 * (and fails it with `failRead`), and any other binding replaced.
 */
function zip(
  path: string,
  token: string,
  init: RequestInit = {},
  prefix = "/api",
  options: { failRead?: boolean; bindings?: Partial<Env> } = {},
) {
  const gets: string[] = [];
  const bucket = new Proxy(env.CI, {
    get(target, prop) {
      if (prop === "get")
        return async (key: string, getOptions?: R2GetOptions) => {
          gets.push(key);
          if (options.failRead) throw new Error("R2 is unavailable");
          return target.get(key, getOptions);
        };
      const value = Reflect.get(target, prop);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  const res = call(
    `${prefix}${path}/zip`,
    { ...init, headers: { Authorization: `Bearer ${token}`, ...init.headers } },
    { CI: bucket, ...options.bindings } as Partial<Env>,
  );
  return { res, gets };
}

async function problemOf(res: Response | Promise<Response>) {
  const r = await res;
  return { status: r.status, body: await r.json<{ code: string; retry_at?: number }>() };
}

/** A REST delete with the given `Idempotency-Key`. */
const deleteWith = (path: string, token: string, key: string) =>
  exports.default.fetch(`${ORIGIN}/api${path}`, {
    method: "DELETE",
    headers: { Authorization: `Bearer ${token}`, "Idempotency-Key": key },
  });

const fillDay = (day: number, upload: number, reads: number) =>
  env.DIRECTORY.prepare("INSERT INTO ci_artifact_days (day, upload, reads) VALUES (?, ?, ?)")
    .bind(day, upload, reads)
    .run();

/** An OAuth access token of the repository owner's, issued for `resource` with `actions:read`. */
async function oauthToken(ownerId: string, resource: "api" | "mcp"): Promise<string> {
  const clientId = await registered();
  const session = await testSession(ownerId);
  const cookie = `${SESSION_COOKIE}=${session.cookie}`;
  const uri = `${ORIGIN}/${resource}`;
  const { back, verifier } = await code(clientId, cookie, { resource: uri, scope: "actions:read" });
  const res = await form("/oauth/token", {
    grant_type: "authorization_code",
    code: back.searchParams.get("code") ?? "",
    redirect_uri: REDIRECT,
    client_id: clientId,
    code_verifier: verifier,
    resource: uri,
  });
  expect(res.status).toBe(200);
  return (await res.json<{ access_token: string }>()).access_token;
}

async function endTask(runId: string, caller: { jobId: number; task: number }) {
  const done = await runStub(runId).completeTask(
    { jobId: caller.jobId, task: caller.task },
    { result: "success", logComplete: true },
  );
  expect(done.ok).toBe(true);
}

describe("listing a run's artifacts", () => {
  it("pages every attempt's sealed artifacts with a total, by exact name and by attempt, for a user and an agent", async () => {
    const { f, runId, caller } = await artifactRun();
    const report = bytes(40, 1);
    const reportId = await sealed(runId, caller, "report", [report]);
    await sealed(runId, caller, "Report", [bytes(5, 2)]);
    await sealed(runId, caller, "logs", [bytes(6, 3)]);
    await uploaded(runId, caller, "unfinished", [bytes(7, 4)]);
    await endTask(runId, caller);
    await drain(runId);
    expect(await runStub(runId).rerun(f.owner.principalId)).toMatchObject({ ok: true, attempt: 2 });
    await drain(runId);
    const second = await callerOf(runId, "a", 2);
    const againId = await sealed(runId, second, "report", [bytes(8, 5)]);
    const base = artifactsOf(f.path, runId);
    const row = await artifactRow(runId, reportId);

    const first = await json<Page>(api("GET", `${base}?per_page=2`, f.owner.token));
    expect(first.status).toBe(200);
    expect(first.body.total_count).toBe(4);
    expect(first.body.artifacts.map((a) => a.name)).toEqual(["report", "Report"]);
    const url = `${ORIGIN}/api${base}/${reportId}`;
    expect(first.body.artifacts[0]).toEqual({
      id: reportId,
      name: "report",
      size_in_bytes: 40,
      url,
      archive_download_url: `${url}/zip`,
      expired: false,
      digest: await sha256(report),
      created_at: expect.any(Number),
      updated_at: expect.any(Number),
      expires_at: row?.expires_at,
      workflow_run: { id: runId, repository_id: f.repo.id, head_sha: f.sha },
      run_attempt: 1,
      job_id: caller.jobId,
    });
    expect(first.body.next_cursor).not.toBeNull();
    const rest = await json<Page>(
      api(
        "GET",
        `${base}?per_page=2&cursor=${encodeURIComponent(first.body.next_cursor ?? "")}`,
        f.owner.token,
      ),
    );
    expect(rest.body).toMatchObject({ total_count: 4, next_cursor: null });
    expect(rest.body.artifacts.map((a) => [a.name, a.run_attempt])).toEqual([
      ["logs", 1],
      ["report", 2],
    ]);

    const byName = await json<Page>(api("GET", `${base}?name=report`, f.owner.token));
    expect(byName.body.total_count).toBe(2);
    expect(byName.body.artifacts.map((a) => [a.id, a.run_attempt])).toEqual([
      [reportId, 1],
      [againId, 2],
    ]);
    const attempt2 = await json<Page>(api("GET", `${base}?attempt=2`, f.owner.token));
    expect(attempt2.body.artifacts.map((a) => a.id)).toEqual([againId]);
    expect(attempt2.body.artifacts[0]?.job_id).toBe(second.jobId);
    const both = await json<Page>(api("GET", `${base}?attempt=1&name=report`, f.owner.token));
    expect(both.body).toMatchObject({ total_count: 1, artifacts: [{ id: reportId }] });

    const agent = await agentFor(f.owner, ["actions:read"]);
    const asAgent = await json<Page>(api("GET", `${base}?per_page=2`, agent.delegated));
    expect(asAgent).toEqual(first);
    const one = await json<Artifact>(api("GET", `${base}/${reportId}`, agent.delegated));
    expect(one.body).toEqual(first.body.artifacts[0]);
  });

  it("refuses per_page over 100 and a cursor this API did not make", async () => {
    const { f, runId } = await artifactRun();
    const base = artifactsOf(f.path, runId);
    expect((await problemOf(api("GET", `${base}?per_page=101`, f.owner.token))).status).toBe(422);
    expect(await problemOf(api("GET", `${base}?cursor=bm90LWFuLWlk`, f.owner.token))).toMatchObject(
      { status: 422 },
    );
  });
});

describe("getting an artifact", () => {
  it("answers a live one with its link, an expired or deleted one with expired: true and no link, and an unknown one 404", async () => {
    const { f, runId, caller } = await artifactRun();
    const live = await sealed(runId, caller, "live", [bytes(10)]);
    const old = await sealed(runId, caller, "old", [bytes(10)], { expiresAt: T0 + DAY });
    const gone = await sealed(runId, caller, "gone", [bytes(10)]);
    const base = artifactsOf(f.path, runId);
    expect((await api("DELETE", `${base}/${gone}`, f.owner.token)).status).toBe(204);
    await at(runId, ((await artifactRow(runId, old))?.expires_at as number) + 1);
    const get = (id: number) => json<Artifact>(api("GET", `${base}/${id}`, f.owner.token));
    expect((await get(live)).body).toMatchObject({
      expired: false,
      archive_download_url: `${ORIGIN}/api${base}/${live}/zip`,
    });
    expect((await get(old)).body).toMatchObject({ expired: true, archive_download_url: null });
    expect((await get(gone)).body).toMatchObject({ expired: true, archive_download_url: null });
    expect(await problemOf(api("GET", `${base}/999`, f.owner.token))).toEqual({
      status: 404,
      body: expect.objectContaining({ code: "artifact_not_found" }),
    });
    const listed = await json<Page>(api("GET", base, f.owner.token));
    expect(listed.body.artifacts.map((a) => [a.name, a.expired])).toEqual([
      ["live", false],
      ["old", true],
    ]);
  });
});

describe("deleting an artifact", () => {
  it("answers 204 to a user and an agent, an expired one included, and removes its object", async () => {
    const { f, runId, caller } = await artifactRun();
    const one = await sealed(runId, caller, "one", [bytes(10)]);
    const old = await sealed(runId, caller, "old", [bytes(10)], { expiresAt: T0 + DAY });
    const base = artifactsOf(f.path, runId);
    const key = (await artifactRow(runId, one))?.r2_key as string;
    const res = await api("DELETE", `${base}/${one}`, f.owner.token);
    expect(res.status).toBe(204);
    expect(await res.text()).toBe("");
    expect(await artifactRow(runId, one)).toMatchObject({ state: "deleted", counted: 0 });
    expect(await objectAt(key)).toBeNull();
    await at(runId, ((await artifactRow(runId, old))?.expires_at as number) + 1);
    const agent = await agentFor(f.owner, ["actions:write"]);
    expect((await api("DELETE", `${base}/${old}`, agent.delegated)).status).toBe(204);
    expect(await artifactRow(runId, old)).toMatchObject({ state: "deleted", counted: 0 });
    expect(await problemOf(api("DELETE", `${base}/999`, f.owner.token))).toEqual({
      status: 404,
      body: expect.objectContaining({ code: "artifact_not_found" }),
    });
  });

  it("sent again with its key replays its 204; a later delete with a new key finishes the cleanup it owed", async () => {
    const { f, runId, caller } = await artifactRun();
    const id = await sealed(runId, caller, "d", [bytes(30)]);
    const key = (await artifactRow(runId, id))?.r2_key as string;
    const r2 = await countR2(runId);
    let fail = true;
    r2.faults.delete = () => {
      if (fail) throw new Error("R2 is unavailable");
    };
    const path = `${artifactsOf(f.path, runId)}/${id}`;
    const first = crypto.randomUUID();
    expect((await deleteWith(path, f.owner.token, first)).status).toBe(204);
    const owed = { state: "deleted", cleanup: "delete", counted: 1 };
    expect(await artifactRow(runId, id)).toMatchObject(owed);
    fail = false;
    const deletes = () => r2.calls.filter((c) => c.op === "delete").length;
    const before = deletes();
    expect((await deleteWith(path, f.owner.token, first)).status).toBe(204);
    expect(deletes()).toBe(before);
    expect(await artifactRow(runId, id)).toMatchObject(owed);
    expect(await objectAt(key)).not.toBeNull();
    expect((await deleteWith(path, f.owner.token, crypto.randomUUID())).status).toBe(204);
    expect(await artifactRow(runId, id)).toMatchObject({ cleanup: null, counted: 0 });
    expect(await objectAt(key)).toBeNull();
  });

  it("refused before its run admitted it answers 503 artifact_unavailable, and the same key then deletes", async () => {
    const { f, runId, caller } = await artifactRun();
    const day = testDay(5);
    await clocks(runId, day * DAY + 1_000);
    const id = await sealed(runId, caller, "u", [bytes(10)]);
    onFree();
    const down = await directoryDown(runId);
    const path = `${artifactsOf(f.path, runId)}/${id}`;
    const key = crypto.randomUUID();
    const refused = await deleteWith(path, f.owner.token, key);
    expect(refused.headers.get("Retry-After")).toBe("1");
    expect(await problemOf(refused)).toEqual({
      status: 503,
      body: expect.objectContaining({ code: "artifact_unavailable" }),
    });
    expect(await artifactRow(runId, id)).toMatchObject({ state: "sealed", counted: 1 });
    down.on = false;
    expect((await deleteWith(path, f.owner.token, key)).status).toBe(204);
    expect(await artifactRow(runId, id)).toMatchObject({ state: "deleted", counted: 0 });
  });

  it("on Free takes 2 upload units, and once they are spent answers 429 artifact_quota_spent with retry_at", async () => {
    const { f, runId, caller } = await artifactRun();
    const day = testDay(1);
    await clocks(runId, day * DAY + 1_000);
    const one = await sealed(runId, caller, "one", [bytes(10)]);
    const two = await sealed(runId, caller, "two", [bytes(10)]);
    onFree();
    const base = artifactsOf(f.path, runId);
    expect((await api("DELETE", `${base}/${one}`, f.owner.token)).status).toBe(204);
    expect(await creditRow(runId, "upload")).toEqual({ day, units: 62, spent_until: null });
    await env.DIRECTORY.prepare("UPDATE ci_artifact_days SET upload = 800 WHERE day = ?")
      .bind(day)
      .run();
    await inRun(runId, (r) => {
      storageOf(r).sql.exec("UPDATE ci_artifact_credit SET units = 1 WHERE pool = 'upload'");
    });
    expect(await problemOf(api("DELETE", `${base}/${two}`, f.owner.token))).toEqual({
      status: 429,
      body: expect.objectContaining({ code: "artifact_quota_spent", retry_at: (day + 1) * DAY }),
    });
    expect(await artifactRow(runId, two)).toMatchObject({ state: "sealed", counted: 1 });
  });
});

describe("the zip route", () => {
  it("serves an archived artifact named report.zip as report.zip, always as an attachment, with no ranges", async () => {
    const { f, runId, caller } = await artifactRun();
    const data = bytes(3_000, 6);
    const id = await sealed(runId, caller, "report.zip", [data]);
    const path = `${artifactsOf(f.path, runId)}/${id}`;
    const link = (await json<Artifact>(api("GET", path, f.owner.token))).body.archive_download_url;
    const linked = await exports.default.fetch(link ?? "", {
      headers: { Authorization: `Bearer ${f.owner.token}` },
    });
    expect(linked.status).toBe(200);
    expect(new Uint8Array(await linked.arrayBuffer())).toEqual(data);
    for (const prefix of ["/api", "/api/v3"]) {
      const { res, gets } = zip(path, f.owner.token, { headers: { Range: "bytes=0-9" } }, prefix);
      const got = await res;
      expect(got.status).toBe(200);
      expect(Object.fromEntries(got.headers)).toMatchObject({
        "content-type": "application/zip",
        "content-disposition": `attachment; filename="report.zip"; filename*=UTF-8''report.zip`,
        "content-length": "3000",
        "x-content-type-options": "nosniff",
        "content-security-policy": "default-src 'none'; sandbox",
        "cache-control": "private, no-store",
      });
      expect(got.headers.get("Content-Range")).toBeNull();
      expect(new Uint8Array(await got.arrayBuffer())).toEqual(data);
      expect(gets).toHaveLength(1);
    }
  });

  it("serves a raw notes.txt as application/octet-stream under its name, and an empty raw artifact without reading R2", async () => {
    const { f, runId, caller } = await artifactRun();
    const text = new TextEncoder().encode("<script>alert(1)</script>\n");
    const notes = await sealed(runId, caller, "notes.txt", [text], { mimeType: "text/plain" });
    const empty = await sealed(runId, caller, "empty.zip", [], { mimeType: "text/plain" });
    const base = artifactsOf(f.path, runId);
    const raw = zip(`${base}/${notes}`, f.owner.token);
    const served = await raw.res;
    expect(served.status).toBe(200);
    expect(served.headers.get("Content-Type")).toBe("application/octet-stream");
    expect(served.headers.get("Content-Disposition")).toContain('filename="notes.txt"');
    expect(new Uint8Array(await served.arrayBuffer())).toEqual(text);
    const none = zip(`${base}/${empty}`, f.owner.token);
    const blank = await none.res;
    expect(blank.status).toBe(200);
    expect(blank.headers.get("Content-Length")).toBe("0");
    expect(blank.headers.get("Content-Type")).toBe("application/octet-stream");
    expect(blank.headers.get("Content-Disposition")).toContain('filename="empty.zip"');
    expect(await blank.text()).toBe("");
    expect(none.gets).toEqual([]);
  });

  it("refuses an expired, unknown, deleted or missing artifact, uncached", async () => {
    const { f, runId, caller } = await artifactRun();
    const old = await sealed(runId, caller, "old", [bytes(10)], { expiresAt: T0 + DAY });
    const gone = await sealed(runId, caller, "gone", [bytes(10)]);
    const lost = await sealed(runId, caller, "lost", [bytes(10)]);
    const base = artifactsOf(f.path, runId);
    expect((await api("DELETE", `${base}/${gone}`, f.owner.token)).status).toBe(204);
    await env.CI.delete((await artifactRow(runId, lost))?.r2_key as string);
    await at(runId, ((await artifactRow(runId, old))?.expires_at as number) + 1);
    const refusal = async (id: number) => {
      const { res } = zip(`${base}/${id}`, f.owner.token);
      const got = await res;
      expect(got.headers.get("Cache-Control")).toBe("private, no-store");
      return { status: got.status, code: (await got.json<{ code: string }>()).code };
    };
    expect(await refusal(old)).toEqual({ status: 410, code: "artifact_expired" });
    expect(await refusal(999)).toEqual({ status: 404, code: "artifact_not_found" });
    expect(await refusal(gone)).toEqual({ status: 404, code: "artifact_not_found" });
    expect(await refusal(lost)).toEqual({ status: 404, code: "artifact_missing" });
  });

  it("answers an uncached 503 artifact_unavailable when its run or R2 does not answer", async () => {
    const { f, runId, caller } = await artifactRun();
    const id = await sealed(runId, caller, "f", [bytes(10)]);
    const path = `${artifactsOf(f.path, runId)}/${id}`;
    const throwingRun = new Proxy(env.RUN, {
      get(target, prop) {
        if (prop === "getByName")
          return () => ({
            artifactDownloadBegin: () => Promise.reject(new Error("the run is unavailable")),
          });
        const value = Reflect.get(target, prop);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    const noRun = zip(path, f.owner.token, {}, "/api", {
      bindings: { RUN: throwingRun } as Partial<Env>,
    });
    const noRead = zip(path, f.owner.token, {}, "/api", { failRead: true });
    for (const attempt of [noRun, noRead]) {
      const res = await attempt.res;
      expect(res.headers.get("Cache-Control")).toBe("private, no-store");
      expect(res.headers.get("Retry-After")).toBe("1");
      expect(await problemOf(res)).toEqual({
        status: 503,
        body: expect.objectContaining({ code: "artifact_unavailable" }),
      });
    }
    expect(noRun.gets).toEqual([]);
    expect(noRead.gets).toHaveLength(1);
  });

  it("on Free takes 1 read unit, and once the day's are spent answers 429 artifact_downloads_spent with retry_at", async () => {
    const room = await artifactRun();
    const day = testDay(2);
    await clocks(room.runId, day * DAY + 1_000);
    const id = await sealed(room.runId, room.caller, "r", [bytes(10)]);
    const spent = await artifactRun();
    const spentDay = testDay(3);
    await clocks(spent.runId, spentDay * DAY + 1_000);
    const spentId = await sealed(spent.runId, spent.caller, "s", [bytes(10)]);
    onFree();
    const path = `${artifactsOf(room.f.path, room.runId)}/${id}`;
    expect((await zip(path, room.f.owner.token).res).status).toBe(200);
    expect(await creditRow(room.runId, "read")).toEqual({ day, units: 63, spent_until: null });
    await fillDay(spentDay, 0, 1_000 - 63);
    const refused = zip(
      `${artifactsOf(spent.f.path, spent.runId)}/${spentId}`,
      spent.f.owner.token,
    );
    expect(await problemOf(refused.res)).toEqual({
      status: 429,
      body: expect.objectContaining({
        code: "artifact_downloads_spent",
        retry_at: (spentDay + 1) * DAY,
      }),
    });
    expect(refused.gets).toEqual([]);
  });
});

describe("the repository check", () => {
  it("answers another repository's run as missing on every surface, before credit, R2 or any change", async () => {
    const b = await artifactRun();
    const a = await siblingRepo(b.f);
    const day = testDay(4);
    await clocks(b.runId, day * DAY + 1_000);
    const id = await sealed(b.runId, b.caller, "secret", [bytes(10)]);
    onFree();
    const token = await scopedToken(a.owner.principalId, ["actions:write"], "pat", [a.repo.id]);
    const r2 = await countR2(b.runId);
    const asked: string[] = [];
    await setHooks(b.runId, { beforeArtifactGrant: (pool) => void asked.push(pool) });
    const before = await artifactRow(b.runId, id);
    const base = artifactsOf(a.path, b.runId);
    const missing = { status: 404, body: expect.objectContaining({ code: "run_not_found" }) };
    expect(await problemOf(api("GET", base, token))).toEqual(missing);
    expect(await problemOf(api("GET", `${base}/${id}`, token))).toEqual(missing);
    expect(await problemOf(api("DELETE", `${base}/${id}`, token))).toEqual(missing);
    const served = zip(`${base}/${id}`, token);
    expect(await problemOf(served.res)).toEqual(missing);
    expect(served.gets).toEqual([]);
    expect(r2.calls).toEqual([]);
    expect(asked).toEqual([]);
    expect(await creditRow(b.runId, "upload")).toBeUndefined();
    expect(await creditRow(b.runId, "read")).toBeUndefined();
    expect(await artifactRow(b.runId, id)).toEqual(before);
    const theirs = `${artifactsOf(b.f.path, b.runId)}/${id}`;
    const hidden = { status: 404, body: expect.objectContaining({ code: "repo_not_found" }) };
    expect(await problemOf(api("GET", theirs, token))).toEqual(hidden);
    expect(await problemOf(zip(theirs, token).res)).toEqual(hidden);
    const unscoped = await scopedToken(b.f.owner.principalId, ["contents:read"]);
    expect(await problemOf(zip(theirs, unscoped).res)).toEqual({
      status: 403,
      body: expect.objectContaining({ code: "missing_permission" }),
    });
  });
});

describe("agents at the zip route", () => {
  it("refuse an mcp-audience OAuth token with the api resource's metadata, and take an api one and an agent token", async () => {
    const { f, runId, caller } = await artifactRun();
    const data = bytes(50, 9);
    const id = await sealed(runId, caller, "out", [data]);
    const path = `${artifactsOf(f.path, runId)}/${id}`;
    const mcp = await oauthToken(f.owner.principalId, "mcp");
    const refused = await zip(path, mcp).res;
    expect(refused.status).toBe(401);
    expect(refused.headers.get("WWW-Authenticate")).toContain(
      `resource_metadata="${ORIGIN}/.well-known/oauth-protected-resource/api"`,
    );
    const agent = await agentFor(f.owner, ["actions:read"]);
    for (const token of [await oauthToken(f.owner.principalId, "api"), agent.delegated]) {
      const got = await zip(path, token).res;
      expect(got.status).toBe(200);
      expect(new Uint8Array(await got.arrayBuffer())).toEqual(data);
    }
  });
});

describe("the MCP tools", () => {
  it("list, get and delete a run's artifacts, naming the REST link", async () => {
    const { f, runId, caller } = await artifactRun();
    const id = await sealed(runId, caller, "m", [bytes(10)]);
    const where = { owner: f.org.login, repo: f.repo.name, run_id: runId };
    const list = await callTool(f.owner.token, "list_workflow_run_artifacts", where);
    expect(list.isError).toBe(false);
    expect(list.structured).toMatchObject({ total_count: 1, artifacts: [{ id, name: "m" }] });
    const got = await callTool(f.owner.token, "get_workflow_run_artifact", {
      ...where,
      artifact_id: id,
    });
    expect(got.structured).toMatchObject({
      id,
      archive_download_url: `${ORIGIN}/api${artifactsOf(f.path, runId)}/${id}/zip`,
    });
    const deleted = await callTool(f.owner.token, "delete_workflow_run_artifact", {
      ...where,
      artifact_id: id,
    });
    expect(deleted.isError).toBe(false);
    expect(await artifactRow(runId, id)).toMatchObject({ state: "deleted" });
    const missing = await callTool(f.owner.token, "get_workflow_run_artifact", {
      ...where,
      artifact_id: id + 1,
    });
    expect(missing.isError).toBe(true);
    expect(missing.text).toContain("artifact_not_found");
  });
});
