import {
  FinalJobError,
  type Job,
  type JobHandler,
  type RepoGitStorage,
  type SliceResult,
} from "@fyrden/adapters-cloudflare/git";
import type { Logger } from "@fyrden/adapters-cloudflare/obs";
import {
  type BitSet,
  type BlockCache,
  type Oid,
  oidFromBytes,
  type PackId,
} from "@fyrden/git-core";
import {
  type CleanupPending,
  type DamageProbe,
  damageFound,
  damageStillInView,
  looksLikeDamage,
  stopOnDamage,
  withCleanupPending,
} from "./damage.js";
import { type GcSwapPlan, gcSwap } from "./gc-swap.js";
import { sourceUnits, splitsUnitsWhole } from "./gc-units.js";
import { newRunId } from "./ids.js";
import { decodeBitSets, encodeBitSets, MarkSession, markName } from "./mark.js";
import type { MaintenancePolicy } from "./policy.js";
import { reflogRoots } from "./reflog-roots.js";
import {
  MAX_FAILED_RESTARTS,
  type RestartCursor,
  repeatedFailure,
  restartAfterFailures,
  restartsOf,
} from "./restarts.js";
import {
  discardRewrite,
  RewriteRefusedError,
  type RewriteState,
  refusedRewriteFailure,
  releaseOutputLease,
  rewriteSlice,
} from "./rewrite.js";
import { GC_JOB_ID } from "./schedule.js";
import {
  attemptEach,
  type CallCounter,
  decodeJson,
  deleteRunScratch,
  discardOutput,
  encodeJson,
  getScratch,
  putScratch,
  scratchRun,
  swapped,
} from "./storage.js";

/*
 * Garbage collection of one repository, as resumable alarm
 * slices:
 *
 * 1. Snapshot: the live packs and garbage packs are the sources (borrowed
 *    ones too: a fork network's packs this repository reads); the roots
 *    are the refs, then the reflog entries within the retention and the
 *    further roots the repository names (its pull requests' recorded bases).
 * 2. Mark: every object reachable from the refs, then from the reflog, in
 *    one bit set per source (the refs-only marks are kept: they decide
 *    which packs are all-reachable).
 * 3. Decide: a live pack fully marked is left alone; one with unmarked
 *    objects is split into its reachable objects (into one new `gc` pack)
 *    and its unreachable ones (into one `garbage` pack per run, so a
 *    rescued object's closure is in that pack or in live packs). A pack unit
 *    (a thin pack and its completion pack) is split whole, as its deltas name
 *    bases only the unit may hold. A unit with a borrowed pack is not split:
 *    a pull import can take one retained pack of a unit back as its own and
 *    borrow another (pull-import.ts), and such a unit stays in the view whole
 *    while it has an own pack. Objects of
 *    garbage packs found reachable again are copied into the `gc` pack and
 *    the garbage pack is touched. Borrowed packs are marked (so objects of
 *    own packs reached only through them are found) but never rewritten:
 *    their bytes are the network's. A borrowed pack nothing in its unit
 *    reaches leaves the view as garbage, comes back if something reaches it
 *    again, and is condemned after the garbage time to live (its claim is
 *    then released to the network, see pack-retire.ts).
 * 4. Write the outputs (resumable, see rewrite.ts). A plan that splits a
 *    unit in part (one decided by an earlier release) starts the run again.
 * 5. Swap, under the commit lock, after a final walk from refs that moved
 *    during the run (which restarts the decision if it finds an object the
 *    run was about to treat as garbage): the outputs go in, the split packs
 *    are superseded, garbage packs past their time to live since their last
 *    touch with nothing reachable are condemned, and packs every object of
 *    which the refs reach are flagged all-reachable.
 *
 * Physical deletion is the retire job's (30 days after, see pack-retire.ts).
 */

interface Output {
  readonly packId: PackId;
  readonly objects: number;
  readonly bytes: number;
}

export interface GcCursor extends CleanupPending {
  readonly v: 1;
  readonly runId: string;
  /**
   * When the run read its source packs; absent from a run of a release
   * that answered collection requests as a run began (see `MaintenanceWiring`).
   */
  readonly beganAt?: number;
  /** The network the run began in (see `deleteRunScratch`). */
  readonly networkId?: string;
  readonly phase: "mark-refs" | "mark-all" | "write-gc" | "write-garbage" | "swap";
  readonly version: number;
  readonly nonff: number;
  /** Largest reflog sequence at the snapshot: later entries are refs that moved during the run. */
  readonly reflogSeq: number;
  readonly sources: readonly {
    readonly id: PackId;
    readonly garbage: boolean;
    readonly count: number;
    /** A fork network's pack: marked, never rewritten. */
    readonly borrowed?: boolean;
  }[];
  /** The mark checkpoint (`mark-<seq>`); 0 before the first save. */
  readonly seq: number;
  /**
   * Roots marked after the refs: the reflog's (only those a source pack
   * holds) and the further ones the repository names.
   */
  readonly reflogRoots: number;
  /**
   * Roots marked with them only if a source pack holds them. Absent from a
   * run snapshotted before they existed, which is started again.
   */
  readonly heldRoots?: number;
  /** Indexes into `sources`: what the `gc` output keeps (reachable objects). */
  readonly gcSources?: readonly number[];
  /** Indexes into `sources`: live packs split (their unreachable objects go to the garbage output). */
  readonly splitSources?: readonly number[];
  readonly gcRewrite?: RewriteState | undefined;
  readonly gcOutput?: Output | undefined;
  readonly garbageRewrite?: RewriteState | undefined;
  readonly garbageOutput?: Output | undefined;
  readonly waitingSince?: number;
  /** Failed restarts before this run, and of its outputs (see `restarts.ts`); absent: none. */
  readonly restarts?: number;
  /** Saved in the swap's transaction: the swap committed, and the run is over. */
  readonly swapped?: true;
}

const ALL_BITS = "bits";
const REFS_BITS = "refs";
const REFLOG_ROOTS = "reflog-roots";
const HELD_ROOTS = "held-roots";
const MARK = "mark";

export interface GcHooks {
  /** Called with the cursor at the start of each slice. For tests. */
  readonly onSlice?: (cursor: GcCursor | undefined) => Promise<void> | void;
  /** In the swap, after the catch-up walk and before the swap is prepared (R2 reads follow). For tests. */
  readonly afterCatchUp?: () => Promise<void> | void;
  /** After a run's refs, reflog and roots are read and saved, before it marks. For tests. */
  readonly afterSnapshot?: () => Promise<void> | void;
}

export function gcHandler(
  git: RepoGitStorage,
  policy: () => MaintenancePolicy,
  log: Logger,
  blocks?: () => BlockCache,
  hooks: GcHooks = {},
  /** Further roots, walked with the reflog's. */
  roots: () => readonly Oid[] = () => [],
  /** Further roots walked with them only if a source pack holds them (CI runs' commits). */
  heldRoots: () => readonly Oid[] = () => [],
  completes: (beganAt: number) => void = () => {},
): JobHandler {
  return {
    runSlice: async (job) => {
      const saved = decodeJson<GcCursor | RestartCursor>(job.cursor);
      const cursor = saved && "v" in saved && saved.v === 1 ? saved : undefined;
      await hooks.onSlice?.(cursor);
      return new GcSlice(git, policy(), log, blocks?.(), hooks, roots, heldRoots, completes).run(
        job,
        cursor,
        restartsOf(saved),
      );
    },
  };
}

class GcSlice {
  readonly counter: CallCounter = { calls: 0 };
  readonly deadline: number;
  /** The run this slice works on, once it has one (the snapshot's, in a run's first slice). */
  #run: { readonly job: Job; cursor: GcCursor | undefined } | undefined;

  constructor(
    readonly git: RepoGitStorage,
    readonly policy: MaintenancePolicy,
    readonly log: Logger,
    readonly blocks: BlockCache | undefined,
    readonly hooks: GcHooks = {},
    readonly roots: () => readonly Oid[] = () => [],
    readonly heldRoots: () => readonly Oid[] = () => [],
    readonly completes: (beganAt: number) => void = () => {},
  ) {
    this.deadline = git.context.now() + policy.sliceMs;
  }

  async run(job: Job, cursor: GcCursor | undefined, restarts: number): Promise<SliceResult> {
    this.#run = { job, cursor };
    try {
      if (!cursor) return await this.#snapshot(job, restarts);
      // Swapped already (a reset before the run's end was saved): before anything that reads the
      // run's scratch objects, which the swap's slice deletes.
      if (cursor.swapped || (cursor.phase === "swap" && this.#swapped(cursor)))
        return await this.#swappedAlready(cursor);
      // Its state was being given up: whatever is left of it is not read.
      if (cursor.cleanupPending) {
        await this.#cleanup(cursor);
        return this.#restarted(cursor);
      }
      // Snapshotted before CI runs' commits were roots (it may condemn one a run names), or by a
      // release that recorded no network (its mark may hold reflog ids no pack holds).
      if (
        cursor.heldRoots === undefined ||
        cursor.networkId === undefined ||
        !this.#sourcesReadable(cursor)
      )
        return await this.#restart(cursor);
      // Two failed attempts in a row from this checkpoint (thrown, or lost
      // with a reset): drop it rather than open it a third time.
      if (job.attempts >= 2) return await this.#afterFailures(job, cursor);
      switch (cursor.phase) {
        case "mark-refs":
        case "mark-all":
          return await this.#mark(cursor);
        case "write-gc":
        case "write-garbage":
          return await this.#write(cursor);
        case "swap":
          return await this.#swap(job, cursor);
      }
    } catch (error) {
      if (cursor && error instanceof RewriteRefusedError) {
        await this.#cleanup(cursor);
        throw refusedRewriteFailure(error, "gc", this.log);
      }
      const read = this.#run?.cursor;
      // A failure before the snapshot named its run reads no pack: it is not damage.
      if (!read) throw error;
      const unchanged = () => damageStillInView(this.git, error, () => this.#viewUnchanged(read));
      // Packs replaced under the run (a detach, say): what it read is no longer the view.
      if (looksLikeDamage(error) && !unchanged()) return this.#restart(read);
      // A reachable object missing included: an incomplete mark must never decide what is garbage.
      const probe: DamageProbe = new Set();
      if (!(await damageFound(this.git, error, probe))) throw error;
      const stop = await stopOnDamage(
        this.git,
        this.log,
        { job: "gc", phase: read.phase, packs: read.sources.map((s) => s.id), unchanged },
        error,
        probe,
        {
          job,
          pending: withCleanupPending(read),
          cleanup: () => this.#cleanup(read),
          restart: () => this.#restarted(read),
        },
      );
      if (stop instanceof FinalJobError) throw stop;
      return stop;
    }
  }

  #context(cursor: GcCursor) {
    return {
      git: this.git,
      policy: this.policy,
      run: scratchRun(this.git, cursor),
      counter: this.counter,
      ...(this.blocks ? { blocks: this.blocks } : {}),
      deadline: this.deadline,
    };
  }

  async #snapshot(job: Job, restarts: number): Promise<SliceResult> {
    const { git, policy } = this;
    const { storage } = git.context;
    const beganAt = git.context.now();
    // Before the first await: a collection request made while this slice waits reads the cutoff.
    git.jobs.checkpoint(job, encodeJson({ ...(restarts > 0 ? { restarts } : {}), beganAt }));
    const sources = storage.sql
      .exec<{ pack_id: string; state: string; object_count: number | null; origin: string }>(
        `SELECT pack_id, state, object_count, origin FROM packs
         WHERE state IN ('live', 'garbage') AND bytes IS NOT NULL
         ORDER BY state DESC, created_at, pack_id`,
      )
      .toArray();
    // Nothing live and no CI run's commit to keep: nothing to collect. A run's commit only in
    // garbage is marked from it, and so rescued to a live pack, as fetch reads only live ones.
    const heldRoots = this.heldRoots();
    if (!sources.some((s) => s.state === "live") && heldRoots.length === 0) {
      this.completes(beganAt);
      return { done: true };
    }
    const state = git.refStore.state();
    const reflog = reflogRoots(git, policy.reflogRetentionMs);
    const reflogSeq =
      (storage.sql.exec<{ seq: number | null }>("SELECT max(seq) AS seq FROM reflog").one().seq as
        | number
        | null) ?? 0;
    const runId = newRunId(git);
    // Before any write: every scratch object of the run goes under the network it began in.
    const networkId = git.networkId();
    const roots = new Map<string, Uint8Array>();
    for (const oid of reflog) roots.set(Array.from(oid).join(","), oid);
    // Further roots the repository keeps (pull requests' recorded bases) go with the reflog's.
    // One recorded after this read was a branch's tip when recorded: the refs this run marks
    // from, or an update after `reflogSeq` the swap's catch-up walks from, reach it. And a
    // later run reads it before condemning anything this run leaves garbage.
    for (const oid of this.roots()) roots.set(Array.from(oid).join(","), oid);
    // Read with them, for the same reason: a CI run recorded after this read names a commit a
    // ref or a reflog entry within the retention reached when it was recorded (its first
    // registration requires it), which this run or the swap's catch-up walks.
    const held = new Map<string, Oid>();
    for (const oid of heldRoots) {
      const key = Array.from(oid).join(",");
      if (!roots.has(key)) held.set(key, oid);
    }
    // In the same synchronous block as the reflog and the roots: a root recorded during the await
    // below and its ref deleted then would be in neither, and the catch-up follows only new ids.
    const refRoots = [...git.refStore.readRefsSync().refs.values()];
    const packed = new Uint8Array(roots.size * 20);
    let at = 0;
    for (const oid of roots.values()) {
      packed.set(oid, at);
      at += 20;
    }
    try {
      if (roots.size > 0)
        await putScratch(git, { runId, networkId }, REFLOG_ROOTS, packed, this.counter);
      if (held.size > 0) {
        const heldPacked = new Uint8Array(held.size * 20);
        let h = 0;
        for (const oid of held.values()) {
          heldPacked.set(oid, h);
          h += 20;
        }
        await putScratch(git, { runId, networkId }, HELD_ROOTS, heldPacked, this.counter);
      }
      // Sources: live packs ('live' > 'garbage', so first), then garbage packs, each oldest first.
      const cursor: GcCursor = {
        v: 1,
        runId,
        beganAt,
        networkId,
        phase: "mark-refs",
        version: state.version,
        nonff: state.nonffVersion,
        reflogSeq,
        sources: sources.map((s) => ({
          id: s.pack_id as PackId,
          garbage: s.state === "garbage",
          count: s.object_count ?? -1,
          ...(s.origin === "borrowed" ? { borrowed: true } : {}),
        })),
        seq: 0,
        reflogRoots: roots.size,
        heldRoots: held.size,
        ...(restarts > 0 ? { restarts } : {}),
      };
      this.#run = { job, cursor };
      await this.hooks.afterSnapshot?.();
      return await this.#mark(cursor, refRoots);
    } catch (error) {
      // No cursor names this run yet: nothing else would find its scratch objects.
      await deleteRunScratch(git, runId, networkId).catch(() => {});
      throw error;
    }
  }

  async #mark(cursor: GcCursor, refRoots?: readonly Oid[]): Promise<SliceResult> {
    const { git } = this;
    if (!this.#sourcesReadable(cursor)) return this.#restart(cursor);
    const session = await MarkSession.open(
      this.#context(cursor),
      cursor.sources.map((s) => s.id),
      { outside: "error", ...(cursor.seq > 0 ? { from: markName(MARK, cursor.seq) } : {}) },
    );
    try {
      let phase = cursor.phase;
      if (refRoots) session.mark.push(refRoots);
      for (;;) {
        if (!(await session.run())) {
          const next: GcCursor = { ...cursor, phase, seq: cursor.seq + 1 };
          await session.save(markName(MARK, next.seq));
          if (cursor.seq > 1) await session.dropCheckpoint(markName(MARK, cursor.seq - 1));
          return this.#next(next);
        }
        if (phase === "mark-all") break;
        await putScratch(
          git,
          scratchRun(git, cursor),
          REFS_BITS,
          encodeBitSets(session.bits),
          this.counter,
        );
        phase = "mark-all";
        if (cursor.reflogRoots > 0) {
          const packed = await getScratch(git, scratchRun(git, cursor), REFLOG_ROOTS, this.counter);
          const named = new Set(this.roots().map((oid) => oid.join(",")));
          const oids: Oid[] = [];
          for (let at = 0; at < packed.length; at += 20) {
            const oid = oidFromBytes(packed, at);
            // A reflog id may name an object lost before (see `reflogRoots`): marked only if held.
            if (named.has(oid.join(",")) || session.sources.some((pack) => pack.idx.find(oid) >= 0))
              oids.push(oid);
          }
          session.mark.push(oids);
        }
        if ((cursor.heldRoots ?? 0) > 0) {
          const packed = await getScratch(git, scratchRun(git, cursor), HELD_ROOTS, this.counter);
          const oids: Oid[] = [];
          for (let at = 0; at < packed.length; at += 20) {
            const oid = oidFromBytes(packed, at);
            // Marked only if held: one gone (collected long ago, or only ever in a fork) would
            // stop the whole collection as a missing object.
            if (session.sources.some((pack) => pack.idx.find(oid) >= 0)) oids.push(oid);
          }
          session.mark.push(oids);
        }
      }
      await putScratch(
        git,
        scratchRun(git, cursor),
        ALL_BITS,
        encodeBitSets(session.bits),
        this.counter,
      );
      // The final mark is kept too: the swap's catch-up walk continues it.
      const next: GcCursor = { ...cursor, phase: "mark-all", seq: cursor.seq + 1 };
      await session.save(markName(MARK, next.seq));
      if (cursor.seq > 1) await session.dropCheckpoint(markName(MARK, cursor.seq - 1));
      const counts = session.sources.map((p) => p.idx.count);
      return this.#decide(
        { ...next, sources: next.sources.map((s, i) => ({ ...s, count: counts[i] as number })) },
        session.bits,
      );
    } finally {
      session.release();
    }
  }

  #decide(cursor: GcCursor, bits: readonly BitSet[]): SliceResult {
    const marked = bits.map((b) => b.count());
    const units = sourceUnits(this.git, cursor.sources);
    const split = new Set<number>();
    cursor.sources.forEach((source, i) => {
      // Borrowed packs are never rewritten; the swap decides whether they stay in the view.
      if (source.borrowed || source.garbage) return;
      const unit = units.get(i) ?? [i];
      if (unit.some((j) => cursor.sources[j]?.borrowed)) return;
      if ((marked[i] as number) < source.count)
        for (const j of unit) if (!cursor.sources[j]?.garbage) split.add(j);
    });
    const splitSources: number[] = [];
    const gcSources: number[] = [];
    let rewriteObjects = 0;
    cursor.sources.forEach((source, i) => {
      const rescued = source.garbage && !source.borrowed && (marked[i] as number) > 0;
      if (!split.has(i) && !rescued) return;
      if (split.has(i)) splitSources.push(i);
      gcSources.push(i);
      rewriteObjects += source.count;
    });
    if (rewriteObjects > this.policy.maxRewriteObjects) {
      // Over the budget for one run: leave the packs as they are rather than
      // rewrite part of a split.
      this.log.warn("garbage collection skipped: too many objects to rewrite in one run", {
        objects: rewriteObjects,
      });
      return this.#next({
        ...cursor,
        phase: "swap",
        gcSources: [],
        splitSources: [],
        waitingSince: this.git.context.now(),
      });
    }
    // A live pack nothing reaches is split into garbage alone, unless its unit keeps
    // objects: it stays a source then, for the bases of their deltas.
    const kept = gcSources.filter((i) =>
      (units.get(i) ?? [i]).some((j) => (marked[j] as number) > 0),
    );
    const phase = kept.length > 0 ? "write-gc" : splitSources.length > 0 ? "write-garbage" : "swap";
    return this.#next({
      ...cursor,
      gcSources: kept,
      splitSources,
      phase,
      ...(phase === "swap" ? { waitingSince: this.git.context.now() } : {}),
    });
  }

  /**
   * After two failed attempts in a row: a rewrite in progress loses its
   * output and starts again; any other step starts the run again.
   */
  async #afterFailures(job: Job, cursor: GcCursor): Promise<SliceResult> {
    const garbage = cursor.phase === "write-garbage";
    const rewrite = garbage ? cursor.garbageRewrite : cursor.gcRewrite;
    const failure = repeatedFailure(this.git, job);
    const restarts = restartsOf(cursor);
    if ((cursor.phase === "write-gc" || garbage) && rewrite && restarts < MAX_FAILED_RESTARTS) {
      // The run's state stands: a fresh output is progress, counted against the run only.
      this.log.warn("garbage collection output restarted after repeated failures", {
        restarts,
        error: failure,
      });
      await discardRewrite(this.git, rewrite);
      const next = restarts + 1;
      return this.#next(
        garbage
          ? { ...cursor, garbageRewrite: undefined, restarts: next }
          : { ...cursor, gcRewrite: undefined, restarts: next },
      );
    }
    this.log.warn("garbage collection restarted after repeated failures", {
      restarts,
      error: failure,
    });
    this.git.context.metrics.count("git.maintenance", { job: "gc", what: "restarts" }, 1);
    return restartAfterFailures("garbage collection", restarts, failure, () =>
      this.#cleanup(cursor),
    );
  }

  async #write(cursor: GcCursor): Promise<SliceResult> {
    const { git } = this;
    if (!this.#sourcesReadable(cursor)) return this.#restart(cursor);
    const sizes = cursor.sources.map((s) => s.count);
    const bits = decodeBitSets(
      await getScratch(git, scratchRun(git, cursor), ALL_BITS, this.counter),
      sizes,
    );
    if (!this.#keepsUnitsWhole(cursor, bits)) return this.#restart(cursor);
    const garbage = cursor.phase === "write-garbage";
    const indexes = (garbage ? cursor.splitSources : cursor.gcSources) ?? [];
    const state = garbage ? cursor.garbageRewrite : cursor.gcRewrite;
    const outcome = await rewriteSlice(
      { ...this.#context(cursor), holder: GC_JOB_ID },
      {
        kind: garbage ? "garbage" : "gc",
        sources: indexes.map((i) => (cursor.sources[i] as GcCursor["sources"][number]).id),
        keep: indexes.map((i) =>
          garbage ? (bits[i] as BitSet).complement() : (bits[i] as BitSet),
        ),
      },
      state,
    );
    if (!outcome.done)
      return this.#next(
        garbage
          ? { ...cursor, garbageRewrite: outcome.state }
          : { ...cursor, gcRewrite: outcome.state },
      );
    const output: Output = {
      packId: outcome.packId,
      objects: outcome.objectCount,
      bytes: outcome.bytes,
    };
    if (garbage)
      return this.#next({
        ...cursor,
        phase: "swap",
        garbageOutput: output,
        waitingSince: git.context.now(),
      });
    const split = (cursor.splitSources ?? []).length > 0;
    return this.#next({
      ...cursor,
      gcOutput: output,
      phase: split ? "write-garbage" : "swap",
      ...(split ? {} : { waitingSince: git.context.now() }),
    });
  }

  async #swap(job: Job, cursor: GcCursor): Promise<SliceResult> {
    const { git } = this;
    if ((cursor.splitSources ?? []).length > 0) {
      const sizes = cursor.sources.map((s) => s.count);
      const bits = decodeBitSets(
        await getScratch(git, scratchRun(git, cursor), ALL_BITS, this.counter),
        sizes,
      );
      if (!this.#keepsUnitsWhole(cursor, bits)) return this.#restart(cursor);
    }
    const plan: GcSwapPlan = {
      cursor,
      allBits: ALL_BITS,
      refsBits: REFS_BITS,
      mark: markName(MARK, cursor.seq),
      nextMark: markName(MARK, cursor.seq + 1),
      record: () => git.jobs.checkpoint(job, encodeJson({ ...cursor, swapped: true })),
    };
    const result = await gcSwap(this.#context(cursor), plan, this.log, this.hooks);
    switch (result.kind) {
      case "busy":
      case "waiting":
        return { done: false, cursor: encodeJson(cursor), runAfterMs: result.retryMs };
      case "packs-changed":
        // Swapped already (the cursor saying so was lost): the run is over.
        if (this.#swapped(cursor)) return this.#swappedAlready(cursor);
        return this.#restart(cursor);
      case "remark":
        // Refs moved to objects this run treated as garbage: decide again from the new marks.
        await this.#discardOutputs(cursor);
        return this.#decide(
          {
            ...cursor,
            seq: cursor.seq + 1,
            gcRewrite: undefined,
            gcOutput: undefined,
            garbageRewrite: undefined,
            garbageOutput: undefined,
          },
          result.bits,
        );
      case "done": {
        this.#completed(cursor);
        git.leases.releaseHolder(GC_JOB_ID);
        await deleteRunScratch(git, cursor.runId, cursor.networkId);
        if (result.nextAt === undefined) return { done: true };
        // The job reschedules itself: scheduling it from inside its own slice would not.
        return {
          done: false,
          cursor: null,
          runAfterMs: Math.max(0, result.nextAt - git.context.now()),
          progress: true,
        };
      }
    }
  }

  #swapped(cursor: GcCursor): boolean {
    return (
      swapped(this.git, cursor.gcOutput?.packId) || swapped(this.git, cursor.garbageOutput?.packId)
    );
  }

  async #swappedAlready(cursor: GcCursor): Promise<SliceResult> {
    this.#completed(cursor);
    this.git.leases.releaseHolder(GC_JOB_ID);
    await deleteRunScratch(this.git, cursor.runId, cursor.networkId);
    return { done: false, cursor: null, runAfterMs: this.policy.retryMs, progress: true };
  }

  #completed(cursor: GcCursor): void {
    if (cursor.beganAt !== undefined) this.completes(cursor.beganAt);
  }

  #viewUnchanged(cursor: GcCursor): boolean {
    return cursor.sources.every(
      (s) => this.git.registry.get(s.id)?.state === (s.garbage ? "garbage" : "live"),
    );
  }

  /** Whether every source can still be read (a source deleted under the run would make it fail). */
  #sourcesReadable(cursor: GcCursor): boolean {
    return cursor.sources.every((s) => {
      const state = this.git.registry.get(s.id)?.state;
      return (
        state === "live" || state === "garbage" || state === "superseded" || state === "condemned"
      );
    });
  }

  async #discardOutputs(cursor: GcCursor): Promise<void> {
    for (const [output, rewrite] of [
      [cursor.gcOutput, cursor.gcRewrite],
      [cursor.garbageOutput, cursor.garbageRewrite],
    ] as const) {
      if (output) await discardOutput(this.git, output.packId);
      else if (rewrite) await discardRewrite(this.git, rewrite);
    }
  }

  #cleanup(cursor: GcCursor): Promise<void> {
    return discardGcRun(this.git, cursor);
  }

  #keepsUnitsWhole(cursor: GcCursor, bits: readonly BitSet[]): boolean {
    return splitsUnitsWhole(
      sourceUnits(this.git, cursor.sources),
      cursor.sources,
      bits,
      cursor.splitSources ?? [],
      cursor.gcSources ?? [],
    );
  }

  /**
   * Starts the run again at once after a changed plan, keeping its count of
   * failed restarts. Its state is given up first, the cursor saying so saved
   * before: a cleanup that fails is retried from it, never the run.
   */
  async #restart(cursor: GcCursor): Promise<SliceResult> {
    if (this.#run) this.git.jobs.checkpoint(this.#run.job, withCleanupPending(cursor));
    await this.#cleanup(cursor);
    return this.#restarted(cursor);
  }

  #restarted(cursor: GcCursor): SliceResult {
    this.git.context.metrics.count("git.maintenance", { job: "gc", what: "restarts" }, 1);
    const restarts = restartsOf(cursor);
    const next: RestartCursor | null = restarts > 0 ? { restarts } : null;
    return { done: false, cursor: next && encodeJson(next), runAfterMs: 0 };
  }

  #next(cursor: GcCursor): SliceResult {
    return { done: false, cursor: encodeJson(cursor), runAfterMs: 0, progress: true };
  }
}

/**
 * Collection requests due by this time are the current run's to answer (see
 * `MaintenanceWiring.collectionCompletes`): when the run under way began, or
 * the run that failed for good began (when it failed, if it saved no start).
 * Undefined when no run is under way or failed, or the run under way or failed
 * began in a release that answered requests as a run began.
 */
export function collectionCutoff(git: RepoGitStorage): number | undefined {
  const row = git.context.storage.sql
    .exec<{ state: string; cursor: ArrayBuffer | null; updated_at: number }>(
      "SELECT state, cursor, updated_at FROM jobs WHERE job_id = ?",
      GC_JOB_ID,
    )
    .toArray()[0];
  if (!row) return undefined;
  const saved = decodeJson<{ readonly v?: unknown; readonly beganAt?: unknown }>(
    row.cursor && new Uint8Array(row.cursor),
  );
  const run = saved?.v === 1;
  const beganAt = typeof saved?.beganAt === "number" ? saved.beganAt : undefined;
  switch (row.state) {
    case "running":
      return beganAt ?? (run ? undefined : git.context.now());
    case "queued":
      return run ? beganAt : undefined;
    case "failed":
      return beganAt ?? (run ? undefined : row.updated_at);
    default:
      return undefined;
  }
}

/** Gives up what a run holds: its outputs' leases, its outputs, its scratch objects. */
export function discardGcRun(git: RepoGitStorage, cursor: GcCursor): Promise<void> {
  releaseOutputLease(git, cursor.gcRewrite);
  releaseOutputLease(git, cursor.garbageRewrite);
  git.leases.releaseHolder(GC_JOB_ID);
  return attemptEach([
    ...(
      [
        [cursor.gcOutput, cursor.gcRewrite],
        [cursor.garbageOutput, cursor.garbageRewrite],
      ] as const
    ).map(([output, rewrite]) => async () => {
      if (output) await discardOutput(git, output.packId);
      else if (rewrite) await discardRewrite(git, rewrite);
    }),
    () => deleteRunScratch(git, cursor.runId, cursor.networkId),
  ]);
}
