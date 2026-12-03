import { Sha1 } from "../hash/sha1.js";
import { encodeObjectHeader } from "../object/object.js";
import { type Oid, oidEquals, oidFromBytes, oidToHex } from "../object/oid.js";
import { decodeEntryHeader, type EntryHeader, PACK_TRAILER_BYTES } from "../pack/entry-header.js";
import type { ExternalBaseLookup } from "../pack/parse.js";
import type { MemoryBudget } from "../ports/memory-budget.js";
import type { Zlib } from "../ports/zlib.js";
import { CompactionPlan, type CompactionSource, DROPPED } from "./compaction-plan.js";
import { PackWriteError } from "./errors.js";
import {
  type CopiedEntry,
  type DeltaBase,
  type FinishedPack,
  PackBuilder,
  type PackSink,
} from "./pack-builder.js";
import { type PackRangeRead, WindowReader } from "./window-reader.js";

export type { CompactionSource } from "./compaction-plan.js";

/*
 * Compaction without delta search: several packs become one self-contained pack and its
 * `.idx`. Each source's entries are copied in pack order (an OFS_DELTA gets
 * its distance in the output); the CRC32 of every entry copied unchanged
 * comes from the source `.idx`.
 *
 * An entry is rewritten only when it must be:
 * - its object is stored more than once: the other copies are dropped (see
 *   compaction-plan.ts, which picks the copy kept and bounds every chain);
 * - it is a delta: it is copied against its base object's kept copy, as an
 *   OFS_DELTA when that copy is already written, else as a REF_DELTA;
 * - it is a REF_DELTA whose base is in no source (a thin pack compacted
 *   without the pack that holds its bases), a delta whose base a keep set
 *   leaves out, or a delta the plan cut from its chain: it is written whole.
 * Whole objects come from `resolveObject` (the repository's object reader).
 *
 * The work can be resumable: `run` copies a bounded number of entries,
 * `checkpoint` saves the writer, and `Compaction.resume` continues on the
 * same sources (the plan is recomputed, not saved). A resumed compaction
 * must keep the copies the one that saved the checkpoint kept, whichever
 * release resumes it, so a resumable compaction keeps the copies the
 * release before this one keeps (a whole copy over a stored delta; see
 * compaction-plan.ts) and saves its checkpoint in version 1, the format
 * that release reads. A compaction that keeps stored deltas is not
 * resumable here: it is written in one go. A version 2 checkpoint (saved
 * by a later release that keeps stored deltas across checkpoints) is
 * resumed keeping stored deltas, and cannot be checkpointed again.
 */

/** Proposed default; tuned under load. */
export const DEFAULT_COMPACTION_READ_BYTES = 8 * 1024 * 1024;

export interface CompactionOptions {
  /** Range reads of the source packs (`PackStore.openRange`). */
  readonly read: PackRangeRead;
  /** Where the new pack goes: a `PackWriter` from `PackStore.beginPack`. */
  readonly sink: PackSink;
  readonly zlib: Zlib;
  /** Plan arrays, read windows, the output chunk and the entry table are reserved here. */
  readonly memory: MemoryBudget;
  /** Objects that must be written whole. Without it, needing one fails with `missing-base`. */
  readonly resolveObject?: ExternalBaseLookup;
  /** Bytes per source read. Default 8 MiB. */
  readonly readBytes?: number;
  /** Bytes per sink write. Default: the pack builder's. */
  readonly chunkBytes?: number;
  /**
   * Whether `checkpoint` may be called. A resumable compaction keeps a whole
   * copy over a stored delta. Default: false, keeping stored deltas.
   */
  readonly resumable?: boolean;
}

/*
 * Checkpoint: "FPCC", version (1 byte), source count (2 bytes), then per
 * source its pack id (26 ASCII bytes) and length (8-byte float), then the
 * pack writer's checkpoint. The version names the plan: 1 keeps a whole
 * copy over a stored delta, 2 keeps stored deltas. Only version 1 is
 * written.
 */
const MAGIC = [0x46, 0x50, 0x43, 0x43]; // "FPCC"
const WHOLE_FIRST_VERSION = 1;
const KEEP_DELTAS_VERSION = 2;
const SOURCES_AT = 7;
const PACK_ID_BYTES = 26;
const SOURCE_BYTES = PACK_ID_BYTES + 8;

export class Compaction {
  readonly #plan: CompactionPlan;
  readonly #builder: PackBuilder;
  readonly #reader: WindowReader;
  readonly #options: CompactionOptions;
  /** Index into the plan's output order of the next entry to look at. */
  #cursor = 0;

  private constructor(
    plan: CompactionPlan,
    builder: PackBuilder,
    reader: WindowReader,
    options: CompactionOptions,
  ) {
    this.#plan = plan;
    this.#builder = builder;
    this.#reader = reader;
    this.#options = options;
    for (let written = 0; written < builder.count; this.#cursor++) {
      if (plan.outIndex[plan.order[this.#cursor] as number] !== DROPPED) written++;
    }
    this.#skipDropped();
  }

  static async start(
    sources: readonly CompactionSource[],
    options: CompactionOptions,
  ): Promise<Compaction> {
    const reader = newReader(options);
    let plan: CompactionPlan | undefined;
    // Planning reads through the window, so it is inside the guard: a caller
    // that gets no compaction cannot release it.
    try {
      plan = await CompactionPlan.build(sources, reader, options.memory, !options.resumable);
      const builder = await PackBuilder.start(plan.objectCount, {
        sink: options.sink,
        zlib: options.zlib,
        memory: options.memory,
        ...(options.chunkBytes === undefined ? {} : { chunkBytes: options.chunkBytes }),
      });
      return new Compaction(plan, builder, reader, options);
    } catch (error) {
      plan?.release();
      reader.release();
      throw error;
    }
  }

  /** Continues from `checkpoint()` over the same sources, writing to `options.sink`. */
  static async resume(
    sources: readonly CompactionSource[],
    checkpoint: Uint8Array,
    options: CompactionOptions,
  ): Promise<Compaction> {
    const { version, writerState } = checkSources(checkpoint, sources);
    const reader = newReader(options);
    let plan: CompactionPlan | undefined;
    try {
      const keepDeltas = version === KEEP_DELTAS_VERSION;
      plan = await CompactionPlan.build(sources, reader, options.memory, keepDeltas);
      const builder = await PackBuilder.resume(writerState, {
        sink: options.sink,
        zlib: options.zlib,
        memory: options.memory,
        ...(options.chunkBytes === undefined ? {} : { chunkBytes: options.chunkBytes }),
      });
      if (builder.objectCount !== plan.objectCount) {
        builder.release();
        throw new PackWriteError("bad-checkpoint", "the checkpoint is for another object count");
      }
      const job = new Compaction(plan, builder, reader, options);
      if (!keepDeltas) {
        try {
          await job.#checkWrittenCuts();
        } catch (error) {
          builder.release();
          throw error;
        }
      }
      return job;
    } catch (error) {
      plan?.release();
      reader.release();
      throw error;
    }
  }

  get objectCount(): number {
    return this.#plan.objectCount;
  }

  /** Whether `checkpoint` may be called (the plan keeps a whole copy over a stored delta). */
  get resumable(): boolean {
    return !this.#plan.keepsDeltas;
  }

  /** Copies up to `maxEntries` more entries. Returns true when every entry is written. */
  async run(maxEntries = Number.POSITIVE_INFINITY): Promise<boolean> {
    const plan = this.#plan;
    for (let n = 0; n < maxEntries && this.#cursor < plan.total; n++) {
      await this.#copy(plan.order[this.#cursor] as number);
      this.#cursor++;
      this.#skipDropped();
    }
    return this.#cursor >= plan.total;
  }

  /** The state to persist and pass to `resume`, after the sink has the bytes written so far. */
  async checkpoint(): Promise<Uint8Array> {
    if (!this.resumable) throw new Error("a compaction that keeps stored deltas is not resumable");
    return encodeCheckpoint(this.#plan.sources, await this.#builder.checkpoint());
  }

  /**
   * The checkpoint of a resumable compaction of the same sources that has
   * copied nothing, its pack header written to `sink` (a new output); the
   * first `resume` plans it. Both plans write one entry per object, so the
   * object count is this plan's. Gives up a compaction that keeps stored
   * deltas without planning its replacement in the same call.
   */
  async restartCheckpoint(sink: PackSink): Promise<Uint8Array> {
    const { chunkBytes, memory, zlib } = this.#options;
    const builder = await PackBuilder.start(this.#plan.objectCount, {
      sink,
      zlib,
      memory,
      ...(chunkBytes === undefined ? {} : { chunkBytes }),
    });
    try {
      return encodeCheckpoint(this.#plan.sources, await builder.checkpoint());
    } finally {
      builder.release();
    }
  }

  /** Writes the trailer and the `.idx`; call after `run` returned true. */
  async finish(): Promise<FinishedPack> {
    if (this.#cursor < this.#plan.total) throw new Error("compaction is not done");
    try {
      return await this.#builder.finish();
    } catch (error) {
      this.#builder.release();
      throw error;
    } finally {
      this.#plan.release();
      this.#reader.release();
    }
  }

  /** Returns every reservation; the compaction cannot be used afterwards. */
  release(): void {
    this.#builder.release();
    this.#plan.release();
    this.#reader.release();
  }

  #skipDropped(): void {
    const plan = this.#plan;
    while (
      this.#cursor < plan.total &&
      plan.outIndex[plan.order[this.#cursor] as number] === DROPPED
    ) {
      this.#cursor++;
    }
  }

  /**
   * Throws `bad-checkpoint` when the entries a version 1 checkpoint saved
   * include, copied as a delta, one this plan cuts from its chain: the
   * release before this one does not cut chains, and continuing its
   * output would finish a chain the reader refuses. Started again, the
   * output is cut.
   */
  async #checkWrittenCuts(): Promise<void> {
    const plan = this.#plan;
    for (let r = 0; r < this.#cursor; r++) {
      const g = plan.order[r] as number;
      if (!plan.isForcedWhole(g)) continue;
      const out = plan.outIndex[g] as number;
      const { s, entry, header } = await this.#readEntry(g);
      const base = this.#sameBase(s, header, out);
      if (base !== undefined && this.#builder.holdsCopy(out, entry, base)) {
        throw new PackWriteError(
          "bad-checkpoint",
          `entry ${out} is copied as a delta that this compaction writes whole`,
        );
      }
    }
  }

  async #readEntry(
    g: number,
  ): Promise<{ s: number; oid: Oid; entry: CopiedEntry; header: EntryHeader }> {
    const plan = this.#plan;
    const s = plan.sourceOf(g);
    const source = plan.sources[s] as CompactionSource;
    const position = g - (plan.firsts[s] as number);
    const offset = plan.offsetOf(g, s);
    const bytes = await this.#reader.bytes(
      source.packId,
      offset,
      plan.endOf(g, s) - offset,
      source.packLength - PACK_TRAILER_BYTES,
    );
    let header: EntryHeader | undefined;
    try {
      header = decodeEntryHeader(bytes, 0, offset, Number.MAX_SAFE_INTEGER);
    } catch (error) {
      throw new PackWriteError("corrupt-source", `entry header: ${(error as Error).message}`);
    }
    if (header === undefined) throw new PackWriteError("corrupt-source", "entry is truncated");
    const oid = source.idx.oidAt(position);
    return { s, oid, entry: { oid, bytes, offset, crc32: source.idx.crc32At(position) }, header };
  }

  async #copy(g: number): Promise<void> {
    const plan = this.#plan;
    const { s, oid, entry, header } = await this.#readEntry(g);
    if (header.kind !== "ofs-delta" && header.kind !== "ref-delta") {
      await this.#builder.copyEntry(entry);
      return;
    }
    let base: DeltaBase | undefined;
    if (plan.isForcedWhole(g)) base = undefined;
    else if (plan.keepsDeltas) base = this.#keptBase(s, header);
    else base = this.#sameBase(s, header);
    if (base === undefined) await this.#writeWhole(oid);
    else await this.#builder.copyEntry(entry, base);
  }

  /** The kept copy of a delta's base object, or undefined to write the delta whole. */
  #keptBase(s: number, header: EntryHeader): DeltaBase | undefined {
    const plan = this.#plan;
    const base = plan.baseEntryOf(s, header);
    if (base < 0) return undefined;
    const kept = plan.canonical[base] as number;
    return { oid: plan.oidOf(kept), offset: this.#writtenAt(kept) };
  }

  /**
   * Without `keepDeltas`, the previous release's rules: the delta's base
   * when its kept copy is the entry the delta was made against or a whole
   * copy, else undefined (write it whole). compaction-plan.ts `#parent`
   * follows the same rules to bound the chains. `before`: the output
   * index the delta is written at.
   */
  #sameBase(s: number, header: EntryHeader, before = this.#builder.count): DeltaBase | undefined {
    const plan = this.#plan;
    if (header.kind === "ofs-delta") {
      const g = plan.baseEntryOf(s, header);
      if (g < 0) return undefined;
      const kept = plan.canonical[g] as number;
      if (kept !== g && plan.isDelta(kept)) return undefined;
      return { oid: plan.oidOf(g, s), offset: this.#writtenAt(kept, before) };
    }
    if (header.kind !== "ref-delta") throw new RangeError("not a delta");
    const kept = plan.findKept(header.baseOid);
    // Stored once: the copy this delta was resolved against. Stored more
    // than once: kept only when the kept copy is whole.
    if (kept < 0 || (plan.isDuplicated(kept) && plan.isDelta(kept))) return undefined;
    return { oid: header.baseOid };
  }

  /** The output offset of kept entry `g`, or undefined when it is not among the first `before` written. */
  #writtenAt(g: number, before = this.#builder.count): number | undefined {
    const out = this.#plan.outIndex[g] as number;
    return out < before ? this.#builder.offsetOf(out) : undefined;
  }

  async #writeWhole(oid: Oid): Promise<void> {
    const found = await this.#options.resolveObject?.(oid);
    const hex = oidToHex(oid);
    if (found === undefined) {
      throw new PackWriteError(
        "missing-base",
        `object ${hex} must be written whole and was not found`,
      );
    }
    const id = new Sha1({ detectCollisions: false })
      .update(encodeObjectHeader(found.type, found.data.length))
      .update(found.data)
      .digest();
    if (!oidEquals(oidFromBytes(id), oid)) {
      throw new PackWriteError("corrupt-source", `object ${hex} read back with other contents`);
    }
    await this.#builder.addObject(found.type, found.data, oid);
  }
}

export async function compactPacks(
  sources: readonly CompactionSource[],
  options: CompactionOptions,
): Promise<FinishedPack> {
  const job = await Compaction.start(sources, options);
  try {
    await job.run();
  } catch (error) {
    job.release();
    throw error;
  }
  return job.finish();
}

function newReader(options: CompactionOptions): WindowReader {
  return new WindowReader(
    options.read,
    options.readBytes ?? DEFAULT_COMPACTION_READ_BYTES,
    options.memory,
  );
}

function encodeCheckpoint(sources: readonly CompactionSource[], writer: Uint8Array): Uint8Array {
  const out = new Uint8Array(SOURCES_AT + sources.length * SOURCE_BYTES + writer.length);
  const view = new DataView(out.buffer);
  out.set(MAGIC);
  out[4] = WHOLE_FIRST_VERSION;
  view.setUint16(5, sources.length);
  sources.forEach((s, i) => {
    for (let c = 0; c < PACK_ID_BYTES; c++)
      out[SOURCES_AT + i * SOURCE_BYTES + c] = s.packId.charCodeAt(c);
    view.setFloat64(SOURCES_AT + i * SOURCE_BYTES + PACK_ID_BYTES, s.packLength);
  });
  out.set(writer, SOURCES_AT + sources.length * SOURCE_BYTES);
  return out;
}

/** Checks the checkpoint names these sources; returns its version and the writer's part. */
function checkSources(
  checkpoint: Uint8Array,
  sources: readonly CompactionSource[],
): { version: number; writerState: Uint8Array } {
  const bad = (why: string) => new PackWriteError("bad-checkpoint", why);
  if (checkpoint.length < SOURCES_AT || MAGIC.some((b, i) => checkpoint[i] !== b)) {
    throw bad("not a compaction checkpoint");
  }
  const version = checkpoint[4] as number;
  if (version !== WHOLE_FIRST_VERSION && version !== KEEP_DELTAS_VERSION)
    throw bad(`version ${version} is not supported`);
  const view = new DataView(checkpoint.buffer, checkpoint.byteOffset, checkpoint.byteLength);
  const count = view.getUint16(5);
  const writerAt = SOURCES_AT + count * SOURCE_BYTES;
  if (count !== sources.length || checkpoint.length < writerAt) {
    throw bad("the checkpoint is for other sources");
  }
  sources.forEach((s, i) => {
    const at = SOURCES_AT + i * SOURCE_BYTES;
    const id = String.fromCharCode(...checkpoint.subarray(at, at + PACK_ID_BYTES));
    if (id !== s.packId || view.getFloat64(at + PACK_ID_BYTES) !== s.packLength) {
      throw bad("the checkpoint is for other sources");
    }
  });
  return { version, writerState: checkpoint.subarray(writerAt) };
}
