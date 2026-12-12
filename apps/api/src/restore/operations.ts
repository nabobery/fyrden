import { isNetworkId } from "@fyrden/adapters-cloudflare/git";
import {
  type advanceRestoreGeneration,
  type getRestoreNetworkGc,
  type getRestoreReconciliation,
  type Input,
  type Output,
  type pauseRestoreNetworkGc,
  RESTORE_NETWORKS_MAX,
  type resumeRestoreNetworkGc,
} from "@fyrden/api-contract";
import { advanceEpoch } from "../events/epochs.js";
import type { GcPauseAnswer, GcPauseStatus } from "../network/pause.js";
import type { NetworkFailure } from "../network/types.js";
import { type OpContext, OperationError } from "../ops/execute.js";
import { actChain } from "../repos/directory.js";
import { clock } from "../services.js";

type NetworkGcOut = Output<typeof getRestoreNetworkGc>;
type NetworkGcOutcome = Output<typeof pauseRestoreNetworkGc>["networks"][number];
type NetworkGcSummary = Extract<NetworkGcOutcome, { ok: true }>["status"];

async function repoRow(
  ctx: OpContext,
  repoId: string,
): Promise<{ id: string; networkId: string; active: boolean }> {
  ctx.metrics.count("d1.query", { db: "directory", op: "restore_repo" });
  const row = await ctx.env.DIRECTORY.withSession("first-primary")
    .prepare("SELECT id, network_id, state FROM repos WHERE id = ?")
    .bind(repoId)
    .first<{ id: string; network_id: string; state: string }>();
  if (!row) throw new OperationError(404, "repo_not_found", `No repository has the id ${repoId}.`);
  return { id: row.id, networkId: row.network_id, active: row.state === "active" };
}

function networkRefused(networkId: string, failure: NetworkFailure): OperationError {
  return failure.code === "not_found"
    ? new OperationError(404, "network_not_found", `${networkId} is not a fork network's id.`)
    : new OperationError(409, failure.code, failure.error);
}

function summaryOut(networkId: string, s: GcPauseStatus): NetworkGcSummary {
  const job = (j: GcPauseStatus["jobs"]["gc"]) => j && { state: j.state, next_run_at: j.nextRunAt };
  return {
    network_id: networkId,
    recorded: s.networkId !== null,
    member: s.member,
    paused: s.paused,
    hold_count: s.holdCount,
    settled: s.settled,
    gc: s.gc,
    jobs: { gc: job(s.jobs.gc), delete: job(s.jobs.delete) },
    deletions: { count: s.deletions.count, fenced_count: s.deletions.fencedCount },
  };
}

function statusOut(networkId: string, s: GcPauseStatus): NetworkGcOut {
  const summary = summaryOut(networkId, s);
  return {
    ...summary,
    holds: s.holds.map((h) => ({ repo_id: h.repoId, paused_at: h.pausedAt })),
    deletions: {
      ...summary.deletions,
      fenced: [...s.deletions.fenced],
      pending: [...s.deletions.pending],
      truncated: s.deletions.truncated,
    },
  };
}

async function repoNetworks(
  ctx: OpContext,
  repo: { id: string; networkId: string },
  named: readonly string[] = [],
): Promise<{ networkIds: string[]; discovered: boolean }> {
  const unknown = named.find((id) => !isNetworkId(id));
  if (unknown !== undefined)
    throw new OperationError(404, "network_not_found", `${unknown} is not a fork network's id.`);
  ctx.metrics.count("do.request", { class: "RepoDO", method: "restoreNetworks" });
  let recorded: string[] = [];
  let discovered = true;
  try {
    recorded = await ctx.env.REPO.getByName(repo.id).restoreNetworks();
  } catch (error) {
    ctx.log.warn("a repository's networks could not be read for its restore", { error });
    discovered = false;
  }
  const networkIds = [...new Set([...named, ...recorded, repo.networkId])].filter(isNetworkId);
  if (networkIds.length > RESTORE_NETWORKS_MAX)
    throw new OperationError(
      409,
      "too_many_networks",
      `The repository and network_ids name ${networkIds.length} networks; one call asks at most ${RESTORE_NETWORKS_MAX}.`,
    );
  return { networkIds: networkIds.sort(), discovered };
}

async function eachNetwork(
  ctx: OpContext,
  repoId: string,
  { networkIds, discovered }: { networkIds: readonly string[]; discovered: boolean },
  method: "pauseGc" | "resumeGc",
): Promise<Output<typeof pauseRestoreNetworkGc>> {
  const networks: NetworkGcOutcome[] = [];
  for (const networkId of networkIds) {
    ctx.metrics.count("do.request", { class: "NetworkDO", method });
    const stub = ctx.env.NETWORK.getByName(networkId);
    const input = { networkId, repoId };
    let answer: GcPauseAnswer;
    try {
      answer = method === "pauseGc" ? await stub.pauseGc(input) : await stub.resumeGc(input);
    } catch (error) {
      ctx.log.warn("a fork network did not answer for a restore", { networkId, method, error });
      networks.push({
        network_id: networkId,
        ok: false,
        error: { code: "network_unavailable", message: "The network's object did not answer." },
        retryable: true,
      });
      continue;
    }
    networks.push(
      answer.ok
        ? { network_id: networkId, ok: true, status: summaryOut(networkId, answer.status) }
        : {
            network_id: networkId,
            ok: false,
            error: { code: answer.code, message: answer.error },
            retryable: false,
          },
    );
  }
  return {
    repo_id: repoId,
    complete: discovered && networks.every((n) => n.ok),
    discovered,
    networks,
  };
}

export async function advanceRestoreGenerationOperation(
  ctx: OpContext,
  input: Input<typeof advanceRestoreGeneration>,
): Promise<Output<typeof advanceRestoreGeneration>> {
  const repo = await repoRow(ctx, input.repo_id);
  const advanced = await advanceEpoch(
    ctx.env.DIRECTORY.withSession("first-primary"),
    repo.id,
    input.expected,
    {
      action: "repo.restore_generation.advance",
      at: clock(),
      actorId: ctx.auth.principalId,
      actChain: actChain(ctx.auth.act),
      requestId: ctx.requestId ?? null,
    },
    ctx.metrics,
  );
  if (advanced.ok) return { repo_id: repo.id, epoch_gen: advanced.epochGen };
  if (advanced.current === null)
    throw new OperationError(
      404,
      "repo_not_found",
      `The repository ${repo.id} has no restore generation.`,
    );
  throw new OperationError(
    409,
    "generation_changed",
    `The repository's restore generation is ${advanced.current}, not ${input.expected}.`,
  );
}

export async function pauseRestoreNetworkGcOperation(
  ctx: OpContext,
  input: Input<typeof pauseRestoreNetworkGc>,
): Promise<Output<typeof pauseRestoreNetworkGc>> {
  const repo = await repoRow(ctx, input.repo_id);
  return eachNetwork(ctx, repo.id, await repoNetworks(ctx, repo, input.network_ids), "pauseGc");
}

export async function resumeRestoreNetworkGcOperation(
  ctx: OpContext,
  input: Input<typeof resumeRestoreNetworkGc>,
): Promise<Output<typeof resumeRestoreNetworkGc>> {
  const repo = await repoRow(ctx, input.repo_id);
  return eachNetwork(ctx, repo.id, await repoNetworks(ctx, repo, input.network_ids), "resumeGc");
}

export async function getRestoreNetworkGcOperation(
  ctx: OpContext,
  input: Input<typeof getRestoreNetworkGc>,
): Promise<Output<typeof getRestoreNetworkGc>> {
  const repo = await repoRow(ctx, input.repo_id);
  if (!isNetworkId(input.network_id))
    throw new OperationError(
      404,
      "network_not_found",
      `${input.network_id} is not a fork network's id.`,
    );
  ctx.metrics.count("do.request", { class: "NetworkDO", method: "gcPauseStatus" });
  const answer = await ctx.env.NETWORK.getByName(input.network_id).gcPauseStatus({
    networkId: input.network_id,
    repoId: repo.id,
  });
  if (!answer.ok) throw networkRefused(input.network_id, answer);
  return statusOut(input.network_id, answer.status);
}

export async function getRestoreReconciliationOperation(
  ctx: OpContext,
  input: Input<typeof getRestoreReconciliation>,
): Promise<Output<typeof getRestoreReconciliation>> {
  const repo = await repoRow(ctx, input.repo_id);
  ctx.metrics.count("do.request", { class: "RepoDO", method: "restoreReconciliation" });
  const page = await ctx.env.REPO.getByName(repo.id).restoreReconciliation({
    expectedEpoch: input.expected_epoch,
    directoryDeleted: !repo.active,
    ...(input.after === undefined ? {} : { after: input.after }),
    limit: input.limit,
  });
  const unverified = [...page.unverified];
  if (!unverified.includes("repository_deleted") && !(await repoRow(ctx, repo.id)).active)
    unverified.push("repository_deleted");
  return {
    repo_id: repo.id,
    epoch_gen: page.epochGen,
    reclaim: page.reclaim && {
      state: page.reclaim.state,
      attempts: page.reclaim.attempts,
      next_run_at: page.reclaim.nextRunAt,
      failures: page.reclaim.failures,
      epoch_gen: page.reclaim.epochGen,
    },
    networks: page.networks.map((n) => ({
      network_id: n.networkId,
      available: n.available,
      recorded: n.recorded,
      member: n.member,
      paused: n.paused,
    })),
    packs: page.packs.map((p) => ({
      pack_id: p.packId,
      network_id: p.networkId,
      origin: p.origin,
      state: p.state,
      ok: p.ok,
      problems: [...p.problems],
    })),
    next: page.next,
    verified: page.verified && unverified.length === 0,
    unverified,
  };
}
