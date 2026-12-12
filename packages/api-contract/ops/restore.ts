import { z } from "zod";
import { defineOperation, INSTANCE_ADMIN, INSTANCE_READ } from "../src/op.js";

const RepoId = z.string().min(1).max(64).describe("The repository's id (`rep_…`).");
const NetworkId = z.string().min(1).max(64).describe("A fork network's id (`net_…`).");

const MemberState = z.enum(["joining", "active", "detaching", "detached"]);
const Job = z.object({
  state: z.string(),
  next_run_at: z.number().int().nullable().describe("When a queued job runs next; Unix ms."),
});

const NetworkGcSummary = z.object({
  network_id: z.string(),
  recorded: z
    .boolean()
    .describe("Whether the network object records this id: false for a network never forked."),
  member: MemberState.nullable().describe("The repository's membership here, or null."),
  paused: z.boolean().describe("Whether any restore hold stands."),
  hold_count: z.number().int(),
  settled: z
    .boolean()
    .describe("Whether no slice of the network's jobs runs now (in its current instance)."),
  gc: z.object({
    epoch: z.number().int(),
    phase: z.enum(["idle", "mark", "sweep"]),
    fence: z.boolean(),
  }),
  jobs: z.object({ gc: Job.nullable(), delete: Job.nullable() }),
  deletions: z.object({
    count: z.number().int(),
    fenced_count: z
      .number()
      .int()
      .describe(
        "Deletions past their fence: their bytes are being deleted, and nothing saves them.",
      ),
  }),
});

const NetworkGcStatus = NetworkGcSummary.extend({
  holds: z
    .array(z.object({ repo_id: z.string(), paused_at: z.number().int() }))
    .describe("The first 200 holds, oldest first."),
  deletions: z.object({
    count: z.number().int(),
    fenced_count: z.number().int(),
    fenced: z
      .array(z.string())
      .describe(
        "Packs past their deletion fence: their bytes are being deleted, nothing saves them.",
      ),
    pending: z.array(z.string()).describe("Packs condemned, not yet past their fence."),
    truncated: z.boolean().describe("Whether either list stops at 200."),
  }),
});

/** Networks one pause or resume asks at most, so its answer always fits an idempotent replay. */
export const RESTORE_NETWORKS_MAX = 200;
const NetworkIds = z.array(NetworkId).max(RESTORE_NETWORKS_MAX).optional();

const NetworkGcOutcome = z.discriminatedUnion("ok", [
  z.object({ network_id: z.string(), ok: z.literal(true), status: NetworkGcSummary }),
  z.object({
    network_id: z.string(),
    ok: z.literal(false),
    error: z.object({ code: z.string(), message: z.string() }),
    retryable: z
      .boolean()
      .describe("True when the network's object could not be asked: call the operation again."),
  }),
]);

const NetworkGcOutcomes = z.object({
  repo_id: z.string(),
  complete: z
    .boolean()
    .describe(
      "Whether discovery succeeded and every named or discovered network answered ok. The object cannot discover memberships lost to an earlier restore.",
    ),
  discovered: z
    .boolean()
    .describe(
      "Whether the repository's object answered which networks it was in. When false, only the directory's network (and `network_ids`) were asked.",
    ),
  networks: z.array(NetworkGcOutcome).max(RESTORE_NETWORKS_MAX),
});

const NETWORK_GC =
  "The network's collection and its deletion of shared packs do no work while any hold stands (one per repository, so restores of two members do not lift each other's).";

const OUTCOMES = `Each network answers on its own (\`ok\`, with a summary of its status, or an error); one that fails does not stop the others. The answer is 200 either way, and an \`Idempotency-Key\` replays it as it was: unless \`complete\` is true, call it again with a fresh key (or none). Refused (409 \`too_many_networks\`), asking none, when the repository and \`network_ids\` name more than ${RESTORE_NETWORKS_MAX} networks.`;

export const advanceRestoreGeneration = defineOperation({
  id: "admin.restore.generation.advance",
  method: "POST",
  path: "/admin/repos/{repo_id}/restore/generation",
  summary: "Advance a repository's restore generation",
  description:
    "Fyrden: raises the repository's restore generation in the directory from `expected` by one, for a restore of its object: the restored object takes it, and runs its restore steps, on its first call. Do it before that call: an instance that has already checked does not see it until it restarts. Never calls the object. Any repository in the directory, a deleted one too (whose deletion the restored object then starts again). Refused (404 `repo_not_found`) for an unknown id, and (409 `generation_changed`, with the current one) when the generation is not `expected`. Instance administrators only.",
  input: z.object({
    repo_id: RepoId,
    expected: z
      .number()
      .int()
      .min(1)
      .describe("The generation the directory holds now; advanced only from it."),
  }),
  output: z.object({ repo_id: z.string(), epoch_gen: z.number().int() }),
  permission: INSTANCE_ADMIN,
  principals: ["user"],
  rateLimit: "write",
  idempotency: "key",
  mcp: false,
});

export const pauseRestoreNetworkGc = defineOperation({
  id: "admin.restore.network_gc.pause",
  method: "POST",
  path: "/admin/repos/{repo_id}/restore/network-gc/pause",
  summary: "Hold network GC for a repository's restore",
  description: `Fyrden: places the repository's restore hold in the networks named in \`network_ids\`, those its object records and the one the directory names. Before an undo, supply the network list saved with the undo bookmark. If the list is missing, stop: the current object may have lost memberships. ${NETWORK_GC} A collection in progress is dropped and its fence lifted, so forks and claims go on; deletions keep their place. Each network's \`deletions.fenced_count\` counts the deletions already past their fence, which nothing saves: read their pack ids with the network's status. ${OUTCOMES} Call it before restoring the object, and keep the list of networks for the resume. Holding again changes nothing. Instance administrators only.`,
  input: z.object({
    repo_id: RepoId,
    network_ids: NetworkIds.describe(
      "For an undo, pass the network list saved before the original restore.",
    ),
  }),
  output: NetworkGcOutcomes,
  permission: INSTANCE_ADMIN,
  principals: ["user"],
  rateLimit: "write",
  idempotency: "key",
  mcp: false,
});

export const resumeRestoreNetworkGc = defineOperation({
  id: "admin.restore.network_gc.resume",
  method: "POST",
  path: "/admin/repos/{repo_id}/restore/network-gc/resume",
  summary: "Lift a repository's restore hold on network GC",
  description: `Fyrden: lifts the repository's restore hold in \`network_ids\` (pass the pause's list: a restored object may record fewer networks), in every network its object records and in the one the directory names. ${NETWORK_GC} Lifting the last hold of a network starts a new collection there at once, which asks every member for its view and renews its claims, and runs the pending deletions. Lifting a hold not held changes nothing. ${OUTCOMES} \`discovered\` false with every named network \`ok\`: those holds are lifted, and only the networks the restored object records could not be read. Instance administrators only.`,
  input: z.object({
    repo_id: RepoId,
    network_ids: NetworkIds,
  }),
  output: NetworkGcOutcomes,
  permission: INSTANCE_ADMIN,
  principals: ["user"],
  rateLimit: "write",
  idempotency: "key",
  mcp: false,
});

export const getRestoreNetworkGc = defineOperation({
  id: "admin.restore.network_gc.status",
  method: "GET",
  path: "/admin/repos/{repo_id}/restore/networks/{network_id}",
  summary: "Get a fork network's restore holds and deletions",
  description: `Fyrden: where a fork network stands for the repository's restore: its holds, whether its jobs have settled, its collection, and its pending deletions (those past their fence apart). ${NETWORK_GC} Refused (404 \`repo_not_found\`, \`network_not_found\`) for an unknown repository or an id that is not a network's. Instance administrators only.`,
  input: z.object({ repo_id: RepoId, network_id: NetworkId }),
  output: NetworkGcStatus,
  permission: INSTANCE_READ,
  principals: ["user"],
  rateLimit: "read",
  idempotency: "none",
  mcp: false,
});

const Problem = z.enum([
  "pack_missing",
  "idx_missing",
  "network_deleted",
  "deletion_pending",
  "deletion_fenced",
  "not_claimed",
  "not_member",
  "borrowed_unknown",
  "network_unavailable",
]);

export const getRestoreReconciliation = defineOperation({
  id: "admin.restore.reconciliation",
  method: "GET",
  path: "/admin/repos/{repo_id}/restore/reconciliation",
  summary: "Verify a restored repository's packs against its networks and storage",
  description:
    "Fyrden: a page of the packs the repository's view holds, in pack id order, each checked from live state: its bytes and index are in storage (`pack_missing`, `idx_missing`), and in a fork network that knows it, the network has not deleted it (`network_deleted`) and is not deleting it (`deletion_pending`; past its fence, `deletion_fenced`, which nothing saves), the repository claims it (`not_claimed`) and is a member there (`not_member`). A pack the repository borrows must be known to its network (`borrowed_unknown`); one it wrote need not be. `network_unavailable`: the network could not be asked. `reclaim`: the restore's job claiming the packs again (null when the repository never took a restore generation). `verified` is true only when the repository's object runs at `expected_epoch` (pass the generation the advance answered; an earlier restore's finished reclaim proves nothing), the repository is not being deleted, the reclaim job queued for that generation is done and every pack of the page is ok; `unverified` says why not (`epoch_mismatch`, `repository_deleted`: a restored deleted repository is reopened into its deletion, never reconciled; `reclaim_unfinished`, `pack_problems`). Call again with `after` set to `next` until it is null; every page must verify. Instance administrators only.",
  input: z.object({
    repo_id: RepoId,
    expected_epoch: z.coerce
      .number()
      .int()
      .min(1)
      .describe("The restore generation the advance answered (`epoch_gen`)."),
    after: z.string().max(64).optional().describe("A page's `next`."),
    limit: z.coerce.number().int().min(1).max(100).default(100),
  }),
  output: z.object({
    repo_id: z.string(),
    epoch_gen: z
      .number()
      .int()
      .describe(
        "The repository's generation, or zero when its identity is unavailable during erase.",
      ),
    reclaim: z
      .object({
        state: z.string(),
        attempts: z.number().int(),
        next_run_at: z.number().int().nullable(),
        failures: z.number().int(),
        epoch_gen: z
          .number()
          .int()
          .nullable()
          .describe("The restore generation the job was queued for."),
      })
      .nullable(),
    networks: z.array(
      z.object({
        network_id: z.string(),
        available: z.boolean(),
        recorded: z.boolean(),
        member: MemberState.nullable(),
        paused: z.boolean(),
      }),
    ),
    packs: z.array(
      z.object({
        pack_id: z.string(),
        network_id: z.string(),
        origin: z.string(),
        state: z.string(),
        ok: z.boolean(),
        problems: z.array(Problem),
      }),
    ),
    next: z.string().nullable(),
    verified: z.boolean(),
    unverified: z.array(
      z.enum(["epoch_mismatch", "repository_deleted", "reclaim_unfinished", "pack_problems"]),
    ),
  }),
  permission: INSTANCE_READ,
  principals: ["user"],
  rateLimit: "expensive",
  idempotency: "none",
  mcp: false,
});
