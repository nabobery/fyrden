import { PUSH_BODY_IDLE_MS, PUSH_BODY_MEMORY_BYTES } from "./tuning.js";

export interface HeldBody {
  /** Counts `bytes` more as held; false, with none of them counted, when they do not fit. */
  take(bytes: number): boolean;
  /** The body still arrives, whether or not it needs more room yet. */
  progress(): void;
  /** `bytes` of what was taken are stored, and no longer held. */
  release(bytes: number): void;
  /** Releases all that is still held. */
  close(): void;
}

interface Entry {
  bytes: number;
  /** Whether `bytes` are in the total: false once taken back, or closed. */
  counted: boolean;
  progressAt: number;
}

/**
 * The bytes of push bodies held in one isolate's memory, up to `capBytes`
 * over all its requests.
 *
 * The total lives as long as the isolate, but an invocation ended by the
 * platform (its client gone, its CPU limit reached) may never release what
 * it took. So when a body needs room, the bytes of any body without
 * progress (a chunk read, a part stored) for `PUSH_BODY_IDLE_MS` are taken
 * back. Should such a body go on after all, its next `take` counts all it
 * holds again, or fails.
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
    const entry: Entry = { bytes: 0, counted: false, progressAt: this.now() };
    return {
      take: (bytes) => {
        entry.progressAt = this.now();
        const added = entry.counted ? bytes : entry.bytes + bytes;
        if (this.#heldBytes + added > this.capBytes) this.#takeBackIdle();
        if (this.#heldBytes + added > this.capBytes) return false;
        entry.bytes += bytes;
        entry.counted = true;
        this.#counted.add(entry);
        this.#heldBytes += added;
        return true;
      },
      progress: () => {
        entry.progressAt = this.now();
      },
      release: (bytes) => {
        entry.progressAt = this.now();
        entry.bytes -= bytes;
        if (entry.counted) this.#heldBytes -= bytes;
      },
      close: () => {
        this.#uncount(entry);
        entry.bytes = 0;
      },
    };
  }

  #takeBackIdle(): void {
    const idleSince = this.now() - PUSH_BODY_IDLE_MS;
    for (const entry of this.#counted) if (entry.progressAt <= idleSince) this.#uncount(entry);
  }

  #uncount(entry: Entry): void {
    if (!entry.counted) return;
    entry.counted = false;
    this.#counted.delete(entry);
    this.#heldBytes -= entry.bytes;
  }
}

/** The isolate's one count, shared by every push it serves. */
export const pushBodyMemory = new PushBodyMemory(PUSH_BODY_MEMORY_BYTES);
