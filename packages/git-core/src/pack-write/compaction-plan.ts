import type { BitSet } from "../graph/bitset.js";
import { OID_BYTES, type Oid } from "../object/oid.js";
import {
  decodeEntryHeader,
  type EntryHeader,
  PACK_HEADER_BYTES,
  PACK_TRAILER_BYTES,
} from "../pack/entry-header.js";
import type { PackIdx } from "../pack/idx-read.js";
import { DEFAULT_PACK_LIMITS } from "../pack/parse.js";
import type { MemoryBudget, MemoryReservation } from "../ports/memory-budget.js";
import type { PackId } from "../ports/pack-store.js";
import { PackWriteError } from "./errors.js";
import { forEachOidGroup } from "./oid-merge.js";
import type { WindowReader } from "./window-reader.js";

/*
 * Which entries a compaction copies, and in what order. Every source entry
 * gets a global number `g` (source by source, in `.idx` position order).
 * The output is the sources in order, each in pack-offset order, less the
 * entries not written; the writer gives each copied OFS_DELTA its new
 * distance.
 *
 * An object stored more than once is written once, from its smallest
 * usable copy: a stored delta is kept in preference to a whole copy (a
 * thin push's completion pack stores whole copies of objects older packs
 * hold as deltas). Every delta written is copied against its base object's
 * kept copy, wherever that is, so the plan works on objects: each kept
 * delta points to the kept copy of its base, and those links must stay
 * acyclic and at most `MAX_DELTA_DEPTH` deep (the reader refuses longer
 * chains). The plan cuts any cycle or over-long chain: the cut object's
 * whole copy is kept instead when it has one, otherwise the object is
 * marked to be written whole (rebuilt by the compaction). A delta is
 * usable only against a base the output holds: one in a source and not
 * left out by its keep set.
 *
 * Entry kinds and bases are not in the `.idx`, so every entry header is
 * read first (one sequential pass over the sources). The chains are
 * bounded even when no object is stored twice: a REF_DELTA is written
 * against the copy of its base in the sources, which can be a longer chain
 * than the copy its own pack unit holds when that copy is not a source.
 * The plan is a pure function of the sources, so a resumed compaction
 * recomputes it (and reads the headers again) instead of saving it.
 *
 * A source may carry a keep set: then only its entries whose `.idx`
 * position is set are written, and the others count as absent (they are
 * never a kept copy, nor a base).
 *
 * A plan built without `keepDeltas` keeps the copies the release before
 * this one keeps, in the same order, so a compaction checkpoint it saves is
 * continued the same way by either release: the first whole copy in output
 * order, else the first copy. Its deltas follow that release's rules (see
 * compact.ts: a delta is written whole when its base's kept copy is another
 * delta), and its chains are bounded the same way, a cut entry always
 * written whole so the kept copies do not change.
 */

/** Not written: another copy of the same object is. */
export const DROPPED = 0xffffffff;
/** The entry's object is stored more than once (counting entries a keep set leaves in). */
const FLAG_DUPLICATED = 1;
const FLAG_DELTA = 2;
/** Left out by the source's keep set. */
const FLAG_EXCLUDED = 4;
/** A delta the plan cut from its chain: written whole. */
const FLAG_FORCED_WHOLE = 8;
/** A REF_DELTA (else an OFS_DELTA, when a delta). */
const FLAG_REF = 16;
/** Plan arrays per entry: order, rank, canonical, output index (4 each) and flags (1). */
const PLAN_BYTES_PER_ENTRY = 17;
/** While planning: base (4) and depth (1) per entry. */
const BOUND_BYTES_PER_ENTRY = 5;
/** Longest delta chain written: the reader's limit (`DEFAULT_PACK_LIMITS.maxDeltaDepth`). */
export const MAX_DELTA_DEPTH = DEFAULT_PACK_LIMITS.maxDeltaDepth;
/** `#base` of a whole entry, and of a delta whose base the output does not hold. */
const NOT_DELTA = 0xffffffff;
const NO_BASE = 0xfffffffe;
/** `#depth` states besides a depth (saturated at `DEPTH_CAP`). */
const UNKNOWN = 255;
const ON_PATH = 254;
const DEPTH_CAP = 250;
/** Enough for any entry header (type and size, plus a 20-byte base oid). */
const MAX_HEADER_BYTES = 32;

export interface CompactionSource {
  readonly packId: PackId;
  /** Bytes in the pack, trailer included. */
  readonly packLength: number;
  readonly idx: PackIdx;
  /**
   * The entries to write, by `.idx` position (size: the `.idx` count).
   * Absent: every entry. A resumed compaction must get the same sets.
   */
  readonly keep?: BitSet;
}

export class CompactionPlan {
  readonly sources: readonly CompactionSource[];
  /** `firsts[s]` is the global number of source `s`'s first entry; `firsts[n]` the total. */
  readonly firsts: readonly number[];
  readonly total: number;
  /** Global numbers in output order (sources in order, each by pack offset). */
  readonly order: Uint32Array;
  /** Index into `order` of each global number. */
  readonly rank: Uint32Array;
  /** The global number of the copy written for each entry's object. */
  readonly canonical: Uint32Array;
  /** Output entry index of each kept entry, or `DROPPED`. */
  readonly outIndex: Uint32Array;
  readonly #flags: Uint8Array;
  readonly #reservation: MemoryReservation;
  /** While planning: per entry, the entry holding its delta base (`NOT_DELTA`, `NO_BASE`). */
  #base = new Uint32Array(0);
  /** While planning: per kept entry, its chain depth or a walk state. */
  #depth = new Uint8Array(0);
  objectCount = 0;
  /** Whether a stored delta is kept over a whole copy (else the previous release's choice). */
  readonly keepsDeltas: boolean;

  private constructor(
    sources: readonly CompactionSource[],
    reservation: MemoryReservation | undefined,
    keepDeltas: boolean,
  ) {
    this.sources = sources;
    this.keepsDeltas = keepDeltas;
    const firsts = [0];
    for (const s of sources) firsts.push((firsts.at(-1) as number) + s.idx.count);
    this.firsts = firsts;
    this.total = firsts.at(-1) as number;
    this.order = new Uint32Array(this.total);
    this.rank = new Uint32Array(this.total);
    this.canonical = new Uint32Array(this.total);
    this.outIndex = new Uint32Array(this.total);
    this.#flags = new Uint8Array(this.total);
    this.#reservation = reservation ?? { bytes: 0, release() {} };
  }

  static async build(
    sources: readonly CompactionSource[],
    reader: WindowReader,
    memory: MemoryBudget,
    keepDeltas: boolean,
  ): Promise<CompactionPlan> {
    if (sources.length > 0xffff) throw new RangeError(`${sources.length} sources are too many`);
    for (const source of sources) {
      if (source.keep && source.keep.size !== source.idx.count) {
        throw new RangeError(
          `the keep set of pack ${source.packId} has ${source.keep.size} positions, not ${source.idx.count}`,
        );
      }
    }
    const total = sources.reduce((n, s) => n + s.idx.count, 0);
    if (total >= DROPPED) throw new RangeError(`${total} entries are too many to compact at once`);
    const reservation = total > 0 ? await memory.reserve(total * PLAN_BYTES_PER_ENTRY) : undefined;
    const plan = new CompactionPlan(sources, reservation, keepDeltas);
    let bound: MemoryReservation | undefined;
    try {
      plan.#sortByOffset();
      plan.#exclude();
      const groups = plan.#findDuplicates();
      if (total > 0) {
        bound = await memory.reserve(total * BOUND_BYTES_PER_ENTRY);
        plan.#base = new Uint32Array(total);
        plan.#depth = new Uint8Array(total);
        await plan.#readHeaders(reader);
        plan.outIndex.fill(DROPPED);
        for (const group of groups) {
          if (keepDeltas) plan.#keepOne(group);
          else plan.#keepFirstWhole(group);
        }
        plan.#settleChains();
        plan.#boundDepth();
        for (let g = 0; g < total; g++)
          plan.canonical[g] = plan.canonical[plan.canonical[g] as number] as number;
      }
      plan.#numberOutput();
      return plan;
    } catch (error) {
      plan.release();
      throw error;
    } finally {
      plan.#base = new Uint32Array(0);
      plan.#depth = new Uint8Array(0);
      bound?.release();
    }
  }

  sourceOf(g: number): number {
    let s = 0;
    while ((this.firsts[s + 1] as number) <= g) s++;
    return s;
  }

  /** Pack offset of entry `g` in its source. */
  offsetOf(g: number, s = this.sourceOf(g)): number {
    return (this.sources[s] as CompactionSource).idx.offsetAt(g - (this.firsts[s] as number));
  }

  /** Where entry `g` ends: the next entry's offset, or the trailer. */
  endOf(g: number, s = this.sourceOf(g)): number {
    const r = (this.rank[g] as number) + 1;
    if (r < (this.firsts[s + 1] as number)) return this.offsetOf(this.order[r] as number, s);
    return (this.sources[s] as CompactionSource).packLength - PACK_TRAILER_BYTES;
  }

  /** The entry of source `s` that starts at `offset`, or -1. */
  entryAt(s: number, offset: number): number {
    let lo = this.firsts[s] as number;
    let hi = (this.firsts[s + 1] as number) - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >>> 1;
      const at = this.offsetOf(this.order[mid] as number, s);
      if (at === offset) return this.order[mid] as number;
      if (at < offset) lo = mid + 1;
      else hi = mid - 1;
    }
    return -1;
  }

  /** Some entry holding this object, or -1 when no source has it. */
  find(oid: Uint8Array): number {
    for (let s = 0; s < this.sources.length; s++) {
      const p = (this.sources[s] as CompactionSource).idx.find(oid);
      if (p >= 0) return (this.firsts[s] as number) + p;
    }
    return -1;
  }

  /** Whether entry `g` is left out by its source's keep set. */
  isExcluded(g: number): boolean {
    return ((this.#flags[g] as number) & FLAG_EXCLUDED) !== 0;
  }

  /** Whether entry `g`'s object is stored more than once. */
  isDuplicated(g: number): boolean {
    return ((this.#flags[g] as number) & FLAG_DUPLICATED) !== 0;
  }

  /** Whether entry `g` is a delta. */
  isDelta(g: number): boolean {
    return ((this.#flags[g] as number) & FLAG_DELTA) !== 0;
  }

  /** The entry written for this object, or -1 when no source writes it. */
  findKept(oid: Uint8Array): number {
    for (let s = 0; s < this.sources.length; s++) {
      const p = (this.sources[s] as CompactionSource).idx.find(oid);
      if (p < 0) continue;
      const g = (this.firsts[s] as number) + p;
      if (!this.isExcluded(g)) return this.canonical[g] as number;
    }
    return -1;
  }

  /** Whether the plan cut delta entry `g` from its chain: it is written whole. */
  isForcedWhole(g: number): boolean {
    return ((this.#flags[g] as number) & FLAG_FORCED_WHOLE) !== 0;
  }

  /** The object id of entry `g`. */
  oidOf(g: number, s = this.sourceOf(g)): Oid {
    return (this.sources[s] as CompactionSource).idx.oidAt(g - (this.firsts[s] as number));
  }

  /**
   * An entry, not left out by a keep set, holding the base object of the
   * delta at `header` in source `s`; -1 when the output does not hold it.
   * An OFS_DELTA's base is the entry at its base offset, and none when the
   * keep set leaves that entry out; a REF_DELTA's base is any copy of the
   * named object.
   */
  baseEntryOf(s: number, header: EntryHeader): number {
    if (header.kind === "ofs-delta") {
      const g = this.entryAt(s, header.baseOffset);
      if (g < 0) {
        throw new PackWriteError(
          "corrupt-source",
          `OFS_DELTA base at ${header.baseOffset} is not an entry`,
        );
      }
      return this.isExcluded(g) ? -1 : g;
    }
    if (header.kind !== "ref-delta") throw new RangeError("not a delta");
    for (let t = 0; t < this.sources.length; t++) {
      const p = (this.sources[t] as CompactionSource).idx.find(header.baseOid);
      if (p < 0) continue;
      const g = (this.firsts[t] as number) + p;
      if (!this.isExcluded(g)) return g;
    }
    return -1;
  }

  release(): void {
    this.#reservation.release();
  }

  #sortByOffset(): void {
    this.sources.forEach((source, s) => {
      const first = this.firsts[s] as number;
      const { idx, packLength } = source;
      const offsets = new Float64Array(idx.count);
      for (let p = 0; p < idx.count; p++) offsets[p] = idx.offsetAt(p);
      const positions = new Uint32Array(idx.count).map((_, p) => p);
      positions.sort((a, b) => (offsets[a] as number) - (offsets[b] as number));
      let previous = PACK_HEADER_BYTES - 1;
      positions.forEach((p, k) => {
        const offset = offsets[p] as number;
        if (offset <= previous || offset >= packLength - PACK_TRAILER_BYTES) {
          throw new PackWriteError(
            "corrupt-source",
            `pack ${source.packId}: .idx offset ${offset} is repeated or outside the pack`,
          );
        }
        previous = offset;
        this.order[first + k] = first + p;
        this.rank[first + p] = first + k;
      });
    });
    for (let g = 0; g < this.total; g++) this.canonical[g] = g;
  }

  #exclude(): void {
    this.sources.forEach((source, s) => {
      const { keep } = source;
      if (!keep) return;
      const first = this.firsts[s] as number;
      for (let p = 0; p < source.idx.count; p++) {
        if (!keep.has(p)) this.#flags[first + p] = FLAG_EXCLUDED;
      }
    });
  }

  #findDuplicates(): number[][] {
    const groups: number[][] = [];
    const tables = this.sources.map((s) => s.idx.oidTable());
    forEachOidGroup(tables, (copies) => {
      if (copies.length < 2) return;
      const group = copies
        .map((c) => (this.firsts[c.table] as number) + c.at / OID_BYTES)
        .filter((g) => !this.isExcluded(g));
      if (group.length < 2) return;
      for (const g of group) this.#flags[g] = (this.#flags[g] as number) | FLAG_DUPLICATED;
      groups.push(group);
    });
    return groups;
  }

  /** Reads every entry header: which entries are deltas, and the entry holding each delta's base. */
  async #readHeaders(reader: WindowReader): Promise<void> {
    for (let s = 0; s < this.sources.length; s++) {
      const source = this.sources[s] as CompactionSource;
      const limit = source.packLength - PACK_TRAILER_BYTES;
      for (let r = this.firsts[s] as number; r < (this.firsts[s + 1] as number); r++) {
        const g = this.order[r] as number;
        const offset = this.offsetOf(g, s);
        const length = Math.min(MAX_HEADER_BYTES, this.endOf(g, s) - offset);
        const bytes = await reader.bytes(source.packId, offset, length, limit);
        let header: EntryHeader | undefined;
        try {
          header = decodeEntryHeader(bytes, 0, offset, Number.MAX_SAFE_INTEGER);
        } catch (error) {
          throw new PackWriteError("corrupt-source", `entry header: ${(error as Error).message}`);
        }
        if (header === undefined)
          throw new PackWriteError("corrupt-source", "entry header is truncated");
        if (header.kind !== "ofs-delta" && header.kind !== "ref-delta") {
          this.#base[g] = NOT_DELTA;
          continue;
        }
        const ref = header.kind === "ref-delta" ? FLAG_REF : 0;
        this.#flags[g] = (this.#flags[g] as number) | FLAG_DELTA | ref;
        const base = this.baseEntryOf(s, header);
        this.#base[g] = base < 0 ? NO_BASE : base;
      }
    }
  }

  #storedBytes(g: number): number {
    return this.endOf(g) - this.offsetOf(g);
  }

  /** Keeps the first whole copy in output order, else the first copy. */
  #keepFirstWhole(group: readonly number[]): void {
    let kept = -1;
    for (const g of group) {
      if (
        kept < 0 ||
        (!this.isDelta(g) && this.isDelta(kept)) ||
        (this.isDelta(g) === this.isDelta(kept) &&
          (this.rank[g] as number) < (this.rank[kept] as number))
      )
        kept = g;
    }
    for (const g of group) this.canonical[g] = kept;
  }

  /**
   * Keeps the smallest usable copy (a whole one, or a delta whose base the
   * output holds), the earliest in output order on a tie; the first copy
   * when none is usable (it is then written whole). A kept delta notes its
   * object's smallest whole copy in `outIndex`, the fallback when a cut
   * needs it.
   */
  #keepOne(group: readonly number[]): void {
    let kept = -1;
    let whole = -1;
    const better = (g: number, than: number) => {
      if (than < 0) return true;
      const a = this.#storedBytes(g);
      const b = this.#storedBytes(than);
      return a < b || (a === b && (this.rank[g] as number) < (this.rank[than] as number));
    };
    for (const g of group) {
      const delta = this.isDelta(g);
      if (!delta && better(g, whole)) whole = g;
      if ((!delta || this.#base[g] !== NO_BASE) && better(g, kept)) kept = g;
    }
    if (kept < 0) {
      for (const g of group)
        if (kept < 0 || (this.rank[g] as number) < (this.rank[kept] as number)) kept = g;
    }
    for (const g of group) this.canonical[g] = kept;
    if (this.isDelta(kept) && whole >= 0) this.outIndex[kept] = whole;
  }

  /** The kept entry of entry `g`'s object, while cuts may still redirect a kept copy. */
  #keptOf(g: number): number {
    return this.canonical[this.canonical[g] as number] as number;
  }

  #isNode(g: number): boolean {
    return !this.isExcluded(g) && this.#keptOf(g) === g;
  }

  /** The kept entry a kept entry's delta is written against, or -1 when it is written whole. */
  #parent(g: number): number {
    if (!this.isDelta(g) || this.isForcedWhole(g)) return -1;
    const base = this.#base[g] as number;
    if (base === NO_BASE) return -1;
    const kept = this.#keptOf(base);
    if (this.keepsDeltas || !this.isDelta(kept)) return kept;
    // The previous release's rules (compact.ts `#sameBase`): a REF_DELTA
    // only against an object stored once, an OFS_DELTA against its own base.
    const ref = ((this.#flags[g] as number) & FLAG_REF) !== 0;
    return (ref ? this.isDuplicated(kept) : kept !== base) ? -1 : kept;
  }

  /** Cuts kept entry `g` from its chain: its whole copy is kept instead, or it is written whole. */
  #cut(g: number): void {
    const whole = this.outIndex[g] as number;
    if (whole !== DROPPED) {
      this.canonical[g] = whole;
      this.canonical[whole] = whole;
      this.#depth[whole] = 0;
      this.outIndex[g] = DROPPED;
    } else {
      this.#flags[g] = (this.#flags[g] as number) | FLAG_FORCED_WHOLE;
      this.#depth[g] = 0;
    }
  }

  /**
   * Gives every kept entry its chain depth, cutting each cycle where it
   * finds one (at a member with a whole copy when there is one). Depths
   * are exact when set; later cuts only lower them.
   */
  #settleChains(): void {
    const depth = this.#depth;
    depth.fill(UNKNOWN);
    for (let r = 0; r < this.total; r++) {
      const v = this.order[r] as number;
      if (depth[v] !== UNKNOWN || !this.#isNode(v)) continue;
      while (this.#isNode(v)) {
        let u = v;
        let rooted = false;
        for (;;) {
          if (depth[u] !== UNKNOWN) break;
          depth[u] = ON_PATH;
          const p = this.#parent(u);
          if (p < 0) {
            rooted = true;
            break;
          }
          u = p;
        }
        if (!rooted && depth[u] === ON_PATH) {
          // A cycle through `u`: unmark the walk, cut one member, walk again.
          for (let x = v; depth[x] === ON_PATH; x = this.#parent(x)) depth[x] = UNKNOWN;
          let cut = u;
          let x = u;
          do {
            if (this.outIndex[x] !== DROPPED) {
              cut = x;
              break;
            }
            x = this.#parent(x);
          } while (x !== u);
          this.#cut(cut);
          continue;
        }
        // The walk ends at a root (`u`, on the path) or at a settled entry.
        let length = 0;
        for (let x = v; ; x = this.#parent(x)) {
          if (x === u && !rooted) break;
          length++;
          if (x === u) break;
        }
        let d = rooted ? length - 1 : (depth[u] as number) + length;
        for (let x = v; length > 0; x = this.#parent(x), length--, d--) {
          depth[x] = Math.min(d, DEPTH_CAP);
        }
        break;
      }
    }
  }

  /**
   * Cuts every chain longer than `MAX_DELTA_DEPTH`, shallowest first. For an
   * entry too deep, the cut is the furthest of its nearest
   * `MAX_DELTA_DEPTH` ancestors that has a whole copy, else the furthest
   * one (written whole).
   */
  #boundDepth(): void {
    const deep: number[] = [];
    for (let r = 0; r < this.total; r++) {
      const g = this.order[r] as number;
      const d = this.#depth[g] as number;
      if (d > MAX_DELTA_DEPTH && d <= DEPTH_CAP && this.#isNode(g)) deep.push(g);
    }
    deep.sort((a, b) => (this.#depth[a] as number) - (this.#depth[b] as number));
    const chain = new Uint32Array(MAX_DELTA_DEPTH + 1);
    for (const g of deep) {
      if (!this.#isNode(g)) continue;
      let n = 0;
      let x = g;
      while (x >= 0 && n <= MAX_DELTA_DEPTH) {
        chain[n++] = x;
        x = this.#parent(x);
      }
      if (x < 0) continue;
      let cut = chain[MAX_DELTA_DEPTH] as number;
      for (let j = MAX_DELTA_DEPTH; j >= 0; j--) {
        if (this.outIndex[chain[j] as number] !== DROPPED) {
          cut = chain[j] as number;
          break;
        }
      }
      this.#cut(cut);
    }
  }

  #numberOutput(): void {
    let k = 0;
    for (let r = 0; r < this.total; r++) {
      const g = this.order[r] as number;
      this.outIndex[g] = this.canonical[g] === g && !this.isExcluded(g) ? k++ : DROPPED;
    }
    this.objectCount = k;
  }
}
