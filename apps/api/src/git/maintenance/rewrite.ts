import { createWorkersZlib } from "@fyrden/adapters-cloudflare";
import {
  FinalJobError,
  type PackKind,
  type PackUploadState,
  packObjectKey,
  type RepoGitStorage,
  ResumablePackUpload,
} from "@fyrden/adapters-cloudflare/git";
import type { Logger } from "@fyrden/adapters-cloudflare/obs";
import {
  type BitSet,
  type BlockCache,
  Compaction,
  type CompactionOptions,
  CompactionPlanning,
  type CompactionSource,
  DEFAULT_COMPACTION_READ_BYTES,
  type ObjectReader,
  type PackId,
  PackWriteError,
  RESOLVE_MAX_DELTA_DEPTH,
} from "@fyrden/git-core";
import type { MaintenancePolicy } from "./policy.js";
import {
  BUCKET,
  type CallCounter,
  countingStore,
  deleteScratch,
  discardOutput,
  findScratch,
  getScratch,
  LoadedPacks,
  openReader,
  putScratch,
  type ScratchRun,
  unitSiblings,
} from "./storage.js";

/*
 * One output pack of a repack or collection, written across alarm slices
 *: the sources are compacted (each source's entries copied in
 * order, deltas kept, no delta search), optionally keeping only some
 * entries per source. Each slice ends at a checkpoint: the pack writer's
 * state and the bytes not yet in a whole part go to one scratch object
 * (numbered, so a reset that loses the job's cursor finds the previous one
 * intact), the multipart state goes to the job's cursor. The last slice
 * completes the upload and stores the `.idx`; the pack is then `indexing`,
 * waiting for its swap.
 *
 * Planning reads the header of every entry not left out, about one range
 * read per 8 MiB of source. It is the output's first phase (`phase:
 * "plan"`), run across slices: a slice stops before the read that would
 * leave too few of its R2 calls to save its place, and saves what it read
 * to a numbered scratch object as the checkpoints are. The slice that
 * finishes planning saves the plan (`planName`) and goes on writing;
 * later slices resume from the plan without reading the headers again. A
 * checkpoint saved before plans were saved has none: its slice plans again
 * in one go, and is refused if that cannot fit the slice.
 *
 * Before it reads an index or allocates an output, a slice checks the
 * rewrite against the policy's limits (sources, objects, source bytes, and
 * the R2 calls a slice needs before it can save its place). One over a
 * limit is refused (`RewriteRefusedError`, code `rewrite_refused`); the
 * output it was writing, if any, is discarded first.
 *
 * A new output whose sources fit one slice (by entries, bytes and the
 * reads planning them takes) is first written keeping stored deltas,
 * which has no checkpoint. If it still runs out of slice, it is given up
 * (its row discarded) and the cursor names it with no checkpoint: the next
 * slice writes the output again, resumable, as after a refused checkpoint.
 *
 * The pack is leased (kind `maintenance`) while it is written, so the
 * reapers leave it alone until its run is over or has been dead a while.
 */

export interface RewriteSpec {
  readonly kind: PackKind;
  /** Source packs, in output order (oldest first keeps history order). */
  readonly sources: readonly PackId[];
  /** Per source, the `.idx` positions to keep; absent: every entry. */
  readonly keep?: readonly (BitSet | undefined)[];
}

export interface RewriteState {
  readonly packId: PackId;
  readonly upload: PackUploadState;
  /** The scratch checkpoint the next slice continues from (of planning, in phase `plan`); 0: none. */
  readonly seq: number;
  readonly leaseId: string | null;
  /** Planning: the output's entry headers are being read. Absent: its pack is being written. */
  readonly phase?: "plan";
  /**
   * The planning checkpoint the cursor before this one named, kept until a
   * slice resumes from this state (a lost cursor resumes from it).
   */
  readonly planningSeq?: number;
}

export type RewriteOutcome =
  | { readonly done: false; readonly state: RewriteState }
  | {
      readonly done: true;
      readonly packId: PackId;
      readonly objectCount: number;
      readonly bytes: number;
    };

export interface RewriteContext {
  readonly git: RepoGitStorage;
  readonly policy: MaintenancePolicy;
  readonly run: ScratchRun;
  /** Holder of the output's lease (the job's id). */
  readonly holder: string;
  readonly counter: CallCounter;
  readonly blocks?: BlockCache;
  /** When the slice must save its place. */
  readonly deadline: number;
}

/** The stable code of a refused rewrite, at the start of its message. */
export const REWRITE_REFUSED = "rewrite_refused";

export type RewriteLimit = "sources" | "objects" | "source-bytes" | "r2-calls";

const LIMIT_UNITS: Record<RewriteLimit, string> = {
  sources: "source packs",
  objects: "source objects",
  "source-bytes": "source pack bytes",
  "r2-calls": "R2 calls in a slice before it can save its place",
};

/** A rewrite over one of the policy's limits, refused before any index is read or output allocated. */
export class RewriteRefusedError extends Error {
  override readonly name = "RewriteRefusedError";
  readonly code = REWRITE_REFUSED;
  constructor(
    readonly limit: RewriteLimit,
    readonly needed: number,
    readonly allowed: number,
  ) {
    super(
      `${REWRITE_REFUSED}: the rewrite needs ${needed} ${LIMIT_UNITS[limit]}, over the limit of ${allowed}`,
    );
  }
}

/** The policy's limits on what one rewrite reads, checked from the source packs' registry rows. */
export type RewriteBudget = Pick<
  MaintenancePolicy,
  "maxRewriteSources" | "maxRewriteObjects" | "maxRewriteSourceBytes"
>;

/** The refusal of a rewrite of `sources` packs holding `objects` objects in `bytes` bytes, or undefined. */
export function overRewriteBudget(
  budget: RewriteBudget,
  sources: number,
  objects: number,
  bytes: number,
): RewriteRefusedError | undefined {
  if (sources > budget.maxRewriteSources)
    return new RewriteRefusedError("sources", sources, budget.maxRewriteSources);
  if (objects > budget.maxRewriteObjects)
    return new RewriteRefusedError("objects", objects, budget.maxRewriteObjects);
  if (bytes > budget.maxRewriteSourceBytes)
    return new RewriteRefusedError("source-bytes", bytes, budget.maxRewriteSourceBytes);
  return undefined;
}

/** The failure a job ends with for a refused rewrite: final, so the job does not retry it. */
export function refusedRewriteFailure(
  error: RewriteRefusedError,
  job: string,
  log?: Logger,
): FinalJobError {
  log?.warn("maintenance rewrite refused", {
    job,
    code: error.code,
    limit: error.limit,
    needed: error.needed,
    allowed: error.allowed,
  });
  return new FinalJobError(error.message);
}

/** Entries copied between budget checks. */
const STEP_ENTRIES = 256;
/** R2 calls a slice keeps to save its place: the plan and a checkpoint. */
const SAVE_CALLS = 2;
/** R2 calls a slice makes besides the sources' indexes to read its place and delete the one before. */
const RESUME_CALLS = 2;

const checkpointName = (packId: PackId, seq: number) => `rw-${packId.toLowerCase()}-${seq}`;
const planName = (packId: PackId) => `rw-${packId.toLowerCase()}-plan`;
const planningName = (packId: PackId, seq: number) => `rw-${packId.toLowerCase()}-planning-${seq}`;

/** Runs one slice of an output; resumes from `state` when given. Throws `RewriteRefusedError` over a limit. */
export async function rewriteSlice(
  context: RewriteContext,
  spec: RewriteSpec,
  state: RewriteState | undefined,
): Promise<RewriteOutcome> {
  const { git, policy, counter } = context;
  if (state !== undefined) {
    // The last slice finished the pack but its cursor was not saved (the
    // object was evicted right after): the pack is done.
    const finished = finishedOutput(git, state.packId);
    if (finished) return finished;
  }
  const row = state === undefined ? undefined : git.registry.get(state.packId);
  // An output given up (below), or a restart whose slice was lost before
  // its cursor was saved; the reaper may have deleted its row since.
  const restart = state !== undefined && (!row || row.state === "discarded");
  const writing = state !== undefined && !restart && state.phase !== "plan";
  const plan = writing
    ? await findScratch(git, context.run, planName(state.packId), counter)
    : undefined;
  const refused = refusal(context, spec, writing && plan === undefined);
  if (refused) {
    if (state !== undefined) await giveUpOutput(context, state);
    throw refused;
  }
  const loaded = await LoadedPacks.load(git, spec.sources, counter);
  const entries = loaded.packs.reduce((n, p) => n + p.idx.count, 0);
  if (entries > policy.maxRewriteObjects) {
    loaded.release();
    if (state !== undefined) await giveUpOutput(context, state);
    throw new RewriteRefusedError("objects", entries, policy.maxRewriteObjects);
  }
  const partReservation = await git.memory.reserve(policy.partBytes);
  const sources: CompactionSource[] = loaded.packs.map((p, i) => {
    const keep = spec.keep?.[i];
    return { packId: p.packId, packLength: p.bytes, idx: p.idx, ...(keep ? { keep } : {}) };
  });
  const zlib = createWorkersZlib();
  let reader: Promise<ObjectReader> | undefined;
  let siblings: Promise<LoadedPacks> | undefined;
  const read = countingStore(git, counter).openRange;
  const options = (sink: ResumablePackUpload): CompactionOptions => ({
    read,
    sink,
    zlib,
    memory: git.memory,
    // Whole objects for deltas the output cannot keep, read from the sources
    // and the other live packs of their pack units: a thin pack's deltas
    // resolve within its unit, which the sources alone may not hold.
    resolveObject: async (oid) => {
      reader ??= (async () => {
        siblings = LoadedPacks.load(git, unitSiblings(git, loaded.packs), counter);
        const extra = (await siblings).packs;
        return openReader(git, [...loaded.packs, ...extra], counter, context.blocks, {
          maxDeltaDepth: RESOLVE_MAX_DELTA_DEPTH,
        });
      })();
      const found = await (await reader).readObject(oid);
      return found && { type: found.type, data: found.bytes };
    },
  });
  const planningOptions = { read, memory: git.memory };
  const callLimit = policy.sliceR2Calls - SAVE_CALLS;
  let compaction: Compaction | undefined;
  let planning: CompactionPlanning | undefined;
  // An output begun in this slice: no cursor names it until the slice returns.
  let begun: ResumablePackUpload | undefined;
  // A saved upload with no multipart upload yet: one it opens in this slice is in no cursor either.
  let resumedUnopened: ResumablePackUpload | undefined;
  const begin = () => {
    resumedUnopened = undefined;
    begun = ResumablePackUpload.begin(git, spec.kind, { partBytes: policy.partBytes });
    return begun;
  };
  const resume = (tail: Uint8Array) => {
    const resumed = ResumablePackUpload.resume(git, (state as RewriteState).upload, tail);
    if (resumed.multipartId === null) resumedUnopened = resumed;
    return resumed;
  };
  try {
    let upload: ResumablePackUpload;
    let seq: number;
    let leaseId = state?.leaseId ?? null;
    // This slice made the plan of a compaction that is written keeping no
    // stored delta: it is saved before the first checkpoint.
    let started = false;
    if (state === undefined || restart) {
      if (state !== undefined) {
        // Its multipart abort may not have reached R2.
        await abortUpload(git, state.packId, state.upload.multipartId);
        releaseOutputLease(git, state);
        await deleteScratch(git, context.run, outputScratch(state), counter);
        leaseId = null;
      }
      upload = begin();
      if (state === undefined && fitsOneSlice(loaded, policy, counter))
        compaction = await Compaction.start(sources, { ...options(upload), keepDeltas: true });
      else planning = await CompactionPlanning.start(sources, planningOptions);
      seq = 0;
    } else if (state.phase === "plan") {
      upload = resume(new Uint8Array(0));
      seq = state.seq;
      try {
        planning =
          seq === 0
            ? await CompactionPlanning.start(sources, planningOptions)
            : await CompactionPlanning.resume(
                sources,
                await getScratch(git, context.run, planningName(state.packId, seq), counter),
                planningOptions,
              );
        if (seq > 1)
          await deleteScratch(git, context.run, [planningName(state.packId, seq - 1)], counter);
      } catch (error) {
        // Planning saved by another version, or for other sources: planned
        // again from the start, in a new output.
        if (!(error instanceof PackWriteError && error.code === "bad-checkpoint")) throw error;
        await upload.abort();
        releaseOutputLease(git, state);
        await deleteScratch(git, context.run, outputScratch(state), counter);
        upload = begin();
        planning = await CompactionPlanning.start(sources, planningOptions);
        seq = 0;
        leaseId = null;
      }
    } else {
      const saved = await getScratch(
        git,
        context.run,
        checkpointName(state.packId, state.seq),
        counter,
      );
      const { tail, checkpoint } = splitCheckpoint(saved);
      upload = resume(tail);
      seq = state.seq;
      try {
        compaction = await Compaction.resume(sources, checkpoint, {
          ...options(upload),
          ...(plan ? { plan } : {}),
        });
        // Checked against the copies written before plans were saved: safe to save for later slices.
        started = plan === undefined;
        const passed = [
          ...(seq > 1 ? [checkpointName(state.packId, seq - 1)] : []),
          ...(state.planningSeq === undefined
            ? []
            : [planningName(state.packId, state.planningSeq)]),
        ];
        await deleteScratch(git, context.run, passed, counter);
      } catch (error) {
        // A checkpoint this release cannot continue (of another version, or
        // one the previous release saved past a delta this release writes
        // whole), or a saved plan that does not match the sources, is
        // refused: the pack is written again from the start. The old
        // checkpoint stays (the run's scratch is deleted with the run), and
        // a slice lost before its cursor is saved restarts the same way.
        if (!(error instanceof PackWriteError && error.code === "bad-checkpoint")) throw error;
        await upload.abort();
        releaseOutputLease(git, state);
        await deleteScratch(git, context.run, outputScratch(state), counter);
        upload = begin();
        planning = await CompactionPlanning.start(sources, planningOptions);
        seq = 0;
        leaseId = null;
      }
    }
    leaseId = holdLease(context, upload.packId, leaseId);
    let planned = false;
    let planningLeft: number | undefined;
    if (planning !== undefined) {
      const before = counter.calls;
      // The deadline stops a slice only once it has read something, so every slice moves on.
      const done = await planning.run(
        () =>
          counter.calls >= callLimit ||
          (counter.calls > before && git.context.now() >= context.deadline),
      );
      if (!done) {
        const progress = planning.checkpoint();
        planning.release();
        planning = undefined;
        await putScratch(git, context.run, planningName(upload.packId, seq + 1), progress, counter);
        return {
          done: false,
          state: {
            packId: upload.packId,
            upload: upload.save().state,
            seq: seq + 1,
            leaseId,
            phase: "plan",
          },
        };
      }
      const finishedPlan = planning.finish();
      planning = undefined;
      await putScratch(git, context.run, planName(upload.packId), finishedPlan, counter);
      compaction = await Compaction.start(sources, { ...options(upload), plan: finishedPlan });
      planned = true;
      if (seq > 0) planningLeft = seq;
      seq = 0;
    }
    if (compaction === undefined) throw new Error("rewrite slice has no compaction");
    const startBytes = upload.bytes;
    let done = false;
    let copied = 0;
    const outOfSlice = () =>
      copied >= policy.sliceObjects ||
      git.context.now() >= context.deadline ||
      upload.bytes - startBytes >= policy.sliceBytes ||
      counter.calls >= callLimit;
    if (!(planned && outOfSlice())) {
      for (;;) {
        const step = Math.max(
          1,
          Math.min(STEP_ENTRIES, policy.sliceObjects - copied, callLimit - counter.calls),
        );
        done = await compaction.run(step);
        copied += step;
        if (done || outOfSlice()) break;
      }
    }
    if (!done && !compaction.resumable) {
      compaction.release();
      compaction = undefined;
      const given = upload.save().state;
      const aborted = await upload.abort().then(
        () => true,
        () => false,
      );
      releaseOutputLease(git, { leaseId });
      begun = undefined;
      return {
        done: false,
        state: {
          packId: upload.packId,
          upload: aborted ? { ...given, multipartId: null } : given,
          seq: 0,
          leaseId: null,
        },
      };
    }
    if (!done) {
      const checkpoint = await compaction.checkpoint();
      if (started)
        await putScratch(git, context.run, planName(upload.packId), compaction.savePlan(), counter);
      compaction.release();
      compaction = undefined;
      const { state: uploadState, tail } = upload.save();
      await putScratch(
        git,
        context.run,
        checkpointName(upload.packId, seq + 1),
        joinCheckpoint(tail, checkpoint),
        counter,
      );
      return {
        done: false,
        state: {
          packId: upload.packId,
          upload: uploadState,
          seq: seq + 1,
          leaseId,
          ...(planningLeft === undefined ? {} : { planningSeq: planningLeft }),
        },
      };
    }
    const finished = await compaction.finish();
    compaction = undefined;
    try {
      const info = await upload.finish();
      if (info.bytes !== finished.packLength)
        throw new Error(
          `pack ${upload.packId}: wrote ${info.bytes} of ${finished.packLength} bytes`,
        );
      counter.calls++;
      git.context.metrics.count("r2.class_a", { bucket: BUCKET, op: "put_idx" });
      // Beside the pack, under the network it was written in (a detach may have begun since).
      await git.bucket.put(
        packObjectKey(
          git.registry.get(upload.packId)?.networkId ?? git.networkId(),
          upload.packId,
          "idx",
        ),
        finished.idx.bytes,
      );
      git.registry.transition(upload.packId, ["indexing"], "indexing", {
        objectCount: finished.objectCount,
        trailerSha: new Uint8Array(finished.checksum).buffer,
      });
      const left = [
        ...(seq > 0 ? [checkpointName(upload.packId, seq)] : []),
        ...(seq > 0 || planned ? [planName(upload.packId)] : []),
        ...(planningLeft === undefined ? [] : [planningName(upload.packId, planningLeft)]),
      ];
      if (left.length > 0) await deleteScratch(git, context.run, left, counter);
      return {
        done: true,
        packId: upload.packId,
        objectCount: finished.objectCount,
        bytes: info.bytes,
      };
    } finally {
      finished.release();
    }
  } catch (error) {
    if (begun !== undefined) {
      const output = begun;
      await output.abort().catch(() => {});
      await discardOutput(git, output.packId).catch(() => {});
    } else if (resumedUnopened?.multipartId) {
      // Only the multipart upload goes: the output's row and saved place stay for the retry.
      await abortUpload(git, resumedUnopened.packId, resumedUnopened.multipartId);
    }
    throw error;
  } finally {
    planning?.release();
    compaction?.release();
    partReservation.release();
    if (reader) void reader.then((r) => r.release()).catch(() => {});
    if (siblings) void siblings.then((s) => s.release()).catch(() => {});
    loaded.release();
  }
}

/**
 * Why this slice cannot run within the policy, from the registry alone
 * (nothing read yet), or undefined. `replan`: the slice must plan in one go
 * (a checkpoint saved before plans were).
 */
function refusal(
  context: RewriteContext,
  spec: RewriteSpec,
  replan: boolean,
): RewriteRefusedError | undefined {
  const { git, policy, counter } = context;
  const count = spec.sources.length;
  let objects = 0;
  let bytes = 0;
  let windows = 0;
  for (const packId of spec.sources) {
    const row = git.registry.get(packId);
    // A pack without a row or size is refused as unreadable when loaded.
    objects += row?.objectCount ?? 0;
    bytes += row?.bytes ?? 0;
    windows += Math.ceil((row?.bytes ?? 0) / DEFAULT_COMPACTION_READ_BYTES);
  }
  const over = overRewriteBudget(policy, count, objects, bytes);
  if (over) return over;
  // Every slice reads each index and its place, then must read once more and save its
  // place. Planning again in one go reads every header window, and as many to check the
  // copies already written.
  const calls = counter.calls + count + RESUME_CALLS + 1 + SAVE_CALLS + (replan ? 2 * windows : 0);
  if (calls > policy.sliceR2Calls)
    return new RewriteRefusedError("r2-calls", calls, policy.sliceR2Calls);
  return undefined;
}

function outputScratch(state: RewriteState): string[] {
  const names = [planName(state.packId)];
  if (state.phase === "plan" && state.seq > 0) {
    names.push(planningName(state.packId, state.seq));
    if (state.seq > 1) names.push(planningName(state.packId, state.seq - 1));
  }
  if (state.planningSeq !== undefined) names.push(planningName(state.packId, state.planningSeq));
  return names;
}

async function giveUpOutput(context: RewriteContext, state: RewriteState): Promise<void> {
  const { git } = context;
  await abortUpload(git, state.packId, state.upload.multipartId);
  releaseOutputLease(git, state);
  await discardOutput(git, state.packId);
  await deleteScratch(git, context.run, outputScratch(state), context.counter);
}

function fitsOneSlice(
  loaded: LoadedPacks,
  policy: MaintenancePolicy,
  counter: CallCounter,
): boolean {
  let entries = 0;
  let bytes = 0;
  let windows = 0;
  for (const pack of loaded.packs) {
    entries += pack.idx.count;
    bytes += pack.bytes;
    windows += Math.ceil(pack.bytes / DEFAULT_COMPACTION_READ_BYTES);
  }
  return (
    entries <= policy.sliceObjects &&
    bytes <= policy.sliceBytes &&
    counter.calls + windows + SAVE_CALLS < policy.sliceR2Calls
  );
}

/**
 * Deletes an output that will not be used, aborting its multipart upload
 * first. An abort that fails leaves an incomplete upload, as an
 * interrupted push does.
 */
export async function discardRewrite(git: RepoGitStorage, state: RewriteState): Promise<void> {
  await abortUpload(git, state.packId, state.upload.multipartId);
  await discardOutput(git, state.packId);
}

/** Aborts the multipart upload of an output not finished; a failure is ignored. */
async function abortUpload(
  git: RepoGitStorage,
  packId: PackId,
  multipartId: string | null,
): Promise<void> {
  const row = git.registry.get(packId);
  if (!row || multipartId === null) return;
  if (row.state !== "pending" && row.state !== "discarded") return;
  await git.bucket
    .resumeMultipartUpload(row.r2Key, multipartId)
    .abort()
    .catch(() => {});
}

function finishedOutput(git: RepoGitStorage, packId: PackId): RewriteOutcome | undefined {
  const row = git.context.storage.sql
    .exec<{ state: string; object_count: number | null; bytes: number | null }>(
      "SELECT state, object_count, bytes FROM packs WHERE pack_id = ?",
      packId,
    )
    .toArray()[0];
  if (row?.state !== "indexing" || row.object_count === null || row.bytes === null)
    return undefined;
  return { done: true, packId, objectCount: row.object_count, bytes: row.bytes };
}

/** Keeps the output leased while it is written: renews the slice's lease, or takes a new one. */
function holdLease(context: RewriteContext, packId: PackId, leaseId: string | null): string | null {
  const { git, policy } = context;
  if (leaseId !== null && git.leases.renew(leaseId, policy.outputLeaseMs) !== undefined)
    return leaseId;
  const grant = git.leases.grant("maintenance", [packId], context.holder, policy.outputLeaseMs);
  return grant.ok ? grant.leaseId : null;
}

/** Releases an output's lease once its run no longer needs it. */
export function releaseOutputLease(
  git: RepoGitStorage,
  state: { leaseId: string | null } | undefined,
): void {
  if (state?.leaseId) git.leases.release(state.leaseId);
}

function joinCheckpoint(tail: Uint8Array, checkpoint: Uint8Array): Uint8Array {
  const out = new Uint8Array(4 + tail.length + checkpoint.length);
  new DataView(out.buffer).setUint32(0, tail.length);
  out.set(tail, 4);
  out.set(checkpoint, 4 + tail.length);
  return out;
}

function splitCheckpoint(bytes: Uint8Array): { tail: Uint8Array; checkpoint: Uint8Array } {
  if (bytes.length < 4) throw new Error("maintenance checkpoint is truncated");
  const length = new DataView(bytes.buffer, bytes.byteOffset, 4).getUint32(0);
  if (4 + length > bytes.length) throw new Error("maintenance checkpoint is truncated");
  return { tail: bytes.subarray(4, 4 + length), checkpoint: bytes.subarray(4 + length) };
}
