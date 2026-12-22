import type { MemoryBudget } from "../ports/memory-budget.js";
import { DEFAULT_COMPACTION_READ_BYTES } from "./compact.js";
import { CompactionPlan, type CompactionSource } from "./compaction-plan.js";
import { type PackRangeRead, WindowReader } from "./window-reader.js";

/*
 * A compaction's plan made in steps, for callers that must bound the range
 * reads of each step: planning reads the header of every entry not left
 * out, about one read per window of every source. `run` stops before a
 * read once `stop` returns true; `checkpoint` saves what was read, and
 * `resume` continues from it without reading it again. `finish` returns
 * the plan `Compaction.savePlan` would, to start the compaction with
 * (`Compaction.start` with `plan`): the pack written is the same.
 */

export interface CompactionPlanningOptions {
  /** Range reads of the source packs (`PackStore.openRange`). */
  readonly read: PackRangeRead;
  /** The plan arrays and the read window are reserved here. */
  readonly memory: MemoryBudget;
  /** Bytes per source read. Default 8 MiB. */
  readonly readBytes?: number;
}

export class CompactionPlanning {
  #plan: CompactionPlan | undefined;
  readonly #reader: WindowReader;

  private constructor(plan: CompactionPlan, reader: WindowReader) {
    this.#plan = plan;
    this.#reader = reader;
  }

  static async start(
    sources: readonly CompactionSource[],
    options: CompactionPlanningOptions,
  ): Promise<CompactionPlanning> {
    const window = reader(options);
    return new CompactionPlanning(await CompactionPlan.open(sources, options.memory), window);
  }

  /**
   * Continues from `checkpoint()` over the same sources (keep sets
   * included), reading nothing. One for other sources, or damaged, is
   * refused (`bad-checkpoint`).
   */
  static async resume(
    sources: readonly CompactionSource[],
    checkpoint: Uint8Array,
    options: CompactionPlanningOptions,
  ): Promise<CompactionPlanning> {
    const window = reader(options);
    return new CompactionPlanning(
      await CompactionPlan.reopen(sources, checkpoint, options.memory),
      window,
    );
  }

  /** Reads headers until every one is read (true) or `stop` returns true before a range read (false). */
  async run(stop?: () => boolean): Promise<boolean> {
    const done = await this.#current().readHeaders(this.#reader, stop);
    if (done) this.#reader.release();
    return done;
  }

  checkpoint(): Uint8Array {
    return this.#current().saveProgress();
  }

  /** The plan, once `run` returned true; the planning is released. */
  finish(): Uint8Array {
    const plan = this.#current();
    if (!plan.headersRead) throw new Error("compaction planning is not done");
    try {
      plan.complete();
      return plan.serialize();
    } finally {
      this.release();
    }
  }

  /** Returns every reservation; the planning cannot be used afterwards. */
  release(): void {
    this.#plan?.release();
    this.#plan = undefined;
    this.#reader.release();
  }

  #current(): CompactionPlan {
    if (this.#plan === undefined) throw new Error("compaction planning was released");
    return this.#plan;
  }
}

function reader(options: CompactionPlanningOptions): WindowReader {
  return new WindowReader(
    options.read,
    options.readBytes ?? DEFAULT_COMPACTION_READ_BYTES,
    options.memory,
  );
}
