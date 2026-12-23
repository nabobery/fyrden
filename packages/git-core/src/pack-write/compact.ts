import { Sha1 } from "../hash/sha1.js";
import { encodeObjectHeader } from "../object/object.js";
import { type Oid, oidEquals, oidFromBytes, oidToHex } from "../object/oid.js";
import { decodeEntryHeader, type EntryHeader, PACK_TRAILER_BYTES } from "../pack/entry-header.js";
import type { ExternalBaseLookup } from "../pack/parse.js";
import type { MemoryBudget } from "../ports/memory-budget.js";
import type { PackId } from "../ports/pack-store.js";
import type { Zlib } from "../ports/zlib.js";
import { CompactionPlan, type CompactionSource, DROPPED } from "./compaction-plan.js";
import { PackWriteError } from "./errors.js";
import {
  type CopiedEntry,
  type DeltaBase,
  type FinishedPack,
  GIT_MAX_DELTA_DEPTH,
  MAX_DELTA_DEPTH,
  PackBuilder,
  type PackSink,
} from "./pack-builder.js";
import { type PackRangeRead, WindowReader } from "./window-reader.js";

export type { CompactionSource } from "./compaction-plan.js";

/*
 * Compaction without delta search: several packs become one self-contained pack and its
 * `.idx`. Each source's entries are copied in pack order, so a source's
 * region stays contiguous and its OFS_DELTA distances stay valid; the CRC32
 * of every entry copied unchanged comes from the source `.idx`.
 *
 * An entry is rewritten only when it must be:
 * - its object is stored more than once: the other copies are dropped (see
 *   compaction-plan.ts), and an OFS_DELTA whose base was a dropped copy gets
 *   a new distance, or becomes a REF_DELTA when the kept copy comes later;
 * - it is a REF_DELTA whose base is in no source (a thin pack compacted
 *   without the pack that holds its bases), or a delta whose base a keep
 *   set leaves out: it is written whole;
 * - it is a delta whose base is a duplicated object whose kept copy is
 *   itself a delta it was not originally resolved against: written whole,
 *   since keeping the edge could close a delta cycle across sources;
 * - it is a delta that would end more than `MAX_DELTA_DEPTH` deltas deep in
 *   the output (see compaction-plan.ts): written whole.
 * Whole objects come from `resolveObject` (the repository's object reader).
 *
 * Started with `keepDeltas`, a compaction keeps each duplicated object's
 * smallest usable copy and copies every delta against its base object's
 * kept copy, as an OFS_DELTA when that copy is already written, else as a
 * REF_DELTA (see compaction-plan.ts for the chains). Such a compaction is
 * written in one go: it has no checkpoint and no saved plan.
 *
 * The work is resumable: `run` copies a bounded number of entries,
 * `checkpoint` saves the writer, and `Compaction.resume` continues on the
 * same sources. Planning reads the header of every entry not left out;
 * `savePlan` returns what it found, and a resume given it reads no source
 * before copying. Without it, the plan is computed again. A caller that
 * must bound the reads of planning makes the plan in steps
 * (`CompactionPlanning`) and starts with it (`plan`).
 *
 * The previous release saved checkpoints in the same format, without a
 * plan, but copied as deltas the entries this one writes whole. `resume`
 * without a saved plan refuses a checkpoint that already holds such a copy
 * (`bad-checkpoint`), so the output is started again rather than finished
 * with a chain the reader refuses. A saved plan comes from this release,
 * which never writes such a copy, so its checkpoint is not checked.
 */

/** Proposed default; tuned under load. */
export const DEFAULT_COMPACTION_READ_BYTES = 8 * 1024 * 1024;

/**
 * The delta chain limit for the object reader behind `resolveObject`. An
 * object written whole because its output chain would pass
 * `MAX_DELTA_DEPTH` lies deeper than that through the sources. 4095 is
 * git's own limit on `pack.depth`, and still stops a REF_DELTA cycle
 * across packs.
 */
export const RESOLVE_MAX_DELTA_DEPTH = GIT_MAX_DELTA_DEPTH;

export interface CompactionOptions {
  /** Range reads of the source packs (`PackStore.openRange`). */
  readonly read: PackRangeRead;
  /** Where the new pack goes: a `PackWriter` from `PackStore.beginPack`. */
  readonly sink: PackSink;
  readonly zlib: Zlib;
  /** Plan arrays, read windows, the output chunk and the entry table are reserved here. */
  readonly memory: MemoryBudget;
  /**
   * Objects that must be written whole. Without it, needing one fails with
   * `missing-base`. A reader over the sources needs `RESOLVE_MAX_DELTA_DEPTH`.
   */
  readonly resolveObject?: ExternalBaseLookup;
  /** Bytes per source read. Default 8 MiB. */
  readonly readBytes?: number;
  /** Bytes per sink write. Default: the pack builder's. */
  readonly chunkBytes?: number;
}

export interface CompactionStartOptions extends CompactionOptions {
  /**
   * Keep each duplicated object's smallest usable copy, a stored delta
   * included, instead of its first whole copy. The compaction cannot then
   * be checkpointed. Default false.
   */
  readonly keepDeltas?: boolean;
  /**
   * A finished plan for these sources (`CompactionPlanning.finish`, or
   * `savePlan`): the compaction reads no source to plan. Not with
   * `keepDeltas`. One for other sources, or damaged, is refused
   * (`bad-checkpoint`).
   */
  readonly plan?: Uint8Array;
}

export interface CompactionResumeOptions extends CompactionOptions {
  /**
   * `savePlan()` of the compaction that started the output the checkpoint
   * belongs to. Given a plan, `resume` does not check the checkpoint for
   * delta copies of cut entries, so the output must have been written
   * only by a release that cuts them. Absent: the plan is computed again.
   * One for other sources, or damaged, is refused (`bad-checkpoint`).
   */
  readonly plan?: Uint8Array;
}

/*
 * Checkpoint: "FPCC", version (1 byte), source count (2 bytes), then per
 * source its pack id (26 ASCII bytes) and length (8-byte float), then the
 * pack writer's checkpoint.
 */
const MAGIC = [0x46, 0x50, 0x43, 0x43]; // "FPCC"
const VERSION = 1;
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
    options: CompactionStartOptions,
  ): Promise<Compaction> {
    if (options.plan !== undefined && options.keepDeltas)
      throw new RangeError("a saved plan cannot be used with keepDeltas");
    const reader = newReader(options);
    let plan: CompactionPlan | undefined;
    // Planning reads through the window, so it is inside the guard: a caller
    // that gets no compaction cannot release it.
    try {
      plan =
        options.plan === undefined
          ? await CompactionPlan.build(sources, reader, options.memory, options.keepDeltas)
          : await CompactionPlan.restore(sources, options.plan, options.memory);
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
    options: CompactionResumeOptions,
  ): Promise<Compaction> {
    const writerState = checkSources(checkpoint, sources);
    const reader = newReader(options);
    let plan: CompactionPlan | undefined;
    try {
      plan =
        options.plan === undefined
          ? await CompactionPlan.build(sources, reader, options.memory)
          : await CompactionPlan.restore(sources, options.plan, options.memory);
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
      const compaction = new Compaction(plan, builder, reader, options);
      if (options.plan !== undefined) return compaction;
      try {
        await compaction.#refuseCutCopies();
      } catch (error) {
        builder.release();
        throw error;
      }
      return compaction;
    } catch (error) {
      plan?.release();
      reader.release();
      throw error;
    }
  }

  get objectCount(): number {
    return this.#plan.objectCount;
  }

  /** Whether `checkpoint` and `savePlan` may be called: false when it keeps stored deltas. */
  get resumable(): boolean {
    return !this.#plan.keepsDeltas;
  }

  /** The plan, to save with the checkpoints and pass to `resume` as `plan`. */
  savePlan(): Uint8Array {
    return this.#plan.serialize();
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
    if (!this.resumable) throw new Error("a compaction that keeps stored deltas has no checkpoint");
    const writer = await this.#builder.checkpoint();
    const sources = this.#plan.sources;
    const out = new Uint8Array(SOURCES_AT + sources.length * SOURCE_BYTES + writer.length);
    const view = new DataView(out.buffer);
    out.set(MAGIC);
    out[4] = VERSION;
    view.setUint16(5, sources.length);
    sources.forEach((s, i) => {
      for (let c = 0; c < PACK_ID_BYTES; c++)
        out[SOURCES_AT + i * SOURCE_BYTES + c] = s.packId.charCodeAt(c);
      view.setFloat64(SOURCES_AT + i * SOURCE_BYTES + PACK_ID_BYTES, s.packLength);
    });
    out.set(writer, SOURCES_AT + sources.length * SOURCE_BYTES);
    return out;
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
   * Throws `bad-checkpoint` when an entry already written that this plan
   * cuts holds the delta copy the previous release wrote there.
   */
  async #refuseCutCopies(): Promise<void> {
    const plan = this.#plan;
    // In output order: the read window moves forward through each source.
    for (let r = 0; r < plan.total; r++) {
      const g = plan.order[r] as number;
      const out = plan.outIndex[g] as number;
      if (out === DROPPED || out >= this.#builder.count || !plan.isCut(g)) continue;
      const { entry, header, s } = await this.#entry(g);
      const base =
        header.kind === "ofs-delta"
          ? this.#ofsBase(s, header.baseOffset, out)
          : header.kind === "ref-delta"
            ? this.#refBase(header.baseOid)
            : undefined;
      if (base !== undefined && this.#builder.holdsCopy(out, entry, base)) {
        throw new PackWriteError(
          "bad-checkpoint",
          `entry ${out} was copied as a delta that passes ${MAX_DELTA_DEPTH} deltas`,
        );
      }
    }
  }

  /** Entry `g`'s bytes and header, read from its source. */
  async #entry(g: number) {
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
    const oid = source.idx.oidAt(position);
    let header: ReturnType<typeof decodeEntryHeader>;
    try {
      header = decodeEntryHeader(bytes, 0, offset, Number.MAX_SAFE_INTEGER);
    } catch (error) {
      throw new PackWriteError(
        "corrupt-source",
        `entry header: ${(error as Error).message}`,
        source.packId,
      );
    }
    if (header === undefined)
      throw new PackWriteError("corrupt-source", "entry is truncated", source.packId);
    return { entry: { oid, bytes, offset, crc32: source.idx.crc32At(position) }, header, s };
  }

  async #copy(g: number): Promise<void> {
    const { entry, header, s } = await this.#entry(g);
    const { oid } = entry;
    if (header.kind !== "ofs-delta" && header.kind !== "ref-delta") {
      await this.#copyFrom(s, entry);
      return;
    }
    const plan = this.#plan;
    let base: DeltaBase | undefined;
    if (plan.isCut(g)) base = undefined;
    else if (plan.keepsDeltas) base = this.#keptBase(s, header);
    else if (header.kind === "ofs-delta") base = this.#ofsBase(s, header.baseOffset);
    else base = this.#refBase(header.baseOid);
    if (base === undefined) await this.#writeWhole(oid);
    else await this.#copyFrom(s, entry, base);
  }

  async #copyFrom(s: number, entry: CopiedEntry, base?: DeltaBase): Promise<void> {
    try {
      await this.#builder.copyEntry(entry, base);
    } catch (error) {
      if (error instanceof PackWriteError && error.code === "corrupt-source")
        throw new PackWriteError(error.code, error.detail, this.#sourceId(s));
      throw error;
    }
  }

  #sourceId(s: number): PackId {
    return (this.#plan.sources[s] as CompactionSource).packId;
  }

  /**
   * Where an OFS_DELTA's base is in the output, or undefined to write the
   * entry whole. `before`: the output index of the delta (default: the next
   * one written); a base written before it is named by offset.
   */
  #ofsBase(s: number, baseOffset: number, before = this.#builder.count): DeltaBase | undefined {
    const plan = this.#plan;
    const g = plan.entryAt(s, baseOffset);
    if (g < 0) {
      throw new PackWriteError(
        "corrupt-source",
        `OFS_DELTA base at ${baseOffset} is not an entry`,
        this.#sourceId(s),
      );
    }
    const kept = plan.keptOfsBase(g);
    if (kept < 0) return undefined;
    const source = plan.sources[s] as CompactionSource;
    const oid = source.idx.oidAt(g - (plan.firsts[s] as number));
    const out = plan.outIndex[kept] as number;
    return { oid, offset: out < before ? this.#builder.offsetOf(out) : undefined };
  }

  #keptBase(s: number, header: EntryHeader): DeltaBase | undefined {
    const plan = this.#plan;
    let kept: number;
    if (header.kind === "ofs-delta") {
      const b = plan.entryAt(s, header.baseOffset);
      if (b < 0) {
        throw new PackWriteError(
          "corrupt-source",
          `OFS_DELTA base at ${header.baseOffset} is not an entry`,
          this.#sourceId(s),
        );
      }
      kept = plan.isExcluded(b) ? -1 : (plan.canonical[b] as number);
    } else if (header.kind === "ref-delta") kept = plan.findKept(header.baseOid);
    else throw new RangeError("not a delta");
    if (kept < 0) return undefined;
    const ks = plan.sourceOf(kept);
    const oid = (plan.sources[ks] as CompactionSource).idx.oidAt(
      kept - (plan.firsts[ks] as number),
    );
    const out = plan.outIndex[kept] as number;
    return { oid, offset: out < this.#builder.count ? this.#builder.offsetOf(out) : undefined };
  }

  /** A REF_DELTA's base, kept as a REF_DELTA, or undefined to write the entry whole. */
  #refBase(oid: Uint8Array): DeltaBase | undefined {
    return this.#plan.keptRefBase(oid) < 0 ? undefined : { oid };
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
  options: CompactionStartOptions,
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

/** Checks the checkpoint names these sources; returns the writer's part. */
function checkSources(checkpoint: Uint8Array, sources: readonly CompactionSource[]): Uint8Array {
  const bad = (why: string) => new PackWriteError("bad-checkpoint", why);
  if (checkpoint.length < SOURCES_AT || MAGIC.some((b, i) => checkpoint[i] !== b)) {
    throw bad("not a compaction checkpoint");
  }
  if (checkpoint[4] !== VERSION) throw bad(`version ${checkpoint[4]} is not supported`);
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
  return checkpoint.subarray(writerAt);
}
