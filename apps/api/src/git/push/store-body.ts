import type { Metrics } from "@fyrden/adapters-cloudflare/obs";
import { MIN_PART_BYTES } from "../chunked/tuning.js";
import { putChunks, sendChunks } from "../put-chunks.js";
import { type HeldBody, type PushBodyMemory, pushBodyMemory } from "./body-memory.js";
import { BUCKET_NAME } from "./scratch.js";

export type StoredPushBody =
  | { readonly ok: true; readonly bytes: number }
  /**
   * `too-large`: longer than the limit. `busy`: the isolate's push bodies
   * hold all the memory they may, or this one stalled and its blocks were
   * dropped for another (`PushBodyMemory`). `not-open`: the push ended while
   * its body was stored. `head` is the start of the body (to answer in the
   * client's terms).
   */
  | {
      readonly ok: false;
      readonly reason: "too-large" | "busy" | "not-open";
      readonly head: Uint8Array;
    }
  /** A gzip body that does not inflate. */
  | { readonly ok: false; readonly reason: "bad-gzip" };

export interface StorePushBodyOptions {
  readonly declaredBytes: number | undefined;
  readonly maxBytes: number;
  readonly gzip: boolean;
  /**
   * Records the multipart upload storing the body, called before its first
   * part: whoever holds the record aborts it should this Worker die. False
   * when the push is no longer open.
   */
  readonly recordMultipart: (multipartId: string) => Promise<boolean>;
  /** Default the isolate's own count. */
  readonly memory?: PushBodyMemory;
}

/**
 * What a buffered body is copied into as it is read. Writing each chunk of
 * 4 KiB to R2's stream costs more than copying it into a block (measured in
 * the local runtime, 2026-12-16: 30 MiB of gzip in 114–117 ms against
 * 82 ms), and short chunks take no more memory than they fill. The first
 * block holds the first command (one pkt-line, at most 65,520 bytes), which
 * a refusal needs.
 */
const BLOCK_BYTES = 64 * 1024;
const PART_BLOCKS = MIN_PART_BYTES / BLOCK_BYTES;

/**
 * Stores a receive-pack request body at `key`.
 *
 * With a `Content-Length`, the request stream goes to R2 as it is, with one
 * PUT: the Worker runs no code per chunk (a single `put(request.body)` of
 * 95–100 MiB cost 0–1 ms of Worker CPU, measured on Workers Free,
 * 2026-10-10), unless the rulesets' check of the commands read the start of
 * the body first: the rest is then replayed through a JavaScript stream
 * (`readBodyHead`), at a CPU cost not measured. R2 needs the length of a
 * stream up front ("Provided readable stream must have a known length",
 * measured in the local runtime, 2026-10-11).
 *
 * Without one (git sends bodies above `http.postBuffer`, 1 MiB by default,
 * with chunked transfer encoding), the body is read and stored in parts of
 * `MIN_PART_BYTES` by a multipart upload, or with one PUT when it ends
 * within the first. That costs Worker CPU per chunk. Behind Cloudflare's
 * edge this does not happen: the edge buffers a body of unknown length and
 * hands the Worker a `Content-Length` (measured on Workers Free,
 * 2026-10-10); the local runtime (`wrangler dev`) does not.
 *
 * With `gzip` (JGit compresses every receive-pack request), the body is
 * inflated by the runtime's `DecompressionStream` and takes the same path,
 * since its inflated length is unknown until the end; `maxBytes` bounds the
 * inflated bytes, so a compression bomb stops at the limit (the caller
 * gives gzip bodies a smaller one).
 *
 * Parts are stored one at a time and nothing is read meanwhile, so such a
 * body holds the blocks of at most one part, counted in `memory` with every
 * other push's, and its first block, which is not counted: a body that fits
 * in it is never refused as `busy`.
 */
export async function storePushBody(
  bucket: R2Bucket,
  key: string,
  request: Request,
  options: StorePushBodyOptions,
  metrics: Metrics,
): Promise<StoredPushBody> {
  if (!request.body || !(options.gzip || options.declaredBytes === undefined)) {
    metrics.count("r2.class_a", { bucket: BUCKET_NAME, op: "put_body" });
    const object = await bucket.put(key, request.body ?? new Uint8Array(0));
    if (!object) throw new Error("R2 did not store the push body");
    return { ok: true, bytes: object.size };
  }
  const stream = options.gzip
    ? request.body.pipeThrough(new DecompressionStream("gzip"))
    : request.body;
  const reader = stream.getReader();
  const object = new BodyObject(bucket, key, options.recordMultipart, metrics);
  const held = (options.memory ?? pushBodyMemory).open();
  let stored = false;
  try {
    const result = await storeParts(reader, object, held, options);
    stored = result.ok;
    return result;
  } finally {
    held.close();
    if (!stored) {
      await reader.cancel().catch(() => {});
      await object.abort();
    }
  }
}

async function storeParts(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  object: BodyObject,
  held: HeldBody,
  { maxBytes, gzip }: StorePushBodyOptions,
): Promise<StoredPushBody> {
  let first: Uint8Array = new Uint8Array(0);
  /** Bytes of the last block in use: full, the next byte needs another. */
  let filled = BLOCK_BYTES;
  let length = 0;
  const refuse = (reason: "too-large" | "busy" | "not-open"): StoredPushBody => ({
    ok: false,
    reason,
    head: first.subarray(0, length),
  });
  for (;;) {
    let next: ReadableStreamReadResult<Uint8Array>;
    try {
      next = await reader.read();
    } catch (error) {
      // The decompressor rejects corrupt or truncated gzip with a TypeError
      // (a dropped connection may land here too; that client sees no answer).
      if (gzip && error instanceof TypeError) return { ok: false, reason: "bad-gzip" };
      throw error;
    }
    if (!held.progress()) return refuse("busy");
    if (next.done) break;
    const tooLarge = length + next.value.length > maxBytes;
    let rest = next.value;
    while (rest.length > 0) {
      if (filled === BLOCK_BYTES) {
        if (tooLarge && length > 0) break;
        // A part leaves once a byte past it has come, so the last one is never empty.
        if (held.blocks.length === PART_BLOCKS) {
          const counted = length === MIN_PART_BYTES ? PART_BLOCKS - 1 : PART_BLOCKS;
          if (!(await object.storePart(held.blocks))) return refuse("not-open");
          held.release(counted * BLOCK_BYTES);
          held.blocks = [];
        }
        if (length > 0 && !held.take(BLOCK_BYTES)) return refuse("busy");
        const block = new Uint8Array(BLOCK_BYTES);
        if (length === 0) first = block;
        held.blocks.push(block);
        filled = 0;
      }
      const piece = rest.subarray(0, BLOCK_BYTES - filled);
      (held.blocks.at(-1) as Uint8Array).set(piece, filled);
      filled += piece.length;
      length += piece.length;
      rest = rest.subarray(piece.length);
    }
    if (tooLarge) return refuse("too-large");
  }
  const last = held.blocks.pop();
  if (last) held.blocks.push(last.subarray(0, filled));
  return { ok: true, bytes: await object.finish(held.blocks) };
}

class BodyObject {
  #upload: R2MultipartUpload | undefined;
  readonly #parts: R2UploadedPart[] = [];

  constructor(
    private readonly bucket: R2Bucket,
    private readonly key: string,
    private readonly record: StorePushBodyOptions["recordMultipart"],
    private readonly metrics: Metrics,
  ) {}

  /** Stores the next part; false when the push is no longer open. */
  async storePart(chunks: Uint8Array[]): Promise<boolean> {
    if (!this.#upload) {
      this.#count("create_multipart");
      this.#upload = await this.bucket.createMultipartUpload(this.key);
      // The binding cannot list incomplete uploads: only a recorded id can be aborted later.
      if (!(await this.record(this.#upload.uploadId))) return false;
    }
    await this.#uploadPart(this.#upload, chunks);
    return true;
  }

  async finish(chunks: Uint8Array[]): Promise<number> {
    if (!this.#upload) {
      this.#count("put_body");
      return (await putChunks(this.bucket, this.key, chunks)).size;
    }
    await this.#uploadPart(this.#upload, chunks);
    this.#count("complete_multipart");
    return (await this.#upload.complete(this.#parts)).size;
  }

  /** Gives the object up. An upload that cannot be aborted now stays recorded, for its push's end. */
  async abort(): Promise<void> {
    if (!this.#upload) return;
    this.#count("abort_multipart");
    await this.#upload.abort().catch(() => {});
  }

  async #uploadPart(upload: R2MultipartUpload, chunks: Uint8Array[]): Promise<void> {
    this.#count("upload_part");
    this.#parts.push(
      await sendChunks(chunks, (body) => upload.uploadPart(this.#parts.length + 1, body)),
    );
  }

  #count(op: string): void {
    this.metrics.count("r2.class_a", { bucket: BUCKET_NAME, op });
  }
}
