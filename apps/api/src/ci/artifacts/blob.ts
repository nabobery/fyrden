import { secret } from "@fyrden/adapters-cloudflare/obs";
import { BLOCK_LIST_MAX_BYTES, MAX_BLOCK_BYTES, parseBlockId } from "@fyrden/domain/ci";
import type { Context, Hono } from "hono";
import type { AppEnv } from "../../app.js";
import {
  ARTIFACT_PART_CAP,
  type ArtifactAssembleAnswer,
  type ArtifactBlockAnswer,
  type ArtifactDownloadAnswer,
} from "../../do/run/artifacts.js";
import { contentDispositionFor } from "../../http/content-disposition.js";
import { readPrefix } from "../../runner/connect.js";
import { clock } from "../../services.js";
import { ciSigningKeys } from "../envelope.js";
import { artifactCallAdmitted } from "./rate-limit.js";
import {
  ARTIFACT_BLOB_PREFIX,
  type ArtifactUrlGrant,
  type ArtifactUrlPurpose,
  verifyArtifactUrl,
} from "./signed-url.js";

/*
 * The blob URLs the artifact service hands out, answering as Azure Blob
 * Storage does for the calls the stock client makes: Put Block
 * (`?comp=block&blockid=`), Put Block List (`?comp=blocklist`) and GET.
 * The signed URL is the only credential (signed-url.ts). Bytes go between
 * the client and R2 here; the run object records and admits each call.
 */

const BUCKET = "fyrden-ci";
const ZIP_TYPES: ReadonlySet<string> = new Set([
  "application/zip",
  "application/x-zip-compressed",
  "application/zip-compressed",
]);
const MEDIA_TYPE =
  /^[A-Za-z0-9][A-Za-z0-9!#$&^_.+-]{0,126}\/[A-Za-z0-9][A-Za-z0-9!#$&^_.+-]{0,126}$/;

type Grant = ArtifactUrlGrant;
type UploadGrant = Extract<Grant, { purpose: "upload" }>;

/** An Azure Storage error: its code in an XML body and in `x-ms-error-code`. Codes and messages are plain ASCII. */
function azureError(status: number, code: string, message: string): Response {
  return new Response(
    `<?xml version="1.0" encoding="utf-8"?><Error><Code>${code}</Code><Message>${message}</Message></Error>`,
    { status, headers: { "Content-Type": "application/xml", "x-ms-error-code": code } },
  );
}

const serverBusy = () => azureError(503, "ServerBusy", "The server is busy; try again.");

/**
 * How a download serves artifact `name`: an archive (no MIME type, or a ZIP
 * one) as `application/zip` under a name ending `.zip`; a raw file under its
 * own name, with its type when well formed. The stock downloader unzips on a
 * ZIP type or a `.zip` URL path (verified,
 * https://unpkg.com/@actions/artifact@6.3.1/lib/internal/download/download-artifact.js),
 * so the blob path never ends in `.zip`.
 */
export function artifactServing(
  name: string,
  mimeType: string | null,
): { readonly contentType: string; readonly fileName: string } {
  const type = mimeType?.trim().toLowerCase() ?? null;
  if (type === null || type === "" || ZIP_TYPES.has(type))
    return {
      contentType: "application/zip",
      fileName: name.toLowerCase().endsWith(".zip") ? name : `${name}.zip`,
    };
  return {
    contentType:
      mimeType !== null && MEDIA_TYPE.test(mimeType) ? mimeType : "application/octet-stream",
    fileName: name,
  };
}

/** Mounts the blob routes; before the REST routes, which share the /api prefix. */
export function mountArtifactBlobs(app: Hono<AppEnv>): void {
  app.all(`${ARTIFACT_BLOB_PREFIX}*`, (c) => serve(c));
}

async function serve(c: Context<AppEnv>): Promise<Response> {
  const method = c.req.method;
  const comp = c.req.query("comp");
  let purpose: ArtifactUrlPurpose;
  if (method === "GET") purpose = "download";
  else if (method === "PUT" && (comp === "block" || comp === "blocklist")) purpose = "upload";
  else if (method === "PUT")
    return azureError(400, "InvalidQueryParameterValue", "comp must be block or blocklist.");
  else return azureError(405, "UnsupportedHttpVerb", "The resource does not support this method.");
  const url = new URL(c.req.url);
  const checked = await verifyArtifactUrl(url, purpose, await ciSigningKeys(c.env), clock());
  if (!checked.ok) {
    c.get("log").info("an artifact blob URL was refused", {
      reason: checked.reason,
      sig: secret(url.searchParams.get("sig")),
    });
    return azureError(403, "AuthenticationFailed", "The URL's signature is not valid.");
  }
  const { grant } = checked;
  if (!(await artifactCallAdmitted(c.env, grant.run, grant.task))) return serverBusy();
  if (grant.purpose === "download") return download(c, grant);
  return comp === "block" ? putBlock(c, grant) : putBlockList(c, grant);
}

function logRefusal(c: Context<AppEnv>, op: string, grant: Grant, code: string): void {
  c.get("log").info("an artifact blob call was refused", {
    op,
    run: grant.run,
    task: grant.task,
    artifact: grant.id,
    code,
  });
}

async function rpc<T>(
  c: Context<AppEnv>,
  op: string,
  grant: Grant,
  fn: () => PromiseLike<unknown>,
): Promise<T | undefined> {
  c.get("metrics").count("do.request", { class: "RunDO", method: op });
  try {
    return (await fn()) as T;
  } catch (error) {
    c.get("log").warn("an artifact blob call's run object call failed", {
      op,
      run: grant.run,
      task: grant.task,
      artifact: grant.id,
      error: error instanceof Error ? error.message : String(error),
    });
    return undefined;
  }
}

function blockRefusal(answer: Exclude<ArtifactBlockAnswer, { ok: true }>): Response {
  switch (answer.code) {
    case "quota_spent":
      return azureError(403, "QuotaExceeded", "The deployment's artifact allowance is spent.");
    case "unavailable":
      return serverBusy();
    case "not_found":
      return azureError(404, "BlobNotFound", "No such artifact.");
    case "unauthenticated":
      return azureError(403, "AuthenticationFailed", "The artifact's task is not running.");
    case "not_uploading":
      return azureError(409, "InvalidOperation", "The artifact's upload is not open.");
    case "invalid_block_id":
      return azureError(400, "InvalidBlockId", "The block id is not valid for this upload.");
    case "bad_length":
      return azureError(400, "InvalidHeaderValue", "A block is 1 byte to 8 MiB.");
    case "seq_exhausted":
      return azureError(400, "InvalidOperation", "The block was sent too many times.");
    default: {
      const unmapped: never = answer;
      throw new Error(`unmapped block refusal ${JSON.stringify(unmapped)}`);
    }
  }
}

function declaredLength(request: Request): number | undefined {
  const header = request.headers.get("Content-Length");
  if (header === null || !/^\d{1,16}$/.test(header.trim())) return undefined;
  return Number(header.trim());
}

async function putBlock(c: Context<AppEnv>, grant: UploadGrant): Promise<Response> {
  const parsed = parseBlockId(c.req.query("blockid") ?? "", ARTIFACT_PART_CAP.paid);
  if (!parsed.ok) {
    logRefusal(c, "put_block", grant, parsed.code);
    return azureError(400, "InvalidBlockId", "The block id is not valid for this upload.");
  }
  const request = c.req.raw;
  const encoding = (request.headers.get("Content-Encoding") ?? "identity").trim().toLowerCase();
  if (encoding !== "identity")
    return azureError(400, "InvalidHeaderValue", "Send blocks without a Content-Encoding.");
  const length = declaredLength(request);
  if (length === undefined)
    return azureError(411, "MissingContentLengthHeader", "A block needs a Content-Length.");
  if (length < 1) return azureError(400, "InvalidHeaderValue", "A block is 1 byte to 8 MiB.");
  if (length > MAX_BLOCK_BYTES)
    return azureError(413, "RequestBodyTooLarge", "A block is 1 byte to 8 MiB.");
  const part = parsed.index + 1;
  const stub = c.env.RUN.getByName(grant.run);
  const began = await rpc<ArtifactBlockAnswer>(c, "artifactBlockBegin", grant, () =>
    stub.artifactBlockBegin({
      id: grant.id,
      uploadId: grant.uploadId,
      task: grant.task,
      part,
      uuid: parsed.uuid,
      length,
    }),
  );
  if (!began) return serverBusy();
  if (!began.ok) {
    logRefusal(c, "put_block", grant, began.code);
    return blockRefusal(began);
  }
  let etag: string;
  try {
    c.get("metrics").count("r2.class_a", { bucket: BUCKET, op: "artifact_part" });
    const stored = await c.env.CI.resumeMultipartUpload(began.r2Key, grant.uploadId).uploadPart(
      part,
      request.body ?? new Uint8Array(0),
    );
    etag = stored.etag;
  } catch (error) {
    c.get("log").warn("an artifact block was not stored", {
      run: grant.run,
      task: grant.task,
      artifact: grant.id,
      part,
      error: error instanceof Error ? error.message : String(error),
    });
    return serverBusy();
  }
  const committed = await rpc<{ readonly applied: boolean }>(c, "artifactBlockCommit", grant, () =>
    stub.artifactBlockCommit({
      id: grant.id,
      task: grant.task,
      part,
      seq: began.seq,
      etag,
      length,
    }),
  );
  if (!committed?.applied) {
    logRefusal(c, "put_block", grant, "not_applied");
    return serverBusy();
  }
  return new Response(null, { status: 201 });
}

function assembleRefusal(answer: Exclude<ArtifactAssembleAnswer, { ok: true }>): Response {
  switch (answer.code) {
    case "quota_spent":
      return azureError(403, "QuotaExceeded", "The deployment's artifact allowance is spent.");
    case "unavailable":
      return serverBusy();
    case "not_found":
      return azureError(404, "BlobNotFound", "No such artifact.");
    case "unauthenticated":
      return azureError(403, "AuthenticationFailed", "The artifact's task is not running.");
    case "not_uploading":
      return azureError(409, "InvalidOperation", "The artifact's upload is not open.");
    case "invalid_block_list":
      return azureError(400, "InvalidBlockList", "The block list does not match the blocks.");
    case "upload_gone":
      return azureError(400, "InvalidOperation", "The upload is gone; start it again.");
    default: {
      const unmapped: never = answer;
      throw new Error(`unmapped assembly refusal ${JSON.stringify(unmapped)}`);
    }
  }
}

async function putBlockList(c: Context<AppEnv>, grant: UploadGrant): Promise<Response> {
  const length = declaredLength(c.req.raw);
  if (length !== undefined && length > BLOCK_LIST_MAX_BYTES)
    return azureError(413, "RequestBodyTooLarge", "A block list is at most 1 MiB.");
  const { bytes, truncated } = await readPrefix(c.req.raw, BLOCK_LIST_MAX_BYTES);
  if (truncated) return azureError(413, "RequestBodyTooLarge", "A block list is at most 1 MiB.");
  const xml = new TextDecoder().decode(bytes);
  const answer = await rpc<ArtifactAssembleAnswer>(c, "artifactAssemble", grant, () =>
    c.env.RUN.getByName(grant.run).artifactAssemble({ id: grant.id, task: grant.task, xml }),
  );
  if (!answer) return serverBusy();
  if (!answer.ok) {
    logRefusal(c, "put_block_list", grant, answer.code);
    return assembleRefusal(answer);
  }
  return new Response(null, { status: 201 });
}

function downloadRefusal(answer: Exclude<ArtifactDownloadAnswer, { ok: true }>): Response {
  switch (answer.code) {
    case "quota_spent":
      return azureError(403, "QuotaExceeded", "The deployment's artifact allowance is spent.");
    case "unavailable":
      return serverBusy();
    case "not_found":
    case "run_not_found":
      return azureError(404, "BlobNotFound", "No such artifact.");
    case "expired":
      return azureError(410, "BlobExpired", "The artifact has expired.");
    default: {
      const unmapped: never = answer;
      throw new Error(`unmapped download refusal ${JSON.stringify(unmapped)}`);
    }
  }
}

export type AdmittedDownload = Extract<ArtifactDownloadAnswer, { ok: true }>;

/** The headers every artifact download sends: always an attachment, never a page of this origin. */
export function artifactDownloadHeaders(
  download: AdmittedDownload,
  served: { readonly contentType: string; readonly fileName: string },
  cacheControl: string,
): Headers {
  return new Headers({
    "Content-Type": served.contentType,
    "Content-Disposition": contentDispositionFor(served.fileName),
    "Content-Length": String(download.size),
    "X-Content-Type-Options": "nosniff",
    // An artifact is whatever a job uploaded: never a page of this origin.
    "Content-Security-Policy": "default-src 'none'; sandbox",
    "Cache-Control": cacheControl,
  });
}

/**
 * The bytes of an admitted download: an empty artifact has no object, so
 * nothing is read; null when its object is gone. Throws when R2 fails.
 */
export async function readArtifact(
  c: Context<AppEnv>,
  download: AdmittedDownload,
): Promise<{ readonly body: ReadableStream | null } | null> {
  if (download.size === 0) return { body: null };
  c.get("metrics").count("r2.class_b", { bucket: BUCKET, op: "artifact_get" });
  const object = await c.env.CI.get(download.r2Key);
  return object && { body: object.body };
}

async function download(c: Context<AppEnv>, grant: Grant): Promise<Response> {
  const answer = await rpc<ArtifactDownloadAnswer>(c, "artifactDownloadBegin", grant, () =>
    c.env.RUN.getByName(grant.run).artifactDownloadBegin({ id: grant.id }),
  );
  if (!answer) return serverBusy();
  if (!answer.ok) {
    logRefusal(c, "get", grant, answer.code);
    return downloadRefusal(answer);
  }
  const headers = artifactDownloadHeaders(
    answer,
    artifactServing(answer.name, answer.mimeType),
    "no-store",
  );
  let read: Awaited<ReturnType<typeof readArtifact>>;
  try {
    read = await readArtifact(c, answer);
  } catch (error) {
    c.get("log").warn("an artifact was not read", {
      run: grant.run,
      task: grant.task,
      artifact: grant.id,
      error: error instanceof Error ? error.message : String(error),
    });
    return serverBusy();
  }
  if (!read) {
    c.get("log").error("artifact object missing", {
      run: grant.run,
      task: grant.task,
      artifact: grant.id,
    });
    return azureError(404, "BlobNotFound", "No such artifact.");
  }
  return new Response(read.body, { status: 200, headers });
}
