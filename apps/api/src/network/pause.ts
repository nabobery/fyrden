import { isNetworkId } from "@fyrden/adapters-cloudflare/git";
import type { GcPause, GcState, MemberState, PackClaimFact } from "./registry.js";
import {
  NETWORK_DELETE_JOB_ID,
  NETWORK_GC_JOB_ID,
  type NetworkRuntime,
  scheduleDeletions,
} from "./runtime.js";
import type { NetworkFailure } from "./types.js";

/*
 * Before a restore, hold the networks recorded by the repository and the
 * directory. Before an undo, include the list saved with the undo bookmark:
 * an earlier restore can remove networks from the repository's records.
 * Holds are per repository so restoring one member cannot release another
 * member's hold. Lift them once the restored pack claims have been verified.
 *
 * Placing a hold drops a collection in progress (its fence lifted, its job
 * queued afresh), so forks, shares, detaches and claims go on meanwhile.
 * The collection and the deletion job then do nothing while a hold stands;
 * queued deletions keep their place. Lifting the last hold starts a new
 * collection at once, which asks every member for its view and renews its
 * claims, and runs the pending deletions.
 *
 * Nothing here records the network's id: a network never forked stays so,
 * and is held all the same.
 */

/** Pack ids, and holds, a status lists at most. Proposed. */
const STATUS_LIST_MAX = 200;

/** Packs one `memberClaims` call may ask about. */
export const MEMBER_CLAIMS_MAX = 100;

export interface JobView {
  readonly state: string;
  /** When a queued job runs next; null otherwise. */
  readonly nextRunAt: number | null;
}

export interface GcPauseStatus {
  /** The network's id, once it is recorded (the network was forked); null before. */
  readonly networkId: string | null;
  /** The repository's membership of the network, or null when it is no member. */
  readonly member: MemberState | null;
  readonly paused: boolean;
  readonly holds: readonly GcPause[];
  readonly holdCount: number;
  /** No slice of the network's jobs runs in this instance now. */
  readonly settled: boolean;
  readonly gc: Omit<GcState, "fenceSince">;
  readonly jobs: { readonly gc: JobView | null; readonly delete: JobView | null };
  readonly deletions: {
    readonly count: number;
    readonly fencedCount: number;
    /** Past the deletion fence: their bytes are being deleted, and nothing saves them. */
    readonly fenced: readonly string[];
    readonly pending: readonly string[];
    readonly truncated: boolean;
  };
}

export type GcPauseAnswer = { readonly ok: true; readonly status: GcPauseStatus } | NetworkFailure;

export interface MemberClaim extends Omit<PackClaimFact, "state"> {
  readonly packId: string;
  readonly network: "unknown" | PackClaimFact["state"];
}

export type MemberClaimsAnswer =
  | {
      readonly ok: true;
      readonly recorded: boolean;
      readonly member: MemberState | null;
      readonly paused: boolean;
      readonly packs: readonly MemberClaim[];
    }
  | NetworkFailure;

function refusal(runtime: NetworkRuntime, networkId: string): NetworkFailure | undefined {
  if (!isNetworkId(networkId)) return { ok: false, code: "not_found", error: "not a network id" };
  const recorded = runtime.registry.networkId();
  if (recorded !== undefined && recorded !== networkId)
    return {
      ok: false,
      code: "not_found",
      error: "this network object belongs to another network",
    };
  return undefined;
}

/**
 * Places `repoId`'s hold (kept as it is when held already) and, in the same
 * transaction, drops a collection in progress: its state idle, its fence
 * lifted, its job queued afresh so a slice still running loses its claim.
 */
export function pauseGc(
  runtime: NetworkRuntime,
  input: { networkId: string; repoId: string },
  settled: boolean,
): GcPauseAnswer {
  const refused = refusal(runtime, input.networkId);
  if (refused) return refused;
  const { registry, jobs, context } = runtime;
  context.storage.transactionSync(() => {
    registry.addGcPause(input.repoId);
    if (registry.networkId() === undefined) return;
    const state = registry.gcState();
    const job = jobs.get(NETWORK_GC_JOB_ID);
    const inProgress =
      state.phase !== "idle" ||
      state.fence ||
      job?.state === "running" ||
      (job?.state === "queued" && job.cursor !== null);
    if (!inProgress) return;
    registry.setGcState({ phase: "idle", fence: false });
    if (job) jobs.restart("network_gc", NETWORK_GC_JOB_ID);
  });
  return { ok: true, status: gcPauseStatus(runtime, input.repoId, settled) };
}

/**
 * Lifts `repoId`'s hold. Once it lifts the last one in a recorded network,
 * a new collection starts now and the pending deletions run.
 */
export function resumeGc(
  runtime: NetworkRuntime,
  input: { networkId: string; repoId: string },
  settled: boolean,
): GcPauseAnswer {
  const refused = refusal(runtime, input.networkId);
  if (refused) return refused;
  const { registry, jobs, context } = runtime;
  context.storage.transactionSync(() => {
    if (!registry.removeGcPause(input.repoId)) return;
    if (registry.paused() || registry.networkId() === undefined) return;
    jobs.restart("network_gc", NETWORK_GC_JOB_ID);
    if (registry.hasDeletions()) scheduleDeletions(runtime);
  });
  return { ok: true, status: gcPauseStatus(runtime, input.repoId, settled) };
}

export function readGcPauseStatus(
  runtime: NetworkRuntime,
  input: { networkId: string; repoId: string },
  settled: boolean,
): GcPauseAnswer {
  const refused = refusal(runtime, input.networkId);
  if (refused) return refused;
  return { ok: true, status: gcPauseStatus(runtime, input.repoId, settled) };
}

function gcPauseStatus(runtime: NetworkRuntime, repoId: string, settled: boolean): GcPauseStatus {
  const { registry, context } = runtime;
  const job = (jobId: string): JobView | null => {
    const row = context.storage.sql
      .exec<{ state: string; next_run_at: number }>(
        "SELECT state, next_run_at FROM jobs WHERE job_id = ?",
        jobId,
      )
      .toArray()[0];
    return row
      ? { state: row.state, nextRunAt: row.state === "queued" ? row.next_run_at : null }
      : null;
  };
  const { holds, count } = registry.gcPauses(STATUS_LIST_MAX);
  const { epoch, phase, fence } = registry.gcState();
  return {
    networkId: registry.networkId() ?? null,
    member: registry.member(repoId)?.state ?? null,
    paused: count > 0,
    holds,
    holdCount: count,
    settled,
    gc: { epoch, phase, fence },
    jobs: { gc: job(NETWORK_GC_JOB_ID), delete: job(NETWORK_DELETE_JOB_ID) },
    deletions: registry.deletionSummary(STATUS_LIST_MAX),
  };
}

/**
 * What the network holds for `repoId` of `packIds` (at most
 * `MEMBER_CLAIMS_MAX`): each pack's state here, whether `repoId` claims it,
 * and its deletion. A network never forked knows no pack.
 */
export function memberClaims(
  runtime: NetworkRuntime,
  input: { networkId: string; repoId: string; packIds: readonly string[] },
): MemberClaimsAnswer {
  const refused = refusal(runtime, input.networkId);
  if (refused) return refused;
  if (input.packIds.length > MEMBER_CLAIMS_MAX)
    return {
      ok: false,
      code: "bad_state",
      error: `at most ${MEMBER_CLAIMS_MAX} packs are asked about at once`,
    };
  const { registry } = runtime;
  const recorded = registry.networkId() !== undefined;
  const facts = recorded ? registry.claimFacts(input.repoId, input.packIds) : new Map();
  return {
    ok: true,
    recorded,
    member: registry.member(input.repoId)?.state ?? null,
    paused: registry.paused(),
    packs: input.packIds.map((packId): MemberClaim => {
      const fact = facts.get(packId);
      return fact
        ? { packId, network: fact.state, claimed: fact.claimed, deletion: fact.deletion }
        : { packId, network: "unknown", claimed: false, deletion: null };
    }),
  };
}
