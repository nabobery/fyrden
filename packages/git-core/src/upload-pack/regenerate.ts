import type { OidTable } from "../graph/oid-table.js";
import type { Oid } from "../object/oid.js";
import { decodeEntryHeader, type EntryHeader, PACK_TRAILER_BYTES } from "../pack/entry-header.js";
import { PackError } from "../pack/errors.js";
import { inflateEntry, maxCompressedBytes, NeedMoreInput } from "../pack/inflate.js";
import { DEFAULT_PACK_LIMITS } from "../pack/parse.js";
import { MAX_DELTA_DEPTH, PackBuilder, type PackSink } from "../pack-write/pack-builder.js";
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
 * copy by the size in its entry header: a whole copy, or a delta whose
 * base is also sent (or held, below). Their headers are read first, one
 * sequential pass over the packs holding them.
 *
 * Packs are written oldest first, since deltas are made against older
 * objects. A whole object is copied byte for byte, and a delta once its
 * base is written, so every delta points backwards and no chain can loop;
 * a delta whose base is not written yet waits for a later pass. A delta
 * that would make a chain longer than `MAX_DELTA_DEPTH`, or that waits on
 * a loop, is sent from its object's whole copy instead, or rebuilt. Any
 * other delta is rebuilt by the object reader and written whole: its base
 * may be an object the client lacks and is not sent, or one outside this
 * repository's reachable closure (a pack shared with other repositories),
 * and a regenerated pack never deltas against such an object.
 *
 * With `externalBases` (the client sent `thin-pack`), a delta whose base
 * is not sent but is one of those objects is copied as a REF_DELTA against
 * it: the pack is thin, and the client completes it from its own objects.
 * Without it the pack is self-contained.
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
    await chooseCopies(copies, objects, options, heldBase);
    builder = await PackBuilder.start(objects.size, {
      sink: options.sink,
      zlib: options.zlib,
      memory: options.memory,
      ofsDelta: options.ofsDelta,
      ...(options.externalBases ? { externalBases: options.externalBases } : {}),
    });
    const counts = await emit(copies, objects, options, builder, heldBase);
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

/** Passes over the packs before every remaining delta is written whole. */
const MAX_PASSES = MAX_DELTA_DEPTH + 2;
const NONE = 0xffffffff;
/** Per stored copy: object, pack, offset, CRC32. */
const COPY_BYTES = 4 + 4 + 8 + 4;
/** Per object: chosen and whole copies, copies seen, their sizes, offset written, depth. */
const OBJECT_BYTES = 4 + 4 + 1 + 8 + 8 + 8 + 1;

/**
 * Every stored copy of the selected objects, as flat arrays: copies are in
 * view pack order, each pack's in offset order. Per object, the copy to
 * send (`chosen`, the first in view order until `chooseCopies`), its
 * smallest whole copy when known, and what is written.
 */
class Copies {
  readonly count: number;
  readonly object: Uint32Array;
  readonly pack: Uint32Array;
  readonly offset: Float64Array;
  readonly crc32: Uint32Array;
  /** `first[p]` is pack `p`'s first copy; `first[packs]` the total. */
  readonly first: Uint32Array;
  readonly chosen: Uint32Array;
  readonly whole: Uint32Array;
  /** Copies per object, at most 2 (only "more than one" matters). */
  readonly stored: Uint8Array;
  /** Header size of the chosen copy, once a usable one is chosen. */
  readonly size: Float64Array;
  readonly wholeSize: Float64Array;
  readonly written: Float64Array;
  readonly depth: Uint8Array;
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
    this.first = new Uint32Array(packs + 1);
    this.chosen = new Uint32Array(objects).fill(NONE);
    this.whole = new Uint32Array(objects).fill(NONE);
    this.stored = new Uint8Array(objects);
    this.size = new Float64Array(objects).fill(Number.POSITIVE_INFINITY);
    this.wholeSize = new Float64Array(objects).fill(Number.POSITIVE_INFINITY);
    this.written = new Float64Array(objects).fill(-1);
    this.depth = new Uint8Array(objects);
    this.#reservation = reservation;
  }

  /** Finds every copy of every object, as the reader looks them up. */
  static async locate(objects: OidTable, view: RepoView, memory: MemoryBudget): Promise<Copies> {
    const hits: { index: number; offset: number; crc32: number }[][] = view.packs.map(() => []);
    const missing: Oid[] = [];
    let count = 0;
    for (let index = 0; index < objects.size; index++) {
      const oid = objects.oidAt(index);
      let found = false;
      for (const [p, pack] of view.packs.entries()) {
        if (pack.summary && !pack.summary.mayContain(oid)) continue;
        const hit = await pack.idx.lookup(oid);
        if (!hit) continue;
        hits[p]?.push({ index, offset: hit.offset, crc32: await pack.idx.crc32At(hit.position) });
        found = true;
        count++;
      }
      if (!found) missing.push(oid);
    }
    if (missing.length > 0) throw new MissingObjectError(missing);
    const reservation = await memory.reserve(
      Math.max(1, count * COPY_BYTES + objects.size * OBJECT_BYTES + (view.packs.length + 1) * 4),
    );
    const copies = new Copies(count, view.packs.length, objects.size, reservation);
    let c = 0;
    for (const [p, list] of hits.entries()) {
      copies.first[p] = c;
      list.sort((a, b) => a.offset - b.offset);
      for (const hit of list) {
        copies.object[c] = hit.index;
        copies.pack[c] = p;
        copies.offset[c] = hit.offset;
        copies.crc32[c] = hit.crc32;
        if (copies.chosen[hit.index] === NONE) copies.chosen[hit.index] = c;
        copies.stored[hit.index] = Math.min(2, (copies.stored[hit.index] as number) + 1);
        c++;
      }
    }
    copies.first[view.packs.length] = c;
    // `chosen` must be the first copy in view order: packs were walked in that order.
    for (let p = 0, at = 0; p < view.packs.length; p++) {
      for (; at < (copies.first[p + 1] as number); at++) {
        const i = copies.object[at] as number;
        if ((copies.pack[copies.chosen[i] as number] as number) > p) copies.chosen[i] = at;
      }
    }
    return copies;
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

  release(): void {
    this.#reservation.release();
  }
}

type HeldBase = (header: EntryHeader, packIndex: number) => Promise<Oid | undefined>;

/** The selected object a stored delta's base is, or -1 when the base is not sent. */
function sentBase(copies: Copies, objects: OidTable, header: EntryHeader, p: number): number {
  if (header.kind === "ofs-delta") return copies.objectAt(p, header.baseOffset);
  if (header.kind === "ref-delta") return objects.indexOf(header.baseOid);
  return -1;
}

/**
 * For each object stored more than once, reads the headers of its copies
 * (pack by pack, in offset order) and chooses the smallest usable one by
 * the size in its header (the first in view order on a tie), noting its
 * smallest whole copy as a fallback.
 */
async function chooseCopies(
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
      const i = copies.object[c] as number;
      if (copies.stored[i] !== 2) continue;
      sequential ??= new SequentialPackReader(
        options.packStore,
        pack,
        options.rangeBytes,
        options.stats,
      );
      const header = await readHeader(sequential, pack, copies.offset[c] as number);
      const delta = header.kind === "ofs-delta" || header.kind === "ref-delta";
      if (!delta && header.size < (copies.wholeSize[i] as number)) {
        copies.whole[i] = c;
        copies.wholeSize[i] = header.size;
      }
      if (header.size >= (copies.size[i] as number)) continue;
      const usable =
        !delta ||
        sentBase(copies, objects, header, p) >= 0 ||
        (await heldBase?.(header, p)) !== undefined;
      if (!usable) continue;
      copies.chosen[i] = c;
      copies.size[i] = header.size;
    }
  }
}

/**
 * Writes every chosen copy, packs oldest first, in passes: a delta whose
 * base is not written yet waits for a later pass. A pass that writes
 * nothing is waiting on a loop: its first waiting object falls back to its
 * whole copy, or is rebuilt. The last pass rebuilds whatever still waits.
 */
async function emit(
  copies: Copies,
  objects: OidTable,
  options: RegenerateOptions,
  builder: PackBuilder,
  heldBase: HeldBase | undefined,
): Promise<{ copied: number; rebuilt: number; thin: number }> {
  const { view } = options;
  let copied = 0;
  let rebuilt = 0;
  let thin = 0;
  let remaining = objects.size;
  const wrote = (i: number, at: number, depth: number) => {
    copies.written[i] = at;
    copies.depth[i] = depth;
    remaining--;
  };
  const rebuild = async (i: number) => {
    const oid = objects.oidAt(i);
    const object = await options.reader.readObject(oid);
    if (!object) throw new MissingObjectError([oid]);
    wrote(i, await builder.addObject(object.type, object.bytes, oid), 0);
    rebuilt++;
  };
  let switched = false;
  // Sends object `i` from its whole copy (in a later pack or pass), or rebuilds it now.
  const fallBack = async (i: number, now: boolean) => {
    const whole = copies.whole[i] as number;
    if (!now && whole !== NONE && whole !== copies.chosen[i]) {
      copies.chosen[i] = whole;
      switched = true;
    } else await rebuild(i);
  };
  for (let pass = 1; remaining > 0; pass++) {
    const last = pass >= MAX_PASSES;
    const before = remaining;
    switched = false;
    let firstWaiting = -1;
    for (let p = view.packs.length - 1; p >= 0; p--) {
      const pack = view.packs[p] as ViewPack;
      let sequential: SequentialPackReader | undefined;
      for (let c = copies.first[p] as number; c < (copies.first[p + 1] as number); c++) {
        const i = copies.object[c] as number;
        if ((copies.written[i] as number) >= 0 || copies.chosen[i] !== c) continue;
        sequential ??= new SequentialPackReader(
          options.packStore,
          pack,
          options.rangeBytes,
          options.stats,
        );
        const offset = copies.offset[c] as number;
        const header = await readHeader(sequential, pack, offset);
        const delta = header.kind === "ofs-delta" || header.kind === "ref-delta";
        const base = delta ? sentBase(copies, objects, header, p) : -1;
        // A delta waiting for its base is read in the pass that writes it.
        if (base >= 0 && (copies.written[base] as number) < 0 && !last) {
          if (firstWaiting < 0) firstWaiting = i;
          continue;
        }
        const raw = await readRawEntry(sequential, pack, offset, options.zlib);
        const copy = {
          oid: objects.oidAt(i),
          bytes: raw.bytes,
          offset,
          crc32: copies.crc32[c] as number,
        };
        if (!delta) {
          wrote(i, await builder.copyEntry(copy), 0);
          copied++;
          continue;
        }
        if (base >= 0) {
          const at = copies.written[base] as number;
          const depth = (copies.depth[base] as number) + 1;
          if (at < 0 || depth > MAX_DELTA_DEPTH) {
            await fallBack(i, last);
            continue;
          }
          wrote(i, await builder.copyEntry(copy, { oid: objects.oidAt(base), offset: at }), depth);
          copied++;
          continue;
        }
        // A delta whose base is not sent: keep it against a base the
        // client holds (thin), else rebuild the object whole.
        const held = await heldBase?.(header, p);
        if (held !== undefined) {
          wrote(i, await builder.copyEntry(copy, { oid: held }), 1);
          thin++;
        } else await rebuild(i);
      }
    }
    if (remaining > 0 && remaining === before && !switched) {
      if (firstWaiting < 0) throw new Error("regenerated pack: no object is left to write");
      await fallBack(firstWaiting, false);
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
