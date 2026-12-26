import {
  HANDLE_SHAPE,
  MAX_HANDLE_LENGTH,
  MERGE_METHODS,
  STACK_LAND_ABORT_REASONS,
  STACK_LAND_PLAN_DIGEST,
  STACK_LAND_STATUSES,
  STACK_LAND_STEPS,
  STACK_LAYER_STATUSES,
} from "@fyrden/domain";
import { z } from "zod";
import { defineOperation } from "../src/op.js";
import { REPO_NAME_PATTERN } from "./repos.js";

const RepoInput = {
  owner: z
    .string()
    .min(1)
    .max(MAX_HANDLE_LENGTH)
    .regex(HANDLE_SHAPE)
    .describe("The owner's handle."),
  repo: z.string().regex(REPO_NAME_PATTERN).describe("The repository's name."),
};
const PullNumber = z.coerce
  .number()
  .int()
  .positive()
  .describe("A pull request of the stack (any layer).");
const Sha = z.string().regex(/^[0-9a-f]{40}$/);
const LandId = z.string().regex(/^[0-9a-f]{32}$/);
const ExpectedLandId = LandId.optional().describe(
  "Act only on this land: 409 `land_changed` when another holds the pull request now, `land_finished` once it has ended.",
);

const StackLayer = z.object({
  number: z.number().int(),
  title: z.string(),
  base_ref: z.string(),
  head_ref: z.string(),
  head_sha: z.string(),
  draft: z.boolean(),
  status: z
    .enum(STACK_LAYER_STATUSES)
    .describe(
      "`ready`: mergeable now; `blocked_downstack`: ready, but a layer below is not; `waiting`: mergeability, reviews, threads, rules or checks are pending or unmet; `conflicted`; `draft`; `already_merged`; `closed`.",
    ),
});

const Diagnostic = z.object({
  kind: z.enum(["cycle", "fan_out", "fork_layer", "duplicate_head", "broken_link", "too_large"]),
  pulls: z.array(z.number().int()).describe("The pull requests it names."),
});

const StackLand = z.object({
  land_id: z.string(),
  revision: z
    .number()
    .int()
    .describe("Counts the land's steps and pauses: send it back as `expected_revision` to resume."),
  state: z
    .enum(["running", "paused", "completed", "aborted", "failed"])
    .describe("`failed`: it stopped after repeated errors (see `detail`)."),
  trunk: z.string().describe("The branch the layers are merged into."),
  merge_method: z.enum(["merge", "squash", "rebase"]),
  up_to_pull: z.number().int().nullable(),
  stop_on_layer: z.number().int().nullable(),
  pulls: z
    .array(z.number().int())
    .describe(
      "The pull requests the land holds, bottom first: merged ones, those it merges, the one above.",
    ),
  layers: z.array(z.number().int()).describe("The layers it merges, bottom first."),
  above: z
    .number()
    .int()
    .nullable()
    .describe(
      "The layer above the last one merged: retargeted to the trunk and rebased, not merged.",
    ),
  merged: z.array(
    z.object({
      number: z.number().int(),
      merge_commit_sha: z
        .string()
        .nullable()
        .describe("Null when the layer was found merged without its merge being seen."),
    }),
  ),
  current: z
    .object({ number: z.number().int(), step: z.enum(STACK_LAND_STEPS) })
    .nullable()
    .describe(
      "The step under way or paused at, and its layer (a land above merged layers starts at `retarget_next` of its bottom open layer); null once finished.",
    ),
  status: z.enum(STACK_LAND_STATUSES).describe("The plan's status."),
  pause: z
    .object({
      reason: z.enum([
        "stop_on_layer",
        "head_drift",
        "base_changed",
        "layer_not_ready",
        "merge_refused",
        "retarget_refused",
        "rebase_conflicted",
        "rebase_refused",
        "checks_failed",
      ]),
      number: z.number().int(),
      resume_at: z.enum(STACK_LAND_STEPS),
      expected_head_sha: z.string().nullable(),
      observed_head_sha: z
        .string()
        .nullable()
        .describe(
          "With `head_drift`: the head found. Resume with it as `accept_head_sha` to go on from it.",
        ),
      observed_base_ref: z.string().nullable(),
      layer_status: z.enum(STACK_LAYER_STATUSES).nullable(),
      refusal: z.string().nullable(),
    })
    .nullable(),
  abort: z
    .object({ reason: z.enum(STACK_LAND_ABORT_REASONS), number: z.number().int().nullable() })
    .nullable(),
  detail: z
    .object({ code: z.string(), message: z.string() })
    .nullable()
    .describe(
      "Why it last stopped, as the step's refusal gave it (a rebase's conflicting paths, say).",
    ),
  created_at: z.number().int().describe("Unix time in milliseconds."),
  updated_at: z.number().int().describe("Unix time in milliseconds."),
});

export const getStack = defineOperation({
  id: "stacks.get",
  method: "GET",
  path: "/repos/{owner}/{repo}/pulls/{pull_number}/stack",
  summary: "Get a pull request's stack",
  description:
    "Fyrden: the stack an open pull request is in: open same-repository pull requests linked through their branches (each based on the head branch of the one below), bottom first, below them the merged layers they still sit on (a merged pull request's head branch still at its merged head), with each layer's readiness. A pull request linked to no other is a stack of one. `rejected` when the linked pull requests do not form one linear stack (a cycle, several open children of one layer, a layer in a fork, two pull requests from one head branch, a deleted parent branch, or more than 50 layers), with every reason found. Readiness is judged from what is worked out already (mergeability in the background, reviews, threads and rules as `pulls.status.get` judges them); required checks count only with `statuses:read` (`checks_included`). `land` is the land under way that holds the pull request, if any.",
  input: z.object({ ...RepoInput, pull_number: PullNumber }),
  output: z.object({
    kind: z
      .enum(["stack", "rejected", "fork", "not_open", "too_large"])
      .describe(
        "`fork`: the pull request's head is in a fork (not landed as a stack yet); `not_open`: closed or merged; `too_large`: more than 50 layers with the merged ones, or more than 5,000 pull requests linked to it.",
      ),
    trunk: z.string().nullable(),
    layers: z.array(StackLayer),
    landable_up_to: z
      .number()
      .int()
      .nullable()
      .describe("The highest layer that is ready with every layer below it ready or merged."),
    blocking_layer: z
      .number()
      .int()
      .nullable()
      .describe("The lowest layer neither ready nor merged."),
    can_land_all: z.boolean(),
    checks_included: z.boolean(),
    diagnostics: z.array(Diagnostic),
    land: StackLand.nullable(),
  }),
  permission: "pull_requests:read",
  principals: ["user", "agent"],
  rateLimit: "expensive",
  idempotency: "none",
  mcp: {
    tool: "get_stack",
    title: "Get a pull request's stack",
    description:
      "Get the stack of linked pull requests a pull request is in, bottom first, with each layer's readiness (ready, blocked_downstack, waiting, conflicted, draft, already_merged, closed), the highest layer that can land now, and any land under way.",
    readOnly: true,
  },
});

export const getStackSummary = defineOperation({
  id: "stacks.summary",
  method: "GET",
  path: "/repos/{owner}/{repo}/pulls/{pull_number}/stack/summary",
  summary: "Get a pull request's stack without readiness",
  description:
    "Fyrden: the stack `stacks.get` finds, each layer's title and state only: no layer's readiness is judged (no mergeability, reviews, rules or checks are read), so it costs a lookup of the repository's own records. `land` is the land under way that holds the pull request, if any: its state, the step under way or paused at, the layers merged so far and why it paused. Ask `stacks.get` for readiness.",
  input: z.object({ ...RepoInput, pull_number: PullNumber }),
  output: z.object({
    kind: z
      .enum(["stack", "rejected", "fork", "not_open", "too_large"])
      .describe("As `stacks.get` answers it."),
    trunk: z.string().nullable(),
    layers: z
      .array(
        z.object({
          number: z.number().int(),
          title: z.string(),
          state: z.enum(["open", "closed", "merged"]),
          draft: z.boolean(),
        }),
      )
      .describe("Merged layers first, then the open ones, bottom first; empty unless a stack."),
    land: z
      .object({
        land_id: z.string(),
        state: z.enum(["running", "paused"]),
        current: z.object({ number: z.number().int(), step: z.enum(STACK_LAND_STEPS) }).nullable(),
        merged: z.array(z.number().int()).describe("The layers it has merged so far."),
        pause_reason: z.string().nullable(),
      })
      .nullable(),
  }),
  permission: "pull_requests:read",
  principals: ["user", "agent"],
  rateLimit: "read",
  idempotency: "none",
  publicRead: true,
  mcp: {
    tool: "get_stack_summary",
    title: "Get a pull request's stack without readiness",
    description:
      "Get the stack of linked pull requests a pull request is in, bottom first, each layer's title and state, and the progress of any land under way, without judging readiness (use get_stack for that).",
    readOnly: true,
  },
});

export const landStack = defineOperation({
  id: "stacks.land",
  method: "POST",
  path: "/repos/{owner}/{repo}/pulls/{pull_number}/stack/land",
  summary: "Land a stack of pull requests",
  description:
    "Fyrden: merges a stack's open layers into its trunk, bottom first, one at a time, in the background: each layer is verified (its head, base branch and readiness), merged with `merge_method` at that head into the trunk, then the layer above is retargeted to the trunk and rebased onto it (its own commits replayed, as a rebase merge replays them; the head branch moves only from the head it was planned at) and its required checks awaited before it is verified in turn. A bottom open layer still based on a merged layer's branch is first retargeted and rebased the same way, its pauses and resumes too. The land merges only the layers it was asked for: one opened above meanwhile stays on its parent's branch. Write access, with `pull_requests:write` too (`pull_requests:read` for a dry run); each merge, retarget and rebase is checked as its own request would be, as the caller, and the head branches' rulesets apply. A problem pauses the land with its reason (a moved head, a layer not ready, a refused merge, a rebase that conflicts, failed checks) and nothing past it happens: fix it and send `resume` (with `accept_head_sha` to go on from a moved head). `up_to_pull` stops after merging that layer (the one above is still retargeted and rebased); `stop_on_layer` pauses once before verifying that layer. `dry_run` answers the plan, readiness and steps only (not with `resume`); readiness counts required checks only with `statuses:read`. A layer is retargeted only from the branch it was planned on, and a rebase is published only while the trunk is at the tip it replayed onto (replayed again otherwise). To land what a dry run answered, send its `plan_digest` as `expected_plan_digest`: the plan is checked again as the land is stored, and 409 `plan_changed` answers a moved head, a retarget or a layer opened or closed since; dry-run again. A dry run answers 409 `plan_changed` too when a retarget or a layer opened or closed changes the stack while it is read. One land at a time holds a layer; a stack with a layer in a fork is refused. Answers the land as this request left it: poll `stacks.land.get`.",
  input: z.object({
    ...RepoInput,
    pull_number: PullNumber,
    merge_method: z.enum(["merge", "squash", "rebase"]).default("merge"),
    up_to_pull: z
      .number()
      .int()
      .positive()
      .optional()
      .describe("The last layer to merge; by default the top of the stack."),
    stop_on_layer: z
      .number()
      .int()
      .positive()
      .optional()
      .describe("Pause once before verifying this layer (one the land merges)."),
    dry_run: z.boolean().default(false).describe("Answer the plan only: nothing is changed."),
    resume: z
      .boolean()
      .default(false)
      .describe("Resume the paused land that holds `pull_number`, as the caller."),
    accept_head_sha: Sha.optional().describe(
      "With `resume`, for a land paused by a moved head: go on from this head of that layer.",
    ),
    expected_plan_digest: z
      .string()
      .regex(STACK_LAND_PLAN_DIGEST)
      .optional()
      .describe(
        "A dry run's `plan_digest`: start only if the plan is still that one, or answer 409 `plan_changed`. Not with `dry_run` or `resume`.",
      ),
    expected_land_id: ExpectedLandId.describe(
      "With `resume`: resume only this land; 409 `land_changed` when another holds the pull request now, `land_finished` once it has ended.",
    ),
    expected_revision: z
      .number()
      .int()
      .min(0)
      .optional()
      .describe(
        "With `resume` and `expected_land_id`: resume only while the land is at this `revision`, or answer 409 `stale`.",
      ),
  }),
  output: z.object({
    dry_run: z.boolean(),
    plan_digest: z
      .string()
      .nullable()
      .describe(
        "The plan answered, as `expected_plan_digest` takes it: its trunk, layers, their branches and heads, and the options asked. The trunk's tip and readiness are not part of it. Null for a resume.",
      ),
    plan: z
      .object({
        trunk: z.string(),
        layers: z
          .array(z.object({ number: z.number().int(), head_sha: z.string() }))
          .describe("The layers it merges, bottom first, at the heads planned."),
        above: z.object({ number: z.number().int(), head_sha: z.string() }).nullable(),
        allowed_methods: z
          .array(z.enum(MERGE_METHODS))
          .describe("The merge methods the trunk's rules allow."),
      })
      .nullable()
      .describe("Null for a resume."),
    preview: z
      .array(z.object({ step: z.enum(STACK_LAND_STEPS), number: z.number().int() }))
      .nullable()
      .describe("Every step the land takes if each succeeds; null for a resume."),
    readiness: z
      .object({
        landable_up_to: z.number().int().nullable(),
        blocking_layer: z.number().int().nullable(),
        can_land_all: z.boolean(),
        layers: z.array(
          z.object({ number: z.number().int(), status: z.enum(STACK_LAYER_STATUSES) }),
        ),
      })
      .nullable(),
    reapproval: z
      .array(z.number().int())
      .nullable()
      .describe(
        "Layers the land rebases whose approvals the trunk's rules (`dismiss_stale_reviews_on_push` with approvals or a code owners' review required, or `require_last_push_approval`) may then no longer count, erring toward listing one. The land pauses before each layer short of approvals (`layer_not_ready`, detail `approval_required`) until it is approved again; one short only of its code owners' review, which the merge judges, pauses at its merge (`merge_refused`). Null for a resume.",
      ),
    land: StackLand.nullable().describe("Null for a dry run."),
  }),
  permission: "contents:write",
  principals: ["user", "agent"],
  rateLimit: "expensive",
  idempotency: "key",
  dryRun: true,
  mcp: {
    tool: "land_stack",
    title: "Land a stack of pull requests",
    description:
      "Merge a stack's layers into its trunk bottom first in the background, retargeting and rebasing each layer above onto the trunk; pauses on problems (moved head, conflicts, failed checks) with the reason as data. dry_run previews: pass its plan_digest as expected_plan_digest so what was previewed is what lands. resume goes on after a pause (with expected_land_id); poll get_stack_land.",
    readOnly: false,
    destructive: true,
  },
});

export const getStackLand = defineOperation({
  id: "stacks.land.get",
  method: "GET",
  path: "/repos/{owner}/{repo}/pulls/{pull_number}/stack/land",
  summary: "Get the land of a pull request's stack",
  description:
    "Fyrden: the latest land that held the pull request, under way or finished: where it is, why it paused, failed or was aborted, and what it merged.",
  input: z.object({ ...RepoInput, pull_number: PullNumber }),
  output: StackLand,
  permission: "pull_requests:read",
  principals: ["user", "agent"],
  rateLimit: "read",
  idempotency: "none",
  mcp: {
    tool: "get_stack_land",
    title: "Get a stack land",
    description:
      "Get the latest land of a pull request's stack: its state, current step, pause reason with data (conflicts, moved head) and the layers merged.",
    readOnly: true,
  },
});

export const abortStackLand = defineOperation({
  id: "stacks.land.abort",
  method: "POST",
  path: "/repos/{owner}/{repo}/pulls/{pull_number}/stack/land/abort",
  summary: "Abort the land of a pull request's stack",
  description:
    "Fyrden: stops the land under way that holds the pull request. Layers merged so far stay merged; a rebase not published yet is dropped, and no merge, retarget or rebase of the land is made after it. While a rebase merge of the land's current layer is under way, answers 409 `merge_in_progress`: abort again once it ends. Write access.",
  input: z.object({ ...RepoInput, pull_number: PullNumber, expected_land_id: ExpectedLandId }),
  output: StackLand,
  permission: "contents:write",
  principals: ["user", "agent"],
  rateLimit: "write",
  idempotency: "key",
  mcp: {
    tool: "abort_stack_land",
    title: "Abort a stack land",
    description: "Stop the land under way of a pull request's stack; merged layers stay merged.",
    readOnly: false,
  },
});
