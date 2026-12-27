import type {
  abortStackLand,
  getStack,
  getStackLand,
  getStackSummary,
  Input,
  landStack,
  Output,
} from "@fyrden/api-contract";
import type { CommitIdentity, StackDiagnostic, StackLandState } from "@fyrden/domain";
import type { StackLandView } from "../do/repo/stack-lands.js";
import { mayUseAuthorized, repoFor, repoForRole } from "../git/chunked/operations.js";
import { type OpContext, OperationError } from "../ops/execute.js";
import type { RepoEntry } from "./directory.js";
import { commitIdentityFor, commitIdentityOf } from "./file-writes.js";
import { actorOf } from "./pulls.js";

type Land = Output<typeof getStackLand>;

const repoNotFound = (entry: RepoEntry) =>
  new OperationError(
    404,
    "repo_not_found",
    `No repository ${entry.ownerHandle}/${entry.name} was found.`,
  );
const pullNotFound = (number: number) =>
  new OperationError(404, "pull_not_found", `The repository has no pull request ${number}.`);
const landNotFound = (number: number) =>
  new OperationError(404, "land_not_found", `No land has held pull request ${number}.`);

function diagnosticPulls(d: StackDiagnostic): number[] {
  switch (d.kind) {
    case "cycle":
    case "duplicate_head":
      return [...d.pulls];
    case "fan_out":
      return [d.pull, ...d.children];
    case "fork_layer":
    case "broken_link":
      return [d.pull, d.parent];
    case "too_large":
      return [];
  }
}

function currentOf(land: StackLandState): Land["current"] {
  if (land.status === "completed" || land.status === "aborted") return null;
  const step = land.status === "paused" && land.pause ? land.pause.resumeAt : land.step;
  const below = land.plan.layers[land.position];
  const number =
    step === "verify_head" || step === "merge_layer"
      ? below?.number
      : (land.plan.layers[land.position + 1] ?? land.plan.above)?.number;
  return number === undefined ? null : { number, step };
}

function pauseOf(land: StackLandState): Land["pause"] {
  const { pause } = land;
  if (!pause) return null;
  return {
    reason: pause.reason,
    number: pause.number,
    resume_at: pause.resumeAt,
    expected_head_sha: pause.reason === "head_drift" ? pause.expectedHeadSha : null,
    observed_head_sha:
      pause.reason === "head_drift"
        ? pause.observedHeadSha
        : pause.reason === "checks_failed"
          ? pause.headSha
          : null,
    observed_base_ref: pause.reason === "base_changed" ? pause.observedBaseRef : null,
    layer_status: pause.reason === "layer_not_ready" ? pause.status : null,
    refusal:
      pause.reason === "merge_refused" ||
      pause.reason === "retarget_refused" ||
      pause.reason === "rebase_refused"
        ? pause.refusal
        : null,
  };
}

export function landOutput(view: StackLandView): Land {
  const { land } = view;
  const below = land.plan.startsMerged ? 1 : 0;
  return {
    land_id: view.landId,
    revision: land.revision,
    state: view.state,
    trunk: view.trunk,
    merge_method: view.method,
    up_to_pull: view.upToPull,
    stop_on_layer: view.stopOnLayer,
    pulls: [...view.numbers],
    layers: land.plan.layers.slice(below).map((l) => l.number),
    above: land.plan.above?.number ?? null,
    merged: land.merged
      .slice(below)
      .map((m) => ({ number: m.number, merge_commit_sha: m.mergeCommitSha })),
    current: currentOf(land),
    status: land.status,
    pause: pauseOf(land),
    abort: land.abort,
    detail: view.detail,
    created_at: view.createdAt,
    updated_at: view.updatedAt,
  };
}

export async function getStackOperation(
  ctx: OpContext,
  input: Input<typeof getStack>,
): Promise<Output<typeof getStack>> {
  const authorized = await repoForRole(ctx, input.owner, input.repo, "pull_requests:read");
  const { entry } = authorized;
  const checks = mayUseAuthorized(ctx, authorized, "statuses:read");
  ctx.metrics.count("do.request", { class: "RepoDO", method: "stackOf" });
  const found = await ctx.env.REPO.getByName(entry.id).stackOf(input.pull_number, {
    checks,
    jobs: false,
  });
  if (found === null) throw repoNotFound(entry);
  if (found === undefined) throw pullNotFound(input.pull_number);
  const none = {
    trunk: null,
    layers: [],
    landable_up_to: null,
    blocking_layer: null,
    can_land_all: false,
    checks_included: checks,
    diagnostics: [],
    land: found.land ? landOutput(found.land) : null,
  };
  if (found.kind === "rejected")
    return {
      ...none,
      kind: "rejected",
      diagnostics: found.diagnostics.map((d) => ({ kind: d.kind, pulls: diagnosticPulls(d) })),
    };
  if (found.kind !== "stack") return { ...none, kind: found.kind };
  return {
    kind: "stack",
    trunk: found.trunk,
    layers: found.layers.map((l) => ({
      number: l.number,
      title: l.title,
      base_ref: l.baseRef,
      head_ref: l.headRef,
      head_sha: l.headSha,
      draft: l.draft,
      status: l.status,
    })),
    landable_up_to: found.readiness.landableUpTo,
    blocking_layer: found.readiness.blockingLayer,
    can_land_all: found.readiness.canLandAll,
    checks_included: found.checksIncluded,
    diagnostics: [],
    land: found.land ? landOutput(found.land) : null,
  };
}

export async function getStackSummaryOperation(
  ctx: OpContext,
  input: Input<typeof getStackSummary>,
): Promise<Output<typeof getStackSummary>> {
  const entry = await repoFor(ctx, input.owner, input.repo, "pull_requests:read");
  ctx.metrics.count("do.request", { class: "RepoDO", method: "stackSummary" });
  const found = await ctx.env.REPO.getByName(entry.id).stackSummary(input.pull_number);
  if (found === null) throw repoNotFound(entry);
  if (found === undefined) throw pullNotFound(input.pull_number);
  const land = found.land && landOutput(found.land);
  return {
    kind: found.kind,
    trunk: found.trunk,
    layers: found.layers.map((l) => ({ ...l })),
    land:
      land && (land.state === "running" || land.state === "paused")
        ? {
            land_id: land.land_id,
            state: land.state,
            current: land.current,
            merged: land.merged.map((m) => m.number),
            pause_reason: land.pause?.reason ?? null,
          }
        : null,
  };
}

/**
 * The commit identities a land's merges use: the caller's, and for a squash each open layer
 * author's (a resumed land keeps those it was asked with).
 */
async function identitiesFor(
  ctx: OpContext,
  entry: RepoEntry,
  number: number,
  squash: boolean,
): Promise<{
  merger: CommitIdentity;
  authors: Record<string, CommitIdentity>;
  ownerHandle: string;
}> {
  const merger = await commitIdentityOf(ctx);
  const authors: Record<string, CommitIdentity> = {};
  if (squash) {
    ctx.metrics.count("do.request", { class: "RepoDO", method: "stackAuthors" });
    const layers = (await ctx.env.REPO.getByName(entry.id).stackAuthors(number)) ?? [];
    const byAuthor = new Map<string, Promise<CommitIdentity>>();
    for (const layer of layers) {
      const act = layer.authorAct[0] ?? null;
      const key = `${layer.authorId}:${act ?? ""}`;
      let identity = byAuthor.get(key);
      if (!identity) {
        identity = commitIdentityFor(ctx, layer.authorId, act);
        byAuthor.set(key, identity);
      }
      authors[String(layer.number)] = await identity;
    }
  }
  return { merger, authors, ownerHandle: entry.ownerHandle };
}

function guardRefusal(input: Input<typeof landStack>): string | null {
  if (input.expected_plan_digest !== undefined && (input.dry_run || input.resume))
    return "expected_plan_digest is only for starting a land: not with dry_run or resume.";
  if (input.expected_land_id !== undefined && !input.resume)
    return "expected_land_id is only for resuming a land.";
  if (input.expected_revision !== undefined && input.expected_land_id === undefined)
    return "expected_revision goes with expected_land_id.";
  return null;
}

export async function landStackOperation(
  ctx: OpContext,
  input: Input<typeof landStack>,
): Promise<Output<typeof landStack>> {
  const refused = guardRefusal(input);
  if (refused) throw new OperationError(422, "invalid_input", refused);
  const authorized = await repoForRole(ctx, input.owner, input.repo, "contents:write");
  const { entry } = authorized;
  const pulls = input.dry_run ? "pull_requests:read" : "pull_requests:write";
  if (!mayUseAuthorized(ctx, authorized, pulls))
    throw new OperationError(
      403,
      "missing_permission",
      `stacks.land needs the ${pulls} permission too.`,
    );
  const checks = mayUseAuthorized(ctx, authorized, "statuses:read");
  const identities = await identitiesFor(
    ctx,
    entry,
    input.pull_number,
    input.merge_method === "squash" && !input.resume && !input.dry_run,
  );
  ctx.metrics.count("do.request", { class: "RepoDO", method: "landStack" });
  const result = await ctx.env.REPO.getByName(entry.id).landStack(
    {
      number: input.pull_number,
      method: input.merge_method,
      upToPull: input.up_to_pull ?? null,
      stopOnLayer: input.stop_on_layer ?? null,
      dryRun: input.dry_run,
      resume: input.resume,
      acceptHeadSha: input.accept_head_sha ?? null,
      expectedPlanDigest: input.expected_plan_digest ?? null,
      expectedLandId: input.expected_land_id ?? null,
      expectedRevision: input.expected_revision ?? null,
      identities,
      checks,
    },
    actorOf(ctx),
  );
  if (!result.ok) throw new OperationError(result.status, result.code, result.error);
  const { readiness, plan } = result.value;
  return {
    dry_run: result.value.dryRun,
    plan_digest: plan?.digest ?? null,
    plan: plan && {
      trunk: plan.trunk,
      layers: plan.layers.map((l) => ({ number: l.number, head_sha: l.headSha })),
      above: plan.above && { number: plan.above.number, head_sha: plan.above.headSha },
      allowed_methods: [...plan.allowedMethods],
    },
    preview: result.value.preview ? [...result.value.preview] : null,
    readiness: readiness
      ? {
          landable_up_to: readiness.landableUpTo,
          blocking_layer: readiness.blockingLayer,
          can_land_all: readiness.canLandAll,
          layers: readiness.layers.map((l) => ({ number: l.number, status: l.status })),
        }
      : null,
    reapproval: result.value.reapproval ? [...result.value.reapproval] : null,
    land: result.value.land ? landOutput(result.value.land) : null,
  };
}

export async function getStackLandOperation(
  ctx: OpContext,
  input: Input<typeof getStackLand>,
): Promise<Output<typeof getStackLand>> {
  const entry = await repoFor(ctx, input.owner, input.repo, "pull_requests:read");
  ctx.metrics.count("do.request", { class: "RepoDO", method: "stackLand" });
  const found = await ctx.env.REPO.getByName(entry.id).stackLand(input.pull_number);
  if (found === undefined) throw repoNotFound(entry);
  if (found === null) throw landNotFound(input.pull_number);
  return landOutput(found);
}

export async function abortStackLandOperation(
  ctx: OpContext,
  input: Input<typeof abortStackLand>,
): Promise<Output<typeof abortStackLand>> {
  const entry = await repoFor(ctx, input.owner, input.repo, "contents:write");
  ctx.metrics.count("do.request", { class: "RepoDO", method: "abortStackLand" });
  const result = await ctx.env.REPO.getByName(entry.id).abortStackLand(
    input.pull_number,
    actorOf(ctx),
    input.expected_land_id ?? null,
  );
  if (!result.ok) throw new OperationError(result.status, result.code, result.error);
  return landOutput(result.value);
}
