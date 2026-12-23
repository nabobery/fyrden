import type { PackId } from "../ports/pack-store.js";

export type PackWriteErrorCode =
  /** More or fewer entries than the object count in the pack header. */
  | "object-count"
  /** A REF_DELTA whose base is not in the pack, or an object that had to be written whole and could not be read. */
  | "missing-base"
  /** Copied entry bytes that fail their CRC32, or a resolved object whose bytes do not hash to its id. */
  | "corrupt-source"
  /** A checkpoint that is truncated, of another version, or for other sources. */
  | "bad-checkpoint"
  /** A checkpoint was asked of a writer whose hasher cannot save its state. */
  | "not-resumable"
  /** Deltas written in a cycle, or a chain of more than 50 deltas (the reader's limit). */
  | "delta-chain";

export class PackWriteError extends Error {
  readonly code: PackWriteErrorCode;
  readonly detail: string;
  /**
   * The source pack holding the entry at fault, when one does: a
   * `corrupt-source` entry read from a compaction's source. Undefined for a
   * fault no single pack holds (a missing base, a delta cycle across
   * sources, an object read whole that hashes to another id).
   */
  readonly packId: PackId | undefined;
  constructor(code: PackWriteErrorCode, detail: string, packId?: PackId) {
    super(`${code}: ${detail}`);
    this.name = "PackWriteError";
    this.code = code;
    this.detail = detail;
    this.packId = packId;
  }
}
