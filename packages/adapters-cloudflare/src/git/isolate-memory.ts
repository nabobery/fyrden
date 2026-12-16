/**
 * How often work that waits for memory another object of the isolate holds
 * asks for it again. Proposed. Each object asks on a timer of its own, so
 * it goes on in its own context, and nothing in the isolate's shared state
 * refers to a waiter: a promise another object can settle would keep the
 * instance of a reset object, and all its memory, alive (measured
 * 2026-12-16 with workerd 1.20261101.1).
 */
export const ISOLATE_RETRY_MS = 50;

/**
 * The live instances of the isolate's Durable Objects that share a limit,
 * each by its object's id. Weak: an instance reset without giving its
 * memory back is forgotten when the object is constructed again, or once
 * the runtime has collected it. Memory still reachable still counts.
 * `WeakRef` is on by default since 2025-05-05 (verified 2026-12-16:
 * https://developers.cloudflare.com/workers/configuration/compatibility-flags/);
 * when the runtime collects is its own choice.
 */
export class IsolateMembers<T extends object> {
  readonly #members = new Map<string, WeakRef<T>>();

  /** Adds `member`, in place of any earlier instance of the same object. */
  join(objectId: string, member: T): void {
    this.#members.set(objectId, new WeakRef(member));
  }

  live(): T[] {
    const live: T[] = [];
    for (const [objectId, ref] of this.#members) {
      const member = ref.deref();
      if (member === undefined) this.#members.delete(objectId);
      else live.push(member);
    }
    return live;
  }
}

/** Where a reservation that may wait stands among those of every object. */
export interface MemoryPlace {
  /** Its turn (`MemoryCeiling.arrive`). */
  readonly arrived: number;
  /** An operation not yet started: it holds nothing, so it yields to every other waiter. */
  readonly starting: boolean;
  /** When its wait ends, by the ceiling's clock. */
  readonly until: number;
}

/** What one object's budget holds, and the first of its waiters that only the ceiling keeps waiting. */
export interface CeilingMember {
  reserved: number;
  waiting: MemoryPlace | undefined;
  /**
   * Gives back what the object keeps only for speed; undefined while there
   * is nothing to ask for. Called from other objects' requests, so it only
   * drops memory and does no I/O.
   */
  readonly shed: (() => void) | undefined;
}

const isAhead = (a: MemoryPlace, b: MemoryPlace) =>
  a.starting === b.starting ? a.arrived < b.arrived : !a.starting;

/**
 * The bytes the memory budgets of all Durable Objects in one isolate may
 * reserve between them. Workers memory is measured per isolate, which can
 * host several objects (verified 2026-12-16:
 * https://developers.cloudflare.com/durable-objects/reference/in-memory-state/).
 */
export class MemoryCeiling {
  readonly #members = new IsolateMembers<CeilingMember>();
  #arrivals = 0;

  constructor(
    readonly totalBytes: number,
    readonly now: () => number = () => Date.now(),
  ) {}

  get reservedBytes(): number {
    return this.#members.live().reduce((sum, member) => sum + member.reserved, 0);
  }

  join(objectId: string, member: CeilingMember): void {
    this.#members.join(objectId, member);
  }

  /** The next turn in the isolate's arrival order. */
  arrive(): number {
    return ++this.#arrivals;
  }

  /**
   * Whether `member` may reserve `bytes` more now; it counts them itself, in
   * the same turn. With a `place`, a start or a member holding nothing stands
   * behind other objects' waiters ahead of it: a wait that is over no longer
   * is, so an object reset while it waited holds the others back no longer
   * than its own limit. A member that holds bytes goes ahead with what fits,
   * as it may need them to finish; one that keeps holding bytes can therefore
   * make another object's waiter reach its limit and fail.
   */
  admits(member: CeilingMember, bytes: number, place?: MemoryPlace): boolean {
    const live = this.#members.live();
    if (place && (place.starting || member.reserved === 0)) {
      const now = this.now();
      for (const other of live) {
        const { waiting } = other;
        if (other !== member && waiting && now < waiting.until && isAhead(waiting, place))
          return false;
      }
    }
    const reserved = (members: readonly CeilingMember[]) =>
      members.reduce((sum, each) => sum + each.reserved, 0);
    const fits = () => bytes <= this.totalBytes - reserved(live);
    if (fits()) return true;
    const shedding = live.filter((other) => other !== member && other.shed);
    if (reserved(live) - reserved(shedding) + bytes > this.totalBytes) return false;
    for (const other of shedding) {
      other.shed?.();
      if (fits()) return true;
    }
    return false;
  }
}
