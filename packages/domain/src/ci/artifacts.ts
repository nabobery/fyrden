/*
 * The artifact service's block protocol and part manifest. The stock client
 * names a block by base64 of a 48-character string: the upload's
 * `randomUUID()` followed by the block index zero-padded to 12 digits
 * (`BlockBlobClient.uploadStream` and `generateBlockID` in
 * @azure/storage-blob, verified 2026-11-28,
 * https://github.com/Azure/azure-sdk-for-js/tree/main/sdk/storage/storage-blob/src).
 * Only lower-case version 4 UUIDs, as `crypto.randomUUID()` produces, are
 * accepted. A block with index i is stored as part i + 1.
 */

export const MAX_BLOCK_BYTES = 8 * 1024 * 1024;
export const MIN_PART_BYTES = 5 * 1024 * 1024;
export const BLOCK_LIST_MAX_BYTES = 1024 * 1024;
/** R2's multipart part cap (verified, https://developers.cloudflare.com/r2/objects/upload-objects/#multipart-upload-details). */
export const R2_MAX_PARTS = 10_000;
export const MANIFEST_MAX_SEQ = 2 ** 32 - 1;
export const MANIFEST_ENTRY_BYTES = 8;
export const MAX_PART_ETAG_LENGTH = 256;

export type ParsedBlockId =
  | { readonly ok: true; readonly uuid: string; readonly index: number }
  | { readonly ok: false; readonly code: "not_a_block_id" | "past_part_cap" };

const BASE64_ID = /^[A-Za-z0-9+/]{64}$/;
const DECODED_ID =
  /^([0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})([0-9]{12})$/;

/** The UUID and 0-based index of a block id whose part number (index + 1) is at most `maxParts`. */
export function parseBlockId(id: string, maxParts: number): ParsedBlockId {
  if (id.length !== 64 || !BASE64_ID.test(id)) return { ok: false, code: "not_a_block_id" };
  const match = DECODED_ID.exec(atob(id));
  if (!match) return { ok: false, code: "not_a_block_id" };
  const index = Number(match[2]);
  if (index + 1 > maxParts) return { ok: false, code: "past_part_cap" };
  return { ok: true, uuid: match[1] as string, index };
}

export type BlockListRefusal =
  | "too_large"
  | "malformed"
  | "not_latest"
  | "bad_block_id"
  | "mixed_uuids"
  | "not_in_order"
  | "too_many_blocks";

export type ParsedBlockList =
  | { readonly ok: true; readonly uuid: string; readonly count: number }
  | { readonly ok: true; readonly uuid: null; readonly count: 0 }
  | { readonly ok: false; readonly code: BlockListRefusal };

/**
 * A Put Block List body naming blocks 0..n−1 of one UUID, in order, all as
 * `<Latest>`, with n at most `maxParts` and {@link R2_MAX_PARTS}. Accepts only an
 * optional XML declaration, whitespace between elements and those two
 * elements: no DOCTYPE, entity, comment, CDATA, processing instruction or
 * attribute. Work is linear in the body (see {@link blockListWork}).
 */
export function parseBlockList(xml: string, maxParts: number): ParsedBlockList {
  return scanBlockList(xml, maxParts, { examined: 0 });
}

/** Characters {@link parseBlockList} examines on `xml`, for tests that bound its work. */
export function blockListWork(xml: string, maxParts: number): number {
  const meter = { examined: 0 };
  scanBlockList(xml, maxParts, meter);
  return meter.examined;
}

interface Meter {
  examined: number;
}

const MAX_DECLARATION = 256;
const DECLARATION =
  /^<\?xml[ \t\r\n]+version[ \t\r\n]*=[ \t\r\n]*(["'])1\.[0-9]{1,3}\1(?:[ \t\r\n]+encoding[ \t\r\n]*=[ \t\r\n]*(["'])[A-Za-z][A-Za-z0-9._-]{0,63}\2)?(?:[ \t\r\n]+standalone[ \t\r\n]*=[ \t\r\n]*(["'])(?:yes|no)\3)?[ \t\r\n]*\?>/;

function scanBlockList(xml: string, maxParts: number, meter: Meter): ParsedBlockList {
  if (utf8ExceedsLimit(xml, meter)) return { ok: false, code: "too_large" };
  const malformed = { ok: false, code: "malformed" } as const;
  const cap = Math.min(maxParts, R2_MAX_PARTS);
  let i = 0;
  const at = (literal: string): boolean => {
    for (let k = 0; k < literal.length; k++) {
      meter.examined++;
      if (xml.charCodeAt(i + k) !== literal.charCodeAt(k)) return false;
    }
    i += literal.length;
    return true;
  };
  const skipSpace = () => {
    while (i < xml.length && isSpace(xml.charCodeAt(i))) {
      meter.examined++;
      i++;
    }
  };

  if (xml.startsWith("<?xml")) {
    const declaration = DECLARATION.exec(xml.slice(0, MAX_DECLARATION));
    if (!declaration) {
      meter.examined += Math.min(xml.length, MAX_DECLARATION);
      return malformed;
    }
    meter.examined += declaration[0].length;
    i = declaration[0].length;
  }
  skipSpace();
  if (!at("<BlockList")) return malformed;
  skipSpace();
  if (at("/>")) {
    skipSpace();
    return i === xml.length ? { ok: true, uuid: null, count: 0 } : malformed;
  }
  if (!at(">")) return malformed;

  let uuid: string | null = null;
  let count = 0;
  for (;;) {
    skipSpace();
    if (at("<Latest>")) {
      const start = i;
      while (i < xml.length && i - start <= 64 && isBase64Char(xml.charCodeAt(i))) {
        meter.examined++;
        i++;
      }
      const id = xml.slice(start, i);
      if (!at("</Latest>")) return id.length > 64 ? { ok: false, code: "bad_block_id" } : malformed;
      meter.examined += id.length;
      const parsed = parseBlockId(id, cap);
      if (!parsed.ok) {
        return {
          ok: false,
          code: parsed.code === "past_part_cap" ? "too_many_blocks" : "bad_block_id",
        };
      }
      if (uuid !== null && parsed.uuid !== uuid) return { ok: false, code: "mixed_uuids" };
      if (parsed.index !== count) return { ok: false, code: "not_in_order" };
      uuid = parsed.uuid;
      count++;
      continue;
    }
    if (at("</BlockList>")) break;
    if (at("<Committed>") || at("<Uncommitted>")) return { ok: false, code: "not_latest" };
    return malformed;
  }
  skipSpace();
  if (i !== xml.length) return malformed;
  return uuid === null ? { ok: true, uuid: null, count: 0 } : { ok: true, uuid, count };
}

function utf8ExceedsLimit(text: string, meter: Meter): boolean {
  if (text.length > BLOCK_LIST_MAX_BYTES) return true;
  let bytes = 0;
  for (let k = 0; k < text.length; k++) {
    meter.examined++;
    const c = text.charCodeAt(k);
    if (c < 0x80) bytes += 1;
    else if (c < 0x800) bytes += 2;
    else if (c >= 0xd800 && c <= 0xdbff && isLowSurrogate(text.charCodeAt(k + 1))) {
      bytes += 4;
      k++;
    } else bytes += 3;
    if (bytes > BLOCK_LIST_MAX_BYTES) return true;
  }
  return false;
}

const isLowSurrogate = (c: number) => c >= 0xdc00 && c <= 0xdfff;
const isSpace = (c: number) => c === 0x20 || c === 0x09 || c === 0x0a || c === 0x0d;
const isAlphanumeric = (c: number) =>
  (c >= 0x30 && c <= 0x39) || (c >= 0x41 && c <= 0x5a) || (c >= 0x61 && c <= 0x7a);
const isBase64Char = (c: number) => isAlphanumeric(c) || c === 0x2b || c === 0x2f;

/** One part's manifest entry. `seq` 0 means the part was never begun; `length` 0 means pending. */
export interface ManifestEntry {
  readonly seq: number;
  readonly length: number;
}

/** A committed part as `complete` takes it: its number, length and the ETag R2 gave it. */
export interface AssemblyPart {
  readonly part: number;
  readonly length: number;
  readonly etag: string;
}

export type BeganPart =
  | { readonly ok: true; readonly manifest: Uint8Array; readonly seq: number }
  | { readonly ok: false; readonly code: "seq_exhausted" };

export type CommittedPart =
  | {
      readonly applied: true;
      readonly manifest: Uint8Array;
      /** Part n's ETag at index n − 1; parts with none recorded hold "". */
      readonly etags: readonly string[];
    }
  | { readonly applied: false };

export type AssemblyResult =
  | { readonly ok: true; readonly parts: readonly AssemblyPart[] }
  | { readonly ok: false; readonly code: "pending" | "missing"; readonly part: number };

export type PartLengthCheck =
  | { readonly ok: true; readonly size: number }
  | { readonly ok: false; readonly code: "unequal_parts" | "part_too_small" | "part_too_large" };

/** Part `part`'s entry, or null when the manifest does not reach it. */
export function readManifestEntry(manifest: Uint8Array, part: number): ManifestEntry | null {
  if (!Number.isInteger(part) || part < 1) return null;
  const offset = (part - 1) * MANIFEST_ENTRY_BYTES;
  if (offset + MANIFEST_ENTRY_BYTES > manifest.length) return null;
  const view = new DataView(manifest.buffer, manifest.byteOffset + offset, MANIFEST_ENTRY_BYTES);
  return { seq: view.getUint32(0), length: view.getUint32(4) };
}

export function encodeManifest(entries: readonly ManifestEntry[]): Uint8Array {
  const manifest = new Uint8Array(entries.length * MANIFEST_ENTRY_BYTES);
  entries.forEach((entry, i) => {
    writeEntry(manifest, i + 1, entry);
  });
  return manifest;
}

export function decodeManifest(manifest: Uint8Array): ManifestEntry[] {
  if (manifest.length % MANIFEST_ENTRY_BYTES !== 0) {
    throw new RangeError(`manifest of ${manifest.length} bytes is not whole entries`);
  }
  return Array.from(
    { length: manifest.length / MANIFEST_ENTRY_BYTES },
    (_, i) => readManifestEntry(manifest, i + 1) as ManifestEntry,
  );
}

/**
 * Marks `part` pending under a new seq, `nextSeq` + 1, which the caller
 * stores as its next `nextSeq`. Refused once `nextSeq` reaches {@link MANIFEST_MAX_SEQ}.
 * The input manifest is not modified.
 */
export function beginPart(manifest: Uint8Array, part: number, nextSeq: number): BeganPart {
  assertPart(part);
  if (!Number.isInteger(nextSeq) || nextSeq < 0) throw new RangeError(`bad next seq ${nextSeq}`);
  if (nextSeq >= MANIFEST_MAX_SEQ) return { ok: false, code: "seq_exhausted" };
  const seq = nextSeq + 1;
  const next = new Uint8Array(Math.max(manifest.length, part * MANIFEST_ENTRY_BYTES));
  next.set(manifest);
  writeEntry(next, part, { seq, length: 0 });
  return { ok: true, manifest: next, seq };
}

const PRINTABLE_ASCII = /^[\x20-\x7e]+$/;

/**
 * Records a stored block and the ETag R2 returned for it, as given (`complete`
 * wants it back verbatim), only while `seq` is the part's latest Begin and
 * the entry is still pending; otherwise nothing changes. The ETag must be 1
 * to {@link MAX_PART_ETAG_LENGTH} printable ASCII characters. The inputs are
 * not modified.
 */
export function commitPart(
  manifest: Uint8Array,
  etags: readonly string[],
  part: number,
  seq: number,
  length: number,
  etag: string,
): CommittedPart {
  assertPart(part);
  if (!Number.isInteger(length) || length < 1 || length > MAX_BLOCK_BYTES) {
    throw new RangeError(`block length ${length} out of range`);
  }
  if (
    typeof etag !== "string" ||
    etag.length > MAX_PART_ETAG_LENGTH ||
    !PRINTABLE_ASCII.test(etag)
  ) {
    throw new RangeError("a part ETag is 1 to 256 printable ASCII characters");
  }
  const entry = readManifestEntry(manifest, part);
  if (!entry || seq < 1 || entry.seq !== seq || entry.length !== 0) return { applied: false };
  const next = manifest.slice();
  writeEntry(next, part, { seq, length });
  const nextEtags = Array.from({ length: Math.max(etags.length, part) }, (_, i) => etags[i] ?? "");
  nextEtags[part - 1] = etag;
  return { applied: true, manifest: next, etags: nextEtags };
}

/**
 * Parts 1..n for completing the upload, refused at the first never-begun or
 * pending one, or a committed one whose ETag was not recorded.
 */
export function assemblyParts(
  manifest: Uint8Array,
  etags: readonly string[],
  n: number,
): AssemblyResult {
  const parts: AssemblyPart[] = [];
  for (let part = 1; part <= n; part++) {
    const entry = readManifestEntry(manifest, part);
    if (!entry || entry.seq === 0) return { ok: false, code: "missing", part };
    if (entry.length === 0) return { ok: false, code: "pending", part };
    const etag = etags[part - 1];
    if (!etag) return { ok: false, code: "missing", part };
    parts.push({ part, length: entry.length, etag });
  }
  return { ok: true, parts };
}

/**
 * R2's multipart rule as the block size narrows it: every part but the last
 * the same length, {@link MIN_PART_BYTES} to {@link MAX_BLOCK_BYTES}; the last
 * 1 byte up to that length. R2 documents equal parts but not whether the last
 * may be longer (unverified), so a longer last part is refused. `size` is the sum.
 */
export function checkPartLengths(parts: readonly Pick<AssemblyPart, "length">[]): PartLengthCheck {
  let size = 0;
  const first = parts[0]?.length ?? 0;
  for (const [i, { length }] of parts.entries()) {
    const last = i === parts.length - 1;
    if (length > MAX_BLOCK_BYTES) return { ok: false, code: "part_too_large" };
    if (length < (last ? 1 : MIN_PART_BYTES)) return { ok: false, code: "part_too_small" };
    if (last ? length > first : length !== first) return { ok: false, code: "unequal_parts" };
    size += length;
  }
  return { ok: true, size };
}

function assertPart(part: number): void {
  if (!Number.isInteger(part) || part < 1 || part > R2_MAX_PARTS) {
    throw new RangeError(`part ${part} out of range`);
  }
}

function writeEntry(manifest: Uint8Array, part: number, entry: ManifestEntry): void {
  const offset = (part - 1) * MANIFEST_ENTRY_BYTES;
  const view = new DataView(manifest.buffer, manifest.byteOffset + offset, MANIFEST_ENTRY_BYTES);
  view.setUint32(0, entry.seq);
  view.setUint32(4, entry.length);
}
