import type { OidTable } from "../graph/oid-table.js";
import type { Oid } from "../object/oid.js";
import { decodeEntryHeader, type EntryHeader, PACK_TRAILER_BYTES } from "../pack/entry-header.js";
import { PackError } from "../pack/errors.js";
import { inflateEntry, maxCompressedBytes, NeedMoreInput } from "../pack/inflate.js";
import { DEFAULT_PACK_LIMITS } from "../pack/parse.js";
import { entryTablePeakBytes } from "../pack-write/entry-table.js";
import {
  DEFAULT_PACK_CHUNK_BYTES,
  GIT_MAX_DELTA_DEPTH,
  MAX_DELTA_DEPTH,
  PackBuilder,
  type PackSink,
  packBuilderPeakBytes,
} from "../pack-write/pack-builder.js";
import type { HasherFactory } from "../ports/hasher.js";
import type { MemoryBudget, MemoryReservation } from "../ports/memory-budget.js";
import type { PackStore } from "../ports/pack-store.js";
import type { Zlib } from "../ports/zlib.js";
import { MissingObjectError } from "../reader/errors.js";
import type { ObjectReader } from "../reader/object-reader.js";
import { createPrepaidMemory } from "../reader/prepaid-memory.js";
import { SequentialPackReader } from "../reader/range-planner.js";
import type { ReadStats } from "../reader/stats.js";
import type { RepoView, ViewPack } from "../reader/view.js";

/*
 * Writes a regenerated fetch pack: exactly the selected objects, each
 * once, read pack by pack in offset order with large sequential ranges.
 *
 * Stored representations are reused. An object stored more than once (a thin push's completion pack holds whole copies
 * of objects older packs hold as deltas) is sent from its smallest usable
 * copy by the size in its entry header: a whole copy, a delta whose base
 * is also sent, or (thin, below) a delta against an object the client
 * holds. If any object needs rebuilding, the first-copy writer handles
 * the fetch without the copy planner's reservations.
 *
 * Each object is looked up in view order to the first pack holding it, as
 * the reader looks it up. Its other copies are looked for only in the
 * packs up to the last pack any selected object is first found in: the
 * packs whose indexes that search reads anyway. One sequential pass reads
 * the header of every copy found; the chosen copies' delta chains are then
 * settled in memory; a second sequential pass writes the chosen copies,
 * packs oldest first. A delta whose base is written later is copied as a
 * REF_DELTA, which git resolves when the base arrives.
 *
 * When the first hits account for every index entry, there are no extra
 * copies to find. The object count alone can bound every chain within the
 * reader's limit. Otherwise, the header pass keeps the source ranges
 * within the range reservation, or the first-copy writer handles the fetch.
 *
 * The writer caps copied chains at `GIT_MAX_DELTA_DEPTH`. Fyrden's reader
 * and import parser use `MAX_DELTA_DEPTH`. To stay within that limit, the
 * planner can switch an object in the chain to a whole copy or to a
 * shallower delta. If a chain still exceeds the limit and the first copies
 * fit, the planner uses those. A loop among chosen deltas is broken with
 * a whole copy when possible.
 *
 * With `externalBases` (the client sent `thin-pack`), a delta whose base
 * is not sent but is one of those objects is copied as a REF_DELTA against
 * it (one delta deep): the pack is thin, and the client completes it from
 * its own objects. Without it the pack is self-contained.
 *
 * The copy planner never waits for memory. The chosen-copy writer takes
 * its full reservation before emitting bytes.
 */

export interface RegenerateOptions {
  readonly view: RepoView;
  readonly packStore: Pick<PackStore, "openRange">;
  readonly zlib: Zlib;
  readonly memory: MemoryBudget;
  /** Rebuilds deltas that cannot be copied. */
  readonly reader: Pick<ObjectReader, "tryExceedsDeltaDepth" | "readObject">;
  readonly stats: ReadStats;
  /** Write copied deltas as OFS_DELTA (the client sent `ofs-delta`). */
  readonly ofsDelta: boolean;
  /**
   * Objects the client is proven to hold, for a thin pack: a stored delta
   * against one of them is kept rather than rebuilt whole.
   */
  readonly externalBases?: OidTable;
  /** Bytes per sequential read. */
  readonly rangeBytes: number;
  readonly sink: PackSink;
  /** SHA-1 over the output pack bytes for its trailer only. */
  readonly createHasher?: HasherFactory;
}

export interface RegeneratedPack {
  readonly objectCount: number;
  readonly packLength: number;
  /** Entries copied as stored (whole or delta), and entries rebuilt and deflated. */
  readonly copied: number;
  readonly rebuilt: number;
  /** Deltas kept against an object the client holds (a thin pack). */
  readonly thin: number;
}

export async function writeRegeneratedPack(
  objects: OidTable,
  options: RegenerateOptions,
): Promise<RegeneratedPack> {
  const chosen = await tryWriteChosenCopies(objects, options);
  if (chosen && !Array.isArray(chosen)) return chosen;
  return writeFirstCopies(objects, options, chosen);
}

async function tryWriteChosenCopies(
  objects: OidTable,
  options: RegenerateOptions,
): Promise<RegeneratedPack | Located[][] | undefined> {
  const range = tryReserve(options.memory, options.rangeBytes);
  if (!range) return undefined;
  let copies: Copies | undefined;
  let writer: MemoryReservation | undefined;
  let builder: PackBuilder | undefined;
  try {
    const located = await Copies.locate(objects, options);
    if (!located || Array.isArray(located)) return located;
    copies = located;
    const heldBase = options.externalBases
      ? heldBaseFinder(options.externalBases, options.view)
      : undefined;
    const retained = new Map<number, SequentialPackReader>();
    if (!copies.skipHeaders) {
      if (!(await readHeaders(copies, objects, options, heldBase, retained))) return undefined;
      copies.choose();
      if (
        !(await copies.settleChains((i) => options.reader.tryExceedsDeltaDepth(objects.oidAt(i))))
      )
        return undefined;
    }
    copies.endPlanning();
    writer = copies.reserveWriter(options.ofsDelta);
    if (!writer) return undefined;
    builder = await PackBuilder.start(objects.size, {
      sink: options.sink,
      zlib: options.zlib,
      memory: createPrepaidMemory(writer.bytes),
      ofsDelta: options.ofsDelta,
      maxDeltaDepth: GIT_MAX_DELTA_DEPTH,
      ...(options.createHasher ? { createHasher: options.createHasher } : {}),
      ...(options.externalBases ? { externalBases: options.externalBases } : {}),
    });
    const counts = await emit(copies, objects, options, builder, retained);
    copies.release();
    copies = undefined;
    range.release();
    const finished = await builder.finish();
    finished.release();
    return { objectCount: objects.size, packLength: finished.packLength, ...counts };
  } catch (error) {
    builder?.release();
    throw error;
  } finally {
    copies?.release();
    range.release();
    writer?.release();
  }
}

function tryReserve(memory: MemoryBudget, bytes: number): MemoryReservation | undefined {
  try {
    return memory.tryReserve(bytes);
  } catch (error) {
    if (error instanceof RangeError && Number.isSafeInteger(bytes) && bytes > 0) return undefined;
    throw error;
  }
}

const NONE = 0xffffffff;
const WHOLE = 0;
/** A delta whose base object is sent. */
const DELTA = 1;
/** A delta whose base object the client holds. */
const HELD = 2;
/** A delta whose base is neither sent nor held. */
const LOST = 3;
const KIND = 3;
/** Kind bit: the copy sent. */
const CHOSEN = 4;
/** Kind bit: the first-copy writer keeps this delta against an object it sends. */
const FIRST_DELTA = 8;
/** Object flag while settling: rebuilt by the reader and written whole. */
const REBUILD = 1;
const UNWALKED = 0xffff;
const ON_WALK = 0xfffe;
/** Per object: its first copy's pack, offset and CRC32, and its entry in the pack written. */
const OBJECT_BYTES = 4 + 8 + 4 + 4;
/** Per further copy: object, pack, offset, CRC32. */
const EXTRA_BYTES = 4 + 4 + 8 + 4;
/** Per copy: its place in pack and offset order. */
const ORDER_BYTES = 4;
/** Per copy, when copies are chosen: kind and base object. */
const KIND_BYTES = 1 + 4;
/** Planning only: per copy its header size; per object its chosen copy, chain depth, flags. */
const SIZE_BYTES = 4;
const PLANNING_BYTES = 4 + 2 + 1;
const FIRST_EXTRAS = 1024;
const MAX_EXTRA_COPY_LOOKUPS = 65_536;

/**
 * Reservations taken only when they and the most the pack writer reserves
 * while entries are added (its entry table as it grows, and its output
 * chunk) fit now. Never waited for: the caller then does without.
 */
class Tables {
  readonly #memory: MemoryBudget;
  readonly #writerBytes: number;
  readonly #objectCount: number;
  readonly #held = new Set<MemoryReservation>();
  readonly #planning = new Set<MemoryReservation>();

  constructor(memory: MemoryBudget, objectCount: number) {
    this.#memory = memory;
    this.#objectCount = objectCount;
    this.#writerBytes = entryTablePeakBytes(objectCount) + DEFAULT_PACK_CHUNK_BYTES;
  }

  /** `bytes` held until `release` (or `endPlanning` for `planning` ones), or undefined. */
  take(bytes: number, planning = false): MemoryReservation | undefined {
    const want = Math.max(1, bytes);
    const room = tryReserve(this.#memory, want + this.#writerBytes);
    if (!room) return undefined;
    room.release();
    const reservation = tryReserve(this.#memory, want);
    if (reservation) (planning ? this.#planning : this.#held).add(reservation);
    return reservation;
  }

  reserveWriter(refDeltas: number): MemoryReservation | undefined {
    return tryReserve(this.#memory, packBuilderPeakBytes(this.#objectCount, refDeltas));
  }

  drop(reservation: MemoryReservation): void {
    reservation.release();
    this.#held.delete(reservation);
    this.#planning.delete(reservation);
  }

  endPlanning(): void {
    for (const r of this.#planning) r.release();
    this.#planning.clear();
  }

  release(): void {
    this.endPlanning();
    for (const r of this.#held) r.release();
    this.#held.clear();
  }
}

/** Copies past each object's first, in object order (then view order), in arrays that grow. */
class Extras {
  count = 0;
  object = new Uint32Array(0);
  pack = new Uint32Array(0);
  offset = new Float64Array(0);
  crc32 = new Uint32Array(0);
  #reservation: MemoryReservation | undefined;

  /** False when growing does not fit. */
  push(tables: Tables, object: number, pack: number, offset: number, crc32: number): boolean {
    if (this.count === this.object.length) {
      const capacity = Math.max(FIRST_EXTRAS, this.count * 2);
      const reservation = tables.take(capacity * EXTRA_BYTES);
      if (!reservation) return false;
      const grown = <T extends Uint32Array | Float64Array>(from: T, to: T): T => {
        to.set(from);
        return to;
      };
      this.object = grown(this.object, new Uint32Array(capacity));
      this.pack = grown(this.pack, new Uint32Array(capacity));
      this.offset = grown(this.offset, new Float64Array(capacity));
      this.crc32 = grown(this.crc32, new Uint32Array(capacity));
      if (this.#reservation) tables.drop(this.#reservation);
      this.#reservation = reservation;
    }
    const k = this.count++;
    this.object[k] = object;
    this.pack[k] = pack;
    this.offset[k] = offset;
    this.crc32[k] = crc32;
    return true;
  }

  /** The further copies of `object`: `[from, to)`. */
  of(object: number): [number, number] {
    let lo = 0;
    let hi = this.count;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if ((this.object[mid] as number) < object) lo = mid + 1;
      else hi = mid;
    }
    let to = lo;
    while (to < this.count && this.object[to] === object) to++;
    return [lo, to];
  }
}

interface Planning {
  /** Per copy: the size in its entry header. */
  readonly size: Uint32Array;
  /** Per object. */
  readonly chosen: Uint32Array;
  readonly depth: Uint16Array;
  readonly flags: Uint8Array;
}

/**
 * Every copy found of the selected objects. Copy `i` below the object
 * count is object `i`'s first copy; the rest are `Extras`, offset by the
 * object count.
 */
class Copies {
  readonly count: number;
  readonly complete: boolean;
  readonly skipHeaders: boolean;
  /** Copies in pack and offset order: pack `p`'s are `order[packStart[p]]` to `order[packStart[p + 1] - 1]`. */
  readonly order: Uint32Array;
  readonly packStart: Uint32Array;
  /** Per object: its entry in the pack written, or `NONE`. */
  readonly written: Uint32Array;
  /** Per copy, unless `skipHeaders`: kind (and the bits above) and base object. */
  readonly kind: Uint8Array;
  readonly base: Uint32Array;
  readonly #objects: number;
  readonly #pack: Uint32Array;
  readonly #offset: Float64Array;
  readonly #crc32: Uint32Array;
  readonly #extras: Extras;
  readonly #tables: Tables;
  /** Index lookups left for finding extra copies and the held bases of their deltas. */
  readonly lookups: LookupBudget;
  #planning: Planning | undefined;

  private constructor(
    first: { pack: Uint32Array; offset: Float64Array; crc32: Uint32Array; written: Uint32Array },
    extras: Extras,
    packs: number,
    complete: boolean,
    skipHeaders: boolean,
    tables: Tables,
    lookups: LookupBudget,
  ) {
    this.#objects = first.pack.length;
    this.#pack = first.pack;
    this.#offset = first.offset;
    this.#crc32 = first.crc32;
    this.#extras = extras;
    this.#tables = tables;
    this.lookups = lookups;
    this.written = first.written;
    this.count = this.#objects + extras.count;
    this.complete = complete;
    this.skipHeaders = skipHeaders;
    const count = this.count;
    this.packStart = new Uint32Array(packs + 1);
    for (let c = 0; c < count; c++) {
      const p = this.packOf(c) + 1;
      this.packStart[p] = (this.packStart[p] as number) + 1;
    }
    for (let p = 0; p < packs; p++) {
      this.packStart[p + 1] = (this.packStart[p + 1] as number) + (this.packStart[p] as number);
    }
    const next = this.packStart.slice(0, packs);
    this.order = new Uint32Array(count);
    for (let c = 0; c < count; c++) {
      const p = this.packOf(c);
      this.order[next[p] as number] = c;
      next[p] = (next[p] as number) + 1;
    }
    for (let p = 0; p < packs; p++) {
      this.order
        .subarray(this.packStart[p], this.packStart[p + 1])
        .sort((a, b) => this.offsetOf(a) - this.offsetOf(b));
    }
    this.kind = new Uint8Array(skipHeaders ? 0 : count);
    this.base = new Uint32Array(skipHeaders ? 0 : count).fill(NONE);
    if (!skipHeaders) {
      const objects = this.#objects;
      this.#planning = {
        size: new Uint32Array(count),
        chosen: new Uint32Array(objects).fill(NONE),
        depth: new Uint16Array(objects).fill(UNWALKED),
        flags: new Uint8Array(objects),
      };
    }
  }

  /**
   * Finds each object's first copy as the reader looks it up, then its
   * copies in the later packs up to the last first copy. Returns undefined
   * if the first-copy search cannot reserve memory for its table or indexes.
   * Returns only the first locations if optional lookup or table reservations
   * run out, or a complete selection needs more than one range of memory.
   */
  static async locate(
    objects: OidTable,
    options: RegenerateOptions,
  ): Promise<Copies | Located[][] | undefined> {
    const n = objects.size;
    const packs = options.view.packs;
    const tables = new Tables(options.memory, n);
    const giveUp = () => {
      tables.release();
      return undefined;
    };
    try {
      if (!tables.take(n * OBJECT_BYTES)) return giveUp();
      const first = {
        pack: new Uint32Array(n),
        offset: new Float64Array(n),
        crc32: new Uint32Array(n),
        written: new Uint32Array(n).fill(NONE),
      };
      const missing: Oid[] = [];
      const searched = new Set<number>();
      let last = -1;
      for (let i = 0; i < n; i++) {
        const oid = objects.oidAt(i);
        let found = false;
        for (const [p, pack] of packs.entries()) {
          if (pack.summary && !pack.summary.mayContain(oid)) continue;
          if (!searched.has(p)) {
            if (pack.idx.tryLoad && !(await pack.idx.tryLoad())) return giveUp();
            searched.add(p);
          }
          const hit = await pack.idx.lookup(oid);
          if (!hit) continue;
          first.pack[i] = p;
          first.offset[i] = hit.offset;
          first.crc32[i] = await pack.idx.crc32At(hit.position);
          last = Math.max(last, p);
          found = true;
          break;
        }
        if (!found) missing.push(oid);
      }
      if (missing.length > 0) throw new MissingObjectError(missing);
      const onlyFirstCopies = () => {
        tables.release();
        const byPack: Located[][] = packs.map(() => []);
        for (let i = 0; i < n; i++) {
          byPack[first.pack[i] as number]?.push({
            index: i,
            offset: first.offset[i] as number,
            crc32: first.crc32[i] as number,
          });
        }
        return byPack;
      };
      const complete = n === packs.reduce((sum, pack) => sum + (pack.idx.count ?? Infinity), 0);
      const skipHeaders = complete && n <= MAX_DELTA_DEPTH + 1 && !options.externalBases?.size;
      if (
        complete &&
        !skipHeaders &&
        packs.reduce((sum, pack) => sum + pack.bytes, 0) > options.rangeBytes
      ) {
        return onlyFirstCopies();
      }
      const extras = new Extras();
      const lookups = { left: MAX_EXTRA_COPY_LOOKUPS };
      if (!complete) {
        for (let i = 0; i < n; i++) {
          const oid = objects.oidAt(i);
          for (let p = (first.pack[i] as number) + 1; p <= last; p++) {
            if (!searched.has(p)) continue;
            const pack = packs[p] as ViewPack;
            if (pack.summary && !pack.summary.mayContain(oid)) continue;
            if (lookups.left === 0) return onlyFirstCopies();
            lookups.left--;
            const hit = await pack.idx.lookup(oid);
            if (!hit) continue;
            const crc32 = await pack.idx.crc32At(hit.position);
            if (!extras.push(tables, i, p, hit.offset, crc32)) return onlyFirstCopies();
          }
        }
      }
      const count = n + extras.count;
      if (!tables.take(count * ORDER_BYTES + 2 * (packs.length + 1) * 4)) return onlyFirstCopies();
      if (!skipHeaders) {
        if (!tables.take(count * KIND_BYTES)) return onlyFirstCopies();
        if (!tables.take(count * SIZE_BYTES + n * PLANNING_BYTES, true)) return onlyFirstCopies();
      }
      return new Copies(first, extras, packs.length, complete, skipHeaders, tables, lookups);
    } catch (error) {
      tables.release();
      throw error;
    }
  }

  objectOf(c: number): number {
    return c < this.#objects ? c : (this.#extras.object[c - this.#objects] as number);
  }

  packOf(c: number): number {
    return (c < this.#objects ? this.#pack[c] : this.#extras.pack[c - this.#objects]) as number;
  }

  offsetOf(c: number): number {
    return (c < this.#objects ? this.#offset[c] : this.#extras.offset[c - this.#objects]) as number;
  }

  crc32Of(c: number): number {
    return (c < this.#objects ? this.#crc32[c] : this.#extras.crc32[c - this.#objects]) as number;
  }

  isSent(c: number): boolean {
    return this.skipHeaders || ((this.kind[c] as number) & CHOSEN) !== 0;
  }

  /** The selected object stored at `offset` of pack `p` (any of its copies), or -1. */
  objectAt(p: number, offset: number): number {
    let lo = this.packStart[p] as number;
    let hi = (this.packStart[p + 1] as number) - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >>> 1;
      const c = this.order[mid] as number;
      const at = this.offsetOf(c);
      if (at === offset) return this.objectOf(c);
      if (at < offset) lo = mid + 1;
      else hi = mid - 1;
    }
    return -1;
  }

  record(
    c: number,
    header: EntryHeader,
    entry: Classified,
    objects: OidTable,
    held: OidTable | undefined,
  ): void {
    this.#plan().size[c] = header.size;
    this.kind[c] = entry.kind;
    this.base[c] = entry.base;
    if (entry.kind !== DELTA || c >= this.#objects) return;

    const pack = this.packOf(c);
    const basePack = this.packOf(entry.base);
    const baseOffset = this.offsetOf(entry.base);
    // An OFS base omitted by the first-copy writer can still be sent by
    // oid as a held REF delta. PackBuilder resolves that oid in-pack first.
    const keep =
      header.kind === "ofs-delta"
        ? (basePack === pack && baseOffset === header.baseOffset) ||
          held?.has(objects.oidAt(entry.base))
        : basePack < pack || (basePack === pack && baseOffset < this.offsetOf(c));
    if (keep) this.kind[c] = DELTA | FIRST_DELTA;
  }

  /**
   * Per object, its smallest usable copy by header size (the first in view
   * order on a tie). An object with no usable copy is rebuilt.
   */
  choose(): void {
    const { size, chosen, flags } = this.#plan();
    for (let i = 0; i < this.#objects; i++) {
      let best = NONE;
      for (const c of this.#copiesOf(i)) {
        if (
          best === NONE ||
          (this.#kindOf(c) !== LOST &&
            (this.#kindOf(best) === LOST || (size[c] as number) < (size[best] as number)))
        ) {
          best = c;
        }
      }
      chosen[i] = best;
      if (this.#kindOf(best) === LOST) flags[i] = REBUILD;
    }
  }

  /**
   * Breaks cycles and shortens chains where a shallower stored copy allows.
   * Declines plans that require rebuilding. If only the chosen copies exceed
   * the depth limit, the planner keeps them if the first-copy pack is
   * already too deep or the first rebuild exceeds the reader's depth limit.
   */
  async settleChains(exceedsReaderDepth: (object: number) => Promise<boolean>): Promise<boolean> {
    const { depth, flags } = this.#plan();
    const path: number[] = [];
    let deep = false;
    for (let start = 0; start < this.#objects; start++) {
      let at = start;
      for (;;) {
        while (depth[at] === UNWALKED) {
          const base = this.#baseOf(at);
          if (base < 0) {
            depth[at] = this.#ownDepth(at);
            break;
          }
          depth[at] = ON_WALK;
          path.push(at);
          at = base;
        }
        if (depth[at] !== ON_WALK) break;
        const loop = path.slice(path.indexOf(at));
        if (!loop.some((e) => this.#switchToWhole(e))) flags[at] = REBUILD;
        for (const e of path) depth[e] = UNWALKED;
        path.length = 0;
        at = start;
      }
      let d = depth[at] as number;
      for (let e = path.pop(); e !== undefined; e = path.pop()) {
        d = d + 1 > MAX_DELTA_DEPTH ? this.#shorten(e, d + 1) : d + 1;
        depth[e] = d;
        deep ||= d > MAX_DELTA_DEPTH;
      }
    }
    if (flags.some((flag) => flag & REBUILD)) return false;
    if (!deep || !this.#firstCopiesStayShallow(depth)) return true;

    // Only the first rebuild runs with the current cache. Later rebuilds
    // may reach a base cached by an earlier one.
    const firstRebuild = this.order.find(
      (c) => c < this.#objects && (this.kind[c] === DELTA || this.kind[c] === LOST),
    );
    return firstRebuild !== undefined && exceedsReaderDepth(firstRebuild);
  }

  #firstCopiesStayShallow(depth: Uint16Array): boolean {
    depth.fill(UNWALKED);
    const path: number[] = [];
    for (let start = 0; start < this.#objects; start++) {
      if (depth[start] !== UNWALKED) continue;
      let at = start;
      while (depth[at] === UNWALKED && (this.kind[at] as number) & FIRST_DELTA) {
        depth[at] = ON_WALK;
        path.push(at);
        at = this.base[at] as number;
      }
      if (depth[at] === ON_WALK) return false;
      if (depth[at] === UNWALKED) depth[at] = this.#kindOf(at) === HELD ? 1 : 0;
      let d = depth[at] as number;
      for (let e = path.pop(); e !== undefined; e = path.pop()) {
        if (++d > MAX_DELTA_DEPTH) return false;
        depth[e] = d;
      }
    }
    return true;
  }

  /** Marks the copies sent and frees what only planning needed. */
  endPlanning(): void {
    const planning = this.#planning;
    if (!planning) return;
    for (let i = 0; i < this.#objects; i++) {
      const c = planning.chosen[i] as number;
      this.kind[c] = (this.kind[c] as number) | CHOSEN;
    }
    this.#planning = undefined;
    this.#tables.endPlanning();
  }

  reserveWriter(ofsDelta: boolean): MemoryReservation | undefined {
    return this.#tables.reserveWriter(this.#refDeltas(ofsDelta));
  }

  // The entries `emit` writes as REF_DELTA: a delta against a held object,
  // or whose base is written after it (or every delta without OFS_DELTA).
  // Without the header pass the kinds are unknown, so every object counts.
  #refDeltas(ofsDelta: boolean): number {
    if (this.skipHeaders) return this.#objects;
    let count = 0;
    for (let p = this.packStart.length - 2; p >= 0; p--) {
      for (let k = this.packStart[p] as number; k < (this.packStart[p + 1] as number); k++) {
        const c = this.order[k] as number;
        if (!this.isSent(c)) continue;
        const kind = this.#kindOf(c);
        const base = this.base[c] as number;
        if (kind === HELD || (kind === DELTA && (!ofsDelta || this.written[base] === NONE))) {
          count++;
        }
        this.written[this.objectOf(c)] = 0;
      }
    }
    this.written.fill(NONE);
    return count;
  }

  release(): void {
    this.#planning = undefined;
    this.#tables.release();
  }

  #plan(): Planning {
    if (!this.#planning) throw new Error("regenerated pack: copies are not being chosen");
    return this.#planning;
  }

  *#copiesOf(i: number): Generator<number> {
    yield i;
    const [from, to] = this.#extras.of(i);
    for (let k = from; k < to; k++) yield this.#objects + k;
  }

  #kindOf(c: number): number {
    return (this.kind[c] as number) & KIND;
  }

  #baseOf(i: number): number {
    const { chosen, flags } = this.#plan();
    if ((flags[i] as number) & REBUILD) return -1;
    const c = chosen[i] as number;
    return this.#kindOf(c) === DELTA ? (this.base[c] as number) : -1;
  }

  #ownDepth(i: number): number {
    const { chosen, flags } = this.#plan();
    if ((flags[i] as number) & REBUILD) return 0;
    return this.#kindOf(chosen[i] as number) === HELD ? 1 : 0;
  }

  #switchToWhole(i: number): boolean {
    const { size, chosen, flags } = this.#plan();
    let whole = NONE;
    for (const c of this.#copiesOf(i)) {
      if (
        this.#kindOf(c) === WHOLE &&
        (whole === NONE || (size[c] as number) < (size[whole] as number))
      )
        whole = c;
    }
    if (whole === NONE || whole === chosen[i]) return false;
    chosen[i] = whole;
    flags[i] = (flags[i] as number) & ~REBUILD;
    return true;
  }

  // Object `e` would end a chain `d` deep, past `MAX_DELTA_DEPTH`. Every
  // object below it has a depth, which may be more than its chain's own
  // since a copy below it was switched. Returns `e`'s depth.
  #shorten(e: number, d: number): number {
    if (this.#extras.count === 0 && d <= GIT_MAX_DELTA_DEPTH) return d;
    const { depth, flags } = this.#plan();
    const chain = [e];
    let x = this.#baseOf(e);
    for (; x >= 0 && chain.length <= MAX_DELTA_DEPTH; x = this.#baseOf(x)) chain.push(x);
    if (x < 0) {
      // The chain's root is in reach: its own depth decides.
      const top = chain.length - 1 + this.#ownDepth(chain[chain.length - 1] as number);
      if (top <= MAX_DELTA_DEPTH) {
        for (const [j, y] of chain.entries()) depth[y] = top - j;
        return top;
      }
    }
    for (const [k, y] of chain.entries()) {
      const to = this.#switchShallower(y, MAX_DELTA_DEPTH - k);
      if (to < 0) continue;
      for (let j = k; j >= 0; j--) depth[chain[j] as number] = to + k - j;
      return to + k;
    }
    if (d <= GIT_MAX_DELTA_DEPTH) return d;
    flags[e] = REBUILD;
    return 0;
  }

  // Sends `i` from its smallest other usable copy that is at most `limit`
  // deep (a whole copy, a delta against a held object, or a delta whose
  // base's chain reaches its root within the limit without passing `i`).
  // Returns `i`'s depth then, or -1 when no copy is.
  #switchShallower(i: number, limit: number): number {
    const { size, chosen, flags } = this.#plan();
    let best = NONE;
    let bestDepth = -1;
    for (const c of this.#copiesOf(i)) {
      if (c === chosen[i]) continue;
      const to = this.#depthAs(c, i, limit);
      if (to < 0) continue;
      if (best === NONE || (size[c] as number) < (size[best] as number)) {
        best = c;
        bestDepth = to;
      }
    }
    if (best === NONE) return -1;
    chosen[i] = best;
    flags[i] = (flags[i] as number) & ~REBUILD;
    return bestDepth;
  }

  // Object `i`'s depth when sent from copy `c`, if at most `limit`; else -1.
  #depthAs(c: number, i: number, limit: number): number {
    switch (this.#kindOf(c)) {
      case WHOLE:
        return 0;
      case HELD:
        return limit >= 1 ? 1 : -1;
      case DELTA: {
        const below = this.#depthThrough(this.base[c] as number, i, limit - 1);
        return below < 0 ? -1 : below + 1;
      }
      default:
        return -1;
    }
  }

  // The depth of `b`'s chain as chosen now, when it reaches its root
  // within `limit` deltas without passing `avoid`; else -1.
  #depthThrough(b: number, avoid: number, limit: number): number {
    let hops = 0;
    for (let x = b; ; hops++) {
      if (x === avoid || hops > limit) return -1;
      const base = this.#baseOf(x);
      if (base < 0) {
        const total = hops + this.#ownDepth(x);
        return total <= limit ? total : -1;
      }
      x = base;
    }
  }
}

interface LookupBudget {
  left: number;
}

/** A held-base search for an extra copy that would exceed its lookup budget. */
const OVER_BUDGET = -2;

type HeldBase = (header: EntryHeader, packIndex: number, budget?: LookupBudget) => Promise<number>;

interface Classified {
  readonly kind: number;
  /** Position in the selected table for `DELTA`, or in the client's table for `HELD`. */
  readonly base: number;
}

async function classify(
  copies: Copies,
  objects: OidTable,
  p: number,
  header: EntryHeader,
  heldBase: HeldBase | undefined,
): Promise<Classified> {
  if (header.kind !== "ofs-delta" && header.kind !== "ref-delta")
    return { kind: WHOLE, base: NONE };
  const base =
    header.kind === "ofs-delta"
      ? copies.objectAt(p, header.baseOffset)
      : objects.indexOf(header.baseOid);
  if (base >= 0) return { kind: DELTA, base };
  const held = (await heldBase?.(header, p)) ?? -1;
  return held < 0 ? { kind: LOST, base: NONE } : { kind: HELD, base: held };
}

async function readHeaders(
  copies: Copies,
  objects: OidTable,
  options: RegenerateOptions,
  heldBase: HeldBase | undefined,
  retained: Map<number, SequentialPackReader>,
): Promise<boolean> {
  const view = options.view;
  let overBudget = false;
  const extraHeldBase: HeldBase | undefined =
    heldBase &&
    (async (header, p) => {
      const held = await heldBase(header, p, copies.lookups);
      overBudget ||= held === OVER_BUDGET;
      return held;
    });
  for (let p = 0; p < view.packs.length; p++) {
    const pack = view.packs[p] as ViewPack;
    let sequential: SequentialPackReader | undefined;
    for (let k = copies.packStart[p] as number; k < (copies.packStart[p + 1] as number); k++) {
      const c = copies.order[k] as number;
      if (!sequential) {
        sequential = new SequentialPackReader(
          options.packStore,
          pack,
          options.rangeBytes,
          options.stats,
        );
        if (copies.complete) retained.set(p, sequential);
      }
      let header: EntryHeader;
      try {
        header = await readHeader(sequential, pack, copies.offsetOf(c));
      } catch (error) {
        if (c < objects.size) throw error;
        return false;
      }
      const entry = await classify(
        copies,
        objects,
        p,
        header,
        c < objects.size ? heldBase : extraHeldBase,
      );
      if (overBudget) return false;
      copies.record(c, header, entry, objects, options.externalBases);
    }
  }
  return true;
}

/** Writes every copy sent, packs oldest first, each in offset order. */
async function emit(
  copies: Copies,
  objects: OidTable,
  options: RegenerateOptions,
  builder: PackBuilder,
  retained: Map<number, SequentialPackReader>,
): Promise<{ copied: number; rebuilt: number; thin: number }> {
  let copied = 0;
  let thin = 0;
  for (let p = options.view.packs.length - 1; p >= 0; p--) {
    const pack = options.view.packs[p] as ViewPack;
    let sequential = retained.get(p);
    retained.delete(p);
    for (let k = copies.packStart[p] as number; k < (copies.packStart[p + 1] as number); k++) {
      const c = copies.order[k] as number;
      if (!copies.isSent(c)) continue;
      const i = copies.objectOf(c);
      const oid = objects.oidAt(i);
      const offset = copies.offsetOf(c);
      sequential ??= new SequentialPackReader(
        options.packStore,
        pack,
        options.rangeBytes,
        options.stats,
      );
      const raw = await readRawEntry(sequential, pack, offset, options.zlib);
      const entry = copies.skipHeaders
        ? await classify(copies, objects, p, raw.header, undefined)
        : { kind: (copies.kind[c] as number) & KIND, base: copies.base[c] as number };
      const copy = { oid, bytes: raw.bytes, offset, crc32: copies.crc32Of(c) };
      if (entry.kind === WHOLE) {
        await builder.copyEntry(copy);
        copied++;
      } else if (entry.kind === DELTA) {
        const baseOid = objects.oidAt(entry.base);
        const written = copies.written[entry.base] as number;
        await builder.copyEntry(
          copy,
          written === NONE ? { oid: baseOid } : { oid: baseOid, offset: builder.offsetOf(written) },
        );
        copied++;
      } else if (entry.kind === HELD) {
        const held = options.externalBases?.oidAt(entry.base);
        if (held === undefined) throw new Error("regenerated pack: a held base was lost");
        await builder.copyEntry(copy, { oid: held });
        thin++;
      } else {
        throw new PackError("missing-base", "a selected delta has no base in the fetch", offset);
      }
      copies.written[i] = builder.count - 1;
    }
  }
  return { copied, rebuilt: 0, thin };
}

/**
 * Writes the pack from each object's first copy, packs in view order: a
 * stored delta is copied only once its base is written (so no chain can
 * loop), else kept against a base the client holds (thin), else rebuilt
 * whole. Its per-object lists are held unreserved.
 */
async function writeFirstCopies(
  objects: OidTable,
  options: RegenerateOptions,
  located?: Located[][],
): Promise<RegeneratedPack> {
  const byPack = located ?? (await locateFirst(objects, options.view));
  const builder = await PackBuilder.start(objects.size, {
    sink: options.sink,
    zlib: options.zlib,
    memory: options.memory,
    ofsDelta: options.ofsDelta,
    maxDeltaDepth: GIT_MAX_DELTA_DEPTH,
    ...(options.createHasher ? { createHasher: options.createHasher } : {}),
    ...(options.externalBases ? { externalBases: options.externalBases } : {}),
  });
  const written = new Float64Array(objects.size).fill(-1);
  const externalBases = options.externalBases;
  const heldBase = externalBases ? heldBaseFinder(externalBases, options.view) : undefined;
  let copied = 0;
  let rebuilt = 0;
  let thin = 0;
  try {
    const reservation = await options.memory.reserve(options.rangeBytes);
    try {
      for (const [packIndex, entries] of byPack.entries()) {
        const pack = options.view.packs[packIndex] as ViewPack;
        if (entries.length === 0) continue;
        entries.sort((a, b) => a.offset - b.offset);
        const atOffset = new Map(entries.map((e) => [e.offset, e.index]));
        const sequential = new SequentialPackReader(
          options.packStore,
          pack,
          options.rangeBytes,
          options.stats,
        );
        for (const entry of entries) {
          const oid = objects.oidAt(entry.index);
          const raw = await readRawEntry(sequential, pack, entry.offset, options.zlib);
          const base = baseIndex(raw.header, atOffset, objects);
          const copy = { oid, bytes: raw.bytes, offset: entry.offset, crc32: entry.crc32 };
          let at: number;
          if (raw.header.kind !== "ofs-delta" && raw.header.kind !== "ref-delta") {
            at = await builder.copyEntry(copy);
            copied++;
          } else if (base !== undefined && (written[base] as number) >= 0) {
            at = await builder.copyEntry(copy, {
              oid: objects.oidAt(base),
              offset: written[base] as number,
            });
            copied++;
          } else {
            const held =
              base === undefined ? ((await heldBase?.(raw.header, packIndex)) ?? -1) : -1;
            if (externalBases && held >= 0) {
              at = await builder.copyEntry(copy, { oid: externalBases.oidAt(held) });
              thin++;
            } else {
              const object = await options.reader.readObject(oid);
              if (!object) throw new MissingObjectError([oid]);
              at = await builder.addObject(object.type, object.bytes, oid);
              rebuilt++;
            }
          }
          written[entry.index] = at;
        }
      }
    } finally {
      reservation.release();
    }
    const finished = await builder.finish();
    finished.release();
    return { objectCount: objects.size, packLength: finished.packLength, copied, rebuilt, thin };
  } catch (error) {
    builder.release();
    throw error;
  }
}

interface Located {
  readonly index: number;
  readonly offset: number;
  readonly crc32: number;
}

/** Where each object is: the first pack of the view holding it, as the reader looks it up. */
async function locateFirst(objects: OidTable, view: RepoView): Promise<Located[][]> {
  const byPack: Located[][] = view.packs.map(() => []);
  const missing: Oid[] = [];
  for (let index = 0; index < objects.size; index++) {
    const oid = objects.oidAt(index);
    let found = false;
    for (const [p, pack] of view.packs.entries()) {
      if (pack.summary && !pack.summary.mayContain(oid)) continue;
      const hit = await pack.idx.lookup(oid);
      if (!hit) continue;
      byPack[p]?.push({ index, offset: hit.offset, crc32: await pack.idx.crc32At(hit.position) });
      found = true;
      break;
    }
    if (!found) missing.push(oid);
  }
  if (missing.length > 0) throw new MissingObjectError(missing);
  return byPack;
}

/** The selected object a delta's base is, when the base is selected and stored in the same place. */
function baseIndex(
  header: EntryHeader,
  atOffset: ReadonlyMap<number, number>,
  objects: OidTable,
): number | undefined {
  if (header.kind === "ofs-delta") return atOffset.get(header.baseOffset);
  if (header.kind === "ref-delta") {
    const i = objects.indexOf(header.baseOid);
    return i >= 0 ? i : undefined;
  }
  return undefined;
}

/** Bytes enough for any entry header (type and size, plus a 20-byte base oid). */
const MAX_HEADER_BYTES = 32;

async function readHeader(
  sequential: SequentialPackReader,
  pack: ViewPack,
  offset: number,
): Promise<EntryHeader> {
  const end = Math.min(pack.bytes - PACK_TRAILER_BYTES, offset + MAX_HEADER_BYTES);
  const bytes = await sequential.advance(offset, end);
  const header = decodeEntryHeader(
    bytes.subarray(0, end - offset),
    0,
    offset,
    DEFAULT_PACK_LIMITS.maxObjectBytes,
  );
  if (header === undefined)
    throw new PackError("truncated", "entry header runs into the trailer", offset);
  return header;
}

function heldBaseFinder(held: OidTable, view: RepoView): HeldBase {
  let stored: Map<number, number> | undefined;
  let storedPack = -1;
  return async (header, packIndex, budget) => {
    if (header.kind === "ref-delta") return held.indexOf(header.baseOid);
    if (header.kind !== "ofs-delta") return -1;
    if (stored === undefined || storedPack !== packIndex) {
      const pack = view.packs[packIndex] as ViewPack;
      const found = new Map<number, number>();
      for (let i = 0; i < held.size; i++) {
        const oid = held.oidAt(i);
        if (pack.summary && !pack.summary.mayContain(oid)) continue;
        if (budget) {
          if (budget.left === 0) return OVER_BUDGET;
          budget.left--;
        }
        const hit = await pack.idx.lookup(oid);
        if (hit) found.set(hit.offset, i);
      }
      stored = found;
      storedPack = packIndex;
    }
    return stored.get(header.baseOffset) ?? -1;
  };
}

/** First read for an entry: its header and, usually, its whole zlib stream. Proposed. */
const FIRST_READ_BYTES = 64 * 1024;

/**
 * The entry at `offset` as stored: header and zlib stream. The stream's
 * length is found by inflating it (bounded by the size in the header), as
 * the reader's entry decoder does.
 */
async function readRawEntry(
  sequential: SequentialPackReader,
  pack: ViewPack,
  offset: number,
  zlib: Zlib,
): Promise<{ header: EntryHeader; bytes: Uint8Array }> {
  const end = pack.bytes - PACK_TRAILER_BYTES;
  const max = DEFAULT_PACK_LIMITS.maxObjectBytes;
  let want = Math.min(end, offset + FIRST_READ_BYTES);
  let bytes = (await sequential.advance(offset, want)).subarray(0, end - offset);
  const header = decodeEntryHeader(bytes, 0, offset, max);
  if (header === undefined)
    throw new PackError("truncated", "entry header runs into the trailer", offset);
  const bound = Math.min(end, offset + header.length + maxCompressedBytes(header.size));
  for (;;) {
    const available = Math.min(bytes.length, bound - offset);
    try {
      const { consumed } = inflateEntry(
        zlib,
        bytes.subarray(header.length, available),
        header.size,
        offset,
      );
      return { header, bytes: bytes.subarray(0, header.length + consumed) };
    } catch (error) {
      if (!(error instanceof NeedMoreInput)) throw error;
      if (offset + available >= bound) {
        throw new PackError("truncated", "zlib stream runs past the bound for its size", offset);
      }
      want = Math.min(bound, offset + 2 * Math.max(available, FIRST_READ_BYTES));
      bytes = (await sequential.advance(offset, want)).subarray(0, end - offset);
    }
  }
}
