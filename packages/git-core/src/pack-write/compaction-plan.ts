import { BitSet } from "../graph/bitset.js";
import { Sha1 } from "../hash/sha1.js";
import { OID_BYTES } from "../object/oid.js";
import { decodeEntryHeader, PACK_HEADER_BYTES, PACK_TRAILER_BYTES } from "../pack/entry-header.js";
import type { PackIdx } from "../pack/idx-read.js";
import type { MemoryBudget, MemoryReservation } from "../ports/memory-budget.js";
import type { PackId } from "../ports/pack-store.js";
import { PackWriteError } from "./errors.js";
import { forEachOidGroup } from "./oid-merge.js";
import { MAX_DELTA_DEPTH } from "./pack-builder.js";
import type { WindowReader } from "./window-reader.js";

/*
 * Which entries a compaction copies, and in what order. Every source entry
 * gets a global number `g` (source by source, in `.idx` position order).
 * The output is the sources in order, each in pack-offset order, so a
 * source's entries stay contiguous and their OFS_DELTA distances stay
 * valid.
 *
 * An object stored more than once is written once. The copy kept is the
 * first whole copy in output order, or the first copy when every copy is a
 * delta. Entry kinds and delta bases are not in the `.idx`, so the header
 * of every entry not left out is read first: one range read per window of
 * every source.
 *
 * The plan is a pure function of the sources. What the header pass found
 * (which entries are deltas, which deltas are cut) can be saved
 * (`serialize`) and given back to a resumed compaction (`restore`), which
 * then reads no source; without it, the plan is computed again.
 *
 * The header pass can also run in steps (`open`, `readHeaders` with a stop
 * check, `complete`): a step stops before a range read when told to, and
 * what it read so far (each read entry's kind and delta base) can be saved
 * (`saveProgress`) and continued from (`reopen`) without reading it again.
 * The plan it completes is the one `build` makes.
 *
 * The output's delta chains can be longer than any source's: a thin pack's
 * REF_DELTA copied onto a chain in another source adds to it. A delta that
 * would end more than `MAX_DELTA_DEPTH` deep is cut: written whole, which
 * starts its chain again.
 *
 * A source may carry a keep set: then only its entries whose `.idx`
 * position is set are written, and the others count as absent (they are
 * never a kept copy of a duplicated object).
 *
 * A plan built with `keepDeltas` keeps instead each duplicated object's
 * smallest usable copy (a whole one, or a delta whose base the output
 * holds), and copies every delta against its base object's kept copy,
 * whichever copy that is. Kept deltas can then form a cycle across sources,
 * and chains longer than any source's. A cycle is broken at a member that
 * has a whole copy (that copy is kept instead), else by writing one member
 * whole. A delta that would end `MAX_DELTA_DEPTH + 1` deep switches its
 * nearest ancestor within `MAX_DELTA_DEPTH` deltas that has a whole copy to
 * that copy, else is written whole itself. Such a plan cannot be saved.
 */

/** Not written: another copy of the same object is. */
export const DROPPED = 0xffffffff;
const FLAG_DUPLICATED = 1;
const FLAG_DELTA = 2;
/** Left out by the source's keep set. */
const FLAG_EXCLUDED = 4;
/** A REF_DELTA (else an OFS_DELTA, when `FLAG_DELTA` is set). */
const FLAG_REF = 8;
/** Written whole: copied as a delta, its chain would pass `MAX_DELTA_DEPTH`. */
const FLAG_CUT = 16;
/** Plan arrays per entry: order, rank, canonical, output index (4 each) and flags (1). */
const PLAN_BYTES_PER_ENTRY = 17;
/** Held while planning: each entry's delta base (4) and output chain depth (1). */
const CHAIN_BYTES_PER_ENTRY = 5;
/** `links` of a whole entry, or of a REF_DELTA whose base no source writes. */
const NO_BASE = 0xffffffff;
/** `#cut` walk states besides a depth (at most `MAX_DELTA_DEPTH`). */
const UNWALKED = 255;
const ON_WALK = 254;
/** Enough for any entry header (type and size, plus a 20-byte base oid). */
const MAX_HEADER_BYTES = 32;

/*
 * Saved plan: "FPCP", version (1 byte), source count (2 bytes), then per
 * source its pack id (26 ASCII bytes), length (8-byte float) and entry
 * count (4 bytes), then the object count (4 bytes), then three bit sets
 * over the global numbers (`BitSet.toBytes`): left out by a keep set, a
 * delta, cut. Then the SHA-1 of everything before it: a cut bit lost in
 * storage cannot be told from the indexes, and would write a chain the
 * reader refuses.
 */
const PLAN_MAGIC = [0x46, 0x50, 0x43, 0x50]; // "FPCP"
const PLAN_VERSION = 1;
const PLAN_SOURCES_AT = 7;
const PLAN_PACK_ID_BYTES = 26;
const PLAN_SOURCE_BYTES = PLAN_PACK_ID_BYTES + 8 + 4;
const PLAN_CHECKSUM_BYTES = 20;

/*
 * Saved header pass in progress: "FPCQ", version (1 byte), then the
 * sources as in a saved plan, then the output rank of the next entry to
 * read (4 bytes), three bit sets over the global numbers (left out by a
 * keep set, a delta, a REF_DELTA), the delta base entry of each delta in
 * global order (4 bytes each, `NO_BASE` for a REF_DELTA no source writes),
 * and the SHA-1 of everything before it.
 */
const PROGRESS_MAGIC = [0x46, 0x50, 0x43, 0x51]; // "FPCQ"
const PROGRESS_VERSION = 1;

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
  /** Whether each duplicated object keeps its smallest usable copy (see the file comment). */
  readonly keepsDeltas: boolean;
  objectCount = 0;
  #pass: HeaderPass | undefined;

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
    keepDeltas = false,
  ): Promise<CompactionPlan> {
    const plan = await CompactionPlan.open(sources, memory, keepDeltas);
    try {
      await plan.readHeaders(reader);
      plan.complete();
      return plan;
    } catch (error) {
      plan.release();
      throw error;
    }
  }

  /** A plan whose header pass has not begun: `readHeaders`, then `complete`. */
  static async open(
    sources: readonly CompactionSource[],
    memory: MemoryBudget,
    keepDeltas = false,
  ): Promise<CompactionPlan> {
    const plan = await CompactionPlan.#allocate(sources, memory, keepDeltas);
    const total = plan.total;
    try {
      const chains = total > 0 ? await memory.reserve(total * CHAIN_BYTES_PER_ENTRY) : undefined;
      plan.#pass = { groups: [], links: new Uint32Array(total).fill(NO_BASE), chains, next: 0 };
      plan.#sortByOffset();
      plan.#exclude();
      plan.#pass.groups = plan.#findDuplicates();
      return plan;
    } catch (error) {
      plan.release();
      throw error;
    }
  }

  /**
   * The header pass `saveProgress` saved for these sources, continued
   * without reading them. Throws `bad-checkpoint` when it is not one for
   * these sources (pack ids, lengths, entry counts and keep sets) or is
   * malformed.
   */
  static async reopen(
    sources: readonly CompactionSource[],
    saved: Uint8Array,
    memory: MemoryBudget,
  ): Promise<CompactionPlan> {
    const decoded = await memory.reserve(Math.max(1, saved.length));
    let plan: CompactionPlan | undefined;
    try {
      const progress = readSavedProgress(saved, sources);
      plan = await CompactionPlan.open(sources, memory, false);
      plan.#applySavedProgress(progress);
      return plan;
    } catch (error) {
      plan?.release();
      throw error;
    } finally {
      decoded.release();
    }
  }

  /** Whether every header the plan needs is read: `complete` may be called. */
  get headersRead(): boolean {
    const pass = this.#pass;
    return pass === undefined || pass.next >= this.total;
  }

  /** Decides which copies are written once every header is read; the plan is then usable. */
  complete(): void {
    const pass = this.#pass;
    if (pass === undefined) return;
    if (pass.next < this.total) throw new Error("the compaction plan's header pass is not done");
    const { groups, links } = pass;
    if (this.keepsDeltas) {
      this.outIndex.fill(DROPPED);
      for (const group of groups) this.#keepSmallest(group, links);
      this.#settleChains(links);
      for (let g = 0; g < this.total; g++) {
        this.canonical[g] = this.canonical[this.canonical[g] as number] as number;
      }
      this.#numberOutput();
    } else {
      for (const group of groups) this.#keepOne(group);
      this.#numberOutput();
      this.#cut(links);
    }
    pass.chains?.release();
    this.#pass = undefined;
  }

  /** What the header pass read so far, for `reopen`. Throws for a plan that keeps deltas. */
  saveProgress(): Uint8Array {
    if (this.keepsDeltas) throw new Error("a compaction plan that keeps deltas cannot be saved");
    const pass = this.#pass;
    if (pass === undefined) throw new Error("the compaction plan is complete");
    const total = this.total;
    const excluded = new BitSet(total);
    const delta = new BitSet(total);
    const ref = new BitSet(total);
    const links: number[] = [];
    for (let g = 0; g < total; g++) {
      if (this.isExcluded(g)) excluded.set(g);
      if (!this.isKnownDelta(g)) continue;
      delta.set(g);
      if ((this.#flags[g] as number) & FLAG_REF) ref.set(g);
      links.push(pass.links[g] as number);
    }
    const nextAt = PLAN_SOURCES_AT + this.sources.length * PLAN_SOURCE_BYTES;
    const setsAt = nextAt + 4;
    const linksAt = setsAt + 3 * excluded.byteLength;
    const checksumAt = linksAt + 4 * links.length;
    const out = new Uint8Array(checksumAt + PLAN_CHECKSUM_BYTES);
    const view = new DataView(out.buffer);
    out.set(PROGRESS_MAGIC);
    out[4] = PROGRESS_VERSION;
    this.#writeSources(out, view);
    view.setUint32(nextAt, pass.next);
    [excluded, delta, ref].forEach((set, i) => {
      out.set(set.toBytes(), setsAt + i * set.byteLength);
    });
    links.forEach((link, i) => {
      view.setUint32(linksAt + 4 * i, link);
    });
    out.set(checksum(out.subarray(0, checksumAt)), checksumAt);
    return out;
  }

  /**
   * The plan `serialize` saved for these sources, without reading them.
   * Throws `bad-checkpoint` when the saved plan is not one for these
   * sources (pack ids, lengths, entry counts and keep sets) or is malformed.
   */
  static async restore(
    sources: readonly CompactionSource[],
    saved: Uint8Array,
    memory: MemoryBudget,
  ): Promise<CompactionPlan> {
    const decoded = await memory.reserve(Math.max(1, saved.length));
    let plan: CompactionPlan | undefined;
    try {
      const sets = readSavedPlan(saved, sources);
      plan = await CompactionPlan.#allocate(sources, memory, false);
      plan.#sortByOffset();
      plan.#exclude();
      const groups = plan.#findDuplicates();
      plan.#applySavedDeltas(sets);
      for (const group of groups) plan.#keepOne(group);
      plan.#numberOutput();
      plan.#applySavedCuts(sets);
      return plan;
    } catch (error) {
      plan?.release();
      throw error;
    } finally {
      decoded.release();
    }
  }

  /** The header pass's results, for `restore`. Throws for a plan that keeps deltas. */
  serialize(): Uint8Array {
    if (this.keepsDeltas) throw new Error("a compaction plan that keeps deltas cannot be saved");
    if (this.#pass !== undefined) throw new Error("the compaction plan is not complete");
    const total = this.total;
    const excluded = new BitSet(total);
    const delta = new BitSet(total);
    const cut = new BitSet(total);
    for (let g = 0; g < total; g++) {
      if (this.isExcluded(g)) excluded.set(g);
      if (this.isKnownDelta(g)) delta.set(g);
      if (this.isCut(g)) cut.set(g);
    }
    const setsAt = PLAN_SOURCES_AT + this.sources.length * PLAN_SOURCE_BYTES + 4;
    const checksumAt = setsAt + 3 * excluded.byteLength;
    const out = new Uint8Array(checksumAt + PLAN_CHECKSUM_BYTES);
    const view = new DataView(out.buffer);
    out.set(PLAN_MAGIC);
    out[4] = PLAN_VERSION;
    this.#writeSources(out, view);
    view.setUint32(setsAt - 4, this.objectCount);
    [excluded, delta, cut].forEach((set, i) => {
      out.set(set.toBytes(), setsAt + i * set.byteLength);
    });
    out.set(checksum(out.subarray(0, checksumAt)), checksumAt);
    return out;
  }

  #writeSources(out: Uint8Array, view: DataView): void {
    view.setUint16(5, this.sources.length);
    this.sources.forEach((s, i) => {
      const at = PLAN_SOURCES_AT + i * PLAN_SOURCE_BYTES;
      for (let c = 0; c < PLAN_PACK_ID_BYTES; c++) out[at + c] = s.packId.charCodeAt(c);
      view.setFloat64(at + PLAN_PACK_ID_BYTES, s.packLength);
      view.setUint32(at + PLAN_PACK_ID_BYTES + 8, s.idx.count);
    });
  }

  static async #allocate(
    sources: readonly CompactionSource[],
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
    return new CompactionPlan(sources, reservation, keepDeltas);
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

  /** Whether entry `g` is left out by its source's keep set. */
  isExcluded(g: number): boolean {
    return ((this.#flags[g] as number) & FLAG_EXCLUDED) !== 0;
  }

  isDuplicated(g: number): boolean {
    return ((this.#flags[g] as number) & FLAG_DUPLICATED) !== 0;
  }

  /** Whether entry `g` is a delta (excluded entries are not read: false). */
  isKnownDelta(g: number): boolean {
    return ((this.#flags[g] as number) & FLAG_DELTA) !== 0;
  }

  /** Whether delta `g` is written whole so that no chain passes `MAX_DELTA_DEPTH`. */
  isCut(g: number): boolean {
    return ((this.#flags[g] as number) & FLAG_CUT) !== 0;
  }

  /**
   * The entry written as the base of the OFS_DELTA whose base is entry `b`
   * (its kept copy), or -1 when the delta must be written whole: the keep
   * set leaves `b` out, or `b`'s object is kept as another copy that is
   * itself a delta, which could close a cycle across sources.
   */
  keptOfsBase(b: number): number {
    if (this.isExcluded(b)) return -1;
    const kept = this.canonical[b] as number;
    return kept !== b && this.isKnownDelta(kept) ? -1 : kept;
  }

  /**
   * The entry written as the base of a REF_DELTA against `oid`, or -1 when
   * the delta must be written whole: no source writes the object, or it is
   * stored more than once and its kept copy is a delta. Stored once, the
   * base is the copy the delta was resolved against.
   */
  keptRefBase(oid: Uint8Array): number {
    return this.#keptRefBase(this.findKept(oid));
  }

  #keptRefBase(kept: number): number {
    if (kept < 0) return -1;
    return this.isDuplicated(kept) && this.isKnownDelta(kept) ? -1 : kept;
  }

  release(): void {
    this.#reservation.release();
    this.#pass?.chains?.release();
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
            source.packId,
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
      for (const g of group) this.#flags[g] = FLAG_DUPLICATED;
      groups.push(group);
    });
    return groups;
  }

  /**
   * Reads, in output order, the header of every entry not left out that is
   * not read yet: its kind, and in the pass's `links` the entry its delta
   * names (an OFS_DELTA's base entry; a REF_DELTA's first copy the keep
   * sets include, `NO_BASE` when no source writes one). Before a header
   * that needs a range read, stops when `stop` returns true. Returns
   * whether every header is read.
   */
  async readHeaders(reader: WindowReader, stop?: () => boolean): Promise<boolean> {
    const pass = this.#pass;
    if (pass === undefined) return true;
    const { links } = pass;
    let s = 0;
    for (; pass.next < this.total; pass.next++) {
      const r = pass.next;
      while ((this.firsts[s + 1] as number) <= r) s++;
      const g = this.order[r] as number;
      if (this.isExcluded(g)) continue;
      const source = this.sources[s] as CompactionSource;
      const offset = this.offsetOf(g, s);
      const length = Math.min(MAX_HEADER_BYTES, this.endOf(g, s) - offset);
      if (stop && !reader.holds(source.packId, offset, length) && stop()) return false;
      const limit = source.packLength - PACK_TRAILER_BYTES;
      const bytes = await reader.bytes(source.packId, offset, length, limit);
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
        throw new PackWriteError("corrupt-source", "entry header is truncated", source.packId);
      if (header.kind === "ofs-delta") {
        const b = this.entryAt(s, header.baseOffset);
        if (b < 0) {
          throw new PackWriteError(
            "corrupt-source",
            `OFS_DELTA base at ${header.baseOffset} is not an entry`,
            source.packId,
          );
        }
        this.#flags[g] = (this.#flags[g] as number) | FLAG_DELTA;
        links[g] = b;
      } else if (header.kind === "ref-delta") {
        this.#flags[g] = (this.#flags[g] as number) | FLAG_DELTA | FLAG_REF;
        const first = this.findKept(header.baseOid);
        links[g] = first < 0 ? NO_BASE : first;
      }
    }
    return true;
  }

  /**
   * Flags the deltas to write whole so that no output chain holds more than
   * `MAX_DELTA_DEPTH` deltas. An entry's output base follows the copy rules
   * (`keptOfsBase`, `keptRefBase`); walking down a chain, the delta that
   * would be one past the limit is cut and its chain starts again at 0.
   */
  #cut(links: Uint32Array): void {
    const depth = new Uint8Array(this.total).fill(UNWALKED);
    const path: number[] = [];
    for (let r = 0; r < this.total; r++) {
      let at = this.order[r] as number;
      if (this.outIndex[at] === DROPPED) continue;
      while (depth[at] === UNWALKED) {
        const base = this.#outputBase(at, links);
        if (base < 0) {
          depth[at] = 0;
          break;
        }
        depth[at] = ON_WALK;
        path.push(at);
        at = base;
      }
      if (depth[at] === ON_WALK) {
        throw new PackWriteError("corrupt-source", "the sources' deltas form a cycle");
      }
      let d = depth[at] as number;
      for (let e = path.pop(); e !== undefined; e = path.pop()) {
        d++;
        if (d > MAX_DELTA_DEPTH) {
          this.#flags[e] = (this.#flags[e] as number) | FLAG_CUT;
          d = 0;
        }
        depth[e] = d;
      }
    }
  }

  /** The written entry that written entry `g` is a delta of, or -1 when it is written whole. */
  #outputBase(g: number, links: Uint32Array): number {
    if (!this.isKnownDelta(g)) return -1;
    const link = links[g] as number;
    if ((this.#flags[g] as number) & FLAG_REF) {
      return this.#keptRefBase(link === NO_BASE ? -1 : (this.canonical[link] as number));
    }
    return this.keptOfsBase(link);
  }

  #applySavedProgress(saved: SavedProgress): void {
    const pass = this.#pass as HeaderPass;
    if (saved.next > this.total) throw badProgress("it reads past the last entry");
    let d = 0;
    for (let s = 0; s < this.sources.length; s++) {
      const first = this.firsts[s] as number;
      const end = this.firsts[s + 1] as number;
      for (let g = first; g < end; g++) {
        const excluded = this.isExcluded(g);
        if (saved.excluded.has(g) !== excluded) throw badProgress("it is for other keep sets");
        const isRef = saved.ref.has(g);
        if (!saved.delta.has(g)) {
          if (isRef) throw badProgress("a REF_DELTA is not a delta");
          continue;
        }
        if (excluded || (this.rank[g] as number) >= saved.next)
          throw badProgress("an entry not read is a delta");
        const link = saved.links[d++] as number;
        if (isRef ? link !== NO_BASE && link >= this.total : link < first || link >= end)
          throw badProgress("a delta's base is not an entry");
        this.#flags[g] = (this.#flags[g] as number) | FLAG_DELTA | (isRef ? FLAG_REF : 0);
        pass.links[g] = link;
      }
    }
    pass.next = saved.next;
  }

  #applySavedDeltas(sets: SavedSets): void {
    for (let g = 0; g < this.total; g++) {
      const excluded = this.isExcluded(g);
      if (sets.excluded.has(g) !== excluded) throw badPlan("it is for other keep sets");
      if (!sets.delta.has(g)) continue;
      if (excluded) throw badPlan("an entry left out is a delta");
      this.#flags[g] = (this.#flags[g] as number) | FLAG_DELTA;
    }
  }

  #applySavedCuts(sets: SavedSets): void {
    if (sets.objectCount !== this.objectCount) throw badPlan("it is for another object count");
    for (let g = 0; g < this.total; g++) {
      if (!sets.cut.has(g)) continue;
      if (this.outIndex[g] === DROPPED || !this.isKnownDelta(g)) {
        throw badPlan("it cuts an entry that is not a delta written");
      }
      this.#flags[g] = (this.#flags[g] as number) | FLAG_CUT;
    }
  }

  #keepOne(group: readonly number[]): void {
    let kept = -1;
    for (const g of group) {
      if (kept < 0) {
        kept = g;
        continue;
      }
      const whole = !this.isKnownDelta(g);
      const keptWhole = !this.isKnownDelta(kept);
      if (
        (whole && !keptWhole) ||
        (whole === keptWhole && (this.rank[g] as number) < (this.rank[kept] as number))
      ) {
        kept = g;
      }
    }
    for (const g of group) this.canonical[g] = kept;
  }

  #storedBytes(g: number): number {
    return this.endOf(g) - this.offsetOf(g);
  }

  #hasUsableBase(g: number, links: Uint32Array): boolean {
    const link = links[g] as number;
    if ((this.#flags[g] as number) & FLAG_REF) return link !== NO_BASE;
    return !this.isExcluded(link);
  }

  // Until the plan is built, `outIndex` of a kept delta holds its object's
  // smallest whole copy, or `DROPPED` when it has none.
  #keepSmallest(group: readonly number[], links: Uint32Array): void {
    let kept = -1;
    let whole = -1;
    const smaller = (g: number, than: number) => {
      if (than < 0) return true;
      const a = this.#storedBytes(g);
      const b = this.#storedBytes(than);
      return a < b || (a === b && (this.rank[g] as number) < (this.rank[than] as number));
    };
    for (const g of group) {
      const delta = this.isKnownDelta(g);
      if (!delta && smaller(g, whole)) whole = g;
      if ((!delta || this.#hasUsableBase(g, links)) && smaller(g, kept)) kept = g;
    }
    if (kept < 0) {
      for (const g of group) {
        if (kept < 0 || (this.rank[g] as number) < (this.rank[kept] as number)) kept = g;
      }
    }
    for (const g of group) this.canonical[g] = kept;
    if (whole >= 0 && this.isKnownDelta(kept)) this.outIndex[kept] = whole;
  }

  #keptOf(g: number): number {
    return this.canonical[this.canonical[g] as number] as number;
  }

  #isKept(g: number): boolean {
    return !this.isExcluded(g) && this.#keptOf(g) === g;
  }

  #keptBase(g: number, links: Uint32Array): number {
    if (!this.isKnownDelta(g) || this.isCut(g) || !this.#hasUsableBase(g, links)) return -1;
    return this.#keptOf(links[g] as number);
  }

  #switchToWhole(g: number): boolean {
    const whole = this.outIndex[g] as number;
    if (whole === DROPPED || !this.#isKept(g)) return false;
    this.canonical[g] = whole;
    this.canonical[whole] = whole;
    this.outIndex[g] = DROPPED;
    return true;
  }

  #settleChains(links: Uint32Array): void {
    const depth = new Uint8Array(this.total).fill(UNWALKED);
    const path: number[] = [];
    for (let r = 0; r < this.total; r++) {
      const start = this.order[r] as number;
      let at = start;
      while (this.#isKept(start)) {
        while (depth[at] === UNWALKED) {
          const base = this.#keptBase(at, links);
          if (base < 0) {
            depth[at] = 0;
            break;
          }
          depth[at] = ON_WALK;
          path.push(at);
          at = base;
        }
        if (depth[at] !== ON_WALK) break;
        const cycle = path.slice(path.indexOf(at));
        if (!cycle.some((e) => this.#switchToWhole(e))) {
          this.#flags[at] = (this.#flags[at] as number) | FLAG_CUT;
        }
        for (const e of path) depth[e] = UNWALKED;
        path.length = 0;
        at = start;
      }
      if (!this.#isKept(start)) continue;
      let d = depth[at] as number;
      for (let e = path.pop(); e !== undefined; e = path.pop()) {
        d = d + 1 > MAX_DELTA_DEPTH ? this.#shorten(e, links, depth) : d + 1;
        depth[e] = d;
      }
    }
  }

  // Delta `e` would end one past `MAX_DELTA_DEPTH`. Every ancestor has a
  // depth, which may be more than its chain's own since an ancestor of it
  // was switched to a whole copy. Returns `e`'s depth.
  #shorten(e: number, links: Uint32Array, depth: Uint8Array): number {
    const chain = [e];
    let x = this.#keptBase(e, links);
    for (; x >= 0 && chain.length <= MAX_DELTA_DEPTH; x = this.#keptBase(x, links)) chain.push(x);
    if (x < 0) {
      // The chain's root is in reach, at most `MAX_DELTA_DEPTH` deltas up.
      const top = chain.length - 1;
      for (const [j, y] of chain.entries()) depth[y] = top - j;
      return top;
    }
    const k = chain.findIndex((x) => this.#switchToWhole(x));
    if (k < 0) {
      this.#flags[e] = (this.#flags[e] as number) | FLAG_CUT;
      return 0;
    }
    depth[this.canonical[chain[k] as number] as number] = 0;
    for (let j = k - 1; j > 0; j--) depth[chain[j] as number] = k - j;
    return k;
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

interface HeaderPass {
  /** Each object stored more than once: its copies the keep sets include. */
  groups: number[][];
  readonly links: Uint32Array;
  readonly chains: MemoryReservation | undefined;
  /** Output rank of the next entry to read. */
  next: number;
}

interface SavedProgress {
  readonly next: number;
  readonly excluded: BitSet;
  readonly delta: BitSet;
  readonly ref: BitSet;
  readonly links: Uint32Array;
}

interface SavedSets {
  readonly objectCount: number;
  readonly excluded: BitSet;
  readonly delta: BitSet;
  readonly cut: BitSet;
}

const badPlan = (why: string) => new PackWriteError("bad-checkpoint", `the saved plan: ${why}`);
const badProgress = (why: string) =>
  new PackWriteError("bad-checkpoint", `the saved planning progress: ${why}`);

const checksum = (bytes: Uint8Array) =>
  new Sha1({ detectCollisions: false }).update(bytes).digest();

/**
 * Checks a saved plan or planning progress names these sources, after its
 * magic and version, and that it holds `after` bytes past them. Returns
 * where they end and the entry total.
 */
function readSavedSources(
  saved: Uint8Array,
  sources: readonly CompactionSource[],
  format: { magic: readonly number[]; version: number; what: string; after: number },
  bad: (why: string) => PackWriteError,
): { view: DataView; end: number; total: number } {
  if (saved.length < PLAN_SOURCES_AT || format.magic.some((b, i) => saved[i] !== b)) {
    throw bad(`not ${format.what}`);
  }
  if (saved[4] !== format.version) throw bad(`version ${saved[4]} is not supported`);
  const view = new DataView(saved.buffer, saved.byteOffset, saved.byteLength);
  if (view.getUint16(5) !== sources.length) throw bad("it is for other sources");
  const end = PLAN_SOURCES_AT + sources.length * PLAN_SOURCE_BYTES;
  if (saved.length < end + format.after) throw bad("it is truncated");
  let total = 0;
  sources.forEach((s, i) => {
    const at = PLAN_SOURCES_AT + i * PLAN_SOURCE_BYTES;
    const id = String.fromCharCode(...saved.subarray(at, at + PLAN_PACK_ID_BYTES));
    if (
      id !== s.packId ||
      view.getFloat64(at + PLAN_PACK_ID_BYTES) !== s.packLength ||
      view.getUint32(at + PLAN_PACK_ID_BYTES + 8) !== s.idx.count
    ) {
      throw bad("it is for other sources");
    }
    total += s.idx.count;
  });
  return { view, end, total };
}

function readSavedPlan(saved: Uint8Array, sources: readonly CompactionSource[]): SavedSets {
  const { view, end, total } = readSavedSources(
    saved,
    sources,
    { magic: PLAN_MAGIC, version: PLAN_VERSION, what: "a compaction plan", after: 4 },
    badPlan,
  );
  const setsAt = end + 4;
  const setBytes = Math.ceil(total / 32) * 4;
  const checksumAt = setsAt + 3 * setBytes;
  if (saved.length !== checksumAt + PLAN_CHECKSUM_BYTES) throw badPlan("it has the wrong length");
  const expected = checksum(saved.subarray(0, checksumAt));
  if (expected.some((b, i) => saved[checksumAt + i] !== b)) throw badPlan("its checksum differs");
  const set = (i: number) => {
    try {
      return BitSet.fromBytes(
        total,
        saved.subarray(setsAt + i * setBytes, setsAt + (i + 1) * setBytes),
      );
    } catch (error) {
      throw badPlan((error as Error).message);
    }
  };
  return {
    objectCount: view.getUint32(setsAt - 4),
    excluded: set(0),
    delta: set(1),
    cut: set(2),
  };
}

function readSavedProgress(saved: Uint8Array, sources: readonly CompactionSource[]): SavedProgress {
  const { view, end, total } = readSavedSources(
    saved,
    sources,
    {
      magic: PROGRESS_MAGIC,
      version: PROGRESS_VERSION,
      what: "a compaction plan's progress",
      after: 4,
    },
    badProgress,
  );
  const setsAt = end + 4;
  const setBytes = Math.ceil(total / 32) * 4;
  const linksAt = setsAt + 3 * setBytes;
  if (saved.length < linksAt + PLAN_CHECKSUM_BYTES) throw badProgress("it is truncated");
  const set = (i: number) => {
    try {
      return BitSet.fromBytes(
        total,
        saved.subarray(setsAt + i * setBytes, setsAt + (i + 1) * setBytes),
      );
    } catch (error) {
      throw badProgress((error as Error).message);
    }
  };
  const delta = set(1);
  const deltas = delta.count();
  const checksumAt = linksAt + 4 * deltas;
  if (saved.length !== checksumAt + PLAN_CHECKSUM_BYTES)
    throw badProgress("it has the wrong length");
  const expected = checksum(saved.subarray(0, checksumAt));
  if (expected.some((b, i) => saved[checksumAt + i] !== b))
    throw badProgress("its checksum differs");
  const links = new Uint32Array(deltas);
  for (let i = 0; i < deltas; i++) links[i] = view.getUint32(linksAt + 4 * i);
  return { next: view.getUint32(end), excluded: set(0), delta, ref: set(2), links };
}
