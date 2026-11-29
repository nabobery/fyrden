import { env } from "cloudflare:workers";
import { expect } from "vitest";
import { CI_DAY_MS, CI_NOW, ciVariableOverrides } from "../../src/ci/budget.js";
import type { RunDO } from "../../src/do/RunDO.js";
import type { ArtifactCaller } from "../../src/do/run/artifacts.js";
import { orgRepo } from "./runners.js";
import { assignNamed, at, inRun, job, jobNamed, runStub, started, T0, workflow } from "./runs.js";

/*
 * CI artifacts through the run object's calls, as the Twirp and blob routes
 * will make them. R2 is the local `fyrden-ci` bucket, wrapped in the run so
 * each call is counted (and may be made to fail) at the binding.
 */

export const MIB = 1024 * 1024;

export type Fixture = Awaited<ReturnType<typeof orgRepo>>;

/** A run of `source` (one job `a` by default) with job `name`'s task live; the caller it gives artifacts. */
export async function artifactRun(
  source = workflow(job("a")),
  name = "a",
  extra: Parameters<typeof started>[2] = {},
): Promise<{ f: Fixture; runId: string; caller: ArtifactCaller }> {
  const f = await orgRepo();
  const runId = await started(f, source, extra);
  const caller = await callerOf(runId, name);
  return { f, runId, caller };
}

export async function callerOf(runId: string, name: string, attempt?: number) {
  const task = await assignNamed(runId, name, `k-${name}-${crypto.randomUUID()}`);
  const job = await jobNamed(runId, name, attempt);
  return { jobId: task.jobId, task: task.task, attempt: job.attempt };
}

/** One R2 call the run made, in order. */
export interface R2Call {
  readonly op: "create" | "part" | "complete" | "abort" | "head" | "get" | "delete" | "list";
  readonly key: string;
}

export interface Faults {
  create?: () => unknown;
  complete?: (key: string) => unknown;
  abort?: (key: string) => unknown;
  head?: (key: string) => unknown;
  get?: (key: string) => unknown;
  delete?: (key: string) => unknown;
  list?: () => unknown;
}

/**
 * Wraps the run's `fyrden-ci` bucket: every call is recorded in `calls`, and
 * a fault, when set, runs before the real call (a throw fails the call; a
 * value other than undefined replaces its answer).
 */
export async function countR2(runId: string): Promise<{ calls: R2Call[]; faults: Faults }> {
  const calls: R2Call[] = [];
  const faults: Faults = {};
  const wrap = (bucket: R2Bucket): R2Bucket =>
    new Proxy(bucket, {
      get(target, prop) {
        if (prop === "createMultipartUpload")
          return async (key: string, options?: R2MultipartOptions) => {
            calls.push({ op: "create", key });
            await faults.create?.();
            return target.createMultipartUpload(key, options);
          };
        if (prop === "resumeMultipartUpload")
          return (key: string, uploadId: string) => {
            const upload = target.resumeMultipartUpload(key, uploadId);
            return {
              key,
              uploadId,
              uploadPart: (n: number, value: Uint8Array) => {
                calls.push({ op: "part", key });
                return upload.uploadPart(n, value);
              },
              complete: async (parts: R2UploadedPart[]) => {
                calls.push({ op: "complete", key });
                const replaced = await faults.complete?.(key);
                if (replaced !== undefined) return replaced;
                return upload.complete(parts);
              },
              abort: async () => {
                calls.push({ op: "abort", key });
                await faults.abort?.(key);
                return upload.abort();
              },
            } as unknown as R2MultipartUpload;
          };
        if (prop === "head")
          return async (key: string) => {
            calls.push({ op: "head", key });
            await faults.head?.(key);
            return target.head(key);
          };
        if (prop === "get")
          return async (key: string) => {
            calls.push({ op: "get", key });
            await faults.get?.(key);
            return target.get(key);
          };
        if (prop === "delete")
          return async (keys: string | string[]) => {
            for (const key of Array.isArray(keys) ? keys : [keys])
              calls.push({ op: "delete", key });
            await faults.delete?.(Array.isArray(keys) ? (keys[0] ?? "") : keys);
            return target.delete(keys);
          };
        if (prop === "list")
          return async (options?: R2ListOptions) => {
            calls.push({ op: "list", key: options?.prefix ?? "" });
            await faults.list?.();
            return target.list(options);
          };
        const value = Reflect.get(target, prop);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
  await inRun(runId, (run) => {
    run.ciBucket = wrap(run.ciBucket);
  });
  return { calls, faults };
}

/** The run object's storage, for tests that read or seed its rows. */
export const storageOf = (run: RunDO): DurableObjectStorage =>
  (run as unknown as { ctx: DurableObjectState }).ctx.storage;

export const ops = (calls: readonly R2Call[]) => calls.map((call) => call.op);

/** The block id the stock client gives block `index` of upload `uuid`. */
export function blockId(uuid: string, index: number): string {
  return btoa(`${uuid}${String(index).padStart(12, "0")}`);
}

export function blockList(uuid: string, count: number): string {
  const ids = Array.from({ length: count }, (_, i) => `<Latest>${blockId(uuid, i)}</Latest>`);
  return `<?xml version="1.0" encoding="utf-8"?><BlockList>${ids.join("")}</BlockList>`;
}

export const EMPTY_LIST = '<?xml version="1.0" encoding="utf-8"?><BlockList/>';

/** `length` bytes of a pattern keyed by `seed`. */
export function bytes(length: number, seed = 1): Uint8Array {
  const out = new Uint8Array(length);
  for (let i = 0; i < length; i++) out[i] = (i * 31 + seed * 7 + (i >> 9)) & 0xff;
  return out;
}

export async function sha256(data: Uint8Array): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", data));
  return `sha256:${Array.from(digest, (b) => b.toString(16).padStart(2, "0")).join("")}`;
}

/** Puts one block through the run as the blob route will: Begin, the part to R2, Commit. */
export async function putBlock(
  runId: string,
  artifact: { id: number; uploadId: string; task: number },
  uuid: string,
  index: number,
  data: Uint8Array,
): Promise<{ began: boolean; applied: boolean }> {
  const run = runStub(runId);
  const began = await run.artifactBlockBegin({
    id: artifact.id,
    uploadId: artifact.uploadId,
    task: artifact.task,
    part: index + 1,
    uuid,
    length: data.length,
  });
  if (!began.ok) return { began: false, applied: false };
  const etag = await uploadPart(began.r2Key, artifact.uploadId, index + 1, data);
  const { applied } = await run.artifactBlockCommit({
    id: artifact.id,
    task: artifact.task,
    part: index + 1,
    seq: began.seq,
    etag,
    length: data.length,
  });
  return { began: true, applied };
}

/** Uploads a part as the blob route will; the ETag R2 gives it. */
export async function uploadPart(
  key: string,
  uploadId: string,
  part: number,
  data: Uint8Array,
): Promise<string> {
  return (await env.CI.resumeMultipartUpload(key, uploadId).uploadPart(part, data)).etag;
}

/** Creates artifact `name`, uploads `blocks` and assembles them; the id, upload and uuid. */
export async function uploaded(
  runId: string,
  caller: ArtifactCaller,
  name: string,
  blocks: readonly Uint8Array[],
  options: { mimeType?: string; expiresAt?: number } = {},
) {
  const run = runStub(runId);
  const created = await run.artifactCreate(caller, { name, version: 7, ...options });
  if (!created.ok) throw new Error(`create ${name}: ${created.code}`);
  const artifact = { id: created.id, uploadId: created.uploadId, task: caller.task };
  const uuid = crypto.randomUUID();
  for (const [i, block] of blocks.entries()) {
    const put = await putBlock(runId, artifact, uuid, i, block);
    expect(put).toEqual({ began: true, applied: true });
  }
  const assembled = await run.artifactAssemble({
    id: created.id,
    task: caller.task,
    xml: blocks.length === 0 ? EMPTY_LIST : blockList(uuid, blocks.length),
  });
  expect(assembled).toEqual({ ok: true });
  return { ...artifact, uuid };
}

/** Uploads and finalizes artifact `name` from `blocks`; its id. */
export async function sealed(
  runId: string,
  caller: ArtifactCaller,
  name: string,
  blocks: readonly Uint8Array[],
  options: { mimeType?: string; expiresAt?: number } = {},
): Promise<number> {
  const up = await uploaded(runId, caller, name, blocks, options);
  const all = concat(blocks);
  const done = await runStub(runId).artifactFinalize(caller, {
    name,
    size: all.length,
    hash: await sha256(all),
  });
  expect(done).toEqual({ ok: true, id: up.id });
  return up.id;
}

export function concat(blocks: readonly Uint8Array[]): Uint8Array {
  const out = new Uint8Array(blocks.reduce((n, b) => n + b.length, 0));
  let at = 0;
  for (const b of blocks) {
    out.set(b, at);
    at += b.length;
  }
  return out;
}

export interface ArtifactRowOut {
  id: number;
  state: string;
  upload_id: string | null;
  upload_nonce: string | null;
  r2_key: string;
  size: number | null;
  parts: number | null;
  counted: number;
  cleanup: string | null;
  cleanup_tried: number;
  digest: string | null;
  task: number;
  expires_at: number;
}

export const artifactRow = (runId: string, id: number) =>
  inRun(
    runId,
    (r) =>
      storageOf(r)
        .sql.exec(
          `SELECT id, state, upload_id, upload_nonce, r2_key, size, parts, counted, cleanup, cleanup_tried,
             digest, task, expires_at
           FROM ci_artifacts WHERE id = ?`,
          id,
        )
        .toArray()[0] as unknown as ArtifactRowOut | undefined,
  );

export const syncRow = (runId: string) =>
  inRun(
    runId,
    (r) =>
      storageOf(r).sql.exec("SELECT * FROM ci_artifact_storage_sync").toArray()[0] as unknown as
        | { rev: number; synced_rev: number; bytes: number; erased: number }
        | undefined,
  );

export const creditRow = (runId: string, pool: "upload" | "read") =>
  inRun(
    runId,
    (r) =>
      storageOf(r)
        .sql.exec("SELECT day, units, spent_until FROM ci_artifact_credit WHERE pool = ?", pool)
        .toArray()[0] as unknown as
        | { day: number; units: number; spent_until: number | null }
        | undefined,
  );

export const storageRow = (runId: string) =>
  env.DIRECTORY.prepare("SELECT bytes, rev, erased FROM ci_artifact_storage WHERE run_id = ?")
    .bind(runId)
    .first<{ bytes: number; rev: number; erased: number }>();

export const storageTotal = async () =>
  (
    await env.DIRECTORY.prepare("SELECT bytes FROM ci_artifact_storage_total WHERE id = 1").first<{
      bytes: number;
    }>()
  )?.bytes ?? 0;

export const objectAt = (key: string) => env.CI.head(key);

export async function setHooks(runId: string, hooks: RunDO["hooks"]): Promise<void> {
  await inRun(runId, (run) => {
    run.hooks = hooks;
  });
}

/** Jobs queued in the run object (none is ever set for artifact work). */
export const queuedJobs = (runId: string) =>
  inRun(runId, (r) =>
    r.engine.rows<{ kind: string }>("SELECT kind FROM jobs WHERE state IN ('queued', 'running')"),
  );

/** Runs this file's following calls on Free, with artifact uploads switched on unless `on` is false. */
export function onFree(on = true): void {
  ciVariableOverrides.FYRDEN_PLAN = "free";
  if (on) ciVariableOverrides.FYRDEN_CI_ARTIFACTS_ON_FREE = "1";
  else delete ciVariableOverrides.FYRDEN_CI_ARTIFACTS_ON_FREE;
}

/** A UTC day of the test's own, after the runs' base time (days are shared by a file's tests). */
export const testDay = (slot: number) => Math.floor(T0 / CI_DAY_MS) + 1_000 + slot * 7;

/**
 * Sets both clocks: the run's to `runNow`, and the directory's, as the run
 * reaches it, to `d1Now` (which may be changed later through the returned object).
 */
export async function clocks(runId: string, runNow: number, d1Now = runNow) {
  const d1 = { now: d1Now };
  await at(runId, runNow);
  await inRun(runId, (run) => {
    const db = env.DIRECTORY;
    const rewrite = (query: string) => query.split(CI_NOW).join(`(${d1.now})`);
    run.artifactDb = new Proxy(db, {
      get(target, prop) {
        if (prop === "prepare") return (query: string) => target.prepare(rewrite(query));
        const value = Reflect.get(target, prop);
        return typeof value === "function" ? value.bind(target) : value;
      },
    }) as D1Database;
  });
  return d1;
}

/** Makes the run's directory calls fail while `down.on` is true. */
export async function directoryDown(runId: string, match: RegExp = /ci_artifact/) {
  const down = { on: true };
  await inRun(runId, (run) => {
    const db = run.artifactDb;
    run.artifactDb = new Proxy(db, {
      get(target, prop) {
        if (prop === "prepare")
          return (query: string) => {
            if (down.on && match.test(query)) throw new Error("the directory is unavailable");
            return target.prepare(query);
          };
        const value = Reflect.get(target, prop);
        return typeof value === "function" ? value.bind(target) : value;
      },
    }) as D1Database;
  });
  return down;
}

/** A gate a hook holds until the test releases it, and says when it is reached. */
export function holdOnce() {
  let reached!: () => void;
  let release!: () => void;
  const started = new Promise<void>((resolve) => {
    reached = resolve;
  });
  const released = new Promise<void>((resolve) => {
    release = resolve;
  });
  let used = false;
  return {
    started,
    release,
    hold: async () => {
      if (used) return;
      used = true;
      reached();
      await released;
    },
  };
}

export { at, inRun, runStub, T0 };
