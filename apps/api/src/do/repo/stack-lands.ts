import type { Job, JobHandler, RefActor, SliceResult } from "@fyrden/adapters-cloudflare/git";
import { createLogger } from "@fyrden/adapters-cloudflare/obs";
import {
  advanceStackLand,
  atLeast,
  type CommitIdentity,
  computeStackReadiness,
  type LandableStack,
  nextStackLandAction,
  planStackLand,
  type RepoRole,
  resolveLandableStack,
  resumeStackLand,
  type StackDiagnostic,
  type StackGates,
  type StackLandAction,
  type StackLandEvent,
  type StackLandLayer,
  type StackLandPlanIdentity,
  type StackLandPlanRefusal,
  type StackLandPreviewStep,
  type StackLandRequestLayer,
  type StackLandState,
  StackLandStateSchema,
  type StackLayerFacts,
  type StackLayerStatus,
  type StackMergeability,
  type StackPull,
  type StackReadiness,
  stackLandPlanDigest,
  stackLandPlanPreimage,
} from "@fyrden/domain";
import { oidFromHex, oidToHex } from "@fyrden/git-core";
import { encodeJson } from "../../git/maintenance/storage.js";
import type { RequiredChecksView } from "./authority.js";
import { type Browsed, type BrowseFailure, fail } from "./browse.js";
import { discard, type FileWriteDeps, type StoredUpload, stepUpload } from "./file-writes.js";
import {
  dropRebaseObjects,
  type HeadRebase,
  keepRebased,
  planHeadRebase,
  replayed,
  replayHeadRebase,
  storeHeadRebase,
} from "./head-rebase.js";
import type { MergeMade } from "./merge.js";
import type { MergePullInput } from "./pull-merging.js";
import type { PullStatusSections, PullStatusView } from "./pull-status.js";
import type { PullRecord, RepoPulls } from "./pulls.js";
import type { RebasePolicy } from "./rebase-replay.js";
import type { WriteRefusal } from "./write-context.js";

/*
 * Every write of a land is a compare-and-set on its row's version (its
 * job's slices also under the job's claim), and a head rebase stores the
 * land's advanced state in its push's own commit, so a crash never leaves
 * a branch moved without the land knowing. A merge, retarget or rebase
 * writes only while its land is still at the step that asked for it, so
 * nothing lands after an abort. Merges are fenced on the expected base
 * branch and head; rebases move a branch only from its expected head, and
 * only while the trunk is at the tip they replayed onto.
 */

export const stackLandJobId = (landId: string) => `stack-land:${landId}`;

/** Limits and waits of stacked pull request lands. Proposed: not measured on a deployment. */
export const STACK_LAND_POLICY = {
  /** Lands one repository has running or paused at once. */
  maxActive: 5,
  /**
   * Between looks at a layer's mergeability or checks while waiting for
   * them, should nothing wake the land: a settled check or a mergeability
   * worked out does.
   */
  pollMs: 5 * 60_000,
  /** How long verifying a layer waits for its mergeability and gates to be worked out. */
  verifyWaitMs: 10 * 60_000,
  /** How long a rebased layer's required checks may stay pending before the land pauses. */
  checksWaitMs: 6 * 60 * 60_000,
  /** Unexpected errors in a row after which a land fails. */
  maxFailures: 3,
  retryMs: 5_000,
  /** How long a request drives its land before it answers. */
  requestMs: 15_000,
  /** Pull requests read to find a stack (open ones, and those below them). */
  maxPulls: 5_000,
} as const;
export type StackLandPolicy = { readonly [K in keyof typeof STACK_LAND_POLICY]: number };

export type StackLandRowState = "running" | "paused" | "completed" | "aborted" | "failed";
export type StackMergeMethod = "merge" | "squash" | "rebase";

export interface StackLandIdentities {
  readonly merger: CommitIdentity;
  /** Each layer's author's, for a squash. */
  readonly authors: Readonly<Record<string, CommitIdentity>>;
  readonly ownerHandle: string;
}

export interface StackLandInput {
  readonly number: number;
  readonly method: StackMergeMethod;
  readonly upToPull: number | null;
  readonly stopOnLayer: number | null;
  readonly dryRun: boolean;
  readonly resume: boolean;
  readonly acceptHeadSha: string | null;
  /** Start only while the plan is the one a dry run answered with this digest. */
  readonly expectedPlanDigest: string | null;
  /** Resume only this land. */
  readonly expectedLandId: string | null;
  /** Resume only while the land is at this revision. */
  readonly expectedRevision: number | null;
  readonly identities: StackLandIdentities;
  /** Whether the caller may read required checks: the readiness answered counts them only then. */
  readonly checks: boolean;
}

export interface StackLandDetail {
  readonly code: string;
  readonly message: string;
}

export interface StackLandView {
  readonly landId: string;
  readonly state: StackLandRowState;
  readonly trunk: string;
  readonly method: StackMergeMethod;
  readonly upToPull: number | null;
  readonly stopOnLayer: number | null;
  /** Every pull request the land holds, bottom first: merged ones below, the one above last. */
  readonly numbers: readonly number[];
  readonly land: StackLandState;
  readonly detail: StackLandDetail | null;
  readonly createdAt: number;
  readonly updatedAt: number;
}

export interface StackLandPlanView {
  readonly trunk: string;
  readonly digest: string;
  readonly layers: readonly { readonly number: number; readonly headSha: string }[];
  readonly above: { readonly number: number; readonly headSha: string } | null;
  readonly allowedMethods: readonly StackMergeMethod[];
}

export interface StackLandAnswer {
  readonly dryRun: boolean;
  /** Null for a resume. */
  readonly plan: StackLandPlanView | null;
  readonly preview: readonly StackLandPreviewStep[] | null;
  readonly readiness: StackReadiness | null;
  /** Layers the land rebases whose approvals the trunk's rules then no longer count. */
  readonly reapproval: readonly number[] | null;
  readonly land: StackLandView | null;
}

export interface StackLayerView {
  readonly number: number;
  readonly title: string;
  readonly baseRef: string;
  readonly headRef: string;
  readonly headSha: string;
  readonly draft: boolean;
  readonly status: StackLayerStatus;
  readonly authorId: string;
  readonly authorAct: readonly string[];
}

export interface StackSummaryView {
  readonly kind: "stack" | "rejected" | "fork" | "not_open" | "too_large";
  readonly trunk: string | null;
  /** Merged layers first, then the open ones, bottom first. */
  readonly layers: readonly {
    readonly number: number;
    readonly title: string;
    readonly state: PullRecord["state"];
    readonly draft: boolean;
  }[];
  readonly land: StackLandView | null;
}

export interface StackLayerAuthor {
  readonly number: number;
  readonly authorId: string;
  readonly authorAct: readonly string[];
}

export type StackView =
  | {
      readonly kind: "stack";
      readonly trunk: string;
      /** Merged layers first, then the open ones, bottom first. */
      readonly layers: readonly StackLayerView[];
      readonly number: number;
      readonly readiness: StackReadiness;
      /** Whether the gates judged include required checks (the caller may read them). */
      readonly checksIncluded: boolean;
      readonly land: StackLandView | null;
    }
  | {
      readonly kind: "rejected";
      readonly diagnostics: readonly StackDiagnostic[];
      readonly land: StackLandView | null;
    }
  | { readonly kind: "fork" | "not_open" | "too_large"; readonly land: StackLandView | null };

interface Options {
  readonly method: StackMergeMethod;
  readonly upToPull: number | null;
  readonly stopOnLayer: number | null;
}

/** A land's retarget of a layer onto the trunk, from its planned base, at its admitted head. */
export interface StackRetarget {
  readonly from: string;
  readonly to: string;
  readonly expectedHead: string;
  /** Its branch's ref version when admitted (`RepoPulls.branchVersion`); null keeps no approvals. */
  readonly expectedHeadVersion: number | null;
}

type ActiveRebase = HeadRebase & {
  readonly revision: number;
  /** The pull request's generation it was planned in: a reopened one is rebased again. */
  readonly generation: number;
  /** Its push, once stored: indexed over as many slices as it takes, then committed. */
  readonly upload?: StoredUpload;
};

type Row = {
  land_id: string;
  state: StackLandRowState;
  version: number;
  numbers: string;
  trunk: string;
  options_json: string;
  actor_json: string;
  identities_json: string;
  land_json: string;
  rebase_json: string | null;
  detail_json: string | null;
  waiting_since: number | null;
  failures: number;
  created_at: number;
  updated_at: number;
};

type StoredActor = Omit<RefActor, "via">;

export interface StackLandDeps {
  readonly git: FileWriteDeps["git"];
  readonly pulls: RepoPulls;
  readonly writeDeps: () => Promise<FileWriteDeps>;
  readonly repoId: () => string;
  readonly checkEpoch: () => Promise<void>;
  readonly writeRefusal: () => WriteRefusal | undefined;
  /** The actor's role in the repository now. */
  readonly role: (actor: StoredActor) => Promise<RepoRole | null>;
  readonly merge: (input: MergePullInput, actor: RefActor) => Promise<Browsed<MergeMade>>;
  /** Retargets from `from` to `to` (done when already there) while `guard` holds, checked with the change. */
  readonly retarget: (
    number: number,
    change: StackRetarget,
    actor: RefActor,
    guard: () => boolean,
  ) => Promise<{ readonly ok: true } | { readonly ok: false; readonly code: string }>;
  readonly status: (
    number: number,
    sections: PullStatusSections,
  ) => Promise<PullStatusView | undefined>;
  /** The statuses of several pull requests, read together. */
  readonly statuses: (
    numbers: readonly number[],
    sections: PullStatusSections,
  ) => Promise<(PullStatusView | undefined)[]>;
  readonly approvalsLostOnPush: (baseRef: string) => boolean;
  /** The merge methods the rules on branch `baseRef` allow. */
  readonly allowedMethods: (baseRef: string) => readonly StackMergeMethod[];
  readonly rebaseRunning: (number: number) => boolean;
  readonly requiredChecks: (pull: PullRecord) => RequiredChecksView;
  readonly internalCalls: () => number;
  readonly committed: () => void;
  readonly policy: () => StackLandPolicy;
  readonly rebasePolicy: () => RebasePolicy;
}

const BROKEN: StackLandDetail = {
  code: "land_failed",
  message: "The land could not go on after repeated errors; start it again.",
};

class NotOwned extends Error {
  override name = "NotOwned";
}

const detailOf = (failure: BrowseFailure): StackLandDetail => ({
  code: failure.code,
  message: failure.error,
});

const PLAN_REFUSALS: Record<StackLandPlanRefusal, BrowseFailure> = {
  empty: fail(422, "nothing_to_land", "The stack has no layers to land."),
  too_large: fail(422, "too_large", "The stack has more layers than one land may take."),
  invalid_trunk: fail(422, "invalid_stack", "The stack has no trunk branch."),
  missing_layer: fail(422, "invalid_stack", "A layer of the stack is missing."),
  invalid_pull_number: fail(422, "invalid_stack", "A layer of the stack has no valid number."),
  invalid_head_sha: fail(422, "invalid_stack", "A layer of the stack has no valid head."),
  duplicate_layer: fail(422, "invalid_stack", "A pull request appears twice in the stack."),
  merged_above_unmerged: fail(422, "invalid_stack", "A merged layer sits above an open one."),
  nothing_to_land: fail(
    422,
    "nothing_to_land",
    "No open layer of the stack is at or below up_to_pull.",
  ),
  pull_not_in_stack: fail(
    422,
    "pull_not_in_stack",
    "up_to_pull or stop_on_layer is not a layer of the stack.",
  ),
  stop_on_layer_not_merged: fail(
    422,
    "invalid_stop",
    "stop_on_layer must be an open layer the land merges (at or below up_to_pull).",
  ),
};

function gatesOf(view: PullStatusView): StackGates {
  const { reviews, threads, rules, requiredChecks } = view;
  if (reviews.satisfied === false) return "unmet";
  if (threads.requireResolved && !threads.satisfied) return "unmet";
  if (rules.requireUpToDate && rules.upToDate === false) return "unmet";
  const checks = requiredChecks && checksOutcome(requiredChecks);
  if (checks === "failed") return "unmet";
  if (reviews.status === "unavailable" || checks === "pending") return "pending";
  return "met";
}

function mergeabilityOf(view: PullStatusView): StackMergeability {
  const { status, stale } = view.mergeability;
  if (stale) return "pending";
  if (status === "dirty" || status === "pending" || status === "unavailable") return status;
  return "clean";
}

function factsOf(pull: PullRecord, view: PullStatusView | undefined): StackLayerFacts {
  return {
    number: pull.number,
    state: pull.state,
    draft: pull.draft,
    mergeability: view ? mergeabilityOf(view) : "pending",
    gates: view ? gatesOf(view) : "pending",
  };
}

/** The layer the land's step, or the step it resumes at, works on. */
function currentLayerOf(land: StackLandState): number | undefined {
  if (land.status === "completed" || land.status === "aborted") return undefined;
  const step = land.status === "paused" && land.pause ? land.pause.resumeAt : land.step;
  return step === "verify_head" || step === "merge_layer"
    ? land.plan.layers[land.position]?.number
    : (land.plan.layers[land.position + 1] ?? land.plan.above)?.number;
}

function checksOutcome(view: RequiredChecksView): "passed" | "failed" | "pending" {
  if (view.checks.some((c) => c.state === "failing")) return "failed";
  if (view.checks.some((c) => c.state !== "passed")) return "pending";
  return "passed";
}

export class StackLands {
  readonly #log = createLogger({ op: "stack.land" });

  constructor(private readonly deps: StackLandDeps) {}

  /** The stack pull request `number` is in, with each layer's readiness; undefined without it. */
  async stack(number: number, sections: PullStatusSections): Promise<StackView | undefined> {
    const found = this.#landable(number);
    if (found.kind === "not_found") return undefined;
    if (found.kind === "rejected")
      return {
        kind: "rejected",
        diagnostics: found.rejected.diagnostics,
        land: this.latest(number, true),
      };
    if (found.kind !== "stack") return { kind: found.kind, land: this.latest(number, true) };
    const { pulls } = this.deps;
    const facts: StackLayerFacts[] = [];
    const layers: StackLayerView[] = [];
    for (const merged of found.merged) {
      const pull = pulls.get(merged.number) as PullRecord;
      facts.push(factsOf(pull, undefined));
      layers.push(this.#layerView(pull, "already_merged"));
    }
    const views = await this.deps.statuses(
      found.layers.map((l) => l.number),
      sections,
    );
    found.layers.forEach((layer, i) => {
      const pull = views[i]?.pull ?? (pulls.get(layer.number) as PullRecord);
      facts.push(factsOf(pull, views[i]));
      layers.push(this.#layerView(pull, "ready"));
    });
    const readiness = computeStackReadiness(facts);
    return {
      kind: "stack",
      trunk: found.trunk,
      layers: layers.map((l, i) => ({ ...l, status: readiness.layers[i]?.status ?? l.status })),
      number,
      readiness,
      checksIncluded: sections.checks,
      land: this.latest(number, true),
    };
  }

  /** The stack pull request `number` is in, without readiness (none read but SQLite's); undefined without it. */
  summary(number: number): StackSummaryView | undefined {
    const found = this.#landable(number);
    if (found.kind === "not_found") return undefined;
    const land = this.latest(number, true);
    if (found.kind !== "stack") return { kind: found.kind, trunk: null, layers: [], land };
    const layers = [...found.merged, ...found.layers].map((layer) => {
      const pull = this.deps.pulls.get(layer.number) as PullRecord;
      return { number: pull.number, title: pull.title, state: pull.state, draft: pull.draft };
    });
    return { kind: "stack", trunk: found.trunk, layers, land };
  }

  /** The open layers of the stack pull request `number` is in, with their authors (none read but SQLite's). */
  authors(number: number): StackLayerAuthor[] {
    const found = this.#landable(number);
    if (found.kind !== "stack") return [];
    return found.layers.map((layer) => {
      const pull = this.deps.pulls.get(layer.number) as PullRecord;
      return { number: pull.number, authorId: pull.authorId, authorAct: pull.authorAct };
    });
  }

  /** In the caller's transaction: running lands holding an open pull request at `sha` look again. */
  wakeOnHead(sha: string): void {
    const lands = this.deps.git.context.storage.sql
      .exec<{ land_id: string }>(
        `SELECT DISTINCT l.land_id FROM pull_requests p
           JOIN stack_land_pulls s ON s.pr_number = p.number
           JOIN stack_lands l ON l.land_id = s.land_id
         WHERE p.head_sha = ? AND p.state = 'open' AND l.state = 'running'`,
        sha,
      )
      .toArray();
    for (const { land_id } of lands)
      this.deps.git.jobs.ensure("stack_land", stackLandJobId(land_id));
  }

  /** In the caller's transaction: a running land holding pull request `number` looks again. */
  wakeHolding(number: number): void {
    const row = this.#rowHolding(number, true);
    if (row?.state === "running")
      this.deps.git.jobs.ensure("stack_land", stackLandJobId(row.land_id));
  }

  /** The latest land holding pull request `number` (active ones only, with `active`). */
  latest(number: number, active = false): StackLandView | null {
    const row = this.#rowHolding(number, active);
    return row ? this.#view(row) : null;
  }

  /**
   * Starts a land of the stack pull request `number` is in (a dry run
   * answers its plan only), or resumes the paused land holding it, as the
   * caller, then drives it as far as this request may.
   */
  async land(input: StackLandInput, actor: RefActor): Promise<Browsed<StackLandAnswer>> {
    if (input.resume && input.dryRun)
      return fail(422, "invalid_input", "A land is resumed for real or not at all: no dry_run.");
    const allowed = await this.#writer(actor);
    if (!allowed.ok) return allowed;
    if (input.resume) return this.#resume(input, actor);
    if (input.acceptHeadSha !== null)
      return fail(422, "invalid_input", "accept_head_sha is only for resuming a land.");
    if (!input.dryRun) {
      const active = this.#rowHolding(input.number, true);
      if (active)
        return fail(
          409,
          "land_in_progress",
          `Land ${active.land_id} already holds pull request ${input.number}.`,
        );
    }
    const guarded = input.expectedPlanDigest !== null;
    const found = this.#landable(input.number);
    // A digest names a stack a preview answered, so a refusal now means the stack changed since.
    if (guarded && found.kind !== "stack" && found.kind !== "not_found") return PLAN_CHANGED;
    switch (found.kind) {
      case "stack":
        break;
      case "not_found":
        return fail(404, "pull_not_found", `The repository has no pull request ${input.number}.`);
      case "not_open":
        return fail(422, "wrong_state", `Pull request ${input.number} is not open.`);
      case "fork":
        return fail(422, "fork_stack", "A stack with a head branch in a fork cannot be landed.");
      case "too_large":
        return PLAN_REFUSALS.too_large;
      case "rejected":
        return found.rejected.diagnostics.some((d) => d.kind === "fork_layer")
          ? fail(422, "fork_stack", "A stack with a head branch in a fork cannot be landed.")
          : fail(
              422,
              "stack_rejected",
              `The pull requests linked to ${input.number} do not form a linear stack: ${found.rejected.diagnostics.map((d) => d.kind).join(", ")}.`,
            );
    }
    const identity = planIdentity(found, input);
    const preimage = stackLandPlanPreimage(identity);
    if (guarded && (await stackLandPlanDigest(identity)) !== input.expectedPlanDigest)
      return PLAN_CHANGED;
    const planned = await this.#plan(found.trunk, found.merged, found.layers, input);
    // A dry run answers one stack's layout: a retarget or a layer opened or closed while its
    // layers were read would pair this order of layers with heads from another. A push alone
    // does not, so its plan stands with the heads and readiness read together.
    const reshaped = () => this.#movedFrom(layoutPreimage(identity), input, layoutPreimage);
    if (!planned.ok) {
      const moved = guarded ? this.#movedFrom(preimage, input) : input.dryRun && reshaped();
      return moved ? PLAN_CHANGED : planned;
    }
    const { plan, preview, readiness, state, headVersions } = planned.value;
    if (guarded && !plannedAt(plan, identity)) return PLAN_CHANGED;
    if (state === null && reshaped()) return PLAN_CHANGED;
    const digest = await stackLandPlanDigest(atPlannedHeads(identity, plan));
    const reapproval = this.deps.approvalsLostOnPush(plan.trunk)
      ? [...plan.layers.slice(1), ...(plan.above ? [plan.above] : [])].map((l) => l.number)
      : [];
    const planView: StackLandPlanView = {
      trunk: plan.trunk,
      digest,
      layers: plan.layers
        .slice(plan.startsMerged ? 1 : 0)
        .map((l) => ({ number: l.number, headSha: l.expectedHeadSha })),
      above: plan.above && { number: plan.above.number, headSha: plan.above.expectedHeadSha },
      allowedMethods: this.deps.allowedMethods(plan.trunk),
    };
    if (state === null)
      return {
        ok: true,
        value: {
          dryRun: true,
          plan: planView,
          preview: [...preview],
          readiness,
          reapproval,
          land: null,
        },
      };
    if (input.method === "squash") {
      const missing = plan.layers
        .slice(plan.startsMerged ? 1 : 0)
        .find((l) => input.identities.authors[String(l.number)] === undefined);
      if (missing)
        return fail(
          409,
          "stack_changed",
          "The stack changed while the land was asked for; try again.",
        );
    }
    const numbers = [
      ...new Set([
        ...found.merged.map((p) => p.number),
        ...plan.layers.map((l) => l.number),
        ...(plan.above ? [plan.above.number] : []),
      ]),
    ];
    const landId = crypto.randomUUID().replaceAll("-", "");
    const now = this.deps.git.context.now();
    const { storage } = this.deps.git.context;
    const inserted = storage.transactionSync(() => {
      if (guarded && this.#movedFrom(preimage, input)) return "changed" as const;
      if (numbers.some((n) => this.#rowHolding(n, true))) return "taken" as const;
      if (this.#activeCount() >= this.deps.policy().maxActive) return "busy" as const;
      storage.sql.exec(
        `INSERT INTO stack_lands (land_id, state, version, numbers, trunk, options_json,
           actor_json, identities_json, land_json, created_at, updated_at)
         VALUES (?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?)`,
        landId,
        state.status,
        JSON.stringify(numbers),
        found.trunk,
        JSON.stringify({
          method: input.method,
          upToPull: input.upToPull,
          stopOnLayer: input.stopOnLayer,
        } satisfies Options),
        JSON.stringify(storedActor(actor)),
        JSON.stringify(input.identities),
        JSON.stringify(state),
        now,
        now,
      );
      // Each layer's branch as planned: the land's retarget keeps its approvals only while no
      // push has moved it since, even back to the same commit.
      for (const n of numbers)
        storage.sql.exec(
          "INSERT INTO stack_land_pulls (pr_number, land_id, head_version) VALUES (?, ?, ?)",
          n,
          landId,
          headVersions.get(n) ?? null,
        );
      if (state.status === "running")
        this.deps.git.jobs.ensure("stack_land", stackLandJobId(landId));
      return "inserted" as const;
    });
    if (inserted === "changed") return PLAN_CHANGED;
    if (inserted === "taken")
      return fail(409, "land_in_progress", "Another land holds a layer of this stack.");
    if (inserted === "busy")
      return fail(
        409,
        "busy",
        "The repository has as many lands under way as it may; try again later.",
      );
    await this.#drive(landId);
    return {
      ok: true,
      value: {
        dryRun: false,
        plan: planView,
        preview: [...preview],
        readiness,
        reapproval,
        land: this.#view(this.#row(landId) as Row),
      },
    };
  }

  /** Aborts the active land holding pull request `number` (only land `expectedLandId`, given one). */
  async abort(
    number: number,
    actor: RefActor,
    expectedLandId: string | null,
  ): Promise<Browsed<StackLandView>> {
    const allowed = await this.#writer(actor);
    if (!allowed.ok) return allowed;
    for (let tries = 0; tries < 3; tries++) {
      const held = this.#activeHolding(number, expectedLandId);
      if (!held.ok) return held;
      const row = held.value;
      const land = this.#state(row);
      // Its merge may have started a rebase before a refusal paused it, and that rebase commits
      // whatever the land's state: running or paused, the land waits for it to end, as it does
      // for one of the layer its step is at.
      const at = [land.plan.layers[land.position]?.number, currentLayerOf(land)].find(
        (n) => n !== undefined && this.deps.rebaseRunning(n),
      );
      if (at !== undefined)
        return fail(
          409,
          "merge_in_progress",
          `The rebase merge of pull request ${at} is under way; abort once it ends.`,
        );
      const t = advanceStackLand(land, { type: "abort" });
      if (!t.ok) return fail(409, "land_finished", "The land has finished.");
      const patch: Partial<Row> = {
        state: t.state.status,
        land_json: JSON.stringify(t.state),
        detail_json: null,
        rebase_json: null,
        waiting_since: null,
      };
      let upload: StoredUpload | null = null;
      const written = this.#update(row, patch, () => {
        upload = this.#dropRebaseObjectsTakingUpload(row);
      });
      if (written) {
        await this.#discardUploadOfDroppedRebase(upload);
        return { ok: true, value: this.#view(written) };
      }
    }
    return fail(409, "busy", "The land kept changing; try again.");
  }

  handler(): JobHandler {
    return {
      runSlice: async (job) => {
        const landId = job.jobId.slice("stack-land:".length);
        const row = this.#row(landId);
        if (row?.state !== "running") return { done: true };
        try {
          return await this.#slice(job, row);
        } catch (error) {
          if (error instanceof NotOwned) return { done: true };
          return this.#failedSlice(job, row, error);
        }
      },
    };
  }

  async #resume(input: StackLandInput, actor: RefActor): Promise<Browsed<StackLandAnswer>> {
    const answer = (row: Row): Browsed<StackLandAnswer> => ({
      ok: true,
      value: {
        dryRun: false,
        plan: null,
        preview: null,
        readiness: null,
        reapproval: null,
        land: this.#view(row),
      },
    });
    const held = this.#activeHolding(input.number, input.expectedLandId);
    if (!held.ok) return held;
    const row = held.value;
    const at = this.#state(row).revision;
    if (input.expectedRevision !== null && at !== input.expectedRevision)
      return fail(
        409,
        "stale",
        `The land is at revision ${at}, not ${input.expectedRevision}: read it again.`,
      );
    if (row.state !== "paused") {
      if (input.acceptHeadSha !== null)
        return fail(409, "land_not_paused", "The land is not paused: there is no head to accept.");
      return answer(row);
    }
    const land = this.#state(row);
    const resumed = resumeStackLand(land, { acceptHeadSha: input.acceptHeadSha });
    if (!resumed.ok)
      return resumed.refusal === "finished"
        ? fail(409, "land_finished", "The land has finished.")
        : fail(422, "invalid_input", "accept_head_sha is only for a land paused by a moved head.");
    const written = this.deps.git.context.storage.transactionSync(() => {
      const now = this.#update(row, {
        state: resumed.state.status,
        land_json: JSON.stringify(resumed.state),
        actor_json: JSON.stringify(storedActor(actor)),
        // The layers' authors are as the land was asked for; the merger is who resumes.
        identities_json: JSON.stringify({
          ...input.identities,
          authors: (JSON.parse(row.identities_json) as StackLandIdentities).authors,
        } satisfies StackLandIdentities),
        detail_json: null,
        waiting_since: null,
        failures: 0,
      });
      if (now && resumed.action !== null)
        this.deps.git.jobs.ensure("stack_land", stackLandJobId(row.land_id));
      return now;
    });
    if (!written) return fail(409, "busy", "The land changed while it was resumed; try again.");
    await this.#drive(row.land_id);
    return answer(this.#row(row.land_id) as Row);
  }

  async #drive(landId: string): Promise<void> {
    const { git } = this.deps;
    await git.jobs.runJob(
      stackLandJobId(landId),
      this.handler(),
      git.memory,
      git.context.now() + this.deps.policy().requestMs,
    );
  }

  async #writer(actor: StoredActor): Promise<Browsed<true>> {
    await this.deps.checkEpoch();
    const refused = this.deps.writeRefusal();
    if (refused) return fail(refused.status, refused.code, refused.error);
    const role = await this.deps.role(actor);
    if (!atLeast(role, "write"))
      return fail(403, "forbidden", "Landing a stack takes write access.");
    return { ok: true, value: true };
  }

  async #plan(
    trunk: string,
    merged: readonly StackPull[],
    layers: readonly { readonly number: number }[],
    input: Pick<StackLandInput, "upToPull" | "stopOnLayer" | "dryRun" | "checks">,
  ) {
    const request: StackLandRequestLayer[] = merged.map((p) => ({
      number: p.number,
      state: "merged",
      draft: false,
      mergeability: "clean",
      gates: "met",
      headSha: p.headSha,
    }));
    const headVersions = new Map<number, number | null>();
    for (const layer of layers) {
      const read = this.deps.pulls.get(layer.number) as PullRecord;
      const version = this.#headVersion(layer.number, read.headSha);
      const view = await this.deps.status(layer.number, { checks: input.checks, jobs: false });
      const pull = view?.pull ?? read;
      headVersions.set(layer.number, pull.headSha === read.headSha ? version : null);
      request.push({ ...factsOf(pull, view), headSha: pull.headSha });
    }
    const planned = planStackLand({
      trunk,
      layers: request,
      upToPull: input.upToPull,
      stopOnLayer: input.stopOnLayer,
      dryRun: input.dryRun,
    });
    if (!planned.ok) return PLAN_REFUSALS[planned.refusal];
    return { ok: true as const, value: { ...planned, headVersions } };
  }

  async #slice(job: Job, row: Row): Promise<SliceResult> {
    await this.deps.checkEpoch();
    if (this.deps.writeRefusal()) return this.#later(row, this.deps.policy().retryMs);
    const land = this.#state(row);
    const action = nextStackLandAction(land);
    if (action === null) return { done: true };
    switch (action.type) {
      case "verify_head":
        return this.#verify(job, row, land, action);
      case "merge_layer":
        return this.#merge(job, row, land, action);
      case "retarget_next":
        return this.#retargetNext(job, row, land, action);
      case "rebase_next":
        return this.#rebaseNext(job, row, land, action);
      case "await_checks":
        return this.#awaitChecks(job, row, land, action);
    }
  }

  async #verify(
    job: Job,
    row: Row,
    land: StackLandState,
    action: Extract<StackLandAction, { type: "verify_head" }>,
  ): Promise<SliceResult> {
    const issued = { revision: action.revision, number: action.number };
    const read = this.deps.pulls.get(action.number);
    if (!read)
      return this.#advance(job, row, land, {
        ...issued,
        type: "head_observed",
        state: "closed",
        draft: false,
        mergeability: "unavailable",
        gates: "unmet",
        headSha: action.expectedHeadSha,
        baseRef: action.expectedBaseRef,
      });
    const view =
      read.state === "open"
        ? await this.deps.status(action.number, { checks: true, jobs: false })
        : undefined;
    const pull = view?.pull ?? read;
    const facts = factsOf(pull, view);
    if (
      pull.state === "open" &&
      !pull.draft &&
      pull.headSha === action.expectedHeadSha &&
      pull.baseRef === action.expectedBaseRef &&
      (facts.mergeability === "pending" || facts.gates === "pending") &&
      !this.#waitedOut(job, row, this.deps.policy().verifyWaitMs)
    )
      return this.#later(row, this.deps.policy().pollMs);
    const event: StackLandEvent = {
      ...issued,
      type: "head_observed",
      ...facts,
      headSha: pull.headSha,
      baseRef: pull.baseRef,
    };
    const next = advanceStackLand(land, event);
    return this.#advance(
      job,
      row,
      land,
      event,
      next.ok && next.state.pause?.reason === "layer_not_ready" && view?.reviews.satisfied === false
        ? {
            code: "approval_required",
            message: `Pull request ${action.number}'s reviews do not meet the rules of ${action.expectedBaseRef}: approve it, then resume.`,
          }
        : undefined,
    );
  }

  async #merge(
    job: Job,
    row: Row,
    land: StackLandState,
    action: Extract<StackLandAction, { type: "merge_layer" }>,
  ): Promise<SliceResult> {
    const issued = { revision: action.revision, number: action.number };
    const observed = (pull: PullRecord): StackLandEvent => ({
      ...issued,
      type: "head_observed",
      ...factsOf(pull, undefined),
      headSha: pull.headSha,
      baseRef: pull.baseRef,
    });
    const pull = this.deps.pulls.get(action.number);
    if (pull && pull.state === "merged") {
      if (
        pull.headSha === action.expectedHeadSha &&
        pull.baseRef === action.expectedBaseRef &&
        pull.mergeCommitSha
      )
        return this.#advance(job, row, land, {
          ...issued,
          type: "layer_merged",
          mergeCommitSha: pull.mergeCommitSha,
        });
      return this.#advance(job, row, land, observed(pull));
    }
    if (!pull) return this.#verify(job, row, land, { ...action, type: "verify_head" });
    if (pull.state !== "open") return this.#advance(job, row, land, observed(pull));
    const options = JSON.parse(row.options_json) as Options;
    const identities = JSON.parse(row.identities_json) as StackLandIdentities;
    const made = await this.deps.merge(
      {
        number: action.number,
        method: options.method,
        expectedHead: action.expectedHeadSha,
        expectedBase: action.expectedBaseRef,
        ownerHandle: identities.ownerHandle,
        mergerIdentity: identities.merger,
        pullAuthorIdentity: identities.authors[String(action.number)] ?? identities.merger,
        guard: this.#atStep(row),
      },
      { ...this.#actor(row), via: "merge" },
    );
    if (made.ok) {
      const merged = this.deps.pulls.get(action.number);
      if (
        merged?.state === "merged" &&
        merged.mergeCommitSha === made.value.sha &&
        merged.headSha === action.expectedHeadSha &&
        merged.baseRef === action.expectedBaseRef
      )
        return this.#advance(job, row, land, {
          ...issued,
          type: "layer_merged",
          mergeCommitSha: made.value.sha,
        });
      return merged
        ? this.#advance(job, row, land, observed(merged))
        : this.#later(row, this.deps.policy().retryMs);
    }
    if (["merge_in_progress", "busy", "repo_exporting"].includes(made.code))
      return this.#later(row, this.deps.policy().retryMs);
    const now = this.deps.pulls.get(action.number);
    return this.#advance(
      job,
      row,
      land,
      {
        ...issued,
        type: "merge_refused",
        refusal: made.code,
        observedHeadSha: made.code === "head_moved" ? (now?.headSha ?? null) : null,
      },
      detailOf(made),
    );
  }

  async #retargetNext(
    job: Job,
    row: Row,
    land: StackLandState,
    action: Extract<StackLandAction, { type: "retarget_next" }>,
  ): Promise<SliceResult> {
    const issued = { revision: action.revision, number: action.number };
    const below = land.plan.layers[land.position];
    const from = below && this.deps.pulls.get(below.number)?.headRef;
    if (!from) return this.#later(row, this.deps.policy().retryMs);
    const pinned = this.deps.git.context.storage.sql
      .exec<{ head_version: number | null }>(
        "SELECT head_version FROM stack_land_pulls WHERE land_id = ? AND pr_number = ?",
        row.land_id,
        action.number,
      )
      .toArray()[0];
    const done = await this.#retarget(row, action.number, {
      from,
      to: action.baseRef,
      expectedHead: action.expectedHeadSha,
      expectedHeadVersion: pinned?.head_version ?? null,
    });
    if (done === "later") return this.#later(row, this.deps.policy().retryMs);
    if (done.ok) return this.#advance(job, row, land, { ...issued, type: "retargeted" });
    return this.#advance(
      job,
      row,
      land,
      { ...issued, type: "retarget_refused", refusal: done.code },
      {
        code: done.code,
        message: `Pull request ${action.number} could not be retargeted to ${action.baseRef}.`,
      },
    );
  }

  async #retarget(
    row: Row,
    number: number,
    change: StackRetarget,
  ): Promise<"later" | { readonly ok: true } | { readonly ok: false; readonly code: string }> {
    const pull = this.deps.pulls.get(number);
    if (pull?.state !== "open") return { ok: false, code: "wrong_state" };
    if (pull.baseRef === change.to) return { ok: true };
    if (pull.baseRef !== change.from) return { ok: false, code: "base_changed" };
    const changed = await this.deps.retarget(
      number,
      change,
      { ...this.#actor(row), via: "api" },
      this.#atStep(row),
    );
    if (!changed.ok && changed.code === "land_changed") throw new NotOwned();
    if (!changed.ok && (changed.code === "busy" || changed.code === "frozen")) return "later";
    return changed;
  }

  async #rebaseNext(
    job: Job,
    row: Row,
    land: StackLandState,
    action: Extract<StackLandAction, { type: "rebase_next" }>,
  ): Promise<SliceResult> {
    const issued = { revision: action.revision, number: action.number };
    const merged = land.plan.layers[land.position];
    return this.#rebase(job, row, {
      revision: land.revision,
      number: action.number,
      expectedHead: action.expectedHeadSha,
      onto: action.onto,
      boundaries: [action.upstreamSha, ...(merged ? [merged.expectedHeadSha] : [])],
      settle: (outcome) => {
        switch (outcome.kind) {
          case "rebased":
            return this.#transition(land, { ...issued, type: "rebased", headSha: outcome.headSha });
          case "moved":
            return this.#transition(land, {
              ...issued,
              type: "rebase_head_moved",
              observedHeadSha: outcome.headSha,
            });
          case "refused":
            return this.#transition(
              land,
              outcome.failure.code === "merge_conflict"
                ? { ...issued, type: "rebase_conflicted" }
                : { ...issued, type: "rebase_refused", refusal: outcome.failure.code },
              detailOf(outcome.failure),
            );
        }
      },
    });
  }

  async #awaitChecks(
    job: Job,
    row: Row,
    land: StackLandState,
    action: Extract<StackLandAction, { type: "await_checks" }>,
  ): Promise<SliceResult> {
    const issued = { revision: action.revision, number: action.number };
    const pull = this.deps.pulls.get(action.number);
    // Closed meanwhile, at any head, or merged at this one: no check is waited on, and verifying
    // the layer next ends there.
    const over =
      pull?.state === "closed" || (pull?.state === "merged" && pull.headSha === action.headSha);
    if (!over && (!pull || pull.headSha !== action.headSha))
      return this.#advance(job, row, land, {
        ...issued,
        type: "checks_settled",
        headSha: pull?.headSha ?? action.headSha,
        outcome: pull ? "passed" : "failed",
      });
    if (over)
      return this.#advance(job, row, land, {
        ...issued,
        type: "checks_settled",
        headSha: action.headSha,
        outcome: "passed",
      });
    const outcome = checksOutcome(this.deps.requiredChecks(pull));
    if (outcome === "pending") {
      if (!this.#waitedOut(job, row, this.deps.policy().checksWaitMs))
        return this.#later(row, this.deps.policy().pollMs);
      return this.#advance(
        job,
        row,
        land,
        { ...issued, type: "checks_settled", headSha: action.headSha, outcome: "failed" },
        {
          code: "checks_timed_out",
          message: `Pull request ${action.number}'s required checks did not pass in time.`,
        },
      );
    }
    return this.#advance(
      job,
      row,
      land,
      { ...issued, type: "checks_settled", headSha: action.headSha, outcome },
      outcome === "failed"
        ? {
            code: "checks_failed",
            message: `A required check of pull request ${action.number} failed.`,
          }
        : undefined,
    );
  }

  async #rebase(
    job: Job,
    row: Row,
    target: {
      readonly revision: number;
      readonly number: number;
      readonly expectedHead: string;
      readonly onto: string;
      readonly boundaries: readonly string[];
      readonly settle: (
        outcome:
          | { readonly kind: "rebased"; readonly headSha: string }
          | { readonly kind: "moved"; readonly headSha: string | null }
          | { readonly kind: "refused"; readonly failure: BrowseFailure },
      ) => Partial<Row>;
    },
  ): Promise<SliceResult> {
    const { git, pulls } = this.deps;
    const dropping = async (patch: Partial<Row>, from = row) => {
      let upload: StoredUpload | null = null;
      const result = this.#write(job, from, { ...patch, rebase_json: null }, () => {
        upload = this.#dropRebaseObjectsTakingUpload(from);
      });
      await this.#discardUploadOfDroppedRebase(upload);
      return result;
    };
    const settle = (outcome: Parameters<typeof target.settle>[0]) =>
      dropping(target.settle(outcome));
    const pull = pulls.get(target.number);
    if (pull?.state !== "open")
      return settle({
        kind: "refused",
        failure: fail(422, "wrong_state", `Pull request ${target.number} is not open.`),
      });
    const tip = pulls.branchTip(pull.headRef);
    const head = tip ? oidToHex(tip) : null;
    if (head !== target.expectedHead || pull.headSha !== target.expectedHead)
      return settle({ kind: "moved", headSha: head });
    if (pull.baseRef !== row.trunk)
      return settle({
        kind: "refused",
        failure: fail(
          409,
          "base_changed",
          `Pull request ${target.number} was retargeted meanwhile.`,
        ),
      });
    const rebase = row.rebase_json ? (JSON.parse(row.rebase_json) as ActiveRebase) : null;
    if (
      rebase &&
      (rebase.revision !== target.revision ||
        rebase.number !== target.number ||
        rebase.generation !== pull.generation)
    ) {
      await dropping({});
      return this.#later(row, 0);
    }
    const writeDeps = await this.deps.writeDeps();
    if (!rebase) {
      const onto = pulls.branchTip(target.onto);
      if (!onto)
        return settle({
          kind: "refused",
          failure: fail(422, "base_not_found", "The trunk branch does not exist."),
        });
      const identities = JSON.parse(row.identities_json) as StackLandIdentities;
      const plan = await planHeadRebase(
        git,
        {
          rebaseId: `stack:${row.land_id}:${target.number}:${crypto.randomUUID().slice(0, 8)}`,
          number: target.number,
          headRef: pull.headRef,
          head: oidFromHex(target.expectedHead),
          onto,
          boundaries: target.boundaries.map(oidFromHex),
          committer: {
            name: identities.merger.committer.name,
            email: identities.merger.committer.email,
          },
          committedAt: Math.floor(git.context.now() / 1000),
        },
        this.deps.rebasePolicy(),
      );
      if (plan.kind === "up_to_date")
        return settle({ kind: "rebased", headSha: target.expectedHead });
      if (plan.kind === "refused") return settle({ kind: "refused", failure: plan.failure });
      return this.#write(job, row, {
        rebase_json: JSON.stringify({
          ...plan.rebase,
          revision: target.revision,
          generation: pull.generation,
        } satisfies ActiveRebase),
        failures: 0,
      });
    }
    if (!replayed(rebase)) {
      let current: Row = row;
      let active: ActiveRebase = rebase;
      const end = await replayHeadRebase(git, writeDeps, active, {
        policy: this.deps.rebasePolicy,
        internalCalls: this.deps.internalCalls,
        stage: (made, at) => {
          try {
            const written = git.context.storage.transactionSync(() => {
              const next: ActiveRebase = {
                ...keepRebased(git, active, made, at, this.deps.rebasePolicy()),
                revision: active.revision,
                generation: active.generation,
              };
              const stored = this.#store(job, current, {
                rebase_json: JSON.stringify(next),
                failures: 0,
              });
              if (!stored) throw new NotOwned();
              return { stored, next };
            });
            current = written.stored;
            active = written.next;
            at.next = active.next;
            at.tip = oidFromHex(active.tip);
            at.tipTree = oidFromHex(active.tipTree);
            at.bytes = active.bytes;
            at.objects = active.objects;
            return true;
          } catch (error) {
            if (error instanceof NotOwned) return false;
            throw error;
          }
        },
      });
      if (end.kind === "refused")
        return dropping(target.settle({ kind: "refused", failure: end.failure }), current);
      return { done: false, cursor: this.#cursor(current), runAfterMs: 0, progress: true };
    }
    const trunkTip = pulls.branchTip(row.trunk);
    if (!trunkTip || oidToHex(trunkTip) !== rebase.onto) {
      await dropping({});
      return this.#later(row, 0);
    }
    const actor = this.#actor(row);
    const writer = {
      principal: actor.principal,
      tokenId: actor.tokenId ?? "",
      grantId: actor.grantId ?? null,
      repoId: this.deps.repoId(),
      requestId: actor.requestId ?? null,
    };
    if (!rebase.upload) {
      const stored = await storeHeadRebase(writeDeps, writer, rebase);
      if (stored === "short" || (!stored.ok && stored.code === "busy"))
        return this.#later(row, this.deps.rebasePolicy().waitMs);
      if (!stored.ok) return settle({ kind: "refused", failure: stored });
      const kept = git.context.storage.transactionSync(() =>
        this.#store(job, row, {
          rebase_json: JSON.stringify({ ...rebase, upload: stored.value } satisfies ActiveRebase),
          failures: 0,
        }),
      );
      if (!kept) {
        await discard(writeDeps, stored.value);
        return { done: true };
      }
      return { done: false, cursor: this.#cursor(kept), runAfterMs: 0, progress: true };
    }
    const active = rebase;
    const stepped = await stepUpload(
      writeDeps,
      writer,
      rebase.upload,
      {
        via: "api",
        fence: () => {
          if (!git.jobs.isClaimed(job))
            return "the land was taken over while the layer was rebased";
          const now = pulls.get(target.number);
          if (
            now?.state !== "open" ||
            now.generation !== pull.generation ||
            now.baseRef !== row.trunk ||
            now.headRef !== pull.headRef
          )
            return "the pull request changed while it was rebased";
          const trunk = pulls.branchTip(row.trunk);
          if (!trunk || oidToHex(trunk) !== active.onto)
            return "the trunk moved while the layer was rebased";
          return this.#row(row.land_id)?.version === row.version
            ? undefined
            : "the land changed while the layer was rebased";
        },
        inCommit: () => {
          if (
            !this.#store(job, row, {
              ...target.settle({ kind: "rebased", headSha: active.tip }),
              rebase_json: null,
            })
          )
            throw new Error("the land is no longer this run's");
          dropRebaseObjects(git, active.rebaseId);
        },
      },
      () => !git.jobs.checkpoint(job, this.#cursor(row)),
    );
    if (stepped === "indexing") return this.#later(row, this.deps.rebasePolicy().waitMs);
    if (stepped === "lost") return { done: true };
    this.deps.committed();
    if (stepped.ok) {
      const after = this.#row(row.land_id);
      return after ? this.#next(after) : { done: true };
    }
    // The push has settled its upload: made again from the kept objects (cancelled, expired,
    // kept from the commit lock or an export), or given up.
    if (["busy", "repo_exporting"].includes(stepped.code)) {
      const { upload: _, ...kept } = active;
      this.#write(job, row, { rebase_json: JSON.stringify(kept) });
      return this.#later(row, this.deps.policy().retryMs);
    }
    // Reopened while it was committed: the commit's fence refused it, and it is rebased again.
    const now = pulls.get(target.number);
    if (now?.state === "open" && now.generation !== pull.generation) {
      await dropping({});
      return this.#later(row, 0);
    }
    if (stepped.code === "head_moved") {
      const now = pulls.branchTip(pull.headRef);
      return settle({ kind: "moved", headSha: now ? oidToHex(now) : null });
    }
    return settle({ kind: "refused", failure: stepped });
  }

  #atStep(row: Row): () => boolean {
    return () => {
      const now = this.#row(row.land_id);
      return now?.state === row.state && now.land_json === row.land_json;
    };
  }

  #transition(land: StackLandState, event: StackLandEvent, detail?: StackLandDetail): Partial<Row> {
    const t = advanceStackLand(land, event);
    if (!t.ok) throw new Error(`the land refused its own event (${t.refusal})`);
    return {
      state: t.state.status,
      land_json: JSON.stringify(t.state),
      detail_json: t.state.status === "paused" && detail ? JSON.stringify(detail) : null,
      waiting_since: null,
      failures: 0,
    };
  }

  #advance(
    job: Job,
    row: Row,
    land: StackLandState,
    event: StackLandEvent,
    detail?: StackLandDetail,
  ): SliceResult {
    return this.#write(job, row, this.#transition(land, event, detail));
  }

  #write(job: Job, row: Row, patch: Partial<Row>, alongside?: () => void): SliceResult {
    const written = this.deps.git.context.storage.transactionSync(() => {
      const stored = this.#store(job, row, patch);
      if (stored) alongside?.();
      return stored;
    });
    if (!written) return { done: true };
    return this.#next(written);
  }

  #next(row: Row): SliceResult {
    if (row.state !== "running") return { done: true };
    return { done: false, cursor: this.#cursor(row), runAfterMs: 0, progress: true };
  }

  #store(job: Job, row: Row, patch: Partial<Row>): Row | null {
    if (!this.deps.git.jobs.checkpoint(job, this.#cursor(row))) return null;
    return this.#update(row, patch);
  }

  #update(row: Row, patch: Partial<Row>, alongside?: () => void): Row | null {
    const fields = Object.keys(patch).filter((k) => k !== "land_id" && k !== "version");
    const assignments = fields.map((k) => `${k} = ?`).join(", ");
    const now = this.deps.git.context.now();
    const { storage } = this.deps.git.context;
    return storage.transactionSync(() => {
      const updated = storage.sql
        .exec<Row>(
          `UPDATE stack_lands SET ${assignments}${assignments ? ", " : ""}version = version + 1,
             updated_at = ?
           WHERE land_id = ? AND version = ? RETURNING *`,
          ...fields.map((k) => (patch as Record<string, unknown>)[k] ?? null),
          now,
          row.land_id,
          row.version,
        )
        .toArray()[0];
      if (updated) alongside?.();
      return updated ?? null;
    });
  }

  #waitedOut(job: Job, row: Row, limitMs: number): boolean {
    const now = this.deps.git.context.now();
    if (row.waiting_since === null) {
      this.deps.git.context.storage.transactionSync(() =>
        this.#store(job, row, { waiting_since: now }),
      );
      return false;
    }
    return now - row.waiting_since >= limitMs;
  }

  async #failedSlice(job: Job, entry: Row, error: unknown): Promise<SliceResult> {
    const row = this.#row(entry.land_id);
    if (row?.state !== "running") return { done: true };
    this.#log.error("stack land step failed", { land: row.land_id, error });
    if (row.failures + 1 >= this.deps.policy().maxFailures) {
      let upload: StoredUpload | null = null;
      const failed = this.#write(
        job,
        row,
        { state: "failed", detail_json: JSON.stringify(BROKEN), rebase_json: null },
        () => {
          upload = this.#dropRebaseObjectsTakingUpload(row);
        },
      );
      await this.#discardUploadOfDroppedRebase(upload);
      return failed;
    }
    this.deps.git.context.storage.transactionSync(() =>
      this.#store(job, row, { failures: row.failures + 1 }),
    );
    return this.#later(row, this.deps.policy().retryMs);
  }

  #headVersion(number: number, sha: string): number | null {
    const pull = this.deps.pulls.get(number);
    if (!pull || pull.headRepoId !== null) return null;
    return this.deps.pulls.branchVersion(pull.headRef, sha);
  }

  #later(row: Row, runAfterMs: number): SliceResult {
    return { done: false, cursor: this.#cursor(row), runAfterMs };
  }

  #cursor(row: Row): Uint8Array {
    return encodeJson({ land: row.land_id });
  }

  #dropRebaseObjectsTakingUpload(row: Row): StoredUpload | null {
    if (!row.rebase_json) return null;
    const rebase = JSON.parse(row.rebase_json) as ActiveRebase;
    dropRebaseObjects(this.deps.git, rebase.rebaseId);
    return rebase.upload ?? null;
  }

  async #discardUploadOfDroppedRebase(upload: StoredUpload | null): Promise<void> {
    if (!upload) return;
    try {
      await discard(await this.deps.writeDeps(), upload);
    } catch (error) {
      // Left to expire with the other uploads.
      this.#log.warn("discarding a stack rebase's push failed", { error });
    }
  }

  #actor(row: Row): StoredActor {
    return JSON.parse(row.actor_json) as StoredActor;
  }

  #state(row: Row): StackLandState {
    return StackLandStateSchema.parse(JSON.parse(row.land_json));
  }

  #view(row: Row): StackLandView {
    const options = JSON.parse(row.options_json) as Options;
    return {
      landId: row.land_id,
      state: row.state,
      trunk: row.trunk,
      method: options.method,
      upToPull: options.upToPull,
      stopOnLayer: options.stopOnLayer,
      numbers: JSON.parse(row.numbers) as number[],
      land: this.#state(row),
      detail: row.detail_json ? (JSON.parse(row.detail_json) as StackLandDetail) : null,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  #layerView(pull: PullRecord, status: StackLayerStatus): StackLayerView {
    return {
      number: pull.number,
      title: pull.title,
      baseRef: pull.baseRef,
      headRef: pull.headRef,
      headSha: pull.headSha,
      draft: pull.draft,
      status,
      authorId: pull.authorId,
      authorAct: pull.authorAct,
    };
  }

  #row(landId: string): Row | undefined {
    return this.deps.git.context.storage.sql
      .exec<Row>("SELECT * FROM stack_lands WHERE land_id = ?", landId)
      .toArray()[0];
  }

  #activeHolding(number: number, expectedLandId: string | null): Browsed<Row> {
    const row = this.#rowHolding(number, true);
    if (row && (expectedLandId === null || row.land_id === expectedLandId))
      return { ok: true, value: row };
    if (row)
      return fail(
        409,
        "land_changed",
        `Land ${row.land_id}, not ${expectedLandId}, holds pull request ${number} now.`,
      );
    const was = expectedLandId === null ? undefined : this.#row(expectedLandId);
    if (was && (JSON.parse(was.numbers) as number[]).includes(number))
      return fail(409, "land_finished", "The land has finished.");
    return fail(404, "land_not_found", `No land under way holds pull request ${number}.`);
  }

  #rowHolding(number: number, active: boolean): Row | undefined {
    return this.deps.git.context.storage.sql.exec<Row>(holdingSql(active), number).toArray()[0];
  }

  #activeCount(): number {
    return this.deps.git.context.storage.sql
      .exec<{ n: number }>(
        "SELECT count(*) AS n FROM stack_lands WHERE state IN ('running', 'paused')",
      )
      .one().n;
  }

  #movedFrom(
    expected: string,
    input: StackLandInput,
    preimageOf: (identity: StackLandPlanIdentity) => string = stackLandPlanPreimage,
  ): boolean {
    const now = this.#landable(input.number);
    return now.kind !== "stack" || preimageOf(planIdentity(now, input)) !== expected;
  }

  #landable(number: number): ReturnType<typeof resolveLandableStack> {
    const { pulls } = this.deps;
    const bound = this.deps.policy().maxPulls;
    const rows = this.deps.git.context.storage.sql
      .exec<{
        number: number;
        state: StackPull["state"];
        draft: number;
        base_ref: string;
        head_ref: string;
        head_repo_id: string | null;
        head_sha: string;
        head_ref_deleted: number;
        linked: number;
      }>(LANDABLE_SQL, number, bound + 2)
      .toArray();
    const linked = rows[0]?.linked ?? 0;
    if (linked > bound) return { kind: "too_large", size: linked };
    const found: StackPull[] = rows.map((r) => ({
      number: r.number,
      state: r.state,
      draft: r.draft === 1,
      baseRef: r.base_ref,
      headRef: r.head_ref,
      headRepoId: r.head_repo_id,
      headSha: r.head_sha,
      headRefDeleted: r.head_ref_deleted === 1,
    }));
    const tips = new Map<string, string>();
    for (const p of found)
      for (const ref of [p.baseRef, ...(p.headRepoId === null ? [p.headRef] : [])])
        if (!tips.has(ref)) {
          const tip = pulls.branchTip(ref);
          if (tip) tips.set(ref, oidToHex(tip));
        }
    return resolveLandableStack(found, tips, number);
  }
}

/**
 * The pull request ?1 and those linked to it (bounded by ?2): open ones above, below and
 * sharing a head branch, and below the open and merged ones the latest merged one of each base
 * branch whose tip is still its merged head; the latest closed or merged one of each open one's base branch, never walked through.
 * Never the trunk's other pull requests: each term looks up its branch's index (`+` keeps the
 * planner off the fork and state indexes, which most pull requests share).
 */
export const LANDABLE_SQL = `
  WITH RECURSIVE linked(number) AS (
    SELECT ?1
    UNION
    SELECT p.number FROM linked JOIN pull_requests c ON c.number = linked.number
      JOIN pull_requests p ON p.base_ref = c.head_ref AND p.state = 'open'
    WHERE c.state = 'open' AND +c.head_repo_id IS NULL
    UNION
    SELECT p.number FROM linked JOIN pull_requests c ON c.number = linked.number
      JOIN pull_requests p ON p.head_ref = c.head_ref AND p.state = 'open'
    WHERE c.state = 'open' AND +c.head_repo_id IS NULL AND +p.head_repo_id IS NULL
    UNION
    SELECT p.number FROM linked JOIN pull_requests c ON c.number = linked.number
      JOIN pull_requests p ON p.head_ref = c.base_ref AND p.state = 'open'
    WHERE c.state = 'open' AND +p.head_repo_id IS NULL
    UNION
    SELECT m.number FROM linked JOIN pull_requests c ON c.number = linked.number
      JOIN pull_requests m ON m.number = (
        SELECT max(x.number) FROM pull_requests x
        WHERE x.head_ref = c.base_ref AND x.state = 'merged' AND +x.head_repo_id IS NULL)
      JOIN refs r ON r.name = 'refs/heads/' || m.head_ref AND r.kind = 'direct'
    WHERE +c.state IN ('open', 'merged') AND lower(hex(r.oid)) = m.head_sha
    LIMIT ?2
  ),
  gone(number) AS (
    SELECT (SELECT max(m.number) FROM pull_requests m
            WHERE m.head_ref = c.base_ref AND m.state <> 'open' AND +m.head_repo_id IS NULL)
    FROM linked JOIN pull_requests c ON c.number = linked.number
    WHERE c.state = 'open'
  )
  SELECT number, state, draft, base_ref, head_ref, head_repo_id, head_sha, head_ref_deleted,
    (SELECT count(number) FROM linked) AS linked
  FROM pull_requests
  WHERE number IN (SELECT number FROM linked UNION SELECT number FROM gone)
  ORDER BY number`;

const PLAN_CHANGED = fail(
  409,
  "plan_changed",
  "The stack changed since it was previewed (a head, a base branch or a layer): dry-run it again.",
);

function planIdentity(
  found: Extract<LandableStack, { kind: "stack" }>,
  input: Pick<StackLandInput, "method" | "upToPull" | "stopOnLayer">,
): StackLandPlanIdentity {
  return {
    trunk: found.trunk,
    method: input.method,
    upToPull: input.upToPull,
    stopOnLayer: input.stopOnLayer,
    merged: found.merged.map((p) => ({ number: p.number, headRef: p.headRef, headSha: p.headSha })),
    layers: found.layers.map((l) => ({
      number: l.number,
      baseRef: l.baseRef,
      headRef: l.headRef,
      headSha: l.headSha,
    })),
  };
}

/** Whether the plan is at the heads the identity names: none was pushed while it was read. */
function plannedAt(
  plan: { readonly layers: readonly StackLandLayer[]; readonly above: StackLandLayer | null },
  identity: StackLandPlanIdentity,
): boolean {
  const heads = new Map(
    [...identity.merged, ...identity.layers].map((l) => [l.number, l.headSha] as const),
  );
  return [...plan.layers, ...(plan.above ? [plan.above] : [])].every(
    (l) => heads.get(l.number) === l.expectedHeadSha,
  );
}

function layoutPreimage(identity: StackLandPlanIdentity): string {
  return stackLandPlanPreimage({
    ...identity,
    layers: identity.layers.map((l) => ({ ...l, headSha: "" })),
  });
}

/** The identity with each layer at the head the plan read for it, which may be newer. */
function atPlannedHeads(
  identity: StackLandPlanIdentity,
  plan: { readonly layers: readonly StackLandLayer[]; readonly above: StackLandLayer | null },
): StackLandPlanIdentity {
  const heads = new Map(
    [...plan.layers, ...(plan.above ? [plan.above] : [])].map(
      (l) => [l.number, l.expectedHeadSha] as const,
    ),
  );
  return {
    ...identity,
    layers: identity.layers.map((l) => ({ ...l, headSha: heads.get(l.number) ?? l.headSha })),
  };
}

/** The latest land holding a pull request (active ones only, with `active`). */
export const holdingSql = (active: boolean) =>
  `SELECT l.* FROM stack_land_pulls s JOIN stack_lands l ON l.land_id = s.land_id
   WHERE s.pr_number = ? ${active ? "AND l.state IN ('running', 'paused')" : ""}
   ORDER BY l.created_at DESC, l.land_id DESC LIMIT 1`;

function storedActor(actor: RefActor): StoredActor {
  return {
    principal: actor.principal,
    grantId: actor.grantId ?? null,
    tokenId: actor.tokenId ?? null,
    onBehalfOf: actor.onBehalfOf ?? null,
    actChain: actor.actChain ?? [],
    requestId: actor.requestId ?? null,
  };
}
