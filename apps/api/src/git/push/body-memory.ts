import { PUSH_BODY_IDLE_MS, PUSH_BODY_MEMORY_BYTES } from "./tuning.js";

export interface HeldBody {
  /**
   * The blocks the body holds, set by its owner. Replaced by an empty list
   * when the body is taken back; the old list is left as it is, since a
   * store may still be reading it.
   */
  blocks: Uint8Array[];
  /**
   * Counts `bytes` more as held; false, with none of them counted, when they
   * do not fit or the body was taken back.
   */
  take(bytes: number): boolean;
  /**
   * The body still arrives, whether or not it needs more room yet; false
   * when it was taken back: its blocks are gone, and it cannot go on.
   */
  progress(): boolean;
  /** `bytes` of what was taken are stored, and no longer held. */
  release(bytes: number): void;
  /** Releases all that is still held. */
  close(): void;
}

interface Entry {
  readonly held: HeldBody;
  bytes: number;
  progressAt: number;
  takenBack: boolean;
}

/**
 * The bytes of push bodies held in one isolate's memory, up to `capBytes`
 * over all its requests.
 *
 * The total lives as long as the isolate, but an invocation ended by the
 * platform (its client gone, its CPU limit reached) may never release what
 * it took. So when a body needs room, bodies without progress (a chunk
 * read, a part stored) for `PUSH_BODY_IDLE_MS` are taken back until it
 * fits: their blocks are dropped and their bytes no longer counted. Such a
 * body may belong to a live request that only stalled. Workers refuse I/O
 * on behalf of another request, so its stream and upload are left alone:
 * it learns that it was taken back when it goes on, and must end.
 *
 * Blocks being stored when their body is taken back stay in memory,
 * uncounted, until that store settles. Such a body is taken back all the
 * same, since its invocation may have ended in the middle of the store.
 */
export class PushBodyMemory {
  #heldBytes = 0;
  readonly #counted = new Set<Entry>();

  constructor(
    private readonly capBytes: number,
    private readonly now: () => number = () => Date.now(),
  ) {}

  get heldBytes(): number {
    return this.#heldBytes;
  }

  open(): HeldBody {
    const held: HeldBody = {
      blocks: [],
      take: (bytes) => {
        if (entry.takenBack) return false;
        entry.progressAt = this.now();
        if (!this.#fits(bytes)) this.#takeBackIdle(bytes);
        if (!this.#fits(bytes)) return false;
        entry.bytes += bytes;
        this.#counted.add(entry);
        this.#heldBytes += bytes;
        return true;
      },
      progress: () => {
        entry.progressAt = this.now();
        return !entry.takenBack;
      },
      release: (bytes) => {
        entry.progressAt = this.now();
        if (!this.#counted.has(entry)) return;
        entry.bytes -= bytes;
        this.#heldBytes -= bytes;
      },
      close: () => this.#uncount(entry),
    };
    const entry: Entry = { held, bytes: 0, progressAt: this.now(), takenBack: false };
    return held;
  }

  #fits(bytes: number): boolean {
    return this.#heldBytes + bytes <= this.capBytes;
  }

  #takeBackIdle(needed: number): void {
    const idleSince = this.now() - PUSH_BODY_IDLE_MS;
    for (const entry of this.#counted) {
      if (this.#fits(needed)) return;
      if (entry.progressAt > idleSince) continue;
      entry.takenBack = true;
      entry.held.blocks = [];
      this.#uncount(entry);
    }
  }

  #uncount(entry: Entry): void {
    if (!this.#counted.delete(entry)) return;
    this.#heldBytes -= entry.bytes;
    entry.bytes = 0;
  }
}

/** The isolate's one count, shared by every push it serves. */
export const pushBodyMemory = new PushBodyMemory(PUSH_BODY_MEMORY_BYTES);
