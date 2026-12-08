import { OID_BYTES } from "../object/oid.js";
import type { MemoryBudget, MemoryReservation } from "../ports/memory-budget.js";

/*
 * The entries written so far, in pack order, as flat typed arrays (what the
 * `.idx` writer takes and what a checkpoint saves): 20-byte oid, offset,
 * CRC32 and delta base per entry, 36 bytes in all. Every byte is reserved
 * from the memory budget before it is allocated.
 */

export const ENTRY_TABLE_BYTES_PER_ENTRY = OID_BYTES + 8 + 4 + 4;
/** `bases` of a whole entry. */
export const WHOLE_ENTRY = 0xffffffff;
/** `bases` of a REF_DELTA: its base is found from the REF_DELTA list when the pack is finished. */
export const REF_DELTA_ENTRY = 0xfffffffe;
/**
 * `bases` of an entry restored from a checkpoint, which does not save bases
 * (and the entry index of its REF_DELTA record): the chain check stops there.
 */
export const UNKNOWN_BASE = 0xfffffffc;
const MIN_CAPACITY = 256;

/**
 * The most a table holds at once while it grows to `count` entries: the old
 * and new arrays during its last doubling.
 */
export function entryTablePeakBytes(count: number): number {
  let capacity = 0;
  let peak = 0;
  while (capacity < count) {
    const next = Math.min(Math.max(capacity * 2, MIN_CAPACITY, capacity + 1), count);
    peak = Math.max(peak, (capacity + next) * ENTRY_TABLE_BYTES_PER_ENTRY);
    capacity = next;
  }
  return peak;
}

export class EntryTable {
  readonly #memory: MemoryBudget;
  readonly #maxCount: number;
  #reservation: MemoryReservation | undefined;
  #capacity = 0;
  count = 0;
  oids = new Uint8Array(0);
  offsets = new Float64Array(0);
  crc32s = new Uint32Array(0);
  /** Per entry: the index of its delta base entry, `WHOLE_ENTRY`, `REF_DELTA_ENTRY` or `UNKNOWN_BASE`. */
  bases = new Uint32Array(0);

  /** The table never grows past `maxCount` entries (the pack's object count). */
  constructor(memory: MemoryBudget, maxCount: number) {
    this.#memory = memory;
    this.#maxCount = maxCount;
  }

  async add(oid: Uint8Array, offset: number, crc: number, base: number): Promise<void> {
    if (this.count === this.#capacity) await this.#grow(this.count + 1);
    const i = this.count++;
    this.oids.set(oid.subarray(0, OID_BYTES), i * OID_BYTES);
    this.offsets[i] = offset;
    this.crc32s[i] = crc;
    this.bases[i] = base;
  }

  /** The index of the entry at `offset`, or -1 (offsets increase in pack order). */
  indexAt(offset: number): number {
    let lo = 0;
    let hi = this.count - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >>> 1;
      const at = this.offsets[mid] as number;
      if (at === offset) return mid;
      if (at < offset) lo = mid + 1;
      else hi = mid - 1;
    }
    return -1;
  }

  /** Makes room for `count` entries at once (restoring a checkpoint). */
  async ensure(count: number): Promise<void> {
    if (count > this.#capacity) await this.#grow(count);
  }

  release(): void {
    this.#reservation?.release();
    this.#reservation = undefined;
  }

  async #grow(atLeast: number): Promise<void> {
    const capacity = Math.min(
      Math.max(this.#capacity * 2, MIN_CAPACITY, atLeast),
      Math.max(this.#maxCount, atLeast),
    );
    const reservation = await this.#memory.reserve(capacity * ENTRY_TABLE_BYTES_PER_ENTRY);
    const oids = new Uint8Array(capacity * OID_BYTES);
    oids.set(this.oids);
    const offsets = new Float64Array(capacity);
    offsets.set(this.offsets);
    const crc32s = new Uint32Array(capacity);
    crc32s.set(this.crc32s);
    const bases = new Uint32Array(capacity);
    bases.set(this.bases);
    this.oids = oids;
    this.offsets = offsets;
    this.crc32s = crc32s;
    this.bases = bases;
    this.#reservation?.release();
    this.#reservation = reservation;
    this.#capacity = capacity;
  }
}

const OID_LIST_BYTES_PER_ENTRY = OID_BYTES + 4;

/** The most an `OidList` holds at once while it grows to `count` entries. */
export function oidListPeakBytes(count: number): number {
  let slots = 0;
  let peak = 0;
  while (slots < count) {
    const next = Math.max(slots + 1, slots * 2, MIN_CAPACITY);
    peak = Math.max(peak, (slots + next) * OID_LIST_BYTES_PER_ENTRY);
    slots = next;
  }
  return peak;
}

/** The REF_DELTA entries written: each one's base oid (20 bytes) and entry index (4 bytes). */
export class OidList {
  readonly #memory: MemoryBudget;
  #reservation: MemoryReservation | undefined;
  count = 0;
  bytes = new Uint8Array(0);
  entries = new Uint32Array(0);

  constructor(memory: MemoryBudget) {
    this.#memory = memory;
  }

  async add(oid: Uint8Array, entry: number): Promise<void> {
    await this.ensure(this.count + 1);
    this.bytes.set(oid.subarray(0, OID_BYTES), this.count * OID_BYTES);
    this.entries[this.count] = entry;
    this.count++;
  }

  async ensure(count: number): Promise<void> {
    if (count <= this.entries.length) return;
    const slots = Math.max(count, this.count * 2, MIN_CAPACITY);
    const reservation = await this.#memory.reserve(slots * OID_LIST_BYTES_PER_ENTRY);
    const next = new Uint8Array(slots * OID_BYTES);
    next.set(this.bytes);
    const entries = new Uint32Array(slots);
    entries.set(this.entries);
    this.bytes = next;
    this.entries = entries;
    this.#reservation?.release();
    this.#reservation = reservation;
  }

  release(): void {
    this.#reservation?.release();
    this.#reservation = undefined;
  }
}
