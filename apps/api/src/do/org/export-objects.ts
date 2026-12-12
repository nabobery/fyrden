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
 * them on the way; throws (nothing complete is written) when the chunks
 * come to another length.
 */
export async function putHashed(
  bucket: R2Bucket,
  key: string,
  length: number,
  chunks: AsyncIterable<Uint8Array>,
  metrics: Metrics,
): Promise<HashedObject> {
  if (length > EXPORT_PUT_LIMITS.singlePartBytes)
    throw new ObjectTooLargeError(
      `${key} needs ${length} bytes, past the single-part put of ${EXPORT_PUT_LIMITS.singlePartBytes}`,
    );
  const digest = new crypto.DigestStream("SHA-256");
  const writer = digest.getWriter();
  const hashing = new TransformStream<Uint8Array, Uint8Array>({
    async transform(chunk, controller) {
      await writer.write(chunk);
      controller.enqueue(chunk);
    },
    async flush() {
      await writer.close();
    },
  });
  metrics.count("r2.class_a", { bucket: ASSETS_BUCKET, op: "put_export" });
  const body = streamOf(chunks).pipeThrough(hashing).pipeThrough(new FixedLengthStream(length));
  try {
    await bucket.put(key, body);
  } catch (error) {
    digest.digest.catch(() => undefined);
    await writer.abort(error).catch(() => undefined);
    throw error;
  }
  return { bytes: length, sha256: hex(new Uint8Array(await digest.digest)) };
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

/** A stored object's bytes, opened before any is written; `UnreadableObjectError` when it is gone. */
export async function openStoredObject(
  bucket: R2Bucket,
  key: string,
  bytes: number,
  metrics: Metrics,
): Promise<AsyncIterable<Uint8Array>> {
  metrics.count("r2.class_b", { bucket: ASSETS_BUCKET, op: "get_export_source" });
  const object = await bucket.get(key);
  if (!object || object.size !== bytes) {
    await object?.body.cancel();
    throw new UnreadableObjectError(`a release asset's object is ${object ? "altered" : "gone"}`);
  }
  return bodyChunks(object.body);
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

/** Deletes `keys` from the assets bucket, up to 1,000 a call (R2 deletes are not billed). */
export async function deleteObjects(bucket: R2Bucket, keys: readonly string[]): Promise<void> {
  for (let at = 0; at < keys.length; at += 1000) {
    // Free, so no class A metric; still one of the invocation's internal calls.
    countSubrequests("internal");
    await bucket.delete(keys.slice(at, at + 1000));
  }
}
