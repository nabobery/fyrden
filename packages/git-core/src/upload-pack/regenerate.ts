import type { OidTable } from "../graph/oid-table.js";
import type { Oid } from "../object/oid.js";
import { decodeEntryHeader, type EntryHeader, PACK_TRAILER_BYTES } from "../pack/entry-header.js";
import { PackError } from "../pack/errors.js";
import { inflateEntry, maxCompressedBytes, NeedMoreInput } from "../pack/inflate.js";
import { DEFAULT_PACK_LIMITS } from "../pack/parse.js";
import {
  GIT_MAX_DELTA_DEPTH,
  MAX_DELTA_DEPTH,
  PackBuilder,
  type PackSink,
} from "../pack-write/pack-builder.js";
import type { MemoryBudget, MemoryReservation } from "../ports/memory-budget.js";
import type { PackStore } from "../ports/pack-store.js";
import type { Zlib } from "../ports/zlib.js";
import { MissingObjectError } from "../reader/errors.js";
import type { ObjectReader } from "../reader/object-reader.js";
import { SequentialPackReader } from "../reader/range-planner.js";
import type { ReadStats } from "../reader/stats.js";
import type { RepoView, ViewPack } from "../reader/view.js";

/*
 * Writes a regenerated fetch pack: exactly the selected objects, each
 * once, read pack by pack in offset order with large sequential ranges.
 *
 * Stored representations are reused (JGit and git do the same). An object
 * stored more than once (a thin push's completion pack holds whole copies
 * of objects older packs hold as deltas) is sent from its smallest usable
 * copy by the size in its entry header: a whole copy, a delta whose base
 * is also sent, or (thin, below) a delta against an object the client
 * holds. Any other delta is rebuilt by the object reader and written
 * whole: its base may be an object the client lacks and is not sent, or
 * one outside this repository's reachable closure (a pack shared with
 * other repositories), and a regenerated pack never deltas against such an
 * object.
 *
 * One sequential pass reads the header of every stored copy of the
 * selected objects; the chosen copies' delta chains are then settled in
 * memory; a second sequential pass writes the chosen copies, packs oldest
 * first. A delta whose base is written later is copied as a REF_DELTA,
 * which git resolves when the base arrives. When no selected object is
 * stored more than once there is nothing to choose and no loop, and each
 * entry's header is read only as the entry is written.
 *
 * Only git reads the pack, so chains may be as long as git's limit
 * (`GIT_MAX_DELTA_DEPTH`). A chain that would pass the object reader's
 * limit (`MAX_DELTA_DEPTH`) is cut where that costs nothing but bytes: the
 * nearest of its last `MAX_DELTA_DEPTH` objects that has a whole copy is
 * sent from it. A loop among the chosen deltas (copies from different
 * packs) is broken the same way, else by rebuilding one of its objects.
 *
 * With `externalBases` (the client sent `thin-pack`), a delta whose base
 * is not sent but is one of those objects is copied as a REF_DELTA against
 * it (one delta deep): the pack is thin, and the client completes it from
 * its own objects. Without it the pack is self-contained.
 */

export interface RegenerateOptions {
  readonly view: RepoView;
  readonly packStore: Pick<PackStore, "openRange">;
  readonly zlib: Zlib;
  readonly memory: MemoryBudget;
  /** Rebuilds deltas that cannot be copied. */
  readonly reader: Pick<ObjectReader, "readObject">;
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
  const copies = await Copies.locate(objects, options.view, options.memory);
  const heldBase = options.externalBases
    ? heldBaseFinder(options.externalBases, options.view)
    : undefined;
  let builder: PackBuilder | undefined;
  let reservation: MemoryReservation | undefined;
  try {
    reservation = await options.memory.reserve(options.rangeBytes);
    const choosing = copies.count > objects.size;
    if (choosing) {
      await readHeaders(copies, objects, options, heldBase);
      copies.choose();
      copies.settleChains();
    } else copies.takeOnlyCopies();
    builder = await PackBuilder.start(objects.size, {
      sink: options.sink,
      zlib: options.zlib,
      memory: options.memory,
      ofsDelta: options.ofsDelta,
      maxDeltaDepth: GIT_MAX_DELTA_DEPTH,
      ...(options.externalBases ? { externalBases: options.externalBases } : {}),
    });
    const counts = await emit(copies, objects, options, builder, heldBase, !choosing);
    const finished = await builder.finish();
    finished.release();
    return { objectCount: objects.size, packLength: finished.packLength, ...counts };
  } catch (error) {
    builder?.release();
    throw error;
  } finally {
    reservation?.release();
    copies.release();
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
/** Object flag: rebuilt by the reader and written whole. */
const REBUILD = 1;
const UNWALKED = 0xffff;
const ON_WALK = 0xfffe;
/** Per copy while located: object, pack, offset, CRC32. */
const FOUND_BYTES = 4 + 4 + 8 + 4;
/** Per copy: object, pack, offset, CRC32, kind, size in its header, base object. */
const COPY_BYTES = 4 + 4 + 8 + 4 + 1 + 8 + 4;
/** Per object: chosen and smallest whole copy, depth, flags, offset written. */
const OBJECT_BYTES = 4 + 4 + 2 + 1 + 8;
const FIRST_CAPACITY = 1024;

/**
 * Every stored copy of the selected objects in flat arrays, each pack's
 * copies in offset order, packs in view order; and per object the copy
 * to send.
 */
class Copies {
  readonly count: number;
  readonly object: Uint32Array;
  readonly pack: Uint32Array;
  readonly offset: Float64Array;
  readonly crc32: Uint32Array;
  readonly kind: Uint8Array;
  readonly size: Float64Array;
  readonly base: Uint32Array;
  /** `first[p]` is pack `p`'s first copy; `first[packs]` the count. */
  readonly first: Uint32Array;
  readonly chosen: Uint32Array;
  readonly whole: Uint32Array;
  readonly depth: Uint16Array;
  readonly flags: Uint8Array;
  readonly written: Float64Array;
  readonly #reservation: MemoryReservation;

  private constructor(
    count: number,
    packs: number,
    objects: number,
    reservation: MemoryReservation,
  ) {
    this.count = count;
    this.object = new Uint32Array(count);
    this.pack = new Uint32Array(count);
    this.offset = new Float64Array(count);
    this.crc32 = new Uint32Array(count);
    this.kind = new Uint8Array(count);
    this.size = new Float64Array(count);
    this.base = new Uint32Array(count).fill(NONE);
    this.first = new Uint32Array(packs + 1);
    this.chosen = new Uint32Array(objects).fill(NONE);
    this.whole = new Uint32Array(objects).fill(NONE);
    this.depth = new Uint16Array(objects).fill(UNWALKED);
    this.flags = new Uint8Array(objects);
    this.written = new Float64Array(objects).fill(-1);
    this.#reservation = reservation;
  }

  /** Finds every copy of every object, as the reader looks them up. */
  static async locate(objects: OidTable, view: RepoView, memory: MemoryBudget): Promise<Copies> {
    const found = await Found.create(memory);
    try {
      const missing: Oid[] = [];
      for (let index = 0; index < objects.size; index++) {
        const oid = objects.oidAt(index);
        let any = false;
        for (const [p, pack] of view.packs.entries()) {
          if (pack.summary && !pack.summary.mayContain(oid)) continue;
          const hit = await pack.idx.lookup(oid);
          if (!hit) continue;
          await found.push(memory, index, p, hit.offset, await pack.idx.crc32At(hit.position));
          any = true;
        }
        if (!any) missing.push(oid);
      }
      if (missing.length > 0) throw new MissingObjectError(missing);
      const count = found.count;
      const packs = view.packs.length;
      const reservation = await memory.reserve(
        Math.max(1, count * (COPY_BYTES + 4) + objects.size * OBJECT_BYTES + (packs + 1) * 4),
      );
      const copies = new Copies(count, packs, objects.size, reservation);
      const order = new Uint32Array(count).map((_, c) => c);
      order.sort(
        (a, b) =>
          (found.pack[a] as number) - (found.pack[b] as number) ||
          (found.offset[a] as number) - (found.offset[b] as number),
      );
      for (let c = 0; c < count; c++) {
        const from = order[c] as number;
        copies.object[c] = found.object[from] as number;
        copies.pack[c] = found.pack[from] as number;
        copies.offset[c] = found.offset[from] as number;
        copies.crc32[c] = found.crc32[from] as number;
      }
      for (let p = 0, c = 0; p <= packs; p++) {
        while (c < count && (copies.pack[c] as number) < p) c++;
        copies.first[p] = c;
      }
      return copies;
    } finally {
      found.release();
    }
  }

  /** The selected object stored at `offset` of pack `p` (any of its copies), or -1. */
  objectAt(p: number, offset: number): number {
    let lo = this.first[p] as number;
    let hi = (this.first[p + 1] as number) - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >>> 1;
      const at = this.offset[mid] as number;
      if (at === offset) return this.object[mid] as number;
      if (at < offset) lo = mid + 1;
      else hi = mid - 1;
    }
    return -1;
  }

  takeOnlyCopies(): void {
    for (let c = 0; c < this.count; c++) this.chosen[this.object[c] as number] = c;
  }

  /**
   * Per object, its smallest usable copy by header size (the first in view
   * order on a tie), and its smallest whole copy. An object with no usable
   * copy is rebuilt.
   */
  choose(): void {
    for (let c = 0; c < this.count; c++) {
      const i = this.object[c] as number;
      const kind = this.kind[c] as number;
      const size = this.size[c] as number;
      const whole = this.whole[i] as number;
      if (kind === WHOLE && (whole === NONE || size < (this.size[whole] as number))) {
        this.whole[i] = c;
      }
      const chosen = this.chosen[i] as number;
      if (
        chosen === NONE ||
        (kind !== LOST && (this.kind[chosen] === LOST || size < (this.size[chosen] as number)))
      ) {
        this.chosen[i] = c;
      }
    }
    for (let i = 0; i < this.chosen.length; i++) {
      if (this.kind[this.chosen[i] as number] === LOST) this.flags[i] = REBUILD;
    }
  }

  /**
   * Gives every object its chain depth, breaking loops and cutting chains
   * past `MAX_DELTA_DEPTH` where a whole copy allows (see the file comment),
   * and rebuilding past `GIT_MAX_DELTA_DEPTH`.
   */
  settleChains(): void {
    const path: number[] = [];
    for (let start = 0; start < this.chosen.length; start++) {
      let at = start;
      for (;;) {
        while (this.depth[at] === UNWALKED) {
          const base = this.#baseOf(at);
          if (base < 0) {
            this.depth[at] = this.#ownDepth(at);
            break;
          }
          this.depth[at] = ON_WALK;
          path.push(at);
          at = base;
        }
        if (this.depth[at] !== ON_WALK) break;
        const loop = path.slice(path.indexOf(at));
        if (!loop.some((e) => this.#switchToWhole(e))) this.flags[at] = REBUILD;
        for (const e of path) this.depth[e] = UNWALKED;
        path.length = 0;
        at = start;
      }
      let d = this.depth[at] as number;
      for (let e = path.pop(); e !== undefined; e = path.pop()) {
        d = d + 1 > MAX_DELTA_DEPTH ? this.#shorten(e, d + 1) : d + 1;
        this.depth[e] = d;
      }
    }
  }

  #baseOf(i: number): number {
    if ((this.flags[i] as number) & REBUILD) return -1;
    const c = this.chosen[i] as number;
    return this.kind[c] === DELTA ? (this.base[c] as number) : -1;
  }

  #ownDepth(i: number): number {
    if ((this.flags[i] as number) & REBUILD) return 0;
    return this.kind[this.chosen[i] as number] === HELD ? 1 : 0;
  }

  #switchToWhole(i: number): boolean {
    const whole = this.whole[i] as number;
    if (whole === NONE || whole === this.chosen[i]) return false;
    this.chosen[i] = whole;
    this.flags[i] = (this.flags[i] as number) & ~REBUILD;
    return true;
  }

  // Object `e` would end a chain `d` deep, past `MAX_DELTA_DEPTH`; every
  // object below it has its depth. Returns `e`'s depth after the cut.
  #shorten(e: number, d: number): number {
    const chain = [e];
    for (let x = this.#baseOf(e); x >= 0 && chain.length <= MAX_DELTA_DEPTH; x = this.#baseOf(x)) {
      chain.push(x);
    }
    const k = chain.findIndex((x) => this.#switchToWhole(x));
    if (k >= 0) {
      for (let j = k; j > 0; j--) this.depth[chain[j] as number] = k - j;
      return k;
    }
    if (d <= GIT_MAX_DELTA_DEPTH) return d;
    this.flags[e] = REBUILD;
    return 0;
  }

  release(): void {
    this.#reservation.release();
  }
}

/** Copies as they are found, in growing arrays reserved before they are allocated. */
class Found {
  count = 0;
  object: Uint32Array;
  pack: Uint32Array;
  offset: Float64Array;
  crc32: Uint32Array;
  #reservation: MemoryReservation;

  private constructor(capacity: number, reservation: MemoryReservation) {
    this.object = new Uint32Array(capacity);
    this.pack = new Uint32Array(capacity);
    this.offset = new Float64Array(capacity);
    this.crc32 = new Uint32Array(capacity);
    this.#reservation = reservation;
  }

  static async create(memory: MemoryBudget): Promise<Found> {
    return new Found(FIRST_CAPACITY, await memory.reserve(FIRST_CAPACITY * FOUND_BYTES));
  }

  async push(
    memory: MemoryBudget,
    object: number,
    pack: number,
    offset: number,
    crc32: number,
  ): Promise<void> {
    if (this.count === this.object.length) await this.#grow(memory);
    const c = this.count++;
    this.object[c] = object;
    this.pack[c] = pack;
    this.offset[c] = offset;
    this.crc32[c] = crc32;
  }

  async #grow(memory: MemoryBudget): Promise<void> {
    const capacity = this.object.length * 2;
    const reservation = await memory.reserve(capacity * FOUND_BYTES);
    const grown = <T extends Uint32Array | Float64Array>(from: T, to: T): T => {
      to.set(from);
      return to;
    };
    this.object = grown(this.object, new Uint32Array(capacity));
    this.pack = grown(this.pack, new Uint32Array(capacity));
    this.offset = grown(this.offset, new Float64Array(capacity));
    this.crc32 = grown(this.crc32, new Uint32Array(capacity));
    this.#reservation.release();
    this.#reservation = reservation;
  }

  release(): void {
    this.#reservation.release();
  }
}

type HeldBase = (header: EntryHeader, packIndex: number) => Promise<Oid | undefined>;

/** Reads every copy's header, pack by pack in offset order: its kind, size and base. */
async function readHeaders(
  copies: Copies,
  objects: OidTable,
  options: RegenerateOptions,
  heldBase: HeldBase | undefined,
): Promise<void> {
  const view = options.view;
  for (let p = 0; p < view.packs.length; p++) {
    const pack = view.packs[p] as ViewPack;
    let sequential: SequentialPackReader | undefined;
    for (let c = copies.first[p] as number; c < (copies.first[p + 1] as number); c++) {
      sequential ??= new SequentialPackReader(
        options.packStore,
        pack,
        options.rangeBytes,
        options.stats,
      );
      const header = await readHeader(sequential, pack, copies.offset[c] as number);
      await classify(copies, objects, c, p, header, heldBase);
    }
  }
}

/** Records copy `c`'s size, kind and base object from its header. */
async function classify(
  copies: Copies,
  objects: OidTable,
  c: number,
  p: number,
  header: EntryHeader,
  heldBase: HeldBase | undefined,
): Promise<void> {
  copies.size[c] = header.size;
  if (header.kind !== "ofs-delta" && header.kind !== "ref-delta") {
    copies.kind[c] = WHOLE;
    return;
  }
  const base =
    header.kind === "ofs-delta"
      ? copies.objectAt(p, header.baseOffset)
      : objects.indexOf(header.baseOid);
  if (base >= 0) {
    copies.kind[c] = DELTA;
    copies.base[c] = base;
  } else {
    copies.kind[c] = (await heldBase?.(header, p)) === undefined ? LOST : HELD;
  }
}

/**
 * Writes every chosen copy, packs oldest first, each in offset order;
 * classifies each from the header it reads when `headersUnread`.
 */
async function emit(
  copies: Copies,
  objects: OidTable,
  options: RegenerateOptions,
  builder: PackBuilder,
  heldBase: HeldBase | undefined,
  headersUnread: boolean,
): Promise<{ copied: number; rebuilt: number; thin: number }> {
  let copied = 0;
  let rebuilt = 0;
  let thin = 0;
  for (let p = options.view.packs.length - 1; p >= 0; p--) {
    const pack = options.view.packs[p] as ViewPack;
    let sequential: SequentialPackReader | undefined;
    for (let c = copies.first[p] as number; c < (copies.first[p + 1] as number); c++) {
      const i = copies.object[c] as number;
      if (copies.chosen[i] !== c) continue;
      const oid = objects.oidAt(i);
      const offset = copies.offset[c] as number;
      let raw: { header: EntryHeader; bytes: Uint8Array } | undefined;
      if (!((copies.flags[i] as number) & REBUILD)) {
        sequential ??= new SequentialPackReader(
          options.packStore,
          pack,
          options.rangeBytes,
          options.stats,
        );
        raw = await readRawEntry(sequential, pack, offset, options.zlib);
        if (headersUnread) await classify(copies, objects, c, p, raw.header, heldBase);
      }
      const kind = copies.kind[c];
      let at: number;
      if (raw === undefined || kind === LOST) {
        const object = await options.reader.readObject(oid);
        if (!object) throw new MissingObjectError([oid]);
        at = await builder.addObject(object.type, object.bytes, oid);
        rebuilt++;
      } else {
        const copy = { oid, bytes: raw.bytes, offset, crc32: copies.crc32[c] as number };
        if (kind === WHOLE) {
          at = await builder.copyEntry(copy);
          copied++;
        } else if (kind === DELTA) {
          const base = copies.base[c] as number;
          const written = copies.written[base] as number;
          const baseOid = objects.oidAt(base);
          at = await builder.copyEntry(
            copy,
            written >= 0 ? { oid: baseOid, offset: written } : { oid: baseOid },
          );
          copied++;
        } else {
          const held = await heldBase?.(raw.header, p);
          if (held === undefined) throw new Error("regenerated pack: a held base was lost");
          at = await builder.copyEntry(copy, { oid: held });
          thin++;
        }
      }
      copies.written[i] = at;
    }
  }
  return { copied, rebuilt, thin };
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

/**
 * The held object a stored delta's base is, if any. A REF_DELTA names its
 * base; an OFS_DELTA's base is found by where the held objects are stored,
 * located once (in memory, one lookup per held object and pack) on first
 * need.
 */
function heldBaseFinder(held: OidTable, view: RepoView) {
  let stored: Promise<Map<string, Oid>> | undefined;
  const locateHeld = async () => {
    const at = new Map<string, Oid>();
    for (let i = 0; i < held.size; i++) {
      const oid = held.oidAt(i);
      for (const [p, pack] of view.packs.entries()) {
        if (pack.summary && !pack.summary.mayContain(oid)) continue;
        const hit = await pack.idx.lookup(oid);
        if (hit) at.set(`${p}:${hit.offset}`, oid);
      }
    }
    return at;
  };
  return async (header: EntryHeader, packIndex: number): Promise<Oid | undefined> => {
    if (header.kind === "ref-delta") {
      return held.has(header.baseOid) ? header.baseOid : undefined;
    }
    if (header.kind !== "ofs-delta") return undefined;
    stored ??= locateHeld();
    return (await stored).get(`${packIndex}:${header.baseOffset}`);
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
