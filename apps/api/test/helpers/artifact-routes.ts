import { env } from "cloudflare:workers";
import { registerSecretValue } from "@fyrden/testing/log-capture";
import { expect } from "vitest";
import { runtimeToken } from "../../src/ci/artifacts/runtime-token.js";
import { ARTIFACT_TWIRP_PREFIX } from "../../src/ci/artifacts/twirp.js";
import { ciSigningKeys } from "../../src/ci/envelope.js";
import type { ArtifactCaller } from "../../src/do/run/artifacts.js";
import { blockId, blockList, EMPTY_LIST, sha256 } from "./artifacts.js";
import { call } from "./runners.js";

/*
 * CI artifacts through the Worker's routes, as the stock actions call them:
 * Twirp with the task's runtime token, then the signed blob URLs it answers.
 * Tokens are signed here with the test keyring's current key, valid at the
 * isolate's clock, for tasks the run assigned; the run object checks the task.
 */

/** A task's runtime token, registered so that no log line may hold it. */
export async function tokenFor(
  runId: string,
  caller: ArtifactCaller,
  options: { iat?: number; exp?: number } = {},
): Promise<string> {
  const keys = await ciSigningKeys(env);
  if (!keys.current) throw new Error("the test env has no CI master key");
  const iat = options.iat ?? Math.floor(Date.now() / 1000) - 60;
  const token = await runtimeToken(
    { run: runId, ...caller, iat, exp: options.exp ?? iat + 3_600 },
    keys.current,
  );
  return registerSecretValue(token);
}

export function recordingLimiter() {
  const keys: string[] = [];
  const state = { refuse: false };
  const limiter = {
    limit: async ({ key }: { key: string }) => {
      keys.push(key);
      return { success: !state.refuse };
    },
  } as unknown as RateLimit;
  return { keys, state, limiter };
}

export type Overrides = Partial<Env>;

export async function twirp(
  method: string,
  token: string | undefined,
  body: unknown,
  overrides: Overrides = {},
  init: { method?: string; contentType?: string } = {},
): Promise<Response> {
  return call(
    `${ARTIFACT_TWIRP_PREFIX}${method}`,
    {
      method: init.method ?? "POST",
      headers: {
        "Content-Type": init.contentType ?? "application/json",
        ...(token !== undefined && { Authorization: `Bearer ${token}` }),
      },
      ...((init.method ?? "POST") !== "GET" && { body: JSON.stringify(body) }),
    },
    overrides,
  );
}

export async function twirpOk<T = Record<string, unknown>>(res: Response): Promise<T> {
  if (res.status !== 200) throw new Error(`expected 200, got ${res.status}: ${await res.text()}`);
  return res.json<T>();
}

export async function twirpError(res: Response, code: string, status: number): Promise<string> {
  expect(res.status).toBe(status);
  const body = await res.json<{ code: string; msg: string }>();
  expect(body.code).toBe(code);
  return body.msg;
}

export async function azureCode(res: Response, code: string, status: number): Promise<void> {
  expect(res.status).toBe(status);
  expect(res.headers.get("x-ms-error-code")).toBe(code);
  expect(await res.text()).toContain(`<Code>${code}</Code>`);
}

/** A signed URL's path and query, its signature registered so that no log line may hold it. */
export function local(url: string): string {
  const parsed = new URL(url);
  const sig = parsed.searchParams.get("sig");
  if (sig) registerSecretValue(sig);
  return `${parsed.pathname}${parsed.search}`;
}

export function putBlockAt(
  url: string,
  uuid: string,
  index: number,
  data: Uint8Array,
  overrides: Overrides = {},
  headers: Record<string, string> = { "Content-Length": String(data.length) },
): Promise<Response> {
  return call(
    `${local(url)}&comp=block&blockid=${encodeURIComponent(blockId(uuid, index))}`,
    { method: "PUT", headers, body: data },
    overrides,
  );
}

export function putBlockListAt(
  url: string,
  xml: string,
  overrides: Overrides = {},
): Promise<Response> {
  return call(
    `${local(url)}&comp=blocklist`,
    { method: "PUT", headers: { "Content-Type": "application/xml" }, body: xml },
    overrides,
  );
}

export function getAt(url: string, overrides: Overrides = {}): Promise<Response> {
  return call(local(url), { method: "GET" }, overrides);
}

export const ids = (runId: string, jobId: number) => ({
  workflow_run_backend_id: runId,
  workflow_job_run_backend_id: String(jobId),
});

/**
 * The stock upload: Create, a Put Block for each block, Put Block List and
 * Finalize, each asserted to succeed; the artifact id and its upload URL.
 */
export async function stockUpload(
  runId: string,
  caller: ArtifactCaller,
  token: string,
  name: string,
  blocks: readonly Uint8Array[],
  options: { mimeType?: string; overrides?: Overrides } = {},
): Promise<{ id: string; url: string; uuid: string }> {
  const overrides = options.overrides ?? {};
  const created = await twirpOk<{ ok: boolean; signed_upload_url: string }>(
    await twirp(
      "CreateArtifact",
      token,
      {
        ...ids(runId, caller.jobId),
        name,
        version: 7,
        mime_type: options.mimeType ?? "application/zip",
      },
      overrides,
    ),
  );
  expect(created.ok).toBe(true);
  const url = created.signed_upload_url;
  const uuid = crypto.randomUUID();
  for (const [i, block] of blocks.entries())
    expect((await putBlockAt(url, uuid, i, block, overrides)).status).toBe(201);
  const xml = blocks.length === 0 ? EMPTY_LIST : blockList(uuid, blocks.length);
  expect((await putBlockListAt(url, xml, overrides)).status).toBe(201);
  const all = new Uint8Array(blocks.reduce((n, b) => n + b.length, 0));
  let at = 0;
  for (const b of blocks) {
    all.set(b, at);
    at += b.length;
  }
  const finalized = await twirpOk<{ ok: boolean; artifact_id: string }>(
    await twirp(
      "FinalizeArtifact",
      token,
      { ...ids(runId, caller.jobId), name, size: String(all.length), hash: await sha256(all) },
      overrides,
    ),
  );
  expect(finalized.ok).toBe(true);
  return { id: finalized.artifact_id, url, uuid };
}

export interface ListedArtifact {
  workflow_run_backend_id: string;
  workflow_job_run_backend_id: string;
  database_id: string;
  name: string;
  size: string;
  created_at: string;
  digest?: string;
}

export async function listed(
  runId: string,
  caller: ArtifactCaller,
  token: string,
  filter: { name_filter?: string; id_filter?: string } = {},
  overrides: Overrides = {},
): Promise<ListedArtifact[]> {
  const res = await twirp(
    "ListArtifacts",
    token,
    { ...ids(runId, caller.jobId), ...filter },
    overrides,
  );
  return (await twirpOk<{ artifacts: ListedArtifact[] }>(res)).artifacts;
}

/**
 * The stock download: List by name with the caller's job id, List by id, sign
 * with the artifact's own job id, then GET; the response and the listing.
 */
export async function stockDownload(
  runId: string,
  caller: ArtifactCaller,
  token: string,
  name: string,
  overrides: Overrides = {},
): Promise<{ res: Response; artifact: ListedArtifact; url: string }> {
  const [byName] = await listed(runId, caller, token, { name_filter: name }, overrides);
  if (!byName) throw new Error(`no artifact ${name} listed`);
  const [artifact] = await listed(
    runId,
    caller,
    token,
    { id_filter: byName.database_id },
    overrides,
  );
  expect(artifact).toEqual(byName);
  const signed = await twirpOk<{ signed_url: string }>(
    await twirp(
      "GetSignedArtifactURL",
      token,
      {
        workflow_run_backend_id: runId,
        workflow_job_run_backend_id: byName.workflow_job_run_backend_id,
        name,
      },
      overrides,
    ),
  );
  expect(new URL(signed.signed_url).pathname.endsWith(".zip")).toBe(false);
  return {
    res: await getAt(signed.signed_url, overrides),
    artifact: byName,
    url: signed.signed_url,
  };
}
