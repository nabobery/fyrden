// Chunked pack uploads: the session operations (`uploads.*`) and the part
// route, end to end through the Worker into the repository object and R2.
// A completed session is indexed, checked and committed as a push is.
import {
  createExecutionContext,
  runDurableObjectAlarm,
  waitOnExecutionContext,
} from "cloudflare:test";
import { env, waitUntil } from "cloudflare:workers";
import { ORPHAN_REAPER_JOB_ID, UPLOAD_TTL_MS } from "@fyrden/adapters-cloudflare/git";
import { hashToken } from "@fyrden/domain";
import { oidToHex } from "@fyrden/git-core";
import { uniqueId } from "@fyrden/testing";
import { afterEach, describe, expect, inject, it, vi } from "vitest";
import { createApp } from "../src/app.js";
import { PART_RESERVATION_MS } from "../src/git/chunked/session.js";
import { CHUNKED_TUNING_DEFAULTS } from "../src/git/chunked/tuning.js";
import { beginRepoExport, releaseRepoExport } from "../src/repos/exports.js";
import { agentFor, delegate, exchange } from "./helpers/agents.js";
import { handleOf, type Who } from "./helpers/api.js";
import { repoOwnerId } from "./helpers/d1.js";
import { basic, ORIGIN } from "./helpers/git-http.js";
import { fromHex } from "./helpers/git-oracle.js";
import { principalWithToken, scopedToken } from "./helpers/principals.js";
import { type PushTarget, pushTarget } from "./helpers/push.js";
import { setStorageLimit } from "./helpers/quota.js";
import { inRepo } from "./helpers/repo-git.js";
import {
  completeFromPriorWorker,
  priorWorkerCaller,
  recordingSessionCalls,
} from "./helpers/session-calls.js";

const fx = inject("pushFixtures");
const cx = inject("chunkedFixtures");
const MAIN = "refs/heads/main";
const MiB = 1024 * 1024;
/** R2's smallest part but the last: the big fixture then has two parts. */
const FIVE_MIB = { GIT_UPLOAD_PART_BYTES: String(5 * MiB) };

afterEach(() => {
  vi.useRealTimers();
});

interface Reply {
  status: number;
  // biome-ignore lint/suspicious/noExplicitAny: test assertions over JSON
  json: any;
}

async function call(
  request: Request,
  vars: Record<string, string> = {},
  base: Env = env,
): Promise<Reply> {
  const ctx = createExecutionContext();
  const response = await createApp().fetch(request, { ...base, ...vars }, ctx);
  const text = await response.text();
  await waitOnExecutionContext(ctx);
  const json = (response.headers.get("Content-Type") ?? "").includes("json");
  return { status: response.status, json: json ? JSON.parse(text) : text };
}

function apiPath(target: PushTarget, rest = ""): string {
  const [, owner, repo] = target.path.split("/");
  return `${ORIGIN}/api/repos/${owner}/${(repo as string).replace(/\.git$/, "")}/uploads${rest}`;
}

function api(
  target: PushTarget,
  method: string,
  rest: string,
  body?: unknown,
  options: { token?: string; vars?: Record<string, string>; env?: Env } = {},
): Promise<Reply> {
  return call(
    new Request(apiPath(target, rest), {
      method,
      headers: {
        Authorization: `Bearer ${options.token ?? target.owner.token}`,
        "Content-Type": "application/json",
        "Idempotency-Key": crypto.randomUUID(),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }),
    options.vars,
    options.env,
  );
}

function putPart(
  target: PushTarget,
  partsUrl: string,
  n: number,
  bytes: Uint8Array | ReadableStream<Uint8Array>,
  options: { token?: string; length?: number; env?: Env } = {},
): Promise<Reply> {
  const length = options.length ?? (bytes instanceof Uint8Array ? bytes.length : 0);
  return call(
    new Request(`${ORIGIN}${partsUrl}/${n}`, {
      method: "PUT",
      headers: {
        Authorization: basic(options.token ?? target.owner.token),
        "Content-Length": String(length),
      },
      body: bytes,
      ...(bytes instanceof Uint8Array ? {} : { duplex: "half" }),
    } as RequestInit),
    {},
    options.env,
  );
}

const create = (
  target: PushTarget,
  pack: Uint8Array,
  updates: { ref: string; old: string | null; new: string | null }[],
  vars?: Record<string, string>,
) => api(target, "POST", "", { size: pack.length, ref_updates: updates }, vars ? { vars } : {});

async function repoState(target: PushTarget) {
  return inRepo(target.repo.stub, async ({ git }) => {
    const scratch = await env.GIT.list({ prefix: `net/${git.networkId()}/scratch/` });
    const refs = Object.fromEntries(
      [...git.refStore.readRefsSync().refs].map(([name, oid]) => [name, oidToHex(oid)]),
    );
    return { refs, scratch: scratch.objects.map((o) => o.key) };
  });
}

/** Creates, uploads in one part and completes; returns the completion. */
async function pushChunked(
  target: PushTarget,
  pack: Uint8Array,
  updates: { ref: string; old: string | null; new: string | null }[],
): Promise<Reply> {
  const session = await create(target, pack, updates);
  expect(session.status).toBe(201);
  expect((await putPart(target, session.json.parts_url, 1, pack)).status).toBe(200);
  return api(target, "POST", `/${session.json.id}/complete`);
}

describe("chunked upload", () => {
  it("uploads a pack in one part and commits its ref updates as a push", async () => {
    const target = await pushTarget();
    const pack = fromHex(fx.packC2);
    const session = await create(target, pack, [{ ref: MAIN, old: null, new: fx.c2 }]);
    expect(session.status).toBe(201);
    expect(session.json).toMatchObject({
      state: "receiving",
      size: pack.length,
      part_size: CHUNKED_TUNING_DEFAULTS.partBytes,
      part_count: 1,
      parts_received: [],
    });
    expect(session.json.parts_url).toBe(`${target.path}/uploads/${session.json.id}/parts`);

    const part = await putPart(target, session.json.parts_url, 1, pack);
    expect(part).toEqual({
      status: 200,
      json: { part: 1, parts_received: [1], part_count: 1 },
    });
    const done = await api(target, "POST", `/${session.json.id}/complete`);
    expect(done.status).toBe(200);
    expect(done.json).toMatchObject({
      state: "committed",
      parts_received: [1],
      refs: [{ ref: MAIN, status: "ok" }],
    });
    expect(await repoState(target)).toEqual({ refs: { [MAIN]: fx.c2 }, scratch: [] });

    // The outcome stays readable, and completing again changes nothing.
    const again = await api(target, "POST", `/${session.json.id}/complete`);
    expect(again.json).toMatchObject({ state: "committed", refs: [{ ref: MAIN, status: "ok" }] });
    const read = await api(target, "GET", `/${session.json.id}`);
    expect(read.json).toMatchObject({ state: "committed", refs: [{ ref: MAIN, status: "ok" }] });
  });

  it("applies a thin pack on top of a branch by compare-and-set, and refuses a stale old value", async () => {
    const target = await pushTarget();
    expect(
      (await pushChunked(target, fromHex(fx.packC2), [{ ref: MAIN, old: null, new: fx.c2 }])).json
        .state,
    ).toBe("committed");
    const thin = await pushChunked(target, fromHex(fx.packC3ThinOnC2), [
      { ref: MAIN, old: fx.c2, new: fx.c3 },
    ]);
    expect(thin.json).toMatchObject({ state: "committed", refs: [{ ref: MAIN, status: "ok" }] });

    const stale = await pushChunked(target, fromHex(fx.packC4OnC1), [
      { ref: MAIN, old: fx.c2, new: fx.c4 },
    ]);
    expect(stale.json.state).toBe("rejected");
    expect(stale.json.refs).toEqual([
      { ref: MAIN, status: "rejected", reason: expect.any(String) },
    ]);
    expect(await repoState(target)).toEqual({ refs: { [MAIN]: fx.c3 }, scratch: [] });
  });

  // A 5.5 MiB pack indexed in workerd: allow for a loaded machine.
  it("takes parts out of order, survives a failed part and replaces a part sent again", {
    timeout: 60_000,
  }, async () => {
    const target = await pushTarget();
    const pack = fromHex(cx.bigPack);
    const session = await create(
      target,
      pack,
      [{ ref: MAIN, old: null, new: cx.bigCommit }],
      FIVE_MIB,
    );
    expect(session.json).toMatchObject({ part_size: 5 * MiB, part_count: 2 });
    const url = session.json.parts_url;
    const first = pack.subarray(0, 5 * MiB);
    const second = pack.subarray(5 * MiB);

    expect((await putPart(target, url, 2, second)).json.parts_received).toEqual([2]);
    // A body that fails mid-way stores nothing; the client sends the part again.
    const failing = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.error(new Error("connection reset"));
      },
    });
    const failed = await putPart(target, url, 1, failing, { length: first.length });
    expect(failed.status).toBe(400);
    expect(failed.json.code).toBe("part_not_stored");
    const progress = await api(target, "GET", `/${session.json.id}`);
    expect(progress.json).toMatchObject({ state: "receiving", parts_received: [2] });

    // Part 1 with the wrong bytes, then again with the right ones: the last upload counts.
    expect((await putPart(target, url, 1, new Uint8Array(first.length).fill(7))).status).toBe(200);
    expect((await putPart(target, url, 1, first)).json.parts_received).toEqual([1, 2]);

    const done = await api(target, "POST", `/${session.json.id}/complete`);
    expect(done.json).toMatchObject({ state: "committed", refs: [{ ref: MAIN, status: "ok" }] });
    expect(await repoState(target)).toEqual({ refs: { [MAIN]: cx.bigCommit }, scratch: [] });
  });

  // Two uploads of the same part: R2 stores one, then the other, and the
  // records must name the bytes R2 holds. A (wrong bytes) is stored first and
  // records last; B (the right bytes) is a second request in between.
  it("serializes replacements of a part: a second upload waits until the first records its etag", async () => {
    const target = await pushTarget();
    const { principalId } = target.owner;
    const pack = fromHex(fx.packC2);
    const session = await create(target, pack, [{ ref: MAIN, old: null, new: fx.c2 }]);
    const id: string = session.json.id;
    const stub = target.repo.stub;

    const a = await stub.chunkedPartTarget(
      id,
      { principal: principalId, grantId: null },
      1,
      pack.length,
    );
    if (!a.ok) throw new Error(a.error);
    const stored = await env.GIT.resumeMultipartUpload(a.key, a.multipartId).uploadPart(
      a.partNumber,
      new Uint8Array(pack.length).fill(7),
    );
    // B while A has not recorded: told to come back, nothing stored.
    const b = await putPart(target, session.json.parts_url, 1, pack);
    expect(b.status).toBe(409);
    expect(b.json.code).toBe("part_in_progress");
    // Nor can the upload be completed while a part is in flight.
    const early = await api(target, "POST", `/${id}/complete`);
    expect(early.status).toBe(409);
    expect(early.json.code).toBe("parts_in_progress");

    expect(
      (
        await stub.recordChunkedPart(
          id,
          { principal: principalId, grantId: null },
          1,
          stored.etag,
          a.token,
        )
      ).ok,
    ).toBe(true);
    // B again: it replaces A's part, and its etag is the one recorded.
    expect((await putPart(target, session.json.parts_url, 1, pack)).status).toBe(200);
    const done = await api(target, "POST", `/${id}/complete`);
    expect(done.json).toMatchObject({ state: "committed", refs: [{ ref: MAIN, status: "ok" }] });
    expect(await repoState(target)).toEqual({ refs: { [MAIN]: fx.c2 }, scratch: [] });
  });

  it("refuses the late record of an upload whose reservation expired and was taken over", async () => {
    const target = await pushTarget();
    const { principalId } = target.owner;
    const pack = fromHex(fx.packC2);
    const session = await create(target, pack, [{ ref: MAIN, old: null, new: fx.c2 }]);
    const id: string = session.json.id;
    const stub = target.repo.stub;

    const a = await stub.chunkedPartTarget(
      id,
      { principal: principalId, grantId: null },
      1,
      pack.length,
    );
    if (!a.ok) throw new Error(a.error);
    // A stalls past its reservation; B takes the part over and records it.
    const clock = (offset: number) =>
      inRepo(stub, ({ git }) => {
        (git.context as { now: () => number }).now = () => Date.now() + offset;
      });
    await clock(PART_RESERVATION_MS + 1);
    expect((await putPart(target, session.json.parts_url, 1, pack)).status).toBe(200);
    // A's bytes land after B's, but on A's own R2 part number: B's stays as recorded.
    const stored = await env.GIT.resumeMultipartUpload(a.key, a.multipartId).uploadPart(
      a.partNumber,
      new Uint8Array(pack.length).fill(7),
    );
    const late = await stub.recordChunkedPart(
      id,
      { principal: principalId, grantId: null },
      1,
      stored.etag,
      a.token,
    );
    expect(late).toMatchObject({ ok: false, status: 409, code: "part_superseded" });
    // (Back to the Worker's clock: the commit checks how recent its re-authorization is.)
    await clock(0);
    const done = await api(target, "POST", `/${id}/complete`);
    expect(done.json).toMatchObject({ state: "committed", refs: [{ ref: MAIN, status: "ok" }] });
  });

  it("keeps a taken-over part intact when completion comes before the expired upload's record", async () => {
    const target = await pushTarget();
    const { principalId } = target.owner;
    const pack = fromHex(fx.packC2);
    const session = await create(target, pack, [{ ref: MAIN, old: null, new: fx.c2 }]);
    const id: string = session.json.id;
    const stub = target.repo.stub;

    const a = await stub.chunkedPartTarget(
      id,
      { principal: principalId, grantId: null },
      1,
      pack.length,
    );
    if (!a.ok) throw new Error(a.error);
    const clock = (offset: number) =>
      inRepo(stub, ({ git }) => {
        (git.context as { now: () => number }).now = () => Date.now() + offset;
      });
    // A stalls past its reservation; B takes the part over and records it.
    await clock(PART_RESERVATION_MS + 1);
    expect((await putPart(target, session.json.parts_url, 1, pack)).status).toBe(200);
    await clock(0);
    // A's bytes land now, but its record is still on its way when the client completes.
    await env.GIT.resumeMultipartUpload(a.key, a.multipartId).uploadPart(
      a.partNumber,
      new Uint8Array(pack.length).fill(7),
    );
    const done = await api(target, "POST", `/${id}/complete`);
    expect(done.json).toMatchObject({ state: "committed", refs: [{ ref: MAIN, status: "ok" }] });
    // A's record, last: refused, and the committed push is untouched.
    const late = await stub.recordChunkedPart(
      id,
      { principal: principalId, grantId: null },
      1,
      "etag-of-a",
      a.token,
    );
    expect(late.ok).toBe(false);
    expect(await repoState(target)).toEqual({ refs: { [MAIN]: fx.c2 }, scratch: [] });
  });

  it("gives each takeover its own R2 part number, a failed upload's back, and refuses past the spares", async () => {
    const target = await pushTarget();
    const { principalId } = target.owner;
    const pack = fromHex(fx.packC2);
    const session = await create(target, pack, [{ ref: MAIN, old: null, new: fx.c2 }]);
    const id: string = session.json.id;
    const stub = target.repo.stub;
    // Two R2 part numbers per part, as a session of 5,000 parts has.
    await inRepo(stub, ({ git }) => {
      const record = git.uploads.commandsOf(id) as { session: object };
      git.uploads.recordCommands(id, { ...record, session: { ...record.session, stride: 2 } });
    });
    const clock = (offset: number) =>
      inRepo(stub, ({ git }) => {
        (git.context as { now: () => number }).now = () => Date.now() + offset;
      });
    const reserve = async () => {
      const t = await stub.chunkedPartTarget(
        id,
        { principal: principalId, grantId: null },
        1,
        pack.length,
      );
      if (!t.ok) return t.code;
      return t;
    };
    const a = await reserve();
    expect(a).toMatchObject({ partNumber: 1 });
    await clock(PART_RESERVATION_MS + 1);
    const b = await reserve();
    expect(b).toMatchObject({ partNumber: 2 });
    if (typeof b === "string") throw new Error(b);
    // B's upload fails: its number is handed back.
    await stub.releaseChunkedPart(id, { principal: principalId, grantId: null }, 1, b.token);
    const c = await reserve();
    expect(c).toMatchObject({ partNumber: 2 });
    await clock(2 * (PART_RESERVATION_MS + 1));
    expect(await reserve()).toBe("part_retries_exhausted");
  });

  it("refuses a part of the wrong length or number, and completion before every part", {
    timeout: 60_000,
  }, async () => {
    const target = await pushTarget();
    const pack = fromHex(cx.bigPack);
    const session = await create(
      target,
      pack,
      [{ ref: MAIN, old: null, new: cx.bigCommit }],
      FIVE_MIB,
    );
    const url = session.json.parts_url;
    const short = await putPart(target, url, 1, pack.subarray(0, 5 * MiB - 1));
    expect(short.status).toBe(422);
    expect(short.json.code).toBe("wrong_part_size");
    expect((await putPart(target, url, 3, pack.subarray(0, 10))).json.code).toBe("invalid_part");
    expect((await putPart(target, url, 0, pack.subarray(0, 10))).json.code).toBe("invalid_part");
    const unsized = await call(
      new Request(`${ORIGIN}${url}/1`, {
        method: "PUT",
        headers: { Authorization: basic(target.owner.token) },
        body: new ReadableStream({
          start(c) {
            c.close();
          },
        }),
        duplex: "half",
      } as RequestInit),
    );
    expect(unsized.status).toBe(411);

    expect((await putPart(target, url, 2, pack.subarray(5 * MiB))).status).toBe(200);
    const early = await api(target, "POST", `/${session.json.id}/complete`);
    expect(early.status).toBe(409);
    expect(early.json.code).toBe("parts_missing");
    expect(early.json.detail).toContain("1");
  });

  it("aborts: the multipart upload and scratch objects go, later parts are refused", async () => {
    const target = await pushTarget();
    const pack = fromHex(fx.packC2);
    const session = await create(target, pack, [{ ref: MAIN, old: null, new: fx.c2 }]);
    const aborted = await api(target, "DELETE", `/${session.json.id}`);
    expect(aborted.json).toMatchObject({ state: "rejected", parts_received: [] });
    const late = await putPart(target, session.json.parts_url, 1, pack);
    expect(late.status).toBe(409);
    expect(late.json.code).toBe("upload_closed");
    expect(await repoState(target)).toEqual({ refs: {}, scratch: [] });
    expect((await api(target, "POST", `/${session.json.id}/complete`)).json.state).toBe("rejected");
  });

  it("leaves an expired session to the reaper, which aborts its multipart upload", async () => {
    const target = await pushTarget();
    const pack = fromHex(fx.packC2);
    const session = await create(target, pack, [{ ref: MAIN, old: null, new: fx.c2 }]);
    expect((await putPart(target, session.json.parts_url, 1, pack)).status).toBe(200);
    const multipart = await inRepo(target.repo.stub, ({ git }) =>
      git.uploads.multipartOf(session.json.id),
    );
    expect(multipart?.key).toMatch(/\/scratch\/[0-9A-Z]{26}\/pack$/);

    let now = Date.now() + UPLOAD_TTL_MS + 1_000;
    vi.setSystemTime(now);
    // (The test token has expired too, so ask the object directly.)
    const late = await inRepo(target.repo.stub, (repo) =>
      repo.chunkedPartTarget(
        session.json.id,
        { principal: target.owner.principalId, grantId: null },
        1,
        pack.length,
      ),
    );
    expect(late).toMatchObject({ ok: false, code: "upload_expired" });
    for (let i = 0; i < 50; i++) {
      await runDurableObjectAlarm(target.repo.stub);
      const state = await inRepo(
        target.repo.stub,
        ({ git }) => git.jobs.get(ORPHAN_REAPER_JOB_ID)?.state,
      );
      if (state === "done") break;
      now += 2_000;
      vi.setSystemTime(now);
    }
    const left = await inRepo(target.repo.stub, ({ git }) =>
      git.context.storage.sql
        .exec("SELECT count(*) AS n FROM uploads WHERE upload_id = ?", session.json.id)
        .one(),
    );
    expect(left.n).toBe(0);
    expect((await repoState(target)).scratch).toEqual([]);
    const resumed = env.GIT.resumeMultipartUpload(
      (multipart as { key: string }).key,
      (multipart as { multipartId: string }).multipartId,
    );
    await expect(resumed.uploadPart(2, new Uint8Array(16))).rejects.toThrow(/does not exist/);
  });

  it("serves a session only to its principal, and completes only with the token that started it", async () => {
    const target = await pushTarget();
    const pack = fromHex(fx.packC2);
    const session = await create(target, pack, [{ ref: MAIN, old: null, new: fx.c2 }]);
    const stranger = await principalWithToken("user", "git");
    const part = await putPart(target, session.json.parts_url, 1, pack, { token: stranger.token });
    expect(part.status).toBe(404);
    expect(
      (await api(target, "GET", `/${session.json.id}`, undefined, { token: stranger.token }))
        .status,
    ).toBe(404);

    expect((await putPart(target, session.json.parts_url, 1, pack)).status).toBe(200);
    const store = (await import("@fyrden/adapters-cloudflare/auth")).D1TokenStore;
    const { createIdFactory, secureRandomBytes } = await import("@fyrden/domain");
    const second = await new store(env.DIRECTORY, {
      defer: waitUntil,
      clock: () => Date.now(),
      newId: createIdFactory(() => Date.now(), secureRandomBytes),
      randomBytes: secureRandomBytes,
    }).mint({
      principalId: target.owner.principalId,
      type: "pat",
      scopes: [],
      ttlMs: 60_000,
      audit: { actorId: target.owner.principalId },
    });
    const other = await api(target, "POST", `/${session.json.id}/complete`, undefined, {
      token: second.token,
    });
    expect(other.status).toBe(409);
    expect(other.json.code).toBe("wrong_token");
  });

  it("refuses a part from another principal who may write to the repository", async () => {
    // A repository made through the API, so a collaborator's role reaches git's check.
    const owner = await principalWithToken("user", "git");
    const pat = await scopedToken(owner.principalId, []);
    const handle = handleOf(owner.principalId);
    const json = (method: string, path: string, body: unknown) =>
      call(
        new Request(`${ORIGIN}/api${path}`, {
          method,
          headers: {
            Authorization: `Bearer ${pat}`,
            "Content-Type": "application/json",
            "Idempotency-Key": crypto.randomUUID(),
          },
          body: JSON.stringify(body),
        }),
      );
    const made = await json("POST", "/user/repos", { name: `chunked-${crypto.randomUUID()}` });
    expect(made.status).toBe(201);
    const target: PushTarget = {
      owner,
      repo: { id: made.json.id, name: made.json.name, stub: env.REPO.getByName(made.json.id) },
      path: `/${handle}/${made.json.name}.git`,
    };
    const writer = await principalWithToken("user", "git");
    const writerHandle = handleOf(writer.principalId);
    expect(
      (
        await json("PUT", `/repos/${handle}/${made.json.name}/collaborators/${writerHandle}`, {
          permission: "push",
        })
      ).status,
    ).toBe(200);
    // The writer passes the check a part's route makes first: it may push.
    const discover = await call(
      new Request(`${ORIGIN}${target.path}/info/refs?service=git-receive-pack`, {
        headers: { "Git-Protocol": "version=2", Authorization: basic(writer.token) },
      }),
    );
    expect(discover.status).toBe(200);

    const pack = fromHex(fx.packC2);
    const session = await create(target, pack, [{ ref: MAIN, old: null, new: fx.c2 }]);
    expect(session.status).toBe(201);
    const part = await putPart(target, session.json.parts_url, 1, pack, { token: writer.token });
    expect({ status: part.status, code: part.json.code }).toEqual({
      status: 404,
      code: "upload_not_found",
    });
    expect((await api(target, "GET", `/${session.json.id}`)).json).toMatchObject({
      state: "receiving",
      parts_received: [],
    });
    expect((await putPart(target, session.json.parts_url, 1, pack)).json.parts_received).toEqual([
      1,
    ]);
  });

  describe("a session's grant", () => {
    async function ownerOf(target: PushTarget): Promise<Who> {
      const { principalId } = target.owner;
      return {
        principalId,
        token: await scopedToken(principalId, []),
        handle: handleOf(principalId),
      };
    }

    async function reach(target: PushTarget, session: Reply, pack: Uint8Array, token: string) {
      const part = await putPart(target, session.json.parts_url, 1, pack, { token });
      const view = await api(target, "GET", `/${session.json.id}`, undefined, { token });
      const ended = await api(target, "DELETE", `/${session.json.id}`, undefined, { token });
      return {
        part: [part.status, part.json.code ?? null],
        view: [view.status, view.json.code ?? null],
        abort: [ended.status, ended.json.code ?? null],
      };
    }
    const allowed = { part: [200, null], view: [200, null], abort: [200, null] };
    const begin = (target: PushTarget, pack: Uint8Array, token: string) =>
      api(
        target,
        "POST",
        "",
        { size: pack.length, ref_updates: [{ ref: MAIN, old: null, new: fx.c2 }] },
        { token },
      );

    describe("checked by the object, for a caller named with its grant", () => {
      async function reachObject(
        target: PushTarget,
        session: Reply,
        pack: Uint8Array,
        grantId: string | null,
      ) {
        const stub = target.repo.stub;
        const id: string = session.json.id;
        const holder = { principal: target.owner.principalId, grantId };
        const outcome = (answer: { ok: boolean; status?: number; code?: string }) =>
          answer.ok ? "ok" : [answer.status, answer.code];
        const reserved = await stub.chunkedPartTarget(id, holder, 1, pack.length);
        let record = null;
        if (reserved.ok) {
          const stored = await env.GIT.resumeMultipartUpload(
            reserved.key,
            reserved.multipartId,
          ).uploadPart(reserved.partNumber, pack);
          record = outcome(
            await stub.recordChunkedPart(id, holder, 1, stored.etag, reserved.token),
          );
        }
        const view = outcome(await stub.chunkedView(id, holder));
        return {
          target: outcome(reserved),
          record,
          view,
          abort: outcome(await stub.abortChunked(id, holder)),
        };
      }
      const notFound = [404, "upload_not_found"];
      const refusedByObject = { target: notFound, record: null, view: notFound, abort: notFound };
      const allowedByObject = { target: "ok", record: "ok", view: "ok", abort: "ok" };

      it("keeps an agent acting for the user out of the user's own session", async () => {
        const target = await pushTarget();
        const agent = await agentFor(await ownerOf(target), ["contents:write"]);
        const pack = fromHex(fx.packC2);
        const session = await create(target, pack, [{ ref: MAIN, old: null, new: fx.c2 }]);
        expect(await reachObject(target, session, pack, agent.grantId)).toEqual(refusedByObject);
        expect(await reachObject(target, session, pack, null)).toEqual(allowedByObject);
      });

      it("keeps the user out of a session their agent began for them", async () => {
        const target = await pushTarget();
        const agent = await agentFor(await ownerOf(target), ["contents:write"]);
        const pack = fromHex(fx.packC2);
        const session = await begin(target, pack, agent.delegated);
        expect(session.status).toBe(201);
        expect(await reachObject(target, session, pack, null)).toEqual(refusedByObject);
        expect(await reachObject(target, session, pack, agent.grantId)).toEqual(allowedByObject);
      });

      it("keeps two grants of the same agent apart", async () => {
        const target = await pushTarget();
        const owner = await ownerOf(target);
        const agent = await agentFor(owner, ["contents:write"]);
        const second = await delegate(owner, agent.handle, agent.own, {
          scopes: ["contents:write"],
        });
        const pack = fromHex(fx.packC2);
        const session = await begin(target, pack, agent.delegated);
        expect(await reachObject(target, session, pack, second.grantId)).toEqual(refusedByObject);
        expect(await reachObject(target, session, pack, agent.grantId)).toEqual(allowedByObject);
      });
    });

    it("names the caller with its grant in every Worker call", async () => {
      const target = await pushTarget();
      const { principalId } = target.owner;
      const agent = await agentFor(await ownerOf(target), ["contents:write"]);
      const recorder = recordingSessionCalls();
      const options = { token: agent.delegated, env: recorder.env };
      const pack = fromHex(fx.packC2);
      const body = { size: pack.length, ref_updates: [{ ref: MAIN, old: null, new: fx.c2 }] };
      const holder = { principal: principalId, grantId: agent.grantId };
      const sent = async (request: () => Promise<Reply>) => {
        const from = recorder.calls.length;
        const reply = await request();
        const calls = recorder.calls.slice(from);
        return {
          reply,
          calls: calls.map(({ method, caller }) => ({ method, caller })),
          answers: calls.map(({ answer }) => answer),
          argsAfterCaller: calls.map(({ argsAfterCaller }) => argsAfterCaller),
        };
      };
      const byHolder = (...methods: string[]) =>
        methods.map((method) => ({ method, caller: holder }));
      const answered = { ok: true };

      const first = await sent(() => api(target, "POST", "", body, options));
      expect([first.reply.status, first.calls]).toEqual([201, []]);
      const failing = new ReadableStream<Uint8Array>({
        pull(controller) {
          controller.error(new Error("connection reset"));
        },
      });
      const lost = await sent(() =>
        putPart(target, first.reply.json.parts_url, 1, failing, {
          ...options,
          length: pack.length,
        }),
      );
      expect(lost.reply.json.code).toBe("part_not_stored");
      expect(lost.calls).toEqual(byHolder("chunkedPartTarget", "releaseChunkedPart"));
      expect(lost.answers[0]).toMatchObject(answered);
      const stored = await sent(() =>
        putPart(target, first.reply.json.parts_url, 1, pack, options),
      );
      // The released reservation's R2 part number is written again.
      expect(stored.reply.status).toBe(200);
      expect(stored.calls).toEqual(byHolder("chunkedPartTarget", "recordChunkedPart"));
      expect(stored.answers[0]).toMatchObject({ ...answered, partNumber: 1 });
      const id: string = first.reply.json.id;
      const viewed = await sent(() => api(target, "GET", `/${id}`, undefined, options));
      expect(viewed.reply.status).toBe(200);
      expect(viewed.calls).toEqual(byHolder("chunkedView"));
      const done = await sent(() => api(target, "POST", `/${id}/complete`, undefined, options));
      expect(done.reply.json.state).toBe("committed");
      expect(done.calls).toEqual([
        { method: "completeChunked", caller: principalId },
        { method: "chunkedView", caller: holder },
      ]);
      expect(done.argsAfterCaller[0]).toEqual([
        expect.any(String),
        expect.any(Number),
        agent.grantId,
      ]);
      expect(done.answers[1]).toMatchObject({ ok: true, view: { state: "committed" } });

      const second = await api(target, "POST", "", body, options);
      const ended = await sent(() =>
        api(target, "DELETE", `/${second.json.id}`, undefined, options),
      );
      expect(ended.reply.status).toBe(200);
      expect(ended.calls).toEqual(byHolder("abortChunked"));
      await setStorageLimit(principalId, 1);
      const refused = await sent(() => api(target, "POST", "", body, options));
      expect(refused.reply.json.code).toBe("quota_exceeded");
      expect(refused.calls).toEqual(byHolder("abortChunked"));
      expect(refused.answers[0]).toMatchObject({ ok: true, view: { state: "rejected" } });
    });

    describe("over HTTP, for a token under another grant or none", () => {
      const notFound = [404, "upload_not_found"];
      const refused = { part: notFound, view: notFound, abort: notFound, complete: notFound };

      async function reachAll(target: PushTarget, session: Reply, pack: Uint8Array, token: string) {
        const id: string = session.json.id;
        const part = await putPart(target, session.json.parts_url, 1, pack, { token });
        const view = await api(target, "GET", `/${id}`, undefined, { token });
        const complete = await api(target, "POST", `/${id}/complete`, undefined, { token });
        const ended = await api(target, "DELETE", `/${id}`, undefined, { token });
        return {
          part: [part.status, part.json.code ?? null],
          view: [view.status, view.json.code ?? null],
          abort: [ended.status, ended.json.code ?? null],
          complete: [complete.status, complete.json.code ?? null],
        };
      }

      async function completes(
        target: PushTarget,
        session: Reply,
        pack: Uint8Array,
        token: string,
      ) {
        expect((await putPart(target, session.json.parts_url, 1, pack, { token })).status).toBe(
          200,
        );
        const done = await api(target, "POST", `/${session.json.id}/complete`, undefined, {
          token,
        });
        expect([done.status, done.json.state]).toEqual([200, "committed"]);
      }

      it("keeps an agent acting for the user out of the user's own session", async () => {
        const target = await pushTarget();
        const agent = await agentFor(await ownerOf(target), ["contents:write"]);
        const pack = fromHex(fx.packC2);
        const session = await create(target, pack, [{ ref: MAIN, old: null, new: fx.c2 }]);
        expect(await reachAll(target, session, pack, agent.delegated)).toEqual(refused);
        await completes(target, session, pack, target.owner.token);
      });

      it("keeps the user out of a session their agent began for them", async () => {
        const target = await pushTarget();
        const agent = await agentFor(await ownerOf(target), ["contents:write"]);
        const pack = fromHex(fx.packC2);
        const session = await begin(target, pack, agent.delegated);
        expect(await reachAll(target, session, pack, target.owner.token)).toEqual(refused);
        await completes(target, session, pack, agent.delegated);
      });

      it("keeps two grants of the same agent apart", async () => {
        const target = await pushTarget();
        const owner = await ownerOf(target);
        const agent = await agentFor(owner, ["contents:write"]);
        const second = await delegate(owner, agent.handle, agent.own, {
          scopes: ["contents:write"],
        });
        const pack = fromHex(fx.packC2);
        const session = await begin(target, pack, agent.delegated);
        expect(await reachAll(target, session, pack, second.delegated)).toEqual(refused);
        await completes(target, session, pack, agent.delegated);
      });
    });

    it("serves another plain token of the user as before", async () => {
      const target = await pushTarget();
      const pack = fromHex(fx.packC2);
      const session = await create(target, pack, [{ ref: MAIN, old: null, new: fx.c2 }]);
      const other = await scopedToken(target.owner.principalId, [], "git");
      expect(await reach(target, session, pack, other)).toEqual(allowed);
    });

    it("completes only with the token that began it, for another plain token of the user", async () => {
      const target = await pushTarget();
      const pack = fromHex(fx.packC2);
      const session = await create(target, pack, [{ ref: MAIN, old: null, new: fx.c2 }]);
      expect((await putPart(target, session.json.parts_url, 1, pack)).status).toBe(200);
      const other = await scopedToken(target.owner.principalId, ["contents:write"]);
      const refused = await api(target, "POST", `/${session.json.id}/complete`, undefined, {
        token: other,
      });
      expect([refused.status, refused.json.code]).toEqual([409, "wrong_token"]);
      const done = await api(target, "POST", `/${session.json.id}/complete`);
      expect([done.status, done.json.state]).toEqual([200, "committed"]);
    });

    it("serves another token under the same grant, and completes only with the token that began it", async () => {
      const target = await pushTarget();
      const agent = await agentFor(await ownerOf(target), ["contents:write"]);
      const sibling = await exchange(agent.own, agent.grantId);
      const pack = fromHex(fx.packC2);
      const session = await begin(target, pack, agent.delegated);
      expect(
        (await putPart(target, session.json.parts_url, 1, pack, { token: sibling })).status,
      ).toBe(200);
      const view = await api(target, "GET", `/${session.json.id}`, undefined, { token: sibling });
      expect(view.json.parts_received).toEqual([1]);
      const minted = await call(
        new Request(`${ORIGIN}/api/user/git-tokens`, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${agent.delegated}`,
            "Content-Type": "application/json",
            "Idempotency-Key": crypto.randomUUID(),
          },
          body: "{}",
        }),
      );
      expect(minted.status).toBe(201);
      expect(
        (await putPart(target, session.json.parts_url, 1, pack, { token: minted.json.token }))
          .status,
      ).toBe(200);
      const completeWith = (token: string) =>
        api(target, "POST", `/${session.json.id}/complete`, undefined, { token });
      const bySibling = await completeWith(sibling);
      expect([bySibling.status, bySibling.json.code]).toEqual([409, "wrong_token"]);
      const byOwner = await completeWith(target.owner.token);
      expect([byOwner.status, byOwner.json.code]).toEqual([404, "upload_not_found"]);
      const done = await completeWith(agent.delegated);
      expect([done.status, done.json.state]).toEqual([200, "committed"]);
    });

    it("lets another token under the same grant abort the session", async () => {
      const target = await pushTarget();
      const agent = await agentFor(await ownerOf(target), ["contents:write"]);
      const sibling = await exchange(agent.own, agent.grantId);
      const session = await begin(target, fromHex(fx.packC2), agent.delegated);
      const ended = await api(target, "DELETE", `/${session.json.id}`, undefined, {
        token: sibling,
      });
      expect([ended.status, ended.json.state]).toEqual([200, "rejected"]);
    });

    describe("from a Worker of the release before, which names the principal alone", () => {
      it("sends parts, views and aborts by principal, as before the grant", async () => {
        const target = await pushTarget();
        const agent = await agentFor(await ownerOf(target), ["contents:write"]);
        const pack = fromHex(fx.packC2);
        const session = await begin(target, pack, agent.delegated);
        const id: string = session.json.id;
        const stub = target.repo.stub;
        const caller = priorWorkerCaller(target.owner.principalId);

        const a = await stub.chunkedPartTarget(id, caller, 1, pack.length);
        if (!a.ok) throw new Error(a.code);
        const stored = await env.GIT.resumeMultipartUpload(a.key, a.multipartId).uploadPart(
          a.partNumber,
          pack,
        );
        const recorded = await stub.recordChunkedPart(id, caller, 1, stored.etag, a.token);
        expect(recorded).toMatchObject({ ok: true, view: { partsReceived: [1] } });

        const b = await stub.chunkedPartTarget(id, caller, 1, pack.length);
        if (!b.ok) throw new Error(b.code);
        await stub.releaseChunkedPart(id, caller, 1, b.token);
        expect((await stub.chunkedPartTarget(id, caller, 1, pack.length)).ok).toBe(true);

        expect(await stub.chunkedView(id, caller)).toMatchObject({
          ok: true,
          view: { state: "receiving" },
        });
        const stranger = priorWorkerCaller((await principalWithToken()).principalId);
        expect(await stub.chunkedView(id, stranger)).toMatchObject({
          ok: false,
          code: "upload_not_found",
        });
        expect(await stub.abortChunked(id, caller)).toMatchObject({
          ok: true,
          view: { state: "rejected" },
        });
      });

      it("completes without the grant check, which takes the grant as a fifth argument", async () => {
        const target = await pushTarget();
        const agent = await agentFor(await ownerOf(target), ["contents:write"]);
        const pack = fromHex(fx.packC2);
        const session = await begin(target, pack, agent.delegated);
        const id: string = session.json.id;
        const { principalId } = target.owner;
        const stub = target.repo.stub;
        expect(
          await completeFromPriorWorker(stub, id, principalId, "another-token", 0),
        ).toMatchObject({
          ok: false,
          code: "wrong_token",
        });
        expect(await stub.completeChunked(id, principalId, "another-token", 0, null)).toMatchObject(
          { ok: false, code: "upload_not_found" },
        );
      });

      it("answers the view after a completion commits, never 404", async () => {
        const target = await pushTarget();
        const agent = await agentFor(await ownerOf(target), ["contents:write"]);
        const pack = fromHex(fx.packC2);
        const session = await begin(target, pack, agent.delegated);
        const id: string = session.json.id;
        expect(
          (await putPart(target, session.json.parts_url, 1, pack, { token: agent.delegated }))
            .status,
        ).toBe(200);
        const done = await api(target, "POST", `/${id}/complete`, undefined, {
          token: agent.delegated,
        });
        expect(done.json.state).toBe("committed");
        expect(
          await target.repo.stub.chunkedView(id, priorWorkerCaller(target.owner.principalId)),
        ).toMatchObject({
          ok: true,
          view: { state: "committed", refs: [{ ref: MAIN, status: "ok" }] },
        });
      });
    });
  });

  it("never commits for a token revoked before the commit", async () => {
    const target = await pushTarget();
    const pack = fromHex(fx.packC2);
    const session = await create(target, pack, [{ ref: MAIN, old: null, new: fx.c2 }]);
    expect((await putPart(target, session.json.parts_url, 1, pack)).status).toBe(200);
    const hash = await hashToken(target.owner.token);
    await env.DIRECTORY.prepare("UPDATE tokens SET revoked_at = ? WHERE token_hash = ?")
      .bind(Date.now(), hash)
      .run();
    const done = await api(target, "POST", `/${session.json.id}/complete`);
    expect(done.status).toBe(401);
    expect(await repoState(target)).toMatchObject({ refs: {} });
  });

  describe("under an export's fence", () => {
    const completeWith = (target: PushTarget, id: string, key: string, base: Env = env) =>
      call(
        new Request(apiPath(target, `/${id}/complete`), {
          method: "POST",
          headers: {
            Authorization: `Bearer ${target.owner.token}`,
            "Content-Type": "application/json",
            "Idempotency-Key": key,
          },
        }),
        {},
        base,
      );

    /** A repository made through the API (an export needs its identity), with a git token. */
    const exportable = async (): Promise<PushTarget> => {
      const owner = await principalWithToken("user", "git");
      const made = await call(
        new Request(`${ORIGIN}/api/user/repos`, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${owner.token}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ name: uniqueId("r") }),
        }),
      );
      expect(made.status).toBe(201);
      const { id, name } = made.json as { id: string; name: string };
      return {
        repo: { id, name, stub: env.REPO.getByName(id) },
        owner,
        path: `/${handleOf(owner.principalId)}/${name}.git`,
      };
    };

    const fence = async (target: PushTarget) => {
      const exportId = uniqueId("exp");
      const begun = await beginRepoExport(env, target.repo.id, {
        ownerId: await repoOwnerId(target.repo.id),
        exportId,
        fenceMs: 60_000,
        assetHoldMs: 60_000,
      });
      if (!begun.ok) throw new Error(JSON.stringify(begun));
      return () => releaseRepoExport(env, target.repo.id, exportId);
    };

    /** An environment whose repository stubs begin an export once a completion assembled the parts. */
    const fencedAfterAssembly = (target: PushTarget) => {
      let release: (() => Promise<unknown>) | undefined;
      const REPO = new Proxy(env.REPO, {
        get(namespace, property) {
          if (property === "getByName")
            return (name: string) => {
              const stub = namespace.getByName(name);
              return new Proxy(stub, {
                get(inner, key) {
                  const value: unknown = Reflect.get(inner, key);
                  if (typeof value !== "function") return value;
                  if (key !== "completeChunked")
                    return (...args: unknown[]) => Reflect.apply(value, inner, args);
                  return async (...args: unknown[]) => {
                    const out = await Reflect.apply(value, inner, args);
                    release ??= await fence(target);
                    return out;
                  };
                },
              });
            };
          const value = (namespace as unknown as Record<PropertyKey, unknown>)[property];
          return typeof value === "function" ? value.bind(namespace) : value;
        },
      });
      return { env: { ...env, REPO }, release: async () => release?.() };
    };

    it("refuses a completion before assembling, keeping the session for the same request after", async () => {
      const target = await exportable();
      const pack = fromHex(fx.packC2);
      const session = await create(target, pack, [{ ref: MAIN, old: null, new: fx.c2 }]);
      expect((await putPart(target, session.json.parts_url, 1, pack)).status).toBe(200);
      const release = await fence(target);
      const key = crypto.randomUUID();
      const refused = await completeWith(target, session.json.id, key);
      expect([refused.status, refused.json.code]).toEqual([409, "repo_exporting"]);
      expect((await api(target, "GET", `/${session.json.id}`)).json).toMatchObject({
        state: "receiving",
        parts_received: [1],
      });
      expect((await repoState(target)).refs).toEqual({});
      await release();
      const done = await completeWith(target, session.json.id, key);
      expect(done.status).toBe(200);
      expect(done.json).toMatchObject({ state: "committed", refs: [{ ref: MAIN, status: "ok" }] });
      expect(await repoState(target)).toEqual({ refs: { [MAIN]: fx.c2 }, scratch: [] });
    });

    it("keeps an assembled session the fence refused at its commit, for the same request after", async () => {
      const target = await exportable();
      const pack = fromHex(fx.packC2);
      const session = await create(target, pack, [{ ref: MAIN, old: null, new: fx.c2 }]);
      expect((await putPart(target, session.json.parts_url, 1, pack)).status).toBe(200);
      const fenced = fencedAfterAssembly(target);
      const key = crypto.randomUUID();
      const refused = await completeWith(target, session.json.id, key, fenced.env);
      expect([refused.status, refused.json.code]).toEqual([409, "repo_exporting"]);
      expect((await api(target, "GET", `/${session.json.id}`)).json).toMatchObject({
        state: "indexing",
      });
      expect((await repoState(target)).refs).toEqual({});
      await fenced.release();
      const done = await completeWith(target, session.json.id, key);
      expect(done.status).toBe(200);
      expect(done.json).toMatchObject({ state: "committed", refs: [{ ref: MAIN, status: "ok" }] });
      expect(await repoState(target)).toEqual({ refs: { [MAIN]: fx.c2 }, scratch: [] });
    });

    it("leaves a session the fence refused at its commit to be aborted, or reaped once it expires", async () => {
      const target = await exportable();
      const pack = fromHex(fx.packC2);
      const sessions = [];
      for (let i = 0; i < 2; i++) {
        const session = await create(target, pack, [{ ref: MAIN, old: null, new: fx.c2 }]);
        expect((await putPart(target, session.json.parts_url, 1, pack)).status).toBe(200);
        const fenced = fencedAfterAssembly(target);
        const refused = await completeWith(
          target,
          session.json.id,
          crypto.randomUUID(),
          fenced.env,
        );
        expect(refused.json.code).toBe("repo_exporting");
        await fenced.release();
        sessions.push(session.json.id as string);
      }
      const [aborted, expiring] = sessions as [string, string];
      expect((await api(target, "DELETE", `/${aborted}`)).json).toMatchObject({
        state: "rejected",
      });
      let now = Date.now() + UPLOAD_TTL_MS + 1_000;
      vi.setSystemTime(now);
      for (let i = 0; i < 50; i++) {
        await runDurableObjectAlarm(target.repo.stub);
        const state = await inRepo(
          target.repo.stub,
          ({ git }) => git.jobs.get(ORPHAN_REAPER_JOB_ID)?.state,
        );
        if (state === "done") break;
        now += 2_000;
        vi.setSystemTime(now);
      }
      const left = await inRepo(target.repo.stub, ({ git }) =>
        git.context.storage.sql
          .exec("SELECT count(*) AS n FROM uploads WHERE upload_id = ?", expiring)
          .one(),
      );
      expect(left.n).toBe(0);
      expect(await repoState(target)).toEqual({ refs: {}, scratch: [] });
    });
  });

  it("rejects a pack that fails the push checks, and cleans up", async () => {
    const target = await pushTarget();
    await pushChunked(target, fromHex(fx.packC2), [{ ref: MAIN, old: null, new: fx.c2 }]);
    const done = await pushChunked(target, fromHex(fx.packLoneWithoutTree), [
      { ref: "refs/heads/lone", old: null, new: fx.lone },
    ]);
    expect(done.json.state).toBe("rejected");
    expect(done.json.error).toBeTruthy();
    expect(await repoState(target)).toEqual({ refs: { [MAIN]: fx.c2 }, scratch: [] });
  });

  it("checks the session request", async () => {
    const target = await pushTarget();
    const pack = fromHex(fx.packC2);
    const lone = await create(target, pack, [{ ref: "refs/heads/\ud800", old: null, new: fx.c2 }]);
    expect(lone.status).toBe(422);
    expect(lone.json.detail).toContain("ref name must be valid UTF-8");
    const deletes = await create(target, pack, [{ ref: MAIN, old: fx.c2, new: null }]);
    expect(deletes.json.code).toBe("no_pack_needed");
    const big = await create(target, pack, [{ ref: MAIN, old: null, new: fx.c2 }], {
      GIT_UPLOAD_MAX_BYTES: "100",
    });
    expect(big.json.code).toBe("upload_too_large");
    const bad = await create(target, pack, [{ ref: "refs/heads/a..b", old: null, new: fx.c2 }]);
    // Ref names are checked by the push path, per ref, as git checks them.
    expect(bad.status).toBe(201);
    expect((await putPart(target, bad.json.parts_url, 1, pack)).status).toBe(200);
    const done = await api(target, "POST", `/${bad.json.id}/complete`);
    expect(done.json.state).toBe("rejected");
    expect(done.json.refs[0]).toMatchObject({ ref: "refs/heads/a..b", status: "rejected" });
  });
});
