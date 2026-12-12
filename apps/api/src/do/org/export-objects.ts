import { createDigestStreamHasher } from "@fyrden/adapters-cloudflare";
import { countSubrequests, type Metrics } from "@fyrden/adapters-cloudflare/obs";
import { asPackId, type PackRangeStream, streamVerbatimPack } from "@fyrden/git-core";
import type { ExportPackPart } from "../repo/export-bundle.js";

/*
 * The objects of an organization export in R2. An archive lives in the
 * assets bucket under `org-exports/<org>/<export>/`, one object per archive
 * path (`exportPaths`); `manifest.json` is written last, so an archive
 * without it is unfinished. Every object is written with its length known
 * up front (`FixedLengthStream`, which R2 needs of a stream) and hashed
 * with SHA-256 as its bytes pass, so nothing is read twice.
 */

const ASSETS_BUCKET = "fyrden-assets";
const GIT_BUCKET = "fyrden-git";
/** Reads of a stored pack range, and the chunks a stitched pack is cut into. Proposed. */
const READ_CHUNK_BYTES = 1024 * 1024;

export const exportPrefix = (orgId: string, exportId: string) =>
  `org-exports/${orgId}/${exportId}/`;

export interface HashedObject {
  readonly bytes: number;
  readonly sha256: string;
}

/** A put's result: its length and SHA-256, and the MD5 and etag R2 answered with (null when it gave none). */
export interface WrittenObject extends HashedObject {
  readonly md5: string | null;
  readonly etag: string | null;
}

/**
 * Who wrote an object, stored as its custom metadata: the writer's attempt,
 * and the token recorded for this put before it was made.
 */
export interface ObjectWriter {
  readonly attempt: string;
  readonly token: string;
}

/** What the export recorded of an object it wrote; `bytes` is null until the put's result is recorded. */
export interface RecordedObject {
  readonly key: string;
  readonly token: string;
  readonly bytes: number | null;
  readonly md5: string | null;
  readonly etag: string | null;
}

/**
 * The most one put writes: R2's single-part upload, 5 GiB
 * (https://developers.cloudflare.com/r2/platform/limits/, read
 * 2026-12-12). Larger objects need a multipart upload, which an export
 * does not make yet. Tests may replace it.
 */
export const EXPORT_PUT_LIMITS = { singlePartBytes: 5 * 1024 ** 3 };

/** An object past the single-part put, refused before any byte is read: the export fails. */
export class ObjectTooLargeError extends Error {
  override readonly name = "ObjectTooLargeError";
}

function checkPutSize(length: number): void {
  if (length > EXPORT_PUT_LIMITS.singlePartBytes)
    throw new ObjectTooLargeError(
      `an archive object needs ${length} bytes, past the single-part put of ${EXPORT_PUT_LIMITS.singlePartBytes}`,
    );
}

/** A read lease that lapsed while its bytes streamed: the attempt starts again. */
export class LeaseLapsedError extends Error {
  override readonly name = "LeaseLapsedError";
}

/**
 * `chunks`, calling `renew` before a chunk once `everyMs` passed since
 * `since` (and then since its last call); what `renew` throws ends the stream.
 */
export async function* renewingWhile(
  chunks: AsyncIterable<Uint8Array>,
  renewal: { readonly since: number; readonly everyMs: number; readonly now: () => number },
  renew: () => Promise<void>,
): AsyncGenerator<Uint8Array> {
  let last = renewal.since;
  for await (const chunk of chunks) {
    if (renewal.now() - last >= renewal.everyMs) {
      await renew();
      last = renewal.now();
    }
    yield chunk;
  }
}

/** An object that could not be read for the archive: the export fails. */
export class UnreadableObjectError extends Error {
  override readonly name = "UnreadableObjectError";
}

const hex = (bytes: Uint8Array) =>
  Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");

function streamOf(chunks: AsyncIterable<Uint8Array>): ReadableStream<Uint8Array> {
  const iterator = chunks[Symbol.asyncIterator]();
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      const next = await iterator.next();
      if (next.done) controller.close();
      else controller.enqueue(next.value);
    },
    async cancel() {
      await iterator.return?.();
    },
  });
}

/**
 * Writes exactly `length` bytes of `chunks` to `key` in `bucket`, hashing
 * them on the way and naming `writer` in the object's metadata; throws
 * (nothing complete is written) when the chunks come to another length.
 */
export async function putHashed(
  bucket: R2Bucket,
  key: string,
  length: number,
  chunks: AsyncIterable<Uint8Array>,
  metrics: Metrics,
  writer: ObjectWriter,
): Promise<WrittenObject> {
  checkPutSize(length);
  const digest = new crypto.DigestStream("SHA-256");
  const hashWriter = digest.getWriter();
  const hashing = new TransformStream<Uint8Array, Uint8Array>({
    async transform(chunk, controller) {
      await hashWriter.write(chunk);
      controller.enqueue(chunk);
    },
    async flush() {
      await hashWriter.close();
    },
  });
  metrics.count("r2.class_a", { bucket: ASSETS_BUCKET, op: "put_export" });
  const body = streamOf(chunks).pipeThrough(hashing).pipeThrough(new FixedLengthStream(length));
  let put: R2Object | null;
  try {
    put = await bucket.put(key, body, {
      customMetadata: { attempt: writer.attempt, token: writer.token },
    });
  } catch (error) {
    digest.digest.catch(() => undefined);
    await hashWriter.abort(error).catch(() => undefined);
    throw error;
  }
  const md5 = put?.checksums.md5;
  return {
    bytes: length,
    sha256: hex(new Uint8Array(await digest.digest)),
    md5: md5 ? hex(new Uint8Array(md5)) : null,
    etag: put?.etag ?? null,
  };
}

/**
 * Whether `recorded.key` still holds the object the export wrote there: one
 * HEAD, matched on the writer's token, the length and (when recorded) the
 * MD5 and etag.
 */
export async function holdsRecorded(
  bucket: R2Bucket,
  recorded: RecordedObject,
  metrics: Metrics,
): Promise<boolean> {
  metrics.count("r2.class_b", { bucket: ASSETS_BUCKET, op: "head_export" });
  const head = await bucket.head(recorded.key);
  if (head === null || head.customMetadata?.token !== recorded.token) return false;
  if (head.size !== recorded.bytes) return false;
  if (recorded.etag !== null && head.etag !== recorded.etag) return false;
  if (recorded.md5 === null) return true;
  const md5 = head.checksums.md5;
  return md5 !== undefined && hex(new Uint8Array(md5)) === recorded.md5;
}

async function* bodyChunks(body: ReadableStream<Uint8Array>): AsyncGenerator<Uint8Array> {
  const reader = body.getReader();
  let read = false;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) {
        read = true;
        return;
      }
      yield value;
    }
  } finally {
    // A body left part read (its copy stopped) is cancelled, not left open.
    if (!read) await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

/** An opened object's bytes, and `cancel` for one that will not be read. */
export interface StoredObjectSource {
  readonly chunks: AsyncIterable<Uint8Array>;
  cancel(): Promise<void>;
}

/** A stored object's bytes, opened before any is written; `UnreadableObjectError` when it is gone. */
export async function openStoredObject(
  bucket: R2Bucket,
  key: string,
  bytes: number,
  metrics: Metrics,
): Promise<StoredObjectSource> {
  checkPutSize(bytes);
  metrics.count("r2.class_b", { bucket: ASSETS_BUCKET, op: "get_export_source" });
  const object = await bucket.get(key);
  if (!object || object.size !== bytes) {
    await object?.body.cancel();
    throw new UnreadableObjectError(`a release asset's object is ${object ? "altered" : "gone"}`);
  }
  return { chunks: bodyChunks(object.body), cancel: () => object.body.cancel() };
}

async function* storedRange(
  bucket: R2Bucket,
  range: { readonly key: string; readonly offset: number; readonly length: number },
  metrics: Metrics,
): AsyncGenerator<Uint8Array> {
  metrics.count("r2.class_b", { bucket: GIT_BUCKET, op: "get_range" });
  const object = await bucket.get(range.key, {
    range: { offset: range.offset, length: range.length },
  });
  if (!object) throw new UnreadableObjectError("a planned pack's bytes are gone");
  yield* bodyChunks(object.body);
}

/** A bundle's bytes: its header, then its pack read from the git bucket (a stitched pack gets its new trailer). */
export async function* bundleBytes(
  header: Iterable<Uint8Array>,
  part: ExportPackPart,
  git: R2Bucket,
  metrics: Metrics,
): AsyncGenerator<Uint8Array> {
  yield* header;
  if (part.kind === "stored") {
    yield* storedRange(git, part, metrics);
    return;
  }
  const bySegment = new Map(part.segments.map((s) => [s.packId, s]));
  const read: PackRangeStream = async function* (packId, offset, length) {
    const segment = bySegment.get(packId);
    if (!segment || segment.offset !== offset || segment.length !== length)
      throw new Error("a stitched read does not match its segment");
    yield* storedRange(git, segment, metrics);
  };
  yield* streamVerbatimPack(
    {
      kind: "stitched",
      header: part.header,
      segments: part.segments.map((s) => ({
        packId: asPackId(s.packId),
        offset: s.offset,
        length: s.length,
      })),
      length: part.length,
      objectCount: part.objectCount,
    },
    read,
    { createHasher: createDigestStreamHasher, minChunkBytes: READ_CHUNK_BYTES },
  );
}

/**
 * One page of the keys under `prefix`, in key order, from the start or
 * from `cursor` (R2's opaque token for where a listing goes on); `cursor`
 * in the answer is null once nothing follows.
 */
export async function listObjects(
  bucket: R2Bucket,
  prefix: string,
  cursor: string | null,
  limit: number,
  metrics: Metrics,
): Promise<{ readonly keys: readonly string[]; readonly cursor: string | null }> {
  metrics.count("r2.class_a", { bucket: ASSETS_BUCKET, op: "list_export" });
  const listed = await bucket.list({ prefix, limit, ...(cursor !== null && { cursor }) });
  return {
    keys: listed.objects.map((o) => o.key),
    cursor: listed.truncated ? listed.cursor : null,
  };
}

/** Deletes `keys` from the assets bucket, up to 1,000 a call (R2 deletes are not billed). */
export async function deleteObjects(bucket: R2Bucket, keys: readonly string[]): Promise<void> {
  for (let at = 0; at < keys.length; at += 1000) {
    // Free, so no class A metric; still one of the invocation's internal calls.
    countSubrequests("internal");
    await bucket.delete(keys.slice(at, at + 1000));
  }
}
