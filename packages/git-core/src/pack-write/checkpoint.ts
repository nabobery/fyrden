import { OID_BYTES } from "../object/oid.js";
import { PACK_HEADER_BYTES } from "../pack/entry-header.js";
import { UNKNOWN_BASE } from "./entry-table.js";
import { PackWriteError } from "./errors.js";

/*
 * A pack writer's saved state, so a writer split across alarm invocations
 * survives an eviction. Layout, big-endian:
 *
 *   "FPWC"                         4  magic
 *   version                        1  (1 or 2)
 *   flags                          1  bit 0: OFS_DELTA allowed
 *   object count                   4
 *   entries written                4
 *   REF_DELTA bases recorded       4
 *   bytes written                  8
 *   hasher state length            4
 *   hasher state                   n  (git-core SHA-1 `saveState`)
 *   oids                          20 × entries
 *   offsets                        8 × entries
 *   CRC32s                         4 × entries
 *   delta bases                    4 × entries  (version 2: entry index, or a marker)
 *   REF_DELTA base oids           20 × bases
 *   REF_DELTA entry indexes        4 × bases    (version 2)
 *
 * Version 1 is written: the release before this one reads only version 1.
 * Version 2 is read, so a checkpoint saved by a later release that writes
 * it can be resumed here. A version 1 checkpoint does not save delta
 * bases: the entries it restores have base `UNKNOWN_BASE`.
 */

const MAGIC = [0x46, 0x50, 0x57, 0x43]; // "FPWC"
const WRITTEN_VERSION = 1;
const READ_VERSIONS = [1, 2];
const FIXED_BYTES = 4 + 1 + 1 + 4 + 4 + 4 + 8 + 4;
const FLAG_OFS = 1;
/** Delta base markers (whole, REF_DELTA, outside base) are at or above this. */
const MARKERS_FROM = 0xfffffffd;

/** Bytes after the hasher state, per entry and per REF_DELTA base, in `version`. */
const perEntry = (version: number) => OID_BYTES + 12 + (version >= 2 ? 4 : 0);
const perRefBase = (version: number) => OID_BYTES + (version >= 2 ? 4 : 0);

export interface WriterCheckpoint {
  readonly objectCount: number;
  readonly ofsDelta: boolean;
  /** Bytes flushed to the sink and the hasher. */
  readonly offset: number;
  readonly count: number;
  readonly hasherState: Uint8Array;
  readonly oids: Uint8Array;
  readonly offsets: ArrayLike<number>;
  readonly crc32s: ArrayLike<number>;
  readonly bases: ArrayLike<number>;
  readonly refBaseCount: number;
  readonly refBases: Uint8Array;
  readonly refEntries: ArrayLike<number>;
}

/** Saves the state in version 1; delta bases and REF_DELTA entry indexes are not saved. */
export function encodeCheckpoint(state: WriterCheckpoint): Uint8Array {
  const { count, refBaseCount, hasherState } = state;
  const length =
    FIXED_BYTES +
    hasherState.length +
    count * perEntry(WRITTEN_VERSION) +
    refBaseCount * perRefBase(WRITTEN_VERSION);
  const out = new Uint8Array(length);
  const view = new DataView(out.buffer);
  out.set(MAGIC, 0);
  out[4] = WRITTEN_VERSION;
  out[5] = state.ofsDelta ? FLAG_OFS : 0;
  view.setUint32(6, state.objectCount);
  view.setUint32(10, count);
  view.setUint32(14, refBaseCount);
  setUint64(view, 18, state.offset);
  view.setUint32(26, hasherState.length);
  let at = FIXED_BYTES;
  out.set(hasherState, at);
  at += hasherState.length;
  out.set(state.oids.subarray(0, count * OID_BYTES), at);
  at += count * OID_BYTES;
  for (let i = 0; i < count; i++, at += 8) setUint64(view, at, state.offsets[i] as number);
  for (let i = 0; i < count; i++, at += 4) view.setUint32(at, state.crc32s[i] as number);
  out.set(state.refBases.subarray(0, refBaseCount * OID_BYTES), at);
  return out;
}

export interface DecodedCheckpoint extends WriterCheckpoint {
  readonly offsets: Float64Array;
  readonly crc32s: Uint32Array;
  readonly bases: Uint32Array;
  readonly refEntries: Uint32Array;
}

/** Reads a checkpoint; throws `PackWriteError` (`bad-checkpoint`) for anything malformed. */
export function decodeCheckpoint(bytes: Uint8Array): DecodedCheckpoint {
  const bad = (why: string) => new PackWriteError("bad-checkpoint", why);
  if (bytes.length < FIXED_BYTES) throw bad("truncated");
  if (MAGIC.some((b, i) => bytes[i] !== b)) throw bad("not a pack writer checkpoint");
  const version = bytes[4] as number;
  if (!READ_VERSIONS.includes(version)) throw bad(`version ${version} is not supported`);
  const flags = bytes[5] as number;
  if ((flags & ~FLAG_OFS) !== 0) throw bad("unknown flags");
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const objectCount = view.getUint32(6);
  const count = view.getUint32(10);
  const refBaseCount = view.getUint32(14);
  const offset = getUint64(view, 18);
  const stateLength = view.getUint32(26);
  const expected =
    FIXED_BYTES + stateLength + count * perEntry(version) + refBaseCount * perRefBase(version);
  if (bytes.length !== expected) throw bad(`${bytes.length} bytes, expected ${expected}`);
  if (count > objectCount || refBaseCount > count) throw bad("entry counts out of range");
  if (!Number.isSafeInteger(offset) || offset < PACK_HEADER_BYTES) throw bad("bad offset");
  let at = FIXED_BYTES;
  const hasherState = bytes.slice(at, at + stateLength);
  at += stateLength;
  const oids = bytes.slice(at, at + count * OID_BYTES);
  at += count * OID_BYTES;
  const offsets = new Float64Array(count);
  let previous = PACK_HEADER_BYTES - 1;
  for (let i = 0; i < count; i++, at += 8) {
    const value = getUint64(view, at);
    if (!Number.isSafeInteger(value) || value <= previous || value >= offset) {
      throw bad(`entry ${i} has offset ${value}`);
    }
    offsets[i] = previous = value;
  }
  const crc32s = new Uint32Array(count);
  for (let i = 0; i < count; i++, at += 4) crc32s[i] = view.getUint32(at);
  const bases = new Uint32Array(count).fill(UNKNOWN_BASE);
  for (let i = 0; version >= 2 && i < count; i++, at += 4) {
    const base = view.getUint32(at);
    // An OFS_DELTA's base comes before it; the markers are above every index.
    if (base >= i && base < MARKERS_FROM) throw bad(`entry ${i} has base ${base}`);
    bases[i] = base;
  }
  const refBases = bytes.slice(at, at + refBaseCount * OID_BYTES);
  at += refBaseCount * OID_BYTES;
  const refEntries = new Uint32Array(refBaseCount).fill(UNKNOWN_BASE);
  for (let i = 0; version >= 2 && i < refBaseCount; i++, at += 4) {
    const entry = view.getUint32(at);
    if (entry >= count) throw bad(`REF_DELTA ${i} names entry ${entry}`);
    refEntries[i] = entry;
  }
  return {
    objectCount,
    ofsDelta: (flags & FLAG_OFS) !== 0,
    offset,
    count,
    hasherState,
    oids,
    offsets,
    crc32s,
    bases,
    refBaseCount,
    refBases,
    refEntries,
  };
}

function setUint64(view: DataView, at: number, value: number): void {
  view.setUint32(at, Math.floor(value / 2 ** 32));
  view.setUint32(at + 4, value >>> 0);
}

function getUint64(view: DataView, at: number): number {
  return view.getUint32(at) * 2 ** 32 + view.getUint32(at + 4);
}
