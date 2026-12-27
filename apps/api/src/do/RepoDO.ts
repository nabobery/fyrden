import { isolateBlockCache } from "@fyrden/adapters-cloudflare";
import {
  DERIVED_REF_PREFIX,
  isNetworkId,
  isUlid,
  type JobHandler,
  type JobKind,
  orphanReaperHandler,
  type PackRetireOptions,
  REFLOG_PRUNE_BATCH,
  type RefActor,
  RepoGitStorage,
  recordRepoStorage,
  reflogPruneHandler,
  type SliceResult,
} from "@fyrden/adapters-cloudflare/git";
import {
  atInvocationEnd,
  type CostPayer,
  chargeInvocation,
  countedD1,
  createLogger,
  createMetrics,
  currentInvocation,
  measureInvocation,
  type RequestMeta,
} from "@fyrden/adapters-cloudflare/obs";
import {
  anyDeploymentProtection,
  atLeast,
  decideMetadataAction,
  deploymentProtectedBranch,
  type Envelope,
  effectiveRetentionDays,
  FEED_HORIZON_MS,
  type FeedSubjectKind,
  isFullSha,
  type LabelSpec,
  type LockReason,
  protectsBranch,
  type ReactionContent,
  type ReactionTarget,
  type RepoRole,
  type ReviewEvent,
  rootIdentity,
} from "@fyrden/domain";
import {
  type BlockCache,
  type LsRefsArgs,
  type Oid,
  oidFromHex,
  oidToHex,
  PackError,
} from "@fyrden/git-core";
import { isPublicReader } from "../anonymous/reader.js";
import { ciEnv } from "../ci/budget.js";
import { DEPLOYMENT } from "../costs/payer.js";
import {
  admissionStatements,
  discretionaryAllowance,
  type ResourceVector,
} from "../effects/discretionary.js";
import { publicOrigin } from "../email/notifications.js";
import { DEFAULT_ORG_SHARD, readModelFor } from "../events/read-model.js";
import { lsRefsResponse, receivePackAdvertisement } from "../git/advertise.js";
import type { ObjectAccessAnswer, ObjectAccessRequest } from "../git/cache/object-access.js";
import { checkObjectAccess } from "../git/cache/object-check.js";
import {
  type BeginChunked,
  type ChunkedFailure,
  ChunkedUploads,
  type ChunkedView,
  type SessionHolder,
} from "../git/chunked/session.js";
import { workersPlan } from "../git/fetch/mode.js";
import { answerFetchPlan, FETCH_LEASE_TTL_MS } from "../git/fetch/plan.js";
import type { FetchPlanReply, FetchPlanRequest } from "../git/fetch/wire.js";
import { type BeginImport, type ImportRecord, RepoImports } from "../git/import/job.js";
import { defaultImportNetwork, type ImportNetwork } from "../git/import/network.js";
import { systemClock, type WatchClock } from "../git/import/watch.js";
import type { GcHooks } from "../git/maintenance/gc-job.js";
import { maintenanceHandlers } from "../git/maintenance/handlers.js";
import { MAINTENANCE_DEFAULTS, type MaintenancePolicy } from "../git/maintenance/policy.js";
import {
  clearMaintenanceStop,
  GC_JOB_ID,
  inProgress,
  type MaintenanceJobId,
  maintenanceStops,
  scheduleAfterCommit,
  scheduleGc,
} from "../git/maintenance/schedule.js";
import { packCapCompactionHandler } from "../git/maintenance/tail-merge-job.js";
import { type PackCapPolicy, packCapPolicy } from "../git/maintenance/tail-merge-plan.js";
import type { PushDecision } from "../git/push/commit.js";
import { ACCESS_LOST } from "../git/push/reauthorize.js";
import { reauthorizeByToken } from "../git/push/reauthorize-token.js";
import {
  type BeginPushInput,
  type BeginPushResult,
  type PushLogMeta,
  type PushProgress,
  RepoPush,
} from "../git/push/repo-push.js";
import { internalCallLimit, jobPolicy } from "../invocation-calls.js";
import { ClaimReleases } from "../network/claim-releases.js";
import {
  type BeginDetachResult,
  DETACH_LIMITS,
  type DetachHooks,
  type DetachLimits,
  type DetachOperation,
  type DetachStatus,
  type ResumeDetachResult,
} from "../network/detach.js";
import {
  collectionCompletes,
  collectLater,
  IMPORT_POLICY,
  type ImportDeps,
  type ImportPolicy,
  PullImports,
  publishStaged,
} from "../network/pull-import.js";
import { type NoticeAnswer, PullSource, type RevisionNotice } from "../network/pull-source.js";
import { networkReclaimHandler, reclaimAfterRestore } from "../network/reclaim.js";
import { networkMembersAfter, soleNetworkMember } from "../network/repo-client.js";
import { type CopyStep, type CopyStepInput, RepoNetwork } from "../network/repo-network.js";
import { type Reconciliation, restoreReconciliation } from "../network/restore-check.js";
import type {
  CommitPage,
  CondemnAnswer,
  ExportedRef,
  ForkExport,
  ForkExportResult,
  MemberPack,
  ViewPack,
} from "../network/types.js";
import {
  type CompactSliceInput,
  forgetMerged,
  viewCompactionHandler,
} from "../network/view-cap.js";
import { READ_MODEL_LONE_WRITE } from "../read-model/executor.js";
import { MAINTENANCE_RETRY_MS, readModelMaintenance } from "../read-model/maintenance.js";
import {
  holdBackAsPublic,
  resolveRepo,
  syncDirectoryVisibility,
  type VisibilityState,
  visibilityHooks,
} from "../repos/directory.js";
import { ciSince, MAX_CUTOFF_LEAD_MS, runnersOn } from "../runner/service.js";
import { platformSigner } from "../signing/platform-key.js";
import { secretKeys } from "../webhooks/secrets.js";
import {
  AUDIT_ARCHIVE_JOB,
  AUDIT_ARCHIVE_POLICY,
  auditArchiveHandler,
  hasUnarchivedAuditRows,
  unarchivedAuditRows,
} from "./base/audit-archiver.js";
import { MigratingDO } from "./base/MigratingDO.js";
import { Outbox } from "./base/outbox.js";
import type { ConcurrencyDO } from "./ConcurrencyDO.js";
import type { AclSnapshot, RoleConfirmation, TeamAudience } from "./OrgDO.js";
import { type AclPurpose, RepoAcl } from "./repo/acl.js";
import { RepoAdministration, type RepoDetails, type RulesetChange } from "./repo/administration.js";
import { type ArchiveFormat, type ArchiveStatus, RepoArchives } from "./repo/archive.js";
import { type AuditLogQuery, readAuditLog } from "./repo/audit-log.js";
import { type PushRuleHooks, RepoAuthority } from "./repo/authority.js";
import { type BlameRequest, RepoBlame } from "./repo/blame.js";
import { blamePruneHandler } from "./repo/blame-prune.js";
import {
  type BranchView,
  type Browsed,
  type BrowsePolicy,
  type CommitView,
  type CompareView,
  fail,
  guarded,
  type LogInput,
  type LogView,
  RepoBrowse,
  type TagPage,
} from "./repo/browse.js";
import { ChangeLists } from "./repo/change-lists.js";
import { CheckExpiry } from "./repo/check-expiry.js";
import { type CheckStart, type CheckUpdate, RepoChecks, type StatusInput } from "./repo/checks.js";
import {
  ADMIT_ALL,
  CI_SCHEDULE_JOB,
  CiSchedules,
  type ScheduleAdmission,
} from "./repo/ci-schedules.js";
import { CI_TRIGGERS_JOB, CiTriggers, type DispatchAnswer } from "./repo/ci-triggers.js";
import {
  CODE_OWNER_MERGE_POLICY,
  CodeOwnerFacts,
  type CodeOwnerMergePolicy,
} from "./repo/code-owner-facts.js";
import {
  CODE_OWNER_REQUEST_POLICY,
  type CodeOwnerRequestHooks,
  type CodeOwnerRequestPolicy,
  CodeOwnerRequests,
} from "./repo/code-owner-requests.js";
import { RepoCodeOwners } from "./repo/code-owners.js";
import {
  CODEOWNERS_ERRORS_POLICY,
  type CodeOwnersErrors,
  type CodeOwnersErrorsPolicy,
  codeOwnersErrors,
} from "./repo/code-owners-errors.js";
import { type CommentRecord, RepoComments } from "./repo/comments.js";
import type { ConcurrencyRequest, RenewScope } from "./repo/concurrency.js";
import type { ConflictsView, MergedIntoHead } from "./repo/conflicts.js";
import {
  type ContentsView,
  contents,
  type DirCursor,
  type LineWindow,
  rawFile,
  readme,
  type TreeListing,
  type TreeListingInput,
  treeListing,
} from "./repo/contents.js";
import {
  DIGEST_EVENT,
  DIGEST_POLICY,
  type DigestResolution,
  RepoDigests,
  windowOf,
} from "./repo/digests.js";
import { readDirectoryEpoch } from "./repo/epoch.js";
import { type EraseOutcome, eraseRepository, recordNetwork } from "./repo/erase.js";
import {
  type JobActor,
  REPO_DELETED,
  REPO_TRANSFERRING,
  RepoEvents,
  type RepoExport,
  type RepoIdentity,
  type RepoUpdate,
} from "./repo/events.js";
import { type ExportPage, type ExportPageRequest, readExportPage } from "./repo/export.js";
import {
  type ExportAssetObject,
  type ExportBundleAnswer,
  type ExportBundlePolicy,
  type ExportBundleRequest,
  exportAssetObjects,
  planExportBundle,
} from "./repo/export-bundle.js";
import {
  type CapturePage,
  type CapturePageRequest,
  RepoCapture,
  readCapturePage,
} from "./repo/export-capture.js";
import {
  type BeginExportAnswer,
  type ExportHold,
  REPO_EXPORTING,
  type ReleaseExportAnswer,
  type RenewExportAnswer,
  RepoExportHolds,
  type SealExportAnswer,
} from "./repo/export-holds.js";
import { FEED_PAGE_GRACE_MS, type FeedPageAsk, type FeedPageRead, RepoFeed } from "./repo/feed.js";
import { type FeedMember, type FeedViewAnswer, RepoFeedView } from "./repo/feed-view.js";
import {
  type FileWriteDeps,
  type FileWriteInput,
  type FileWriteResult,
  writeFiles,
} from "./repo/file-writes.js";
import { ForkPulls, type PullHeadWrite } from "./repo/fork-pulls.js";
import {
  type ApplySuggestionsInput,
  HeadBranchWrites,
  type ResolveConflictsInput,
  type UpdateBranchInput,
} from "./repo/head-writes.js";
import { type HookForDelivery, type HookView, RepoHooks } from "./repo/hooks.js";
import {
  type IssuePatch,
  RepoIssues,
  type Subject,
  type SubjectKind,
  type SubjectQuery,
} from "./repo/issues.js";
import { MERGE_POLICY, type MergeMade, type MergePolicy } from "./repo/merge.js";
import { MERGEABILITY_POLICY, type PullView, RepoMergeability } from "./repo/mergeability.js";
import {
  PATHS_POLICY,
  PathLists,
  type PathsInput,
  type PathsPage,
  type PathsPolicy,
} from "./repo/path-lists.js";
import {
  type AudienceFit,
  type NewReviewComment,
  type PullChangeRefusal,
  PullDiscussion,
} from "./repo/pull-discussion.js";
import {
  commitFilesListing,
  compareFilesListing,
  type DiffFilesCursor,
  type ListingCursor,
  pullCommitsListing,
  pullFilesListing,
} from "./repo/pull-files.js";
import { type MergePullInput, PullMerging } from "./repo/pull-merging.js";
import { type ForkPullOpened, type PullOpened, PullOpening } from "./repo/pull-opening.js";
import { PullStatusReader, type PullStatusSections } from "./repo/pull-status.js";
import {
  type OpenPull,
  type PullCaller,
  type PullChangeFailure,
  type PullPatch,
  type PullRecord,
  RepoPulls,
} from "./repo/pulls.js";
import { hasPrecheckRules } from "./repo/push-rules.js";
import {
  type Reacted,
  type ReactionCounts,
  type ReactionSubject,
  RepoReactions,
} from "./repo/reactions.js";
import { REBASE_POLICY, type RebasePolicy } from "./repo/rebase-replay.js";
import { RebaseSagas } from "./repo/rebase-saga.js";
import { type RefWriteInput, type RefWriteResult, writeRef } from "./repo/ref-writes.js";
import { type IncomingReferences, RepoReferences } from "./repo/references.js";
import {
  type AssetCaller,
  type AssetFailure,
  type AssetHooks,
  RELEASE_ASSETS_JOB,
  RepoReleaseAssets,
  type UploadAnswer,
} from "./repo/release-assets.js";
import { type PreparedTag, RepoReleases } from "./repo/releases.js";
import { RepoReviewComments } from "./repo/review-comments.js";
import {
  MERGE_CONFIRM_POLICY,
  type MergeConfirmPolicy,
  ReviewerConfirmations,
} from "./repo/reviewer-confirmation.js";
import { RepoReviews } from "./repo/reviews.js";
import { RepoRulesets, type RuleSuite, type RulesetRecord } from "./repo/rulesets.js";
import {
  type ApproveRunAnswer,
  CI_APPROVALS_JOB,
  CiApprovals,
  type SettleAnswer,
} from "./repo/run-approvals.js";
import {
  IN_BETWEEN_CAP,
  type RunFilter,
  RunHistory,
  type RunNews,
  type RunReport,
  validRunNews,
  validRunReport,
} from "./repo/run-history.js";
import {
  STACK_LAND_POLICY,
  type StackLandAnswer,
  type StackLandInput,
  type StackLandPolicy,
  StackLands,
  type StackLandView,
  type StackLayerAuthor,
  type StackSummaryView,
  type StackView,
} from "./repo/stack-lands.js";
import { StorageCharges } from "./repo/storage-charges.js";
import {
  type Assignee,
  type MetaInput,
  type MetaPatch,
  type MilestoneQuery,
  RepoSubjectMeta,
  type SubjectMeta,
} from "./repo/subject-meta.js";
import { RepoTeamRequests } from "./repo/team-requests.js";
import {
  TemplateGeneration,
  type TemplateTree,
  type TemplateWriteInput,
  templateTree,
} from "./repo/template.js";
import {
  RepoThreadPreferences,
  type ThreadCommand,
  type ThreadRow,
  type ThreadState,
} from "./repo/thread-preferences.js";
import {
  RepoWatching,
  type WatchCommand,
  type WatchLevel,
  type WatchRow,
  watchAudiencesOn,
} from "./repo/watching.js";
import {
  RepoWebhookBlobs,
  type WebhookBlobsAsk,
  type WebhookBlobsRead,
} from "./repo/webhook-blobs.js";
import type { WriteContext, WriteRefusal } from "./repo/write-context.js";
import { runRetentionDays } from "./run/retention.js";
import { repoSchema } from "./schema/repo.js";

/**
 * Wall-clock budget for one alarm run of background jobs: no new slice
 * starts after it. Proposed. A slice already started may run longer (a
 * maintenance slice up to its policy's `sliceMs`, 20 s), inside the 30 s
 * of CPU an alarm gets (measured on Workers Free, 2026-10-10).
 */
const ALARM_BUDGET_MS = 5_000;
/** When an alarm that could not take the restore generation tries again. Proposed. */
const EPOCH_RETRY_MS = 60_000;
/** Approvers one approval item tells at most: the feed's audience pages. Proposed. */
const MAX_APPROVERS = 1_000;
/** How long an archive request builds before it answers "building". Proposed. */
const ARCHIVE_REQUEST_BUDGET_MS = 5_000;

const FEED_PAGES_JOB = "feed_pages_prune";
const CHECKS_PRUNE_JOB = "checks_prune";
const CHECKS_BACKFILL_JOB = "checks_backfill";
/** The job that takes a restored repository's preferences back from the directory's copies. */
const PREFERENCE_RECOVERY_JOB = "preference_recovery";
/** When a recovery step that could not read the directory tries again. Proposed. */
const PREFERENCE_RECOVERY_RETRY_MS = 60_000;
/** The job that deletes what deleted conversations' deletions left of their preferences. */
const PREFERENCE_CLEANUP_JOB = "preference_cleanup";
const DIGEST_SEAL_JOB = "digest_seal";
const DIGEST_CREDIT_JOB = "digest_credit";

/**
 * The price of a block of digest credit: each unit a thread's upsert in a
 * window (its row, its indexes, its bucket's update) and its later
 * deletion by cleanup, in the repository (measured locally: a new thread 5
 * rows read and 6 written, its deletion's share 6 and 2); one grant row in
 * the read model. Proposed.
 */
const digestCreditPrice = (units: number): ResourceVector => ({
  do_requests: 0,
  do_rows_read: units * 12,
  do_rows_written: units * 8,
  do_duration_ms: 0,
  d1_rows_read: 30,
  // The grant, and its batch's admission and lease (its own: the shared read model's).
  d1_rows_written: 2 + READ_MODEL_LONE_WRITE.rows,
  queue_ops: 0,
});
const FEED_PAGES_PRUNE_BATCH = 500;
const WEBHOOK_BLOBS_JOB = "webhook_blobs_prune";
/** The job that settles team review requests no longer standing (see `RepoTeamRequests`). */
const REVIEW_TEAMS_JOB = "review_teams";
/** When the check of requested teams tries again after the organization could not answer. Proposed. */
const REVIEW_TEAMS_RETRY_MS = 60_000;
/** Webhook capture blobs one slice of their pruning deletes at most. Proposed. */
const WEBHOOK_BLOBS_PRUNE_BATCH = 200;

/** The job the deletion runs the audit archiver's slices as (they read no job state). */
const DELETION_SLICE = {
  jobId: AUDIT_ARCHIVE_JOB,
  kind: "audit_archive",
  cursor: null,
  attempts: 0,
  lastAttempt: false,
  claim: 0,
} as const;

type LabelPatch = {
  readonly name?: string;
  readonly color?: string;
  readonly description?: string | null;
};

/** The label a form showed: its id, and the version it was at (when given). */
type LabelExpectation = { readonly id: number; readonly version?: number };

/** A refusal of a release asset change, as the caller answers it. */
function assetRefusal(code: string): AssetFailure {
  switch (code) {
    case "repo_transferring":
      return { ok: false, status: 409, code, error: REPO_TRANSFERRING };
    case "repo_exporting":
      return { ok: false, status: 409, code, error: REPO_EXPORTING };
    case "forbidden":
      return { ok: false, status: 403, code, error: "Changing release assets takes write access." };
    default:
      return { ok: false, status: 404, code: "repo_not_found", error: REPO_DELETED };
  }
}

const SYNC_PENDING = {
  ok: false,
  status: 503,
  code: "visibility_sync_pending",
  error:
    "The directory has not caught up with the repository's visibility. Send the change again, with a new key, to finish it.",
} as const;

type ReadMethod =
  "browseContents" | "browseReadme" | "listPulls" | "getPull" | "listSubjects" | "getSubject";
export type RepoRead = {
  [K in ReadMethod]: { method: K; args: Parameters<RepoDO[K]> };
}[ReadMethod];
export type RepoReadResult = {
  [K in ReadMethod]: { method: K; value: Awaited<ReturnType<RepoDO[K]>> };
}[ReadMethod];

export type RepoReader = ({ role: RepoRole } | { publicGen: number }) & {
  read?: RepoReadResult | { failed: true };
};

/** One repository: refs, packs, its events and audit log. Keyed by the immutable repo id. */
export class RepoDO extends MigratingDO {
  static readonly schema = repoSchema;

  /**
   * Git storage: refs and the single commit point, the pack registry, packs
   * in R2, the commit graph, uploads, leases, explicit locks, jobs and the
   * operation memory pool. Nothing here relies on the input gate across an
   * await; multi-step work takes a lock and ends in one `transactionSync`.
   */
  readonly git: RepoGitStorage;

  metricsDataset: AnalyticsEngineDataset;

  sendEvents: (envelope: Envelope) => Promise<void>;

  /** Access decisions, from the account's ACL snapshot. */
  readonly acl: RepoAcl;

  readonly #authority: RepoAuthority;

  /** The repository's generation from a template, while it is pending. */
  readonly #generation: TemplateGeneration;

  readonly exportHolds: RepoExportHolds;

  /** Changes only an administrator may make: settings, rulesets, webhooks. */
  readonly #admin: RepoAdministration;

  readonly #feedView: RepoFeedView;

  readonly #storageCharges: StorageCharges;

  readonly #discussion: PullDiscussion;
  readonly #pullStatus: PullStatusReader;
  readonly #codeOwnerFacts: CodeOwnerFacts;
  readonly #codeOwnerRequests: CodeOwnerRequests;

  readonly #merging: PullMerging;

  readonly #stackLands: StackLands;

  readonly #headWrites: HeadBranchWrites;

  readonly #forkPulls: ForkPulls;

  readonly #opening: PullOpening;

  /** Pulls the account's ACL snapshot for this repository. Tests may replace it. */
  pullAcl: (accountId: string) => Promise<AclSnapshot>;

  /**
   * The organization's confirmation of principals' and teams' roles here
   * and of team memberships, at a merge. Tests may replace it.
   */
  confirmRoles: (
    accountId: string,
    principals: readonly string[],
    teams?: readonly string[],
    pairs?: readonly string[],
  ) => Promise<RoleConfirmation>;

  /** Limits of a merge's confirmation of its reviewers. Tests may replace them. */
  mergeConfirmPolicy: MergeConfirmPolicy = MERGE_CONFIRM_POLICY;

  /** Limits of the code owners a merge resolves. Tests may replace them. */
  codeOwnerMergePolicy: CodeOwnerMergePolicy = CODE_OWNER_MERGE_POLICY;

  /** The CODEOWNERS errors endpoint's budgets. Tests may replace them. */
  codeOwnersErrorsPolicy: CodeOwnersErrorsPolicy = CODEOWNERS_ERRORS_POLICY;

  pathsPolicy: PathsPolicy = PATHS_POLICY;

  /** Asking code owners to review: a slice's budgets. Tests may replace them. */
  codeOwnerRequestPolicy: CodeOwnerRequestPolicy = CODE_OWNER_REQUEST_POLICY;

  /** Hooks into asking code owners to review. For tests. */
  codeOwnerRequestHooks: CodeOwnerRequestHooks = {};

  auditBucket: Pick<R2Bucket, "put">;

  /** Events waiting to be sent; drained by the alarm. */
  readonly outbox: Outbox;

  /** The repository's events and audit rows, written with each change. */
  readonly events: RepoEvents;

  readonly pulls: RepoPulls;

  /** The files pull requests' listings found changed, kept for their later pages and listings. */
  readonly changeLists: ChangeLists;

  readonly reviews: RepoReviews;
  readonly teamRequests: RepoTeamRequests;

  /** Issues, numbered with pull requests. */
  readonly issues: RepoIssues;

  /** Labels and milestones, and what issues and pull requests carry of them and who is assigned. */
  readonly subjectMeta: RepoSubjectMeta;

  /** Releases: drafts, and published tags and commits kept as roots. */
  readonly releases: RepoReleases;
  readonly checks: RepoChecks;
  readonly checkExpiry: CheckExpiry;
  /** CI runs started from this repository's pushes and pull request events. */
  readonly ciTriggers: CiTriggers;
  /** Approvals of held fork runs. */
  readonly ciApprovals: CiApprovals;
  /** The states of this repository's CI runs, as they report them. */
  readonly runs: RunHistory;
  /** Scheduled workflows on this object's alarm. */
  readonly ciSchedules: CiSchedules;
  /** Whether a due schedule tick fires (a seam for a later budget). */
  scheduleAdmission: ScheduleAdmission = ADMIT_ALL;
  /** Release assets: upload sessions, assets, retained objects, and the account's total. */
  readonly releaseAssets: RepoReleaseAssets;
  /** Where release assets are stored. Tests may wrap it. */
  assetBucket: R2Bucket;
  /** Hooks between a release asset completion's steps. For tests. */
  assetHooks: AssetHooks = {};
  /** For tests: runs between a push's rule check and its commit. */
  pushRuleHooks: PushRuleHooks = {};
  readonly blameRuns: RepoBlame;

  /** Reactions to issues, pull requests and their comments. */
  readonly reactions: RepoReactions;

  readonly references: RepoReferences;

  readonly comments: RepoComments;

  readonly reviewComments: RepoReviewComments;

  /** Whether open pull requests merge cleanly, worked out in the background. */
  readonly mergeability: RepoMergeability;
  readonly codeOwners: RepoCodeOwners;

  /** This repository's branches that are heads of pull requests into other members of its network. */
  readonly pullSource: PullSource;

  /** Revisions of pull requests' heads in other repositories, being imported. */
  readonly pullImports: PullImports;

  /** Rebase merges of pull requests, made over several steps. */
  readonly rebases: RebaseSagas;

  readonly hooks: RepoHooks;
  readonly feed: RepoFeed;
  readonly watching: RepoWatching;
  readonly threads: RepoThreadPreferences;
  /** Digest windows for watchers past the pushed tier. */
  readonly digests: RepoDigests;
  /** For tests: watch audiences on or off whatever the deployment's switch says. */
  watchAudiences: boolean | undefined;
  readonly webhookBlobStore: RepoWebhookBlobs;

  constructor(ctx: DurableObjectState, env: Env) {
    // Every D1 statement counted against the invocation's tally: work bounded by D1's queries
    // an invocation is admitted against what it ran.
    super(ctx, {
      ...env,
      DIRECTORY: countedD1(env.DIRECTORY),
      ORG_READ: countedD1(env.ORG_READ),
    });
    this.metricsDataset = env.METRICS;
    this.git = new RepoGitStorage({
      storage: ctx.storage,
      bucket: env.GIT,
      metrics: createMetrics(
        { writeDataPoint: (point) => this.metricsDataset.writeDataPoint(point) },
        { payer: () => this.#payer() },
      ),
      setAlarm: (at) => this.#arm(at),
      jobPolicy: jobPolicy(env),
      durable: () => ctx.storage.sync(),
      isolateObjectId: ctx.id.toString(),
    });
    this.retireOptions = {
      network: new ClaimReleases({
        network: (networkId) => env.NETWORK.getByName(networkId),
        git: this.git,
        repoId: () => this.#repoId(),
        log: () => this.#log(),
      }),
      forget: (packId) => forgetMerged(this.git, packId),
    };
    this.auditBucket = env.ASSETS;
    this.sendEvents = async (envelope) => {
      await env.EVENTS.send(envelope, { contentType: "json" });
    };
    this.outbox = new Outbox(ctx.storage, {
      now: this.git.context.now,
      send: (envelope) => this.sendEvents(envelope),
      metrics: this.git.context.metrics,
      doClass: this.git.context.doClass,
    });
    this.events = new RepoEvents(
      this.git,
      this.outbox,
      () => this.#repoId(),
      () => {
        this.pullSource.restored();
        reclaimAfterRestore(this.git, this.events.epochGen());
        this.#network().restartDetachAfterRestore();
        // An ownership repaired may leave team requests of another owner to settle.
        this.#scheduleReviewTeams();
        // Code owners shown for pairs the restored state may not have: checked again.
        this.codeOwners.restored();
        // Its owners asked of again, as after a transfer (an ownership repaired among them).
        this.#codeOwnerRequests.queueAll();
        // Its watchers and thread preferences taken back from the directory's copies before
        // anyone sets one again.
        this.watching.restored(this.events.epochGen());
        this.threads.restored(this.events.epochGen());
        this.blameRuns.restored();
        this.git.jobs.ensure(PREFERENCE_RECOVERY_JOB, PREFERENCE_RECOVERY_JOB);
        // An older generation's digest windows are never sealed or read: cleaned up.
        this.git.jobs.ensure(DIGEST_SEAL_JOB, DIGEST_SEAL_JOB);
        // Older sessions ended, the restore fence's purges waited for, and the total told again.
        this.git.jobs.ensure("release_assets", RELEASE_ASSETS_JOB);
      },
      // Even for a repository being deleted: its deletion settles uploads by this fence, and no
      // export it may have been taking from before the restore holds anything.
      () => {
        this.releaseAssets.restored();
        this.exportHolds.cancelUnsealed();
      },
    );
    this.exportHolds = new RepoExportHolds({ git: this.git, log: () => this.#log() });
    this.events.exportFence = () => this.#exportFenced();
    this.watching = new RepoWatching({ git: this.git, epochGen: () => this.events.epochGen() });
    this.threads = new RepoThreadPreferences({
      git: this.git,
      epochGen: () => this.events.epochGen(),
    });
    this.digests = new RepoDigests({
      git: this.git,
      epochGen: () => this.events.epochGen(),
      audiences: () => this.watchAudiences ?? watchAudiencesOn(this.env),
      capped: () => discretionaryAllowance(this.env) !== null,
      wantCredit: () => this.git.jobs.ensure(DIGEST_CREDIT_JOB, DIGEST_CREDIT_JOB),
    });
    this.changeLists = new ChangeLists(this.git);
    this.reactions = new RepoReactions({ git: this.git, events: this.events });
    this.references = new RepoReferences({
      git: this.git,
      events: this.events,
      repoId: () => this.#repoId(),
      kindOf: (number) => this.issues.kindOf(number),
      resolve: async (owner, name) =>
        (await resolveRepo(this.env, owner, name, { metrics: this.git.context.metrics }))?.id ??
        null,
    });
    this.assetBucket = env.ASSETS;
    this.releaseAssets = new RepoReleaseAssets({
      git: this.git,
      events: this.events,
      bucket: () => this.assetBucket,
      repoId: () => this.#repoId(),
      writeRefusal: () => this.#captureRefusal(),
      assetsHeldUntil: () => this.exportHolds.assetsHeldUntil(),
      state: async (input) => {
        const account = this.events.account();
        if (!account) return "not_here";
        this.git.context.metrics.count("do.request", {
          class: "OrgDO",
          method: "setReleaseAssetStorage",
        });
        return this.env.ORG.getByName(account.accountId).setReleaseAssetStorage({
          repoId: this.#repoId(),
          ...input,
        });
      },
      releaseHold: async (holdId) => {
        const account = this.events.account();
        if (!account) return;
        this.git.context.metrics.count("do.request", { class: "OrgDO", method: "releaseStorage" });
        await this.env.ORG.getByName(account.accountId).releaseStorage(holdId);
      },
      hooks: () => this.assetHooks,
      log: () => this.#log(),
    });
    this.blameRuns = new RepoBlame({
      git: this.git,
      storage: this.ctx.storage,
      memoryBlocks: this.#memoryBlocks(),
      repoId: () => this.#repoId(),
      epochGen: () => this.events.epochGen(),
    });
    this.ciApprovals = new CiApprovals({
      git: this.git,
      events: this.events,
      acl: () => this.acl,
      runs: () => this.env.RUN,
      log: () => this.#log(),
    });
    this.ciSchedules = new CiSchedules({
      git: this.git,
      enabled: () => runnersOn(this.env),
      since: () => this.#ciSince(),
      repoId: () => this.#repoId(),
      aclKnown: async () => {
        await this.acl.pullForWrite();
        return this.acl.basis() !== "unknown";
      },
      prepareWrite: async (principal) => {
        const ceilings = await this.#authority.rolesPulled(principal, null);
        return () => {
          if (this.acl.basis() === "unknown") return "unknown";
          return atLeast(this.#authority.roleNow(principal, ceilings), "write")
            ? "allowed"
            : "denied";
        };
      },
      actorActive: (principal) => this.#authority.principalActive(principal),
      record: (key, actor, facts) => this.ciTriggers.recordSchedule(key, actor, facts),
      admission: () => this.scheduleAdmission,
      log: () => this.#log(),
    });
    this.ciTriggers = new CiTriggers({
      git: this.git,
      memoryBlocks: () => this.#memoryBlocks(),
      enabled: () => runnersOn(this.env),
      since: () => this.#ciSince(),
      repoId: () => this.#repoId(),
      roleOf: (principalId) => this.acl.roleOf(principalId, "write"),
      rootOf: async (principalId, grantId) =>
        rootIdentity({
          principalId,
          grantId,
          ceilingIds: await this.#authority.rolesPulled(principalId, grantId),
        }),
      registrar: this,
      requestApproval: (request) => this.ciApprovals.request(request),
      supersedeOlder: (run) => this.ciApprovals.supersedeOlder(run),
      applySchedules: (eventId, files, actor, headChange) =>
        this.ciSchedules.apply(eventId, files, actor, headChange),
      skipSchedules: (eventId) => this.ciSchedules.skip(eventId),
      passSchedules: (eventId) => this.ciSchedules.pass(eventId),
      noteSchedulesOff: () => this.ciSchedules.noteOff(),
      resumeSchedules: () => this.ciSchedules.resume(),
      refreshAccess: () => this.acl.pullForWrite(),
      origin: () => publicOrigin(this.env),
      deploymentRetentionDays: () => this.#deploymentRetentionDays(),
      log: () => this.#log(),
    });
    this.ciTriggers.bindings = { RUN: env.RUN, DIRECTORY: env.DIRECTORY, ORG: env.ORG };
    this.events.onPushed = (refs, actor, sourceSeq) =>
      this.ciTriggers.recordPush(refs, actor, sourceSeq);
    this.events.onHeadMoved = (head, actor) => this.ciTriggers.recordHeadChange(head, actor);
    this.runs = new RunHistory(
      this.git,
      this.events,
      () => this.#deploymentRetentionDays(),
      () => (workersPlan(ciEnv(this.env)) === "paid" ? null : IN_BETWEEN_CAP),
    );
    this.checkExpiry = new CheckExpiry({
      git: this.git,
      deploymentDays: () => this.#deploymentRetentionDays(),
      schedule: (at) => this.git.jobs.ensure("checks_prune", CHECKS_PRUNE_JOB, { runAt: at }),
      upgradeAt: () => this.#backfillUpgradeAt(),
    });
    this.checks = new RepoChecks({
      git: this.git,
      events: this.events,
      required: (baseRef) => this.#authority.requiredOn(baseRef).checks.map((c) => c.check),
      runKept: (runId) => this.runs.kept(runId),
      settled: (sha) => this.#stackLands.wakeOnHead(sha),
      createdBudget: () => this.runs.createdBudget(),
      expiry: this.checkExpiry,
      statusDays: () =>
        effectiveRetentionDays({
          deployment: this.#deploymentRetentionDays(),
          ...(this.acl.retentionLevels() ?? { org: null, repo: null }),
        }),
      runDays: (runId) =>
        (runId === null ? undefined : this.runs.retentionDays(runId)) ??
        this.#deploymentRetentionDays(),
    });
    this.releases = new RepoReleases({
      git: this.git,
      events: this.events,
      collect: () => scheduleGc(this.git, this.git.context.now() + this.maintenance.gcDelayMs),
      assets: this.releaseAssets,
    });
    this.subjectMeta = new RepoSubjectMeta({
      git: this.git,
      events: this.events,
      repoId: () => this.#repoId(),
      kindOf: (number) => this.issues.kindOf(number),
      reactionsOf: (numbers) => this.reactions.countsOf("subject", numbers),
      touch: (kind, number, events, actor) =>
        kind === "issue"
          ? this.issues.touch(number, events, actor)
          : this.pulls.touch(number, events, actor),
    });
    this.pulls = new RepoPulls({
      git: this.git,
      events: this.events,
      repoId: () => this.#repoId(),
      snapshotMeta: (number) => this.subjectMeta.snapshot(number),
      described: (number, body, actor) =>
        this.references.sync({ kind: "pull", number, comment: 0 }, body, actor),
      merged: (pull, actor) => this.#closeOnMerge(pull, actor),
      stale: (number, open, event) => {
        this.mergeability.stale(number, open);
        this.codeOwners.stale(number, open, event);
      },
      staleBase: (branch) => {
        this.mergeability.staleBase(branch);
        this.codeOwners.staleBase(branch);
      },
      follow: (pull) => this.#forkPulls.follow(pull),
      view: (pull) => this.#viewed(pull),
      milestone: (number) => this.subjectMeta.milestone(number),
      checks: (pull, actor) => {
        this.checks.reconcile(pull, actor);
        this.checkExpiry.rearm(this.git.context.now());
      },
      ci: (action, pull, actor, sourceSeq, capture) =>
        this.ciTriggers.recordPull(action, pull, actor, sourceSeq, capture),
    });
    this.pullSource = new PullSource({
      git: this.git,
      repoId: () => this.#repoId(),
      tell: (baseRepoId, notice) => this.#forkPulls.tell(baseRepoId, notice),
      log: () => this.#log(),
      epoch: () => this.events.epochGen(),
      members: (after, limit) =>
        networkMembersAfter(this.env, this.#repoId(), after, limit, this.git.context.metrics),
      followAgain: (baseRepoId, after) => this.#forkPulls.askFollowAgain(baseRepoId, after),
    });
    this.pullImports = new PullImports({
      ...this.#importDeps(),
      policy: () => this.importPolicy,
      publish: (number, work, row) =>
        this.pulls.publishRevision(number, row, () => publishStaged(this.git, work.importId)),
      writable: () => this.#captureRefusal() === undefined && this.events.canEmit(),
      authorReads: async (row) => {
        const pull = this.pulls.get(row.number);
        return pull !== undefined && (await this.#headReadable(row.headRepoId, pull.authorRoot));
      },
    });
    this.codeOwners = new RepoCodeOwners({
      git: this.git,
      pulls: this.pulls,
      memoryBlocks: () => this.#memoryBlocks(),
      writable: () => this.#writeRefusal() === undefined,
      log: () => this.#log(),
      published: (number) => this.#codeOwnerRequests.published(number),
      ready: (number) => this.#codeOwnerRequests.queue(number),
      closed: (number) => this.#codeOwnerRequests.closed(number),
    });
    this.mergeability = new RepoMergeability({
      git: this.git,
      events: this.events,
      pulls: this.pulls,
      memoryBlocks: () => this.#memoryBlocks(),
      policy: () => this.mergeabilityPolicy,
      log: () => this.#log(),
      takesChanges: () => this.#writeRefusal() === undefined,
      writable: () => this.#writeRefusal() === undefined && this.events.canEmit(),
      // Who hears of a conflict is decided with the write: from access as it is now.
      beforeWrite: async () => {
        await this.feed.prepare();
        await this.mergeabilityHooks.beforeWrite?.();
      },
      kept: (number) => this.#stackLands.wakeHolding(number),
    });
    this.hooks = new RepoHooks({
      git: this.git,
      events: this.events,
      repoId: () => this.#repoId(),
      keys: () => secretKeys(this.env),
    });
    this.feed = new RepoFeed({
      git: this.git,
      readers: () => this.#feedReaders(),
      roleOf: (principal) => this.acl.lastRoleOf(principal),
      prunePagesAt: (at) => this.git.jobs.ensure("feed_pages_prune", FEED_PAGES_JOB, { runAt: at }),
      refreshAccess: () => this.acl.refresh(),
      resolveHandles: (handles) => this.#feedView.resolveHandles(handles),
      prepareTexts: (texts) => this.references.prepare(texts),
      audiences: () => this.watchAudiences ?? watchAudiencesOn(this.env),
      watchers: () => this.watching.candidates(),
      digest: (entry) => {
        if (this.digests.record(entry))
          this.git.jobs.ensure(DIGEST_SEAL_JOB, DIGEST_SEAL_JOB, {
            runAt: (windowOf(entry.at) + 1) * DIGEST_POLICY.windowMs + DIGEST_POLICY.sealAfterMs,
          });
      },
      subscribers: (number) => this.threads.subscribers(number),
      approvalAudience: (number) =>
        this.ciApprovals.audience(number, this.acl.usersAtLeast("write", MAX_APPROVERS)),
      metrics: this.git.context.metrics,
    });
    this.webhookBlobStore = new RepoWebhookBlobs({
      git: this.git,
      metrics: this.git.context.metrics,
      pruneAt: (at) =>
        this.git.jobs.ensure("webhook_blobs_prune", WEBHOOK_BLOBS_JOB, { runAt: at }),
    });
    this.events.routeCaptures((blobs, deadline) => this.webhookBlobStore.store(blobs, deadline));
    this.events.routeFeed((type, actor, data, row, event) =>
      this.feed.blockFor(type, actor, data, row, event),
    );
    const reviewers = new ReviewerConfirmations({
      acl: () => this.acl,
      account: () => this.events.account(),
      confirmRoles: (accountId, principals, teams, pairs) =>
        this.confirmRoles(accountId, principals, teams, pairs),
      policy: () => this.mergeConfirmPolicy,
    });
    this.rebases = new RebaseSagas(
      {
        writeDeps: () => this.#writeDeps(),
        reviewers,
        pulls: this.pulls,
        repoId: () => this.#repoId(),
        standing: (number, pull, method, upToDate, merger, budgeted) =>
          this.#discussion.standing(number, pull, method, upToDate, merger, budgeted),
        internalCalls: () => currentInvocation()?.tally.internal ?? 0,
        invocationCalls: () => internalCallLimit(this.env),
        standingQueries: (number, pull) => this.#discussion.standingQueries(number, pull),
        committed: () => {
          this.#armOutbox();
          this.#ensureAuditArchive();
        },
        exportFenced: () => this.#exportFenced() !== undefined,
        policy: () => this.rebasePolicy,
        hooks: () => this.rebaseHooks,
        feedActor: (actor) => this.#merging.feedActor(actor),
        withFeed: (actor, change) => this.feed.within(actor, change),
      },
      this.git,
    );
    this.teamRequests = new RepoTeamRequests({
      git: this.git,
      events: this.events,
      feed: this.feed,
      pulls: this.pulls,
      writable: () => this.#captureRefusal() === undefined && this.events.canEmit(),
      schedule: () => this.#scheduleReviewTeams(),
      freed: (number) => this.#codeOwnerRequests.freed(number),
    });
    this.reviews = new RepoReviews({
      git: this.git,
      events: this.events,
      pulls: this.pulls,
      feed: this.feed,
      teams: this.teamRequests,
      repoId: () => this.#repoId(),
      freed: (number) => this.#codeOwnerRequests.freed(number),
      reviewed: (number) => this.#codeOwnerRequests.reviewed(number),
    });
    this.issues = new RepoIssues({
      git: this.git,
      events: this.events,
      pulls: this.pulls,
      repoId: () => this.#repoId(),
      meta: {
        snapshot: (number) => this.subjectMeta.snapshot(number),
        forget: (number) => this.subjectMeta.forget(number),
        forgetReactions: (number) => this.reactions.forgetSubject(number),
        forgetPreferences: (number) => {
          // Its digest rows too: a deleted conversation never shows, nor keeps a digest showing.
          const subject = this.threads.subjectOf(number);
          if (subject && this.digests.forgetConversation(subject.conversation, subject.kind))
            this.git.jobs.ensure(DIGEST_SEAL_JOB, DIGEST_SEAL_JOB);
          if (this.threads.forgetConversation(number))
            this.git.jobs.ensure(PREFERENCE_CLEANUP_JOB, PREFERENCE_CLEANUP_JOB);
        },
        described: (number, body, actor) =>
          this.references.sync({ kind: "issue", number, comment: 0 }, body, actor),
        forgetReferences: (number, actor) => this.references.forgetSubject(number, actor),
        ofMany: (numbers) => this.subjectMeta.ofMany(numbers),
        of: (number) => this.subjectMeta.of(number),
        milestone: (number) => this.subjectMeta.milestone(number),
      },
    });
    this.comments = new RepoComments({
      git: this.git,
      events: this.events,
      issues: this.issues,
      repoId: () => this.#repoId(),
      forgetReactions: (id) => this.reactions.forget("comment", id),
      reactionsOf: (id) => this.reactions.countsOf("comment", [id]).get(id) as ReactionCounts,
      described: (comment, kind, text, actor) =>
        this.references.sync({ kind, number: comment.number, comment: comment.id }, text, actor),
    });
    this.reviewComments = new RepoReviewComments({
      git: this.git,
      events: this.events,
      pulls: this.pulls,
      repoId: () => this.#repoId(),
      forgetReactions: (id) => this.reactions.forget("review_comment", id),
      reactionsOf: (id) =>
        this.reactions.countsOf("review_comment", [id]).get(id) as ReactionCounts,
    });
    this.pullAcl = async (accountId) => {
      this.git.context.metrics.count("do.request", { class: "OrgDO", method: "snapshotFor" });
      return env.ORG.getByName(accountId).snapshotFor(this.#repoId());
    };
    this.confirmRoles = async (accountId, principals, teams = [], pairs = []) => {
      this.git.context.metrics.count("do.request", { class: "OrgDO", method: "confirmRoles" });
      return env.ORG.getByName(accountId).confirmRoles(this.#repoId(), principals, teams, pairs);
    };
    this.acl = new RepoAcl({
      storage: ctx.storage,
      now: this.git.context.now,
      metrics: this.git.context.metrics,
      account: () => this.events.account(),
      pull: (accountId) => this.pullAcl(accountId),
      observed: (accountId, epochGen) => this.teamRequests.observe(accountId, epochGen),
    });
    this.#generation = new TemplateGeneration({
      git: this.git,
      env: () => this.env,
      refusesReads: () => this.#refusesReads(),
      hasGitStorage: () => this.#hasGitStorage(),
      checkEpoch: () => this.checkEpoch(),
      writeDeps: () => this.#writeDeps(),
      hooks: () => this.generationHooks,
    });
    this.#storageCharges = new StorageCharges({
      git: this.git,
      env: () => this.env,
      account: () => this.events.account(),
      repoId: () => this.#repoId(),
      log: () => this.#log(),
    });
    this.#authority = new RepoAuthority({
      git: this.git,
      env: () => this.env,
      acl: this.acl,
      rulesets: () => this.rulesetStore,
      memoryBlocks: () => this.#memoryBlocks(),
      checks: () => this.checks,
      hooks: () => this.pushRuleHooks,
    });
    this.#admin = new RepoAdministration({
      git: this.git,
      acl: this.acl,
      authority: this.#authority,
      events: this.events,
      rulesets: () => this.rulesetStore,
      details: () => this.details(),
      checkEpoch: () => this.checkEpoch(),
      closed: () => this.#closed,
      writeRefusal: () => this.#writeRefusal(),
      exportFenced: () => this.#exportFenced(),
      armOutbox: () => this.#armOutbox(),
      ensureAuditArchive: () => this.#ensureAuditArchive(),
    });
    this.#feedView = new RepoFeedView({
      git: this.git,
      env: () => this.env,
      acl: this.acl,
      authority: this.#authority,
      pulls: this.pulls,
      issues: this.issues,
      comments: this.comments,
      reviewComments: this.reviewComments,
      publicGen: () => {
        const state = this.events.visibilityState();
        return state?.visibility === "public" ? state.gen : undefined;
      },
      everPublic: () => (this.events.visibilityState()?.gen ?? 0) > 0,
      refusesReads: () => this.#refusesReads(),
      isTransferring: () => this.events.isTransferring(),
      epoch: () => this.events.epochGen(),
      account: () => this.events.account(),
      conversationOf: (kind, number) => {
        const subject = this.threads.subjectOf(number);
        return subject?.kind === kind ? subject.conversation : undefined;
      },
      digestShows: (subject, window, epoch) => this.digests.shows(subject, window, epoch),
      failingChecks: (number) => this.checks.failingText(number),
    });
    this.#codeOwnerFacts = new CodeOwnerFacts({
      codeOwners: this.codeOwners,
      env: () => this.env,
      account: () => this.events.account(),
      acl: () => this.acl,
      authority: this.#authority,
      teams: (accountId, slugs, principals) =>
        this.env.ORG.getByName(accountId).codeOwnerTeams(this.#repoId(), slugs, principals),
      policy: () => this.codeOwnerMergePolicy,
      metrics: this.git.context.metrics,
    });
    this.#discussion = new PullDiscussion({
      git: this.git,
      pulls: this.pulls,
      reviews: this.reviews,
      reviewComments: this.reviewComments,
      reacted: (comments) => this.reactions.attach("review_comment", comments),
      authority: this.#authority,
      codeOwnerFacts: this.#codeOwnerFacts,
      codeOwnersStamp: (pull) => this.codeOwners.stampFor(pull),
      memoryBlocks: () => this.#memoryBlocks(),
      viewed: (pull) => this.#viewed(pull),
      pullChange: (method, actor, change, prepare, texts, last) =>
        this.#pullChange(method, actor, change, prepare, texts, last),
      teamAudience: (slugs) => this.#teamAudience(slugs),
      audienceFit: (audience) => this.#audienceFit(audience),
      adoptAudience: (audience) =>
        this.acl.invalidate(audience.accountId, audience.epochGen, audience.version),
    });
    this.#pullStatus = new PullStatusReader({
      git: this.git,
      pulls: this.pulls,
      mergeability: this.mergeability,
      discussion: this.#discussion,
      authority: this.#authority,
      rulesets: () => this.rulesetStore,
      reviews: this.reviews,
      reviewComments: this.reviewComments,
      checks: this.checks,
    });
    this.#codeOwnerRequests = new CodeOwnerRequests({
      git: this.git,
      pulls: this.pulls,
      reviews: this.reviews,
      teams: this.teamRequests,
      codeOwners: this.codeOwners,
      facts: this.#codeOwnerFacts,
      reviewersNow: (number) => this.#discussion.reviewersNow(number),
      authority: this.#authority,
      acl: () => this.acl,
      account: () => this.events.account(),
      invocationCalls: () => internalCallLimit(this.env),
      teamFacts: (accountId, slugs, probe) =>
        this.env.ORG.getByName(accountId).codeOwnerTeamFacts(this.#repoId(), slugs, probe),
      teamAudience: (slugs) => this.#teamAudience(slugs),
      audienceFit: (audience) => this.#audienceFit(audience),
      adoptAudience: (audience) =>
        this.acl.invalidate(audience.accountId, audience.epochGen, audience.version),
      prepareFeed: async () => {
        await this.feed.prepare();
      },
      withFeed: (actor, change) => this.feed.within(actor, change),
      writable: () => this.#captureRefusal() === undefined && this.events.canEmit(),
      committed: () => {
        this.#armOutbox();
        this.#ensureAuditArchive();
      },
      policy: () => this.codeOwnerRequestPolicy,
      hooks: () => this.codeOwnerRequestHooks,
      metrics: this.git.context.metrics,
      log: () => this.#log(),
    });
    const writes: WriteContext = {
      git: this.git,
      env: () => this.env,
      acl: this.acl,
      pulls: this.pulls,
      authority: this.#authority,
      repoId: () => this.#repoId(),
      checkEpoch: () => this.checkEpoch(),
      writeRefusal: () => this.#captureRefusal(),
      writeDeps: () => this.#writeDeps(),
      committed: () => {
        this.#armOutbox();
        this.#ensureAuditArchive();
      },
    };
    this.#merging = new PullMerging({
      ...writes,
      rebases: this.rebases,
      discussion: this.#discussion,
      feed: this.feed,
      mergePolicy: () => this.mergePolicy,
      rebasePolicy: () => this.rebasePolicy,
      reviewers,
      hooks: () => this.mergeHooks,
    });
    this.#stackLands = new StackLands({
      git: this.git,
      pulls: this.pulls,
      writeDeps: () => this.#writeDeps(),
      repoId: () => this.#repoId(),
      checkEpoch: async () => {
        await this.checkEpoch();
        await this.stackHooks.beforeStep?.();
      },
      writeRefusal: () => this.#captureRefusal(),
      role: async (actor) =>
        this.#authority.roleNow(
          actor.principal,
          await this.#authority.rolesPulled(actor.principal, actor.grantId ?? null),
        ),
      merge: async (input, actor) => {
        await this.references.prepare([this.pulls.get(input.number)?.body]);
        return this.#merging.merge(input, actor);
      },
      retarget: async (number, { from, to, expectedHead, expectedHeadVersion }, actor, guard) => {
        const changed = await this.#pullChange(
          "stackRetarget",
          actor,
          (caller, _: undefined, decision: PushDecision) => {
            if (decision.refusal !== undefined) return { ok: false as const, code: "access_lost" };
            if (!guard()) return { ok: false as const, code: "land_changed" };
            const now = this.pulls.get(number);
            if (now?.state !== "open") return { ok: false as const, code: "wrong_state" };
            if (now.baseRef === to) return { ok: true as const };
            if (now.baseRef !== from) return { ok: false as const, code: "base_changed" };
            // Approvals are kept for the head the land admitted; a push since, even one back to
            // the same commit, gets the reset any retarget gives.
            const admitted =
              now.headSha === expectedHead &&
              expectedHeadVersion !== null &&
              this.pulls.branchVersion(now.headRef, now.headSha) === expectedHeadVersion;
            return this.pulls.change(
              number,
              { base: to },
              caller,
              admitted ? "keep_approvals" : "drop_approvals",
            );
          },
          undefined,
          [],
          async () => {
            const deps = await this.#writeDeps();
            return reauthorizeByToken(
              deps.db,
              {
                tokenId: actor.tokenId ?? "",
                principal: actor.principal,
                repoId: this.#repoId(),
                requestId: actor.requestId ?? null,
              },
              deps.writerRole,
              { permission: "pull_requests:write" },
            );
          },
        );
        if (changed.ok) return { ok: true };
        return {
          ok: false,
          code:
            changed.code === "version-conflict" || changed.code === "frozen"
              ? "busy"
              : changed.code,
        };
      },
      status: async (number, sections) => {
        const read = await this.#pullStatus.read(number, sections);
        await this.stackHooks.afterStatusRead?.(number);
        return read;
      },
      statuses: async (numbers, sections) => {
        const read = await this.#pullStatus.readAll(numbers, sections);
        for (const number of numbers) await this.stackHooks.afterStatusRead?.(number);
        return read;
      },
      approvalsLostOnPush: (baseRef) => this.#pullStatus.approvalsLostOnPush(baseRef),
      allowedMethods: (baseRef) => this.#pullStatus.allowedMethods(baseRef),
      rebaseRunning: (number) =>
        this.rebases.view(number)?.state === "running" && !this.rebases.undriven(number),
      requiredChecks: (pull) => this.#authority.pullRequiredChecks(pull),
      internalCalls: () => currentInvocation()?.tally.internal ?? 0,
      committed: () => {
        this.#armOutbox();
        this.#ensureAuditArchive();
      },
      policy: () => this.stackLandPolicy,
      rebasePolicy: () => this.rebasePolicy,
    });
    this.#headWrites = new HeadBranchWrites({
      ...writes,
      reviewComments: this.reviewComments,
      memoryBlocks: () => this.#memoryBlocks(),
      mergePolicy: () => this.mergePolicy,
      suggestionHooks: () => this.suggestionHooks,
      headMergeHooks: () => this.headMergeHooks,
    });
    this.#forkPulls = new ForkPulls({
      ...writes,
      pullSource: this.pullSource,
      pullImports: this.pullImports,
      importDeps: () => this.#importDeps(),
      importPolicy: () => this.importPolicy,
      log: () => this.#log(),
      headWriteHooks: () => this.headWriteHooks,
    });
    this.#opening = new PullOpening({
      ...writes,
      feed: this.feed,
      importDeps: () => this.#importDeps(),
      importPolicy: () => this.importPolicy,
      headReadable: (headRepoId, root) => this.#headReadable(headRepoId, root),
      viewed: (pull) => this.#viewed(pull),
      forkPullHooks: () => this.forkPullHooks,
    });
    // The commit point: the initiating principal may still write, under a
    // snapshot within the write window (a commit without one is the
    // repository's own, such as maintenance); a commit that moves only pull
    // request refs (opening or reopening one) needs it to read. A refusal
    // refuses the commit.
    this.git.refStore.authorizeCommit = (context) => {
      const { actor, refUpdates } = context.request;
      if (!actor) return undefined;
      // A base's maintainer: the head branch only, while its pull request's author allows it.
      if (actor.maintainerFor)
        return this.#forkPulls.maintainerRefusal(actor.maintainerFor, refUpdates);
      const pullsOnly =
        refUpdates.length > 0 && refUpdates.every((u) => u.name.startsWith(DERIVED_REF_PREFIX));
      return this.acl.allows(actor.principal, pullsOnly ? "read" : "write")
        ? undefined
        : ACCESS_LOST;
    };
    // Open pull requests' refs follow their head branches, in the same commit.
    this.git.refStore.deriveUpdates = (updates) => this.pulls.derive(updates);
    this.git.refStore.inCommit = (context) => {
      this.events.onCommit(context);
      this.pulls.onCommit(context);
      this.pullSource.onCommit(context);
    };
    this.git.refStore.onHeadChanged = (head, actor) => this.events.onHeadChanged(head, actor);
    // Every commit (push, import, merge) schedules the maintenance it calls
    // for and records the repository's pack count and storage.
    this.git.refStore.afterCommit = ({ nonFastForward }) => {
      scheduleAfterCommit(this.git, this.maintenance, nonFastForward);
      this.#recordStorage();
      this.#armOutbox();
      this.#ensureAuditArchive();
    };
    // First wake since an upgrade: the new version may have work for the
    // alarm that nothing set it for (stored payloads now due for deletion).
    // After the migration, which the base class runs in the same way.
    ctx.blockConcurrencyWhile(async () => {
      this.checkExpiry.rearm(this.git.context.now());
      // The upgrade queued it; its alarm may not have been set before a restart.
      if (this.git.jobs.get(CHECKS_BACKFILL_JOB)?.state === "queued")
        this.git.jobs.ensure("checks_backfill", CHECKS_BACKFILL_JOB);
      if (!this.migration || this.migration.from >= this.migration.to) return;
      if ((await ctx.storage.getAlarm()) === null) this.#armOutbox();
    });
  }

  #ensureAuditArchive(): void {
    if (!hasUnarchivedAuditRows(this.ctx.storage)) return;
    this.git.jobs.ensure("audit_archive", AUDIT_ARCHIVE_JOB, {
      runAt: this.git.context.now() + AUDIT_ARCHIVE_POLICY.delayMs,
    });
  }

  /**
   * Sets the object's one alarm for the job queue (`at`), unless the outbox
   * is due sooner: neither may push back the other's time.
   */
  #arm(at: number): void {
    const due = this.outbox.dueAt();
    void this.ctx.storage.setAlarm(due === null ? at : Math.min(at, due));
  }

  /** Arms the alarm for the outbox's next drain, unless a job is due sooner. */
  #armOutbox(): void {
    const due = this.outbox.dueAt();
    if (due === null) return;
    const job = this.git.jobs.nextAt();
    void this.ctx.storage.setAlarm(job === null ? due : Math.min(due, job));
  }

  /** The repository id (this object's name). */
  #repoId(): string {
    return this.ctx.id.name ?? "unknown";
  }

  /**
   * Writes the pack count and storage gauges once, when the current
   * invocation ends (a push of many refs commits many times); a metrics
   * failure never fails the caller.
   */
  #recordStorage(): void {
    atInvocationEnd("repo-storage", () => {
      try {
        recordRepoStorage(this.git, this.#repoId());
      } catch (error) {
        this.#log().warn("recording repository storage failed", { error });
      }
    });
  }

  #payer(): CostPayer | undefined {
    if (this.#closed) return DEPLOYMENT;
    const ownerId = this.#creatingFor ?? this.events.ownerId();
    return ownerId === undefined ? undefined : { kind: "account", account: ownerId, agent: null };
  }

  /**
   * Runs one RPC method or the alarm as a measured invocation: its
   * subrequests and wall time are written when it settles.
   */
  #measured<R>(method: string, fn: () => R | Promise<R>): Promise<R> {
    // While its erase runs, and once it is erased, the object takes no other work.
    if (this.#closed && method !== "eraseForDeletion")
      return Promise.reject(new Error(REPO_DELETED));
    this.#inFlight++;
    return measureInvocation(
      this.git.context.metrics,
      { where: "do", op: method, doClass: "RepoDO" },
      // The restore generation first (once an instance): a restored object learns from the
      // directory what happened since its backup, its deletion included, before any work. An
      // erasing or erased object has nothing left to learn it for.
      async () => {
        if (method === "eraseForDeletion") chargeInvocation(DEPLOYMENT);
        if (!this.#closed) await this.checkEpoch();
        return fn();
      },
    ).finally(() => {
      this.#inFlight--;
    });
  }

  /**
   * Measured calls (and the alarm) running in this instance now. Work runs
   * only in the object's one live instance, so a deletion that sees only
   * itself here knows nothing else is writing, whatever stored leases say.
   */
  #inFlight = 0;

  /** Set while the deletion's erase runs, and for good once it erased the storage. */
  #closed = false;

  /**
   * Records the repository's fork network (new packs are stored under it)
   * and points HEAD at the default branch. Errors are returned as values.
   */
  async initGitStorage(
    networkId: string,
    defaultBranch = "refs/heads/main",
    identity?: RepoIdentity & { readonly actor: string | null },
    /** The template this repository is generated from: it takes no other write until then. */
    templateId?: string,
    /** The labels it starts with (its account's defaults); needs `identity`. */
    labels: readonly LabelSpec[] = [],
  ): Promise<{ ok: true } | { ok: false; error: string }> {
    if (!isNetworkId(networkId)) return { ok: false, error: "not a network id" };
    try {
      this.#initializeStorage(identity, labels, () => {
        // Before the storage exists, so no write is ever admitted ahead of the generation.
        if (templateId !== undefined) this.#generation.record(templateId);
        recordNetwork(this.ctx.storage, networkId, this.git.context.now());
        this.git.initialize(networkId, defaultBranch);
      });
      return { ok: true };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
  }

  #creatingFor: string | undefined;

  #initializeStorage(
    identity: (RepoIdentity & { readonly actor: string | null }) | undefined,
    labels: readonly LabelSpec[],
    initialize: () => void,
  ): void {
    if (identity) this.events.assertIdentity(identity);
    if (identity && !this.events.hasIdentity()) this.#creatingFor = identity.ownerId;
    try {
      initialize();
      if (identity) {
        this.events.init(identity, identity.actor);
        this.subjectMeta.copyLabels(labels, null);
        this.#armOutbox();
      }
    } finally {
      this.#creatingFor = undefined;
    }
  }

  #memoryBlocks(): BlockCache {
    return isolateBlockCache;
  }

  /**
   * The protocol v2 `ls-refs` response for the current refs, pkt-lines and
   * flush. Annotated tags are peeled from the packs when `peel` is asked.
   */
  async lsRefs(
    args: LsRefsArgs,
    grant?: FetchPlanRequest["grant"],
    publicGen?: number,
  ): Promise<Uint8Array | null> {
    const memoryBlocks = this.#memoryBlocks();
    return this.#measured("lsRefs", async () => {
      if (publicGen !== undefined) await this.checkEpoch();
      return lsRefsResponse(
        { git: this.git, memoryBlocks },
        args,
        grant || publicGen !== undefined
          ? () =>
              (!grant || this.events.ownedAsGranted(grant)) &&
              (publicGen === undefined || this.#publicGeneration() === publicGen)
          : undefined,
      );
    });
  }

  #readsPublicly(): boolean {
    return !this.#gone() && !this.#refusesReads() && this.events.visibility() === "public";
  }

  #publicGeneration(): number | null {
    return this.#readsPublicly() ? (this.events.visibilityState()?.gen ?? null) : null;
  }

  /** The repository's details this object holds: the ref HEAD points at (`refs/heads/<default branch>`, or null when it is not set) and the description. */
  details(): RepoDetails {
    return {
      headTarget: this.git.refStore.head(),
      description: this.events.description(),
      visibility: this.events.visibility(),
    };
  }

  /**
   * `details()` and the owner it has now, while the repository is public, for
   * a caller with no role (whom its owner pays for); null otherwise.
   */
  async publicDetails(): Promise<
    (RepoDetails & { readonly ownerId: string; readonly publicGen: number }) | null
  > {
    if (this.#gone()) return null;
    return this.#measured("publicDetails", async () => {
      await this.checkEpoch();
      const ownerId = this.events.ownerId();
      const publicGen = this.#publicGeneration();
      if (publicGen === null || ownerId === undefined) return null;
      return { ...this.details(), ownerId, publicGen };
    });
  }

  /**
   * `principalId`'s role on the repository for a read or a write (its ACL
   * snapshot, pulled again past its window; null when none is usable).
   * `directoryOwner` (the owner the directory named) counts only for an
   * object without an identity, which no transfer can have moved.
   */
  roleOf(
    principalId: string,
    purpose: AclPurpose,
    directoryOwner?: string,
  ): Promise<RepoRole | null> {
    return this.#measured("roleOf", () => this.acl.roleOf(principalId, purpose, directoryOwner));
  }

  /**
   * How `principalId` may read the repository: with its role (as `roleOf`
   * reads it), or, with none, while the repository is public now as this
   * object has it (the commit point of visibility), at the count of its
   * visibility changes then: what such a read shows stands only while that
   * count holds (`PublicReads`). With `request`, the read or its failure
   * travels with that decision. Null for no access or a public generation
   * that changed during the read.
   */
  readerOf(
    principalId: string,
    directoryOwner?: string,
    request?: RepoRead,
  ): Promise<RepoReader | null> {
    return this.#measured("readerOf", async () => {
      const role = isPublicReader(principalId)
        ? null
        : await this.acl.roleOf(principalId, "read", directoryOwner);
      let reader: RepoReader;
      if (role !== null) reader = { role };
      else {
        const publicGen = this.#publicGeneration();
        if (publicGen === null) return null;
        reader = { publicGen };
      }
      if (!request) return reader;
      const read = await this.#readFor(request).catch((error: unknown) => {
        this.#log().warn("repository read failed", { method: request.method, error });
        return { failed: true } as const;
      });
      if ("publicGen" in reader && reader.publicGen !== this.#publicGeneration()) return null;
      return { ...reader, read };
    });
  }

  async #readFor(request: RepoRead): Promise<RepoReadResult> {
    switch (request.method) {
      case "browseContents":
        return {
          method: request.method,
          value: await this.#withBrowse((b) => contents(b, ...request.args)),
        };
      case "browseReadme":
        return {
          method: request.method,
          value: await this.#withBrowse((b) => readme(b, ...request.args)),
        };
      case "listPulls":
        return { method: request.method, value: this.#listPulls(...request.args) };
      case "getPull":
        return { method: request.method, value: this.#getPull(...request.args) };
      case "listSubjects":
        return { method: request.method, value: this.#listSubjects(...request.args) };
      case "getSubject":
        return { method: request.method, value: this.#getSubject(...request.args) };
    }
  }

  /** The repository's visibility and its change count; `gone`, or `not_ready` before its identity is recorded. */
  async visibilityState(): Promise<VisibilityState | "gone" | "not_ready"> {
    if (this.#gone()) return "gone";
    return this.#measured("visibilityState", async () => {
      await this.checkEpoch();
      if (this.#refusesReads()) return "gone";
      return this.events.visibilityState() ?? "not_ready";
    });
  }

  /**
   * Sets the repository's visibility for an administrator (the Worker
   * checked the caller; checked again here, with no await before the
   * change), then copies it to the directory. This object is the commit
   * point; transitions run one at a time, so no other one's directory
   * write falls between this one's. Making it public writes the directory
   * first (`holdBackAsPublic`), so what holds back for a public repository
   * there does before reads widen, and the change is made only once the
   * directory took that; a transition that does not commit (its
   * transaction failing included) puts the directory back to what this
   * object has, or, when it cannot, answers 503 `visibility_sync_pending`
   * (the same change again repairs it). Making it private turns
   * off its plain http:// webhooks in the commit's transaction. `synced`:
   * whether the directory took the copy (the same change again repairs it).
   */
  setVisibility(input: {
    readonly visibility: "public" | "private";
    readonly actor: RefActor;
  }): Promise<
    | Browsed<
        VisibilityState & {
          readonly changed: boolean;
          readonly disabledHooks: number[];
          readonly synced: boolean;
        }
      >
    | typeof SYNC_PENDING
  > {
    visibilityHooks.queued?.(this.#repoId());
    return this.#oneAtATime(() =>
      this.#measured("setVisibility", () => this.#setVisibility(input)),
    );
  }

  #oneAtATime<T>(transition: () => Promise<T>): Promise<T> {
    const run = this.#visibilityTransitions.then(transition);
    this.#visibilityTransitions = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  #visibilityTransitions: Promise<void> = Promise.resolve();

  async #setVisibility(input: {
    readonly visibility: "public" | "private";
    readonly actor: RefActor;
  }) {
    await this.checkEpoch();
    const ceilings = await this.#authority.rolesPulled(
      input.actor.principal,
      input.actor.grantId ?? null,
    );
    const refusalNow = () => {
      const refused = this.#captureRefusal();
      return refused
        ? fail(refused.status, refused.code, refused.error)
        : !this.events.canEmit()
          ? fail(409, "repo_not_ready", "The repository is not ready yet; try again shortly.")
          : ![input.actor.principal, ...ceilings].every((p) => this.acl.allows(p, "admin"))
            ? fail(404, "repo_not_found", "You no longer administer this repository.")
            : undefined;
    };
    // Not committed after the directory was held back: the directory put back to what this
    // object has, or, when it could not be, the change asked for again (the same change again
    // repairs it).
    let heldBack = false;
    const rolledBack = async () =>
      !heldBack || (await this.#rollBack().catch(() => false)) ? undefined : SYNC_PENDING;
    const before = this.events.visibilityState();
    let value: VisibilityState & { readonly changed: boolean; readonly disabledHooks: number[] };
    try {
      if (before && input.visibility === "public" && before.visibility !== "public") {
        const early = refusalNow();
        if (early) return early;
        heldBack = true;
        const held = await holdBackAsPublic(
          this.env,
          this.#repoId(),
          this.events.reserveVisibilityChange(),
          this.events.epochGen(),
        );
        if (!held) return (await rolledBack()) ?? SYNC_PENDING;
      }
      await visibilityHooks.beforeObjectCommit?.(this.#repoId());
      const refusal = refusalNow();
      if (refusal) return (await rolledBack()) ?? refusal;
      value = this.ctx.storage.transactionSync(() => {
        visibilityHooks.duringObjectCommit?.(this.#repoId());
        const disabledHooks =
          input.visibility === "public" ? [] : this.hooks.disableInsecure("insecure_url");
        const set = this.events.setVisibility(
          input.visibility,
          input.actor,
          disabledHooks.length > 0 ? { disabled_hooks: disabledHooks } : {},
        );
        return { visibility: input.visibility, ...set, disabledHooks };
      });
    } catch (error) {
      const pending = await rolledBack();
      if (pending) return pending;
      throw error;
    }
    this.#armOutbox();
    this.#ensureAuditArchive();
    let synced = false;
    try {
      await visibilityHooks.afterObjectCommit?.(this.#repoId());
      synced = await this.#copyVisibility();
    } catch (error) {
      this.#log().warn("copying a repository's visibility to the directory failed", { error });
    }
    return { ok: true as const, value: { ...value, synced } };
  }

  async #rollBack(): Promise<boolean> {
    await visibilityHooks.beforeRollback?.(this.#repoId());
    return this.#copyVisibility();
  }

  async #copyVisibility(): Promise<boolean> {
    const state = this.events.visibilityState();
    if (!state) return false;
    return syncDirectoryVisibility(this.env, this.#repoId(), {
      ...state,
      epoch: this.events.epochGen(),
    });
  }

  /**
   * Account `accountId` committed ACL `(epochGen, version)`: an older
   * snapshot is not used again (a notice from an account the repository
   * left changes nothing).
   */
  invalidateAcl(accountId: string, epochGen: number, version: number): void {
    this.acl.invalidate(accountId, epochGen, version);
  }

  /** Whether the branch `name` (without `refs/heads/`) exists. */
  hasBranch(name: string): boolean {
    return this.git.refStore.hasRef(`refs/heads/${name}`);
  }

  /**
   * Updates the repository's settings: a rename the directory has made,
   * the description, the default branch (which must exist). Returns the
   * details after the update.
   */
  updateSettings(input: {
    name?: RepoUpdate["name"];
    /** The directory marker blocks changes even before the object fence rises. */
    exportMarked?: boolean;
    description?: string | null;
    defaultBranch?: string;
    actor: RefActor | null;
  }): Promise<
    | { ok: true; details: RepoDetails; changed: boolean }
    | {
        ok: false;
        code:
          | "branch_not_found"
          | "repo_deleted"
          | "repo_transferring"
          | "repo_exporting"
          | "access_lost";
      }
  > {
    return this.#measured("updateSettings", () => this.#admin.updateSettings(input));
  }

  #rulesetStore: RepoRulesets | undefined;

  get rulesetStore(): RepoRulesets {
    this.#rulesetStore ??= new RepoRulesets(
      this.ctx.storage,
      (action, actor, details) => this.events.auditChange(action, actor, details),
      () => this.git.context.now(),
    );
    return this.#rulesetStore;
  }

  /** The rulesets and their version (anyone who may read the repository; the Worker checked it). */
  rulesets(): { version: number; rulesets: RulesetRecord[] } {
    return this.rulesetStore.current();
  }

  /** What `evaluate` rulesets found in pushes, newest first (see `RepoRulesets.ruleSuites`). */
  ruleSuites(limit: number, before?: number): RuleSuite[] {
    return this.rulesetStore.ruleSuites(limit, before);
  }

  /**
   * Whether branch `name` counts as protected for a deployment policy, and
   * whether any branch could (`deploymentProtectedBranch`,
   * `anyDeploymentProtection`), from the rulesets now.
   */
  deploymentProtection(name: string): { protectedBranch: boolean; anyProtected: boolean } {
    const rulesets = this.rulesetStore.current().rulesets.map((r) => r.ruleset);
    const head = this.git.refStore.head();
    const defaultBranch = head?.startsWith("refs/heads/") ? head.slice("refs/heads/".length) : null;
    return {
      protectedBranch: deploymentProtectedBranch(rulesets, name, defaultBranch),
      anyProtected: anyDeploymentProtection(rulesets),
    };
  }

  /** Which of the branches `names` (short names) active rulesets protect, whoever asks. */
  protectedBranches(names: readonly string[]): boolean[] {
    const rulesets = this.rulesetStore.current().rulesets.map((r) => r.ruleset);
    const head = this.git.refStore.head();
    const defaultBranch = head?.startsWith("refs/heads/") ? head.slice("refs/heads/".length) : null;
    return names.map((name) => protectsBranch(rulesets, name, defaultBranch));
  }

  /**
   * Creates, replaces or deletes a ruleset for an administrator (the
   * Worker checked it; checked again here, with no await before the change).
   */
  changeRuleset(change: RulesetChange, actor: RefActor) {
    return this.#measured("changeRuleset", () => this.#admin.changeRuleset(change, actor));
  }

  /** The repository's webhooks (the Worker checked `repository_hooks:read`). */
  listHooks(): Browsed<HookView[]> {
    if (this.#refusesReads()) return fail(404, "repo_not_found", REPO_DELETED);
    return { ok: true, value: this.hooks.list() };
  }

  getHook(id: number): Browsed<HookView> {
    if (this.#refusesReads()) return fail(404, "repo_not_found", REPO_DELETED);
    const hook = this.hooks.get(id);
    return hook
      ? { ok: true, value: hook }
      : fail(404, "hook_not_found", `The repository has no webhook ${id}.`);
  }

  /**
   * Adds a webhook for an administrator (the Worker checked
   * `repository_hooks:write` and the URL; checked again here). Its secret
   * is in the answer, once.
   */
  createHook(
    input: Parameters<RepoHooks["create"]>[1],
    actor: RefActor,
  ): Promise<Browsed<{ hook: HookView; secret: string }>> {
    return this.#asHookAdmin(
      "createHook",
      actor,
      () => this.hooks.prepareSecret(),
      (prepared) =>
        this.#admin.insecureHookUrl(input.url) ?? this.hooks.create(prepared, input, actor),
    );
  }

  updateHook(
    id: number,
    patch: Parameters<RepoHooks["update"]>[1],
    actor: RefActor,
  ): Promise<Browsed<HookView>> {
    return this.#asHookAdmin(
      "updateHook",
      actor,
      undefined,
      () =>
        this.#admin.insecureHookUrl(
          patch.url ?? (patch.active === true ? this.hooks.urlOf(id) : undefined),
        ) ?? this.hooks.update(id, patch, actor),
    );
  }

  deleteHook(id: number, actor: RefActor): Promise<Browsed<true>> {
    return this.#asHookAdmin("deleteHook", actor, undefined, () => this.hooks.delete(id, actor));
  }

  pingHook(id: number, actor: RefActor): Promise<Browsed<true>> {
    return this.#asHookAdmin("pingHook", actor, undefined, () => this.hooks.ping(id, actor));
  }

  /** A new signing secret for the hook (in the answer, once); the previous one signs a week more. */
  rotateHookSecret(id: number, actor: RefActor): Promise<Browsed<{ secret: string }>> {
    return this.#asHookAdmin(
      "rotateHookSecret",
      actor,
      () => this.hooks.prepareSecret(id),
      (prepared) => this.hooks.rotateSecret(prepared, actor),
    );
  }

  dropPreviousHookSecret(id: number, actor: RefActor): Promise<Browsed<true>> {
    return this.#asHookAdmin("dropPreviousHookSecret", actor, undefined, () =>
      this.hooks.dropPreviousSecret(id, actor),
    );
  }

  /** What a delivery attempt needs of the hook now (its open secrets included); `gone` once deleted. */
  hookForDelivery(id: number): Promise<HookForDelivery> {
    // Erased (or being erased): gone for good, not unavailable.
    if (this.#gone()) return Promise.resolve({ kind: "gone" as const });
    return this.#measured("hookForDelivery", async () => {
      if (this.#refusesReads()) return { kind: "gone" as const };
      return this.hooks.forDelivery(id, this.events.visibility() !== "public");
    });
  }

  /** `hookForDelivery` for several hooks in one call (an event's first attempts), in `ids`' order. */
  hooksForDelivery(ids: readonly number[]): Promise<HookForDelivery[]> {
    if (this.#gone()) return Promise.resolve(ids.map(() => ({ kind: "gone" as const })));
    return this.#measured("hooksForDelivery", async () => {
      if (this.#refusesReads()) return ids.map(() => ({ kind: "gone" as const }));
      const repoPrivate = this.events.visibility() !== "public";
      const hooks: HookForDelivery[] = [];
      for (const id of ids) hooks.push(await this.hooks.forDelivery(id, repoPrivate));
      return hooks;
    });
  }

  /**
   * A page of an event's further feed recipients, for its feed effect: only
   * while the event is still this repository's (the restore generation
   * taken first, then deletion, restore and ownership checked with the
   * read).
   */
  feedAudiencePage(ask: FeedPageAsk): Promise<FeedPageRead> {
    if (this.#gone()) return Promise.resolve({ missing: "deleted" as const });
    return this.#measured("feedAudiencePage", async () => {
      await this.checkEpoch();
      if (this.#refusesReads()) return { missing: "deleted" as const };
      return this.feed.readPage(ask, {
        epochGen: this.events.epochGen(),
        ownerGen: this.events.account()?.ownerGen ?? 0,
      });
    });
  }

  /**
   * The webhook capture blobs an event's delivery needs, while the event is
   * still this repository's (the restore generation taken first, then
   * deletion, restore and ownership checked with the read).
   */
  webhookBlobs(ask: WebhookBlobsAsk): Promise<WebhookBlobsRead> {
    if (this.#gone()) return Promise.resolve({ missing: "deleted" as const });
    return this.#measured("webhookBlobs", async () => {
      await this.checkEpoch();
      if (this.#refusesReads()) return { missing: "deleted" as const };
      return this.webhookBlobStore.read(ask, {
        epochGen: this.events.epochGen(),
        ownerGen: this.events.account()?.ownerGen ?? 0,
      });
    });
  }

  /** Turns the hook off after its receiver answered 410 Gone (unless it changed since). */
  async disableHook(id: number, configVersion: number, reason: string): Promise<boolean> {
    // Erased: no hook left to turn off.
    if (this.#gone()) return false;
    await this.checkEpoch();
    if (this.#refusesReads()) return false;
    return this.hooks.disable(id, configVersion, reason);
  }

  /** Seals again, with the current key, secrets sealed with a retired one (an operator's step). */
  resealHookSecrets(limit: number) {
    return this.#measured("resealHookSecrets", () => this.hooks.reseal(limit));
  }

  /**
   * Runs `change` for an administrator of a writable repository: what it
   * needs made first (`prepare`, which may wait), then the checks and the
   * change with no wait between them.
   */
  #asHookAdmin<P, T>(
    method: string,
    actor: RefActor,
    prepare: (() => Promise<Browsed<P>>) | undefined,
    change: (prepared: P) => Browsed<T>,
  ): Promise<Browsed<T>> {
    return this.#measured(method, () => this.#admin.asHookAdmin(actor, prepare, change));
  }

  /** The repository's pull requests, newest first, below `before` (a number) when given. */
  listPulls(state: PullRecord["state"] | "all", before: number | undefined, limit: number) {
    return this.#measured("listPulls", () => this.#listPulls(state, before, limit));
  }

  #listPulls(state: PullRecord["state"] | "all", before: number | undefined, limit: number) {
    if (this.#refusesReads()) return null;
    const pulls = this.pulls.list(state, before, limit);
    const metas = this.subjectMeta.ofMany(pulls);
    return pulls.map((p) => this.#viewed(p, metas.get(p.number)));
  }

  /** A pull request with whether it merges, as far as that is known now, and its labels, assignees and milestone. */
  #viewed(
    pull: PullRecord,
    meta: SubjectMeta = this.subjectMeta.ofMany([pull]).get(pull.number) as SubjectMeta,
  ): PullView {
    return { ...pull, ...this.mergeability.view(pull), meta };
  }

  /** One pull request; undefined when there is none with that number. */
  /** With `viewer`, that principal's own reactions to it too (an earlier object leaves them out). */
  getPull(number: number, viewer?: string) {
    return this.#measured("getPull", () => this.#getPull(number, viewer));
  }

  #getPull(number: number, viewer?: string) {
    if (this.#refusesReads()) return null;
    const pull = this.pulls.get(number);
    if (!pull) return undefined;
    const shown = this.#viewed(pull);
    const viewed =
      viewer === undefined
        ? shown
        : {
            ...shown,
            meta: {
              ...shown.meta,
              viewerReactions: this.reactions.ownOf("subject", [number], viewer).get(number) ?? [],
            },
          };
    if (viewed.mergeable === null) this.mergeability.request(pull);
    return viewed;
  }

  createPull(input: Omit<OpenPull, "baseSha" | "headSha">, actor: RefActor): Promise<PullOpened> {
    return this.#measured("createPull", () => this.#opening.open(input, actor));
  }

  /**
   * Opens a pull request whose head is a branch of another repository of
   * the network, its revision imported first (see `PullOpening.openFromFork`).
   */
  createForkPull(
    input: Omit<OpenPull, "baseSha" | "headSha" | "headRefVersion"> & {
      readonly headRepoId: string;
    },
    actor: RefActor,
  ): Promise<ForkPullOpened> {
    return this.#measured("createForkPull", () => this.#opening.openFromFork(input, actor));
  }

  /**
   * The head's repository `headRepoId` was restored and may have lost what
   * it was told: its open pull requests here numbered after `after` (a
   * page) are followed again, as when opened. Answers the number to go on
   * after, or null when there are no more.
   */
  async followHeadAgain(headRepoId: string, after: number): Promise<number | null> {
    if (this.#gone()) return null;
    await this.checkEpoch();
    if (this.#refusesReads()) return null;
    return this.#forkPulls.followAgain(headRepoId, after);
  }

  /**
   * A revision of a pull request's head in another repository of the
   * network, told by that repository's object (see
   * `ForkPulls.receiveRevision`); `closed` once this one is gone.
   */
  receiveRevision(notice: RevisionNotice): Promise<NoticeAnswer> {
    return this.#measured("receiveRevision", async () =>
      this.#refusesReads() ? "closed" : this.#forkPulls.receiveRevision(notice),
    );
  }

  /**
   * Changes a pull request as the mutation matrix allows the caller, with
   * its role and root identity worked out here (no await before the change).
   */
  changePull(number: number, patch: PullPatch, actor: RefActor) {
    return this.#changePull(undefined, number, patch, actor);
  }

  /** As `changePull`, only while the pull request is still at `expected` (see `changeIssueAt`). */
  changePullAt(expected: number, number: number, patch: PullPatch, actor: RefActor) {
    return this.#changePull(expected, number, patch, actor);
  }

  #changePull(
    expected: number | undefined,
    number: number,
    patch: PullPatch,
    actor: RefActor,
  ): Promise<
    | { ok: true; record: PullView }
    | { ok: false; code: "already_exists"; number: number }
    | {
        ok: false;
        code:
          | Exclude<PullChangeFailure, "already_exists">
          | PullChangeRefusal
          | "busy"
          | "stale"
          | "too_many_refs";
      }
  > {
    return this.#pullChange(
      "changePull",
      actor,
      (caller) => {
        // A missing pull request is the change's to refuse (not found), never stale.
        const current = this.pulls.get(number);
        if (expected !== undefined && current && current.version !== expected)
          return { ok: false as const, code: "stale" as const, version: current.version };
        const changed = this.pulls.change(number, patch, caller);
        // Nothing awaits between the read and the commit: a conflict means a
        // concurrent change no retry here could see past.
        if (changed.ok) return { ok: true as const, record: this.#viewed(changed.record) };
        return changed.code === "version-conflict" || changed.code === "frozen"
          ? { ok: false as const, code: "busy" as const }
          : changed;
      },
      undefined,
      [patch.body],
    );
  }

  mergePull(input: MergePullInput, actor: RefActor): Promise<Browsed<MergeMade>> {
    return this.#measured("mergePull", async () => {
      // What the description closes in other repositories is resolved now, for the merge to read.
      await this.references.prepare([this.pulls.get(input.number)?.body]);
      return this.#merging.merge(input, actor);
    });
  }

  /** The stack pull request `number` is in, with readiness; undefined without it, null once the repository is gone. */
  stackOf(number: number, sections: PullStatusSections): Promise<StackView | undefined | null> {
    return this.#measured("stackOf", async () =>
      this.#refusesReads() ? null : this.#stackLands.stack(number, sections),
    );
  }

  /** The stack pull request `number` is in, without readiness; undefined without it, null once the repository is gone. */
  stackSummary(number: number): Promise<StackSummaryView | undefined | null> {
    return this.#measured("stackSummary", async () =>
      this.#refusesReads() ? null : this.#stackLands.summary(number),
    );
  }

  /** The open layers of the stack pull request `number` is in, with their authors; null once the repository is gone. */
  stackAuthors(number: number): Promise<readonly StackLayerAuthor[] | null> {
    return this.#measured("stackAuthors", async () =>
      this.#refusesReads() ? null : this.#stackLands.authors(number),
    );
  }

  /** The latest land holding pull request `number`; null when none, undefined once the repository is gone. */
  stackLand(number: number): Promise<StackLandView | null | undefined> {
    return this.#measured("stackLand", async () =>
      this.#refusesReads() ? undefined : this.#stackLands.latest(number),
    );
  }

  /** Lands (or dry-runs, or resumes) the stack pull request `number` is in. */
  landStack(input: StackLandInput, actor: RefActor): Promise<Browsed<StackLandAnswer>> {
    return this.#measured("landStack", () => this.#stackLands.land(input, actor));
  }

  /** Aborts the land under way that holds pull request `number`. */
  abortStackLand(
    number: number,
    actor: RefActor,
    expectedLandId: string | null = null,
  ): Promise<Browsed<StackLandView>> {
    return this.#measured("abortStackLand", () =>
      this.#stackLands.abort(number, actor, expectedLandId),
    );
  }

  listPullFiles(number: number, from: ListingCursor | null, limit: number) {
    return this.#browse("listPullFiles", async (browse) =>
      this.#refusesReads()
        ? fail(404, "repo_not_found", REPO_DELETED)
        : pullFilesListing(browse, this.pulls, this.git.commitGraph, this.changeLists, {
            number,
            from,
            limit,
          }),
    );
  }

  /** A page of a pull request's commits, oldest first (see `pullCommitsListing`). */
  listPullCommits(number: number, from: ListingCursor | null, limit: number) {
    return this.#browse("listPullCommits", async (browse) =>
      this.#refusesReads()
        ? fail(404, "repo_not_found", REPO_DELETED)
        : pullCommitsListing(browse, this.pulls, this.git.commitGraph, { number, from, limit }),
    );
  }

  /** A pull request's reviews in the order submitted; null when the repository is gone, undefined without the pull request. */
  listReviews(number: number, after: number, limit: number) {
    return this.#measured("listReviews", () => {
      if (this.#refusesReads()) return null;
      if (!this.pulls.get(number)) return undefined;
      return this.reviews.list(number, after, limit);
    });
  }

  /** One review of a pull request; null when the repository is gone. */
  getReview(number: number, id: number) {
    return this.#measured("getReview", () =>
      this.#refusesReads() ? null : (this.reviews.get(number, id) ?? undefined),
    );
  }

  /** Submits a review as the caller, its role and root identity worked out here. */
  submitReview(
    number: number,
    input: {
      readonly event: ReviewEvent;
      readonly body: string | null;
      readonly commitSha: string;
    },
    actor: RefActor,
  ) {
    return this.#pullChange(
      "submitReview",
      actor,
      (caller) => this.reviews.submit(number, input, caller),
      undefined,
      [input.body],
    );
  }

  /** Dismisses a review, keeping why. */
  dismissReview(number: number, id: number, message: string, actor: RefActor) {
    return this.#pullChange("dismissReview", actor, (caller) =>
      this.reviews.dismiss(number, id, message, caller),
    );
  }

  /**
   * Who owns what pull request `number` changes, as far as it is worked out
   * for its current pair (see `RepoCodeOwners.view`); null when the
   * repository is gone.
   */
  pullCodeOwners(
    number: number,
    page: { readonly evalId: number; readonly after: number } | null,
    limit: number,
  ) {
    return this.#measured("pullCodeOwners", () => {
      if (this.#refusesReads()) return null;
      return this.codeOwners.view(number, page, limit);
    });
  }

  /**
   * The repository's organization's teams `slugs`, as a review request
   * asks them; `unavailable` when they could not be read.
   */
  async #teamAudience(slugs: readonly string[]): Promise<TeamAudience | "unavailable"> {
    const account = this.events.account();
    if (!account) return { accountId: "", epochGen: 0, version: 0, teams: [], missing: [...slugs] };
    this.git.context.metrics.count("do.request", { class: "OrgDO", method: "teamAudience" });
    let audience: TeamAudience;
    try {
      audience = await this.env.ORG.getByName(account.accountId).teamAudience(
        this.#repoId(),
        slugs,
      );
    } catch (error) {
      this.#log().warn("reading the teams asked to review failed", { error });
      return "unavailable";
    }
    this.teamRequests.observe(audience.accountId, audience.epochGen);
    return audience;
  }

  /** How `audience`'s ACL compares with the one the repository decides by now. */
  #audienceFit(audience: TeamAudience): AudienceFit {
    // No team found: nothing was read with the ACL (the request is refused for that).
    if (audience.teams.length === 0) return "same";
    const account = this.events.account();
    if (!account || audience.accountId !== account.accountId) return "unavailable";
    const basis = this.acl.basis();
    if (basis === "none") return "unavailable";
    // None to decide by now (too old, or a pull failed): the answer's is pulled.
    if (basis === "unknown") return "newer";
    if (basis.epochGen === audience.epochGen && basis.version === audience.version) return "same";
    return basis.epochGen < audience.epochGen ||
      (basis.epochGen === audience.epochGen && basis.version < audience.version)
      ? "newer"
      : "older";
  }

  #scheduleReviewTeams(): void {
    this.git.jobs.ensure("review_teams", REVIEW_TEAMS_JOB);
  }

  /**
   * The principals and teams reviews of a pull request are requested of
   * (the teams asked under the owner it has now); undefined without it.
   */
  requestedReviewers(number: number) {
    return this.#measured("requestedReviewers", () => {
      if (this.#refusesReads()) return null;
      if (!this.pulls.get(number)) return undefined;
      return {
        users: this.reviews.requested(number),
        teams: this.reviews.requestedTeams(number).map((request) => request.team),
      };
    });
  }

  /**
   * An issue's or pull request's comments, oldest first; null when the
   * repository is gone, undefined without that number among `kinds` (the
   * kinds the caller may read).
   */
  /** A page of a conversation's comments; with `viewer`, that principal's own reactions to each. */
  listComments(
    number: number,
    after: number,
    limit: number,
    kinds: readonly SubjectKind[],
    viewer?: string,
  ) {
    return this.#measured("listComments", () => {
      if (this.#refusesReads()) return null;
      const kind = this.issues.kindOf(number);
      if (!kind || !kinds.includes(kind)) return undefined;
      return this.reactions.attach("comment", this.comments.list(number, after, limit), viewer);
    });
  }

  /** One comment, on a subject of `kinds`; null when the repository is gone. */
  getComment(id: number, kinds: readonly SubjectKind[]) {
    return this.#measured("getComment", () => {
      if (this.#refusesReads()) return null;
      const kind = this.comments.kindOf(id);
      const comment = kind && kinds.includes(kind) ? this.comments.get(id) : undefined;
      return comment && this.reactions.attach("comment", [comment])[0];
    });
  }

  createComment(number: number, body: string, actor: RefActor, kinds: readonly SubjectKind[]) {
    return this.#pullChange(
      "createComment",
      actor,
      (caller) => this.#reacted(this.comments.create(number, body, caller, kinds)),
      undefined,
      [body],
    );
  }

  editComment(id: number, body: string, actor: RefActor, kinds: readonly SubjectKind[]) {
    return this.#editComment(undefined, id, body, actor, kinds);
  }

  /** As `editComment`, only while the comment is still at `expected` (see `changeIssueAt`). */
  editCommentAt(
    expected: number,
    id: number,
    body: string,
    actor: RefActor,
    kinds: readonly SubjectKind[],
  ) {
    return this.#editComment(expected, id, body, actor, kinds);
  }

  #editComment(
    expected: number | undefined,
    id: number,
    body: string,
    actor: RefActor,
    kinds: readonly SubjectKind[],
  ) {
    return this.#pullChange(
      "editComment",
      actor,
      (caller) => {
        // Only a comment the caller may see is compared (the edit refuses any other as not
        // found): a version must not tell of one on a kind it cannot read.
        const current = this.comments.get(id);
        const kind = current && this.issues.kindOf(current.number);
        if (
          expected !== undefined &&
          current &&
          kind &&
          kinds.includes(kind) &&
          current.version !== expected
        )
          return { ok: false as const, code: "stale" as const, version: current.version };
        return this.#reacted(this.comments.edit(id, body, caller, kinds));
      },
      undefined,
      [body],
    );
  }

  deleteComment(id: number, actor: RefActor, kinds: readonly SubjectKind[]) {
    return this.#pullChange("deleteComment", actor, (caller) =>
      this.comments.delete(id, caller, kinds),
    );
  }

  /**
   * In a merge's transaction: a pull request merged into the default branch
   * closes what its description names after a closing keyword: issues here
   * at once; elsewhere by a `reference.close` event carrying the merger's
   * credential (none without a token to check there).
   */
  #closeOnMerge(pull: PullRecord, actor: RefActor): void {
    // Merged, it cannot reopen: its teams' members are settled and no longer kept.
    this.teamRequests.releaseMerged(pull.number, actor);
    if (this.git.refStore.head() !== `refs/heads/${pull.baseRef}`) return;
    const { here, elsewhere } = this.references.closing(pull.number, pull.body);
    for (const number of here) this.issues.closeByReference(number, pull.number, actor);
    if (elsewhere.length > 0 && actor.tokenId)
      this.events.emitActivity("reference.close", actor, {
        source_number: pull.number,
        token_id: actor.tokenId,
        targets: elsewhere.map((t) => ({ repo_id: t.repoId, number: t.number })),
      });
  }

  /** A comment change's comment as the API answers it, with its reactions counted. */
  #reacted<R extends { ok: true; comment: CommentRecord } | { ok: false }>(result: R) {
    return result.ok
      ? {
          ...result,
          comment: this.reactions.attach("comment", [result.comment])[0] as Reacted<CommentRecord>,
        }
      : (result as Exclude<R, { ok: true }>);
  }

  /** A page of the issues and pull requests of `query.kinds` (see `RepoIssues.list`); null when gone. */
  listSubjects(query: SubjectQuery) {
    return this.#measured("listSubjects", () => this.#listSubjects(query));
  }

  #listSubjects(query: SubjectQuery) {
    return this.#refusesReads() ? null : this.issues.list(query);
  }

  /** The issue or pull request numbered `number`, of `kinds`; null when gone, undefined for none. */
  /** With `viewer`, that principal's own reactions to it too. */
  getSubject(number: number, kinds: readonly SubjectKind[], viewer?: string) {
    return this.#measured("getSubject", () => this.#getSubject(number, kinds, viewer));
  }

  #getSubject(number: number, kinds: readonly SubjectKind[], viewer?: string) {
    if (this.#refusesReads()) return null;
    const kind = this.issues.kindOf(number);
    if (!kind || !kinds.includes(kind)) return undefined;
    const subject = this.#subject(number, kind);
    if (!subject || viewer === undefined) return subject;
    const own = this.reactions.ownOf("subject", [number], viewer).get(number) ?? [];
    return { ...subject, meta: { ...subject.meta, viewerReactions: own } } as Subject;
  }

  #subject(number: number, kind: SubjectKind): Subject | undefined {
    const meta = this.subjectMeta.of(number);
    if (kind === "issue") {
      const issue = this.issues.get(number);
      return issue && { kind, issue, meta };
    }
    const pull = this.pulls.get(number);
    return pull && { kind, pull, meta };
  }

  /**
   * Opens an issue as the caller, its root identity worked out here, with
   * the labels, assignees and milestone `meta` gives it (triage).
   */
  createIssue(
    input: { readonly title: string; readonly body: string | null },
    actor: RefActor,
    meta: MetaInput = {},
  ) {
    return this.#pullChange(
      "createIssue",
      actor,
      (caller, ceilings) => {
        // An object from before identities has no events to record an issue with.
        if (!this.events.hasIdentity())
          return { ok: false as const, code: "repo_not_ready" as const };
        const planned = hasMeta(meta)
          ? this.subjectMeta.planNew(this.#metaPatch(meta, ceilings), caller)
          : undefined;
        if (planned && !planned.ok) return planned;
        const record = this.issues.open(input, caller, planned?.plan);
        return {
          ok: true as const,
          subject: {
            kind: "issue" as const,
            issue: record,
            meta: this.subjectMeta.of(record.number),
          },
        };
      },
      () => this.#assigneeCeilings(meta),
      [input.body],
    );
  }

  /**
   * Changes an issue as the matrix allows (see `RepoIssues.change`), with
   * its labels, assignees and milestone (`meta`), all of it or nothing;
   * `readable`: the kinds a duplicate may be. A pull request's number (of
   * `kinds`) takes only `meta`: its title, body and state change through
   * `changePull`.
   */
  changeIssue(
    number: number,
    patch: IssuePatch,
    actor: RefActor,
    readable: readonly SubjectKind[],
    kinds: readonly SubjectKind[] = ["issue"],
    meta: MetaInput = {},
  ) {
    return this.#changeIssue(undefined, number, patch, actor, readable, kinds, meta);
  }

  /**
   * As `changeIssue`, only while the issue (or pull request) is still at
   * `expected` (its `version`), checked in the change; `stale` when it moved
   * on. A method of its own: an earlier object (while a deploy rolls out)
   * refuses it rather than ignore the precondition.
   */
  changeIssueAt(
    expected: number,
    number: number,
    patch: IssuePatch,
    actor: RefActor,
    readable: readonly SubjectKind[],
    kinds: readonly SubjectKind[],
    meta: MetaInput,
  ) {
    return this.#changeIssue(expected, number, patch, actor, readable, kinds, meta);
  }

  #changeIssue(
    expected: number | undefined,
    number: number,
    patch: IssuePatch,
    actor: RefActor,
    readable: readonly SubjectKind[],
    kinds: readonly SubjectKind[],
    meta: MetaInput,
  ) {
    return this.#pullChange(
      "changeIssue",
      actor,
      (caller, ceilings) => {
        const kind = this.issues.kindOf(number);
        if (!kind || !kinds.includes(kind))
          return { ok: false as const, code: "not_found" as const };
        const current = kind === "pull" ? this.pulls.get(number) : this.issues.get(number);
        if (expected !== undefined && current && current.version !== expected)
          return { ok: false as const, code: "stale" as const, version: current.version };
        const planned = hasMeta(meta)
          ? this.subjectMeta.plan(number, this.#metaPatch(meta, ceilings), caller, kinds)
          : undefined;
        if (planned && !planned.ok) return planned;
        if (kind === "pull") {
          if (Object.keys(patch).length > 0)
            return { ok: false as const, code: "pull_request_fields" as const };
          if (planned?.plan.changes)
            this.git.context.storage.transactionSync(() => planned.plan.apply(true));
        } else {
          const changed = this.issues.change(number, patch, caller, readable, planned?.plan);
          if (!changed.ok) return changed;
        }
        return { ok: true as const, subject: this.#subject(number, kind) as Subject };
      },
      () => this.#assigneeCeilings(meta),
      [patch.body],
    );
  }

  /** An issue's or pull request's labels (of `kinds`); null when gone, undefined for none. */
  subjectLabels(number: number, kinds: readonly SubjectKind[]) {
    return this.#measured("subjectLabels", () => {
      if (this.#refusesReads()) return null;
      const kind = this.issues.kindOf(number);
      if (!kind || !kinds.includes(kind)) return undefined;
      return this.subjectMeta.of(number, false).labels;
    });
  }

  /** Changes an issue's or pull request's labels or assignees (of `kinds`; triage). */
  changeSubjectMeta(
    number: number,
    meta: MetaInput,
    actor: RefActor,
    kinds: readonly SubjectKind[],
  ) {
    return this.#changeSubjectMeta([], number, meta, actor, kinds);
  }

  /**
   * As `changeSubjectMeta`, only while each name of `expected` still names
   * the label of its id (a picker's labels, renamed and their names taken
   * since: `stale`); a method of its own, as `changeIssueAt`'s.
   */
  changeSubjectMetaAt(
    expected: readonly { readonly name: string; readonly id: number }[],
    number: number,
    meta: MetaInput,
    actor: RefActor,
    kinds: readonly SubjectKind[],
  ) {
    return this.#changeSubjectMeta(expected, number, meta, actor, kinds);
  }

  #changeSubjectMeta(
    expected: readonly { readonly name: string; readonly id: number }[],
    number: number,
    meta: MetaInput,
    actor: RefActor,
    kinds: readonly SubjectKind[],
  ) {
    return this.#pullChange(
      "changeSubjectMeta",
      actor,
      (caller, ceilings) => {
        const planned = this.subjectMeta.plan(
          number,
          this.#metaPatch(meta, ceilings),
          caller,
          kinds,
        );
        // Planned first: a subject the caller cannot see, or a label the repository lacks,
        // answers as without the precondition.
        if (!planned.ok) return planned;
        if (expected.some((e) => this.subjectMeta.label(e.name)?.id !== e.id))
          return { ok: false as const, code: "stale" as const };
        if (planned.plan.changes)
          this.git.context.storage.transactionSync(() => planned.plan.apply(true));
        return {
          ok: true as const,
          subject: this.#subject(number, planned.plan.kind) as Subject,
        };
      },
      () => this.#assigneeCeilings(meta),
    );
  }

  /** A page of a target's reactions (of a conversation of `kinds`); null when gone, undefined for none. */
  listReactions(
    target: ReactionTarget,
    targetId: number,
    content: ReactionContent | null,
    after: number,
    limit: number,
    kinds: readonly SubjectKind[],
  ) {
    return this.#measured("listReactions", () => {
      if (this.#refusesReads()) return null;
      const on = this.#reactionSubject(target, targetId, kinds);
      return on && this.reactions.list(target, targetId, content, after, limit);
    });
  }

  /** Reacts to a target (of a conversation of `kinds`) as the caller (see `RepoReactions.react`). */
  createReaction(
    target: ReactionTarget,
    targetId: number,
    content: ReactionContent,
    actor: RefActor,
    kinds: readonly SubjectKind[],
  ) {
    return this.#pullChange("createReaction", actor, (caller) => {
      const on = this.#reactionSubject(target, targetId, kinds);
      if (!on) return { ok: false as const, code: "not_found" as const };
      return this.#withIdentity(() => this.reactions.react(on, content, caller));
    });
  }

  /** Takes the caller's reaction `id` to a target back (see `RepoReactions.delete`). */
  deleteReaction(
    target: ReactionTarget,
    targetId: number,
    id: number,
    actor: RefActor,
    kinds: readonly SubjectKind[],
  ) {
    return this.#pullChange("deleteReaction", actor, (caller) => {
      const on = this.#reactionSubject(target, targetId, kinds);
      if (!on) return { ok: false as const, code: "not_found" as const };
      return this.reactions.delete(on, id, caller);
    });
  }

  /**
   * What a reaction to `targetId` is on, when it exists and its
   * conversation is of `kinds` (a diff comment's is a pull request's):
   * its number and whether it is locked.
   */
  #reactionSubject(
    target: ReactionTarget,
    targetId: number,
    kinds: readonly SubjectKind[],
  ): ReactionSubject | undefined {
    const number =
      target === "subject"
        ? targetId
        : target === "comment"
          ? this.comments.get(targetId)?.number
          : this.reviewComments.get(targetId)?.number;
    const conversation = number === undefined ? undefined : this.issues.conversation(number);
    if (!conversation || number === undefined || !kinds.includes(conversation.kind))
      return undefined;
    if (target === "review_comment" && conversation.kind !== "pull") return undefined;
    return { target, targetId, number, locked: conversation.locked };
  }

  /**
   * What refers to issue or pull request `number` (of `kinds`): a page by
   * source repository, number and comment; null when gone, undefined for
   * none. The caller checks the sources it may read.
   */
  listReferences(
    number: number,
    kinds: readonly SubjectKind[],
    cursor: string | null,
    limit: number,
  ) {
    return this.#measured("listReferences", async () => {
      if (this.#refusesReads()) return null;
      const kind = this.issues.kindOf(number);
      if (!kind || !kinds.includes(kind)) return undefined;
      return this.references.page(number, cursor, limit);
    });
  }

  /**
   * From another repository's effect: a source's references here (see
   * `RepoReferences.apply`). `retry` while a transfer holds the
   * repository; nothing for one gone.
   */
  applyReferences(input: IncomingReferences): Promise<"applied" | "gone" | "retry"> {
    return this.#measured("applyReferences", async () => {
      await this.checkEpoch();
      const refused = this.#writeRefusal();
      if (refused) return refused.code === "repo_transferring" ? "retry" : "gone";
      if (!this.events.hasIdentity()) return "gone";
      this.references.apply(input);
      return "applied";
    });
  }

  /**
   * From another repository's effect: a pull request merged there names
   * issue `number` here after a closing keyword. Its merger's credential
   * must hold here now (`issues:write`, its repository restrictions, a live
   * grant and agents' ceilings) with triage; else nothing closes, and the
   * refusal is audited (for good: it is not retried). `retry` while a
   * transfer holds the repository.
   */
  closeFromReference(input: {
    /** The effect asking it: a repeat answers what came of the first. */
    readonly effectId: string;
    readonly number: number;
    readonly principal: string;
    readonly tokenId: string;
    readonly actChain: readonly string[];
  }): Promise<"closed" | "unchanged" | "refused" | "gone" | "retry"> {
    return this.#measured("closeFromReference", async () => {
      await this.checkEpoch();
      const refused = this.#captureRefusal();
      if (refused) return refused.status === 409 ? "retry" : "gone";
      if (!this.events.hasIdentity()) return "gone";
      const done = this.references.closeOutcome(input.effectId);
      if (done) return done;
      const issue = this.issues.get(input.number);
      if (issue?.state !== "open") {
        this.references.recordClose(input.effectId, "unchanged");
        return "unchanged";
      }
      const actor: RefActor = {
        principal: input.principal,
        tokenId: input.tokenId,
        actChain: [...input.actChain],
        via: "api",
      };
      // Who hears of the close is read from the access list: brought up to date first.
      await this.feed.prepare();
      // The decision holds for the ownership it was made in.
      const ownerGen = this.events.account()?.ownerGen;
      const decision = await reauthorizeByToken(
        this.env.DIRECTORY,
        { tokenId: input.tokenId, principal: input.principal, repoId: this.#repoId() },
        (principalId) => this.acl.roleOf(principalId, "write"),
        { permission: "issues:write", minRole: "triage" },
      );
      await this.changeHooks.beforeChange?.("closeFromReference");
      if (this.#captureRefusal()) return "retry";
      const outcome = this.ctx.storage.transactionSync(() => {
        // Another delivery of the same effect may have finished meanwhile.
        const already = this.references.closeOutcome(input.effectId);
        if (already) return already;
        // Transferred meanwhile, or the merger's role (or an acting agent's owner's) changed:
        // decided again on a later try.
        if (
          this.events.account()?.ownerGen !== ownerGen ||
          (decision.refusal === undefined &&
            !(decision.checked ?? [input.principal]).every((id) => this.acl.allows(id, "triage")))
        )
          return "retry" as const;
        let outcome: "closed" | "unchanged" | "refused";
        if (decision.refusal !== undefined) {
          this.events.auditChange("issue.close_refused", actor, {
            number: input.number,
            refusal: decision.refusal,
          });
          outcome = "refused";
        } else
          outcome = this.issues.closeByReference(input.number, null, actor)
            ? "closed"
            : "unchanged";
        this.references.recordClose(input.effectId, outcome);
        return outcome;
      });
      if (outcome === "retry") return outcome;
      this.#armOutbox();
      this.#ensureAuditArchive();
      return outcome;
    });
  }

  /** A page of the repository's labels by name, after `after`, those starting with `prefix` only when given; null when gone. */
  listLabels(after: string | null, limit: number, prefix: string | null = null) {
    return this.#measured("listLabels", () =>
      this.#refusesReads() ? null : this.subjectMeta.labels(after, limit, prefix),
    );
  }

  /** The label named `name` (ignoring case); null when gone, undefined for none. */
  getLabel(name: string) {
    return this.#measured("getLabel", () =>
      this.#refusesReads() ? null : this.subjectMeta.label(name),
    );
  }

  createLabel(spec: LabelSpec, actor: RefActor) {
    return this.#pullChange("createLabel", actor, (caller) =>
      this.#withIdentity(() => this.subjectMeta.createLabel(spec, caller)),
    );
  }

  updateLabel(name: string, patch: LabelPatch, actor: RefActor) {
    return this.#updateLabel(undefined, name, patch, actor);
  }

  /**
   * As `updateLabel`, only while `name` still names label `expected.id`
   * at `expected.version` (see `changeIssueAt`).
   */
  updateLabelAt(expected: LabelExpectation, name: string, patch: LabelPatch, actor: RefActor) {
    return this.#updateLabel(expected, name, patch, actor);
  }

  #updateLabel(
    expected: LabelExpectation | undefined,
    name: string,
    patch: LabelPatch,
    actor: RefActor,
  ) {
    return this.#pullChange("updateLabel", actor, (caller) =>
      this.#withIdentity(
        () => this.#labelStale(name, expected) ?? this.subjectMeta.updateLabel(name, patch, caller),
      ),
    );
  }

  deleteLabel(name: string, actor: RefActor) {
    return this.#deleteLabel(undefined, name, actor);
  }

  /** As `deleteLabel`, only while `name` still names label `expected.id` at `expected.version`. */
  deleteLabelAt(expected: LabelExpectation, name: string, actor: RefActor) {
    return this.#deleteLabel(expected, name, actor);
  }

  #deleteLabel(expected: LabelExpectation | undefined, name: string, actor: RefActor) {
    return this.#pullChange("deleteLabel", actor, (caller) =>
      this.#withIdentity(
        () => this.#labelStale(name, expected) ?? this.subjectMeta.deleteLabel(name, caller),
      ),
    );
  }

  /**
   * The stale refusal when `name` no longer names the label `expected`
   * describes, with the version of the label it names now; none with no
   * expectation, or no such label (the change's to refuse as not found).
   */
  #labelStale(name: string, expected: LabelExpectation | undefined) {
    const label = expected && this.subjectMeta.label(name);
    if (
      !expected ||
      !label ||
      (label.id === expected.id &&
        (expected.version === undefined || label.version === expected.version))
    )
      return undefined;
    return { ok: false as const, code: "stale" as const, version: label.version };
  }

  /** Copies labels in (an account's defaults; write): names already here are kept. */
  copyLabels(specs: readonly LabelSpec[], actor: RefActor) {
    return this.#pullChange("copyLabels", actor, (caller) =>
      this.#withIdentity(() =>
        decideMetadataAction("manage_labels", caller.role).ok
          ? { ok: true as const, labels: this.subjectMeta.copyLabels(specs, caller.actor) }
          : { ok: false as const, code: "forbidden" as const },
      ),
    );
  }

  /** A page of the repository's releases (see `RepoReleases.list`); null when gone. */
  /** One request's blame of a file: a page of a run, or a refusal; null when gone. */
  blame(input: BlameRequest) {
    return this.#measured("blame", () =>
      this.#refusesReads() ? null : this.blameRuns.answer(input),
    );
  }

  listReleases(query: Parameters<RepoReleases["list"]>[0]) {
    return this.#measured("listReleases", () =>
      this.#refusesReads() ? null : this.releases.list(query),
    );
  }

  /** One release; null when the repository is gone, undefined for none. */
  getRelease(id: number) {
    return this.#measured("getRelease", () =>
      this.#refusesReads() ? null : this.releases.get(id),
    );
  }

  /** The release of a tag name; null when the repository is gone, undefined for none. */
  getReleaseByTag(tag: string) {
    return this.#measured("getReleaseByTag", () =>
      this.#refusesReads() ? null : this.releases.byTag(tag),
    );
  }

  /** The newest published release that isn't a prerelease; null when gone, undefined for none. */
  getLatestRelease() {
    return this.#measured("getLatestRelease", () =>
      this.#refusesReads() ? null : this.releases.latest(),
    );
  }

  /** Posts a commit status as `actor`, who must write here (checked again in the change). */
  createStatus(sha: string, input: StatusInput, actor: RefActor) {
    return this.#pullChange(
      "createStatus",
      actor,
      (caller) => this.#withIdentity(() => this.checks.createStatus(sha, input, caller)),
      undefined,
      [],
      // The repository's retention rides the snapshot: pulled after every other wait, so an
      // invalidation during them is seen, whoever posts (an owner's own role needs none).
      // Unanswered, the last one pulled holds.
      () => this.acl.pullForWrite().catch(() => {}),
    );
  }

  /** The statuses of the commit `ref` names, newest first, before status id `before`. */
  listStatuses(ref: string, before: number | null, limit: number) {
    return this.#statusesAt("listStatuses", ref, (sha) => ({
      sha,
      ...this.checks.listStatuses(sha, before, limit),
    }));
  }

  /** The combined status of the commit `ref` names, its contexts after key `after`. */
  combinedStatus(ref: string, after: string | null, limit: number) {
    return this.#statusesAt("combinedStatus", ref, (sha) => ({
      sha,
      ...this.checks.combinedStatus(sha, after, limit),
    }));
  }

  /** The checks of CI runs on the commit `ref` names that match `filter`, after the check named `after`. */
  checkRuns(
    ref: string,
    filter: Parameters<RepoChecks["checkRunsOn"]>[1],
    after: string | null,
    limit: number,
  ) {
    return this.#statusesAt("checkRuns", ref, (sha) =>
      this.checks.checkRunsOn(sha, filter, after, limit),
    );
  }

  /** Reads `read` at the commit `ref` names (a SHA it has, a branch, a tag, a full ref name). */
  #statusesAt<R>(method: string, ref: string, read: (sha: string) => R) {
    // Guarded as every browse read: a reader that could not get memory answers busy, not an error.
    return this.#browse(method, (browse) =>
      guarded(async (): Promise<Browsed<R>> => {
        if (this.#refusesReads()) return fail(404, "repo_not_found", REPO_DELETED);
        const at = await browse.resolveTree(ref);
        if (!at.ok) return at;
        return { ok: true, value: read(oidToHex(at.value.commit)) };
      }),
    );
  }

  /**
   * Records a CI run of this repository before its run object is created, so
   * erasing the repository erases the run. Repeating it changes nothing. Runs
   * also call it to learn whether the repository is deleted: `repo_not_found`
   * means deleted, never a repository still being generated. A trigger
   * gives `builtUnder`, the owner (and owner generation) its spec was built
   * under: a first registration under another answers `owner_changed`, so a
   * transfer that landed meanwhile never starts a run with the former
   * owner's variables; a run already recorded is answered as before.
   * A trigger also gives `reachableVia`, the object a ref named when it read
   * the commit (the commit itself, or an annotated tag's object): a first
   * registration answers `commit_unreachable` unless a ref names it now or a
   * reflog entry within the retention does. Garbage collection roots exactly
   * those (a ref moved after its snapshot is walked by its catch-up), so a
   * run recorded during a collection never names a commit the collection
   * may leave as garbage.
   * A run registering itself gives its `state` too, recorded unless the
   * repository has that state or a later one: so a repository restored, or
   * holding a run from before runs reported their states, catches up.
   */
  registerRun(input: {
    readonly runId: string;
    readonly sha: string;
    readonly path: string;
    readonly builtUnder?: { readonly owner: string; readonly ownerGen?: number };
    readonly reachableVia?: string;
    readonly state?: RunReport;
  }): Promise<
    | {
        readonly ok: true;
        /** As `reportRun` answers it: a run created after this registration keeps it. */
        readonly epoch: number;
        /** As `reportRun` answers them, to a run registering itself (`state`). */
        readonly jobsDone?: number;
        /** The registration recorded the run anew: the repository had lost it. */
        readonly inserted?: boolean;
      }
    | {
        readonly ok: false;
        readonly code:
          | "repo_not_found"
          | "repo_transferring"
          | "repo_not_ready"
          | "owner_changed"
          | "commit_unreachable";
      }
  > {
    return this.#measured("registerRun", async () => {
      if (
        !isUlid(input.runId) ||
        !isFullSha(input.sha) ||
        !input.path ||
        input.path.length > 1024 ||
        (input.reachableVia !== undefined && !isFullSha(input.reachableVia))
      )
        throw new TypeError("invalid run registration");
      const state = input.state && validRunReport(input.state);
      if (state && state.runId !== input.runId) throw new TypeError("invalid run registration");
      const refused = this.#runRecordRefusal();
      if (refused) return refused;
      const recorded =
        this.git.context.storage.sql
          .exec("SELECT 1 FROM ci_runs WHERE run_id = ?", input.runId)
          .toArray().length > 0;
      const built = input.builtUnder;
      if (built && !recorded) {
        const account = this.events.account();
        const moved =
          account?.ownerId !== built.owner ||
          (built.ownerGen !== undefined && account.ownerGen !== built.ownerGen);
        if (moved) return { ok: false, code: "owner_changed" };
      }
      if (!recorded && input.reachableVia !== undefined && !this.#rooted(input.reachableVia))
        return { ok: false, code: "commit_unreachable" };
      const { storage } = this.git.context;
      storage.transactionSync(() => {
        storage.sql.exec(
          `INSERT OR IGNORE INTO ci_runs (run_id, sha, workflow_path, created_at) VALUES (?, ?, ?, ?)`,
          input.runId,
          input.sha,
          input.path,
          this.git.context.now(),
        );
        if (state) {
          this.runs.register(state);
          this.#runReported(state);
        }
      });
      const epoch = this.events.epochGen();
      if (!state) return { ok: true, epoch };
      const jobsDone = this.runs.jobsDone(input.runId);
      return {
        ok: true,
        epoch,
        inserted: !recorded,
        ...(jobsDone !== undefined && { jobsDone }),
      };
    });
  }

  /**
   * A run's state, which it reports after each change, with the jobs that
   * moved: recorded unless the repository has that state or a later one. It only updates a run the
   * repository holds (`recorded`), so a report that lands after the run was
   * forgotten brings nothing back. Refused as `registerRun` is.
   */
  reportRun(
    report: RunReport,
    news: RunNews = {},
  ): Promise<
    | {
        readonly ok: true;
        readonly recorded: boolean;
        /** Every job id up to it was told complete; absent for a run it does not hold. */
        readonly jobsDone?: number;
        /** The repository's restore generation: a new one may have lost what it was told. */
        readonly epoch: number;
      }
    | {
        readonly ok: false;
        readonly code: "repo_not_found" | "repo_transferring" | "repo_not_ready";
      }
  > {
    return this.#measured("reportRun", async () => {
      const state = validRunReport(report);
      const checked = validRunNews(news, state);
      const refused = this.#runRecordRefusal();
      if (refused) return refused;
      const recorded = this.git.context.storage.transactionSync(() => {
        const applied = this.runs.apply(state, checked);
        if (applied) this.#runReported(state);
        return applied;
      });
      this.#armOutbox();
      const jobsDone = this.runs.jobsDone(state.runId);
      return {
        ok: true,
        recorded,
        epoch: this.events.epochGen(),
        ...(jobsDone !== undefined && { jobsDone }),
      };
    });
  }

  /** A page of the CI runs matching `filter`, newest first; null once the repository is deleted. */
  listRuns(filter: RunFilter, before: string | null, limit: number) {
    return this.#measured("listRuns", () =>
      this.#refusesReads() ? null : this.runs.list(filter, before, limit),
    );
  }

  /** A page of the workflows with CI runs, by path; null once the repository is deleted. */
  listRunWorkflows(after: string, limit: number) {
    return this.#measured("listRunWorkflows", () =>
      this.#refusesReads() ? null : this.runs.workflows(after, limit),
    );
  }

  /**
   * Forgets a run retiring at the end of its retention, before it erases
   * itself: releases the concurrency scopes it holds or waits for (a pending
   * run is promoted) and deletes its receipts, signals and lease; ends an
   * approval still waiting as `expired`, so its pull request waits on
   * nothing; then deletes its record (no longer a garbage-collection root:
   * a collection is scheduled), its approval and its stored spec. Repeating
   * it changes nothing. Refused as `registerRun` is, so `repo_not_found`
   * means deleted.
   */
  forgetRun(input: { readonly runId: string }): Promise<
    | { readonly ok: true }
    | {
        readonly ok: false;
        readonly code: "repo_not_found" | "repo_transferring" | "repo_not_ready";
      }
  > {
    return this.#measured("forgetRun", async () => {
      if (!isUlid(input.runId)) throw new TypeError("invalid run id");
      const before = this.#runRecordRefusal();
      if (before) return before;
      this.git.context.metrics.count("do.request", { class: "ConcurrencyDO", method: "forgetRun" });
      await this.env.CONCURRENCY.getByName(this.#repoId()).forgetRun(input.runId);
      if (this.ciApprovals.waitingRun(input.runId)) {
        // The approvers the item is resolved for are read from a fresh ACL (else told later).
        await this.acl.pullForWrite();
        this.ciApprovals.settle(input.runId, "expired");
      }
      const after = this.#runRecordRefusal();
      if (after) return after;
      const storage = this.git.context.storage;
      const forgotten = storage.transactionSync(() => {
        const gone = storage.sql
          .exec<{ sha: string }>("DELETE FROM ci_runs WHERE run_id = ? RETURNING sha", input.runId)
          .toArray();
        const rows = gone.length;
        for (const { sha } of gone) this.checkExpiry.runForgotten(sha);
        this.ciApprovals.forget(input.runId);
        storage.sql.exec("DELETE FROM ci_run_specs WHERE run_id = ?", input.runId);
        return rows > 0;
      });
      if (forgotten) {
        // A collection under way snapshotted the run's commit as a root and keeps it: the next
        // one, asked for to run once that one ends, lets it go.
        if (inProgress(this.git, GC_JOB_ID)) collectLater(this.git);
        else scheduleGc(this.git, this.git.context.now() + this.maintenance.gcDelayMs);
      }
      return { ok: true };
    });
  }

  /**
   * Why a run's record cannot be written now. A repository still being
   * generated from its template refuses writes as not found, yet is not
   * deleted, and a restore can bring that state back under runs that exist:
   * runs ask here whether the repository is deleted, so it answers not ready.
   */
  #runRecordRefusal():
    | {
        readonly ok: false;
        readonly code: "repo_not_found" | "repo_transferring" | "repo_not_ready";
      }
    | undefined {
    const refused = this.#writeRefusal();
    if (refused?.code === "repo_not_found" && !this.#refusesReads())
      return { ok: false, code: "repo_not_ready" };
    if (refused) return { ok: false, code: refused.code as "repo_not_found" | "repo_transferring" };
    if (!this.events.hasIdentity()) return { ok: false, code: "repo_not_ready" };
    return undefined;
  }

  /** Whether garbage collection roots object `hex`: a ref names it, or a reflog entry within the retention. */
  #rooted(hex: string): boolean {
    const sql = this.git.context.storage.sql;
    const oid = oidFromHex(hex);
    if (sql.exec("SELECT 1 FROM refs WHERE oid = ? LIMIT 1", oid).toArray().length > 0) return true;
    return (
      sql
        .exec(
          "SELECT 1 FROM reflog WHERE at >= ? AND (old_oid = ? OR new_oid = ?) LIMIT 1",
          this.git.context.now() - this.maintenance.reflogRetentionMs,
          oid,
          oid,
        )
        .toArray().length > 0
    );
  }

  /**
   * A maintainer's approval of a held fork run (see `CiApprovals.approve`):
   * the binding to tell the run object, or why not.
   */
  approveRun(input: {
    readonly runId: string;
    readonly approver: string;
  }): Promise<ApproveRunAnswer> {
    return this.#measured("approveRun", async () => {
      const refused = this.#writeRefusal();
      if (refused) return { ok: false, code: "run_not_found" };
      return this.ciApprovals.approve(input.runId, input.approver);
    });
  }

  /**
   * A `workflow_dispatch` by API (see `CiTriggers.dispatch`): `key` is the
   * request's idempotency claim, or a fresh id for a request without a key;
   * `authorized`, the directory entry's owner and name generation the
   * request was authorized with.
   */
  dispatchWorkflow(input: {
    readonly file: string;
    readonly ref: string;
    readonly inputs: unknown;
    readonly actor: string;
    readonly agent?: string;
    readonly key: string;
    readonly authorized: { readonly ownerId: string; readonly nameGen: number };
  }): Promise<DispatchAnswer> {
    return this.#measured("dispatchWorkflow", () =>
      this.ciTriggers.dispatch({
        ...input,
        // Being generated, transferred or deleted, or without an identity yet: not now.
        refusal: () =>
          this.#writeRefusal() || !this.events.hasIdentity()
            ? { ok: false, code: "repo_not_ready" }
            : undefined,
      }),
    );
  }

  /**
   * For tests and the evidence run only (no route of fyrden-api reaches
   * it): fires the schedule entries due at `at`, then decides the inbox as
   * the alarm would. `at` may be later than this object's clock, so a test
   * fires a tick the alarm has not reached. Refused while the CI cutoff is
   * ahead of the clock: the tick's event would carry the clock's time, be
   * closed as before the cutoff, and its occurrence be lost.
   */
  ciScheduleTick(
    at: number,
  ): Promise<{ ok: true } | { ok: false; code: "ci_off" | "cutoff_ahead" }> {
    return this.#measured("ciScheduleTick", async () => {
      if (!runnersOn(this.env)) return { ok: false, code: "ci_off" };
      const since = this.#ciSince();
      if (since !== null && since > this.git.context.now()) {
        return { ok: false, code: "cutoff_ahead" };
      }
      await this.ciSchedules.fire(at);
      await this.git.jobs.runJob(
        CI_TRIGGERS_JOB,
        this.ciTriggers.handler(),
        this.git.memory,
        this.git.context.now() + ALARM_BUDGET_MS,
      );
      return { ok: true };
    });
  }

  /**
   * For tests and the evidence run only (no route of fyrden-api reaches
   * it): until called again with `null`, every read of the repository's
   * objects by the trigger inbox fails, as a store that cannot be reached
   * (`transient`, retried and counted) or a pack that cannot be decoded
   * (`fault`). Kept in this object's memory, so an eviction clears it.
   */
  ciTriggerFaults(mode: "transient" | "fault" | null): Promise<{ ok: true }> {
    return this.#measured("ciTriggerFaults", () => {
      if (mode !== null && mode !== "transient" && mode !== "fault")
        throw new Error(`unknown fault mode: ${String(mode)}`);
      const { beforeRead: _, ...hooks } = this.ciTriggers.hooks;
      this.ciTriggers.hooks =
        mode === null
          ? hooks
          : {
              ...hooks,
              beforeRead: () => {
                throw mode === "transient"
                  ? new Error("injected: the object store could not be reached")
                  : new PackError("bad-zlib", "injected: an entry's zlib stream is corrupt");
              },
            };
      return { ok: true as const };
    });
  }

  /**
   * For tests and the evidence run only (no route of fyrden-api reaches
   * it): makes every pending inbox event due, as its retry deadline passing
   * would, decides the inbox once as the alarm would, and answers the inbox
   * and the schedule entries. A retry moves its event's deadline past now,
   * so each event is normally evaluated once a call; one whose backoff
   * passes while the call still runs may be evaluated again, so callers
   * check attempts as they find them.
   */
  ciTriggersNow(): Promise<
    | {
        ok: true;
        events: {
          id: number;
          kind: string;
          state: string;
          outcome: string | null;
          attempts: number;
          faults: number;
        }[];
        schedules: {
          workflow_path: string;
          cron: string;
          actor_id: string;
          disabled: string | null;
        }[];
      }
    | { ok: false; code: "ci_off" }
  > {
    return this.#measured("ciTriggersNow", async () => {
      if (!runnersOn(this.env)) return { ok: false as const, code: "ci_off" as const };
      const sql = this.git.context.storage.sql;
      const now = this.git.context.now();
      sql.exec(
        "UPDATE ci_events SET next_at = ? WHERE state = 'pending' AND next_at > ?",
        now,
        now,
      );
      await this.git.jobs.runJob(
        CI_TRIGGERS_JOB,
        this.ciTriggers.handler(),
        this.git.memory,
        now + ALARM_BUDGET_MS,
      );
      return {
        ok: true as const,
        events: sql
          .exec<{
            id: number;
            kind: string;
            state: string;
            outcome: string | null;
            attempts: number;
            faults: number;
          }>("SELECT id, kind, state, outcome, attempts, faults FROM ci_events ORDER BY id")
          .toArray()
          .map((row) => ({ ...row })),
        schedules: sql
          .exec<{
            workflow_path: string;
            cron: string;
            actor_id: string;
            disabled: string | null;
          }>(
            "SELECT workflow_path, cron, actor_id, disabled FROM ci_schedules ORDER BY workflow_path, cron",
          )
          .toArray()
          .map((row) => ({ ...row })),
      };
    });
  }

  /** A held run ended unapproved (cancelled, expired): told by its run object (see `CiApprovals.settle`). */
  settleApproval(input: {
    readonly runId: string;
    readonly outcome: "cancelled" | "expired";
  }): Promise<SettleAnswer> {
    return this.#measured("settleApproval", async () => {
      const refused = this.#writeRefusal();
      if (refused) throw new Error(`${refused.code}: ${refused.error}`);
      // The approvers the item is resolved for are read from a fresh ACL (else told later).
      await this.acl.pullForWrite();
      return this.ciApprovals.settle(input.runId, input.outcome);
    });
  }

  acquireConcurrency(requests: readonly ConcurrencyRequest[]) {
    return this.#ciChange("acquireConcurrency", "acquire", (coordinator) =>
      coordinator.acquire(requests),
    );
  }

  concurrencyStatus(scopes: readonly { group: string; runId: string; ownerKey: string }[]) {
    return this.#ciChange("concurrencyStatus", "status", (coordinator) =>
      coordinator.status(scopes),
    );
  }

  renewConcurrency(runId: string, scopes: readonly RenewScope[]) {
    return this.#ciChange("renewConcurrency", "renew", (coordinator) =>
      coordinator.renew(runId, scopes),
    );
  }

  releaseConcurrency(
    items: readonly { group: string; runId: string; ownerKey: string; generation?: number }[],
  ) {
    return this.#ciChange("releaseConcurrency", "release", (coordinator) =>
      coordinator.release(items),
    );
  }

  #ciChange<R>(
    method: string,
    coordinatorMethod: string,
    change: (coordinator: DurableObjectStub<ConcurrencyDO>) => Promise<R>,
  ): Promise<R> {
    return this.#measured(method, async () => {
      const refused = this.#writeRefusal();
      if (refused) throw new Error(`${refused.code}: ${refused.error}`);
      const legacy = this.git.context.storage.sql
        .exec<{ present: number }>(
          `SELECT EXISTS (
           SELECT 1 FROM concurrency_groups
           UNION ALL SELECT 1 FROM concurrency_receipts
           UNION ALL SELECT 1 FROM concurrency_signals
           UNION ALL SELECT 1 FROM concurrency_leases
         ) AS present`,
        )
        .one().present;
      if (legacy)
        throw new Error(
          "ci_concurrency_upgrade_required: legacy grant state must be retired before using the coordinator",
        );
      this.git.context.metrics.count("do.request", {
        class: "ConcurrencyDO",
        method: coordinatorMethod,
      });
      return change(this.env.CONCURRENCY.getByName(this.#repoId()));
    });
  }

  /** Starts check attempts of Fyrden's runs on `sha` (see `RepoChecks.startCheckAttempts`). */
  startCheckAttempts(sha: string, items: readonly CheckStart[]) {
    return this.#checkChange("startCheckAttempts", () =>
      this.checks.startCheckAttempts(sha, items),
    );
  }

  /** Applies a batch of Fyrden's runs' check updates (see `RepoChecks.recordCheckUpdates`). */
  recordCheckUpdates(updates: readonly CheckUpdate[]) {
    return this.#checkChange("recordCheckUpdates", () => this.checks.recordCheckUpdates(updates));
  }

  /**
   * A change Fyrden's runs make, with no caller to check: refused, by
   * throwing, when the repository takes no changes (deleted, transferring).
   */
  #checkChange<R>(method: string, change: () => R): Promise<R> {
    return this.#measured(method, async () => {
      // Who may hear of a failure, brought up to date before the change (which does not await).
      await this.feed.prepare();
      const refused = this.#writeRefusal();
      if (refused) throw new Error(`${refused.code}: ${refused.error}`);
      if (!this.events.hasIdentity())
        throw new Error("repo_not_ready: the repository has no identity yet");
      const result = change();
      this.#armOutbox();
      return result;
    });
  }

  /** Creates a release; one published peels its tag first, and writes nothing until the recheck. */
  createRelease(input: Parameters<RepoReleases["create"]>[0], actor: RefActor) {
    return this.#pullChange(
      "createRelease",
      actor,
      (caller, prepared) => this.#withIdentity(() => this.releases.create(input, caller, prepared)),
      input.draft ? undefined : () => this.#peeledTag(input.tagName),
    );
  }

  /** Changes a release; `draft: false` on a draft peels its tag first. */
  updateRelease(
    id: number,
    patch: Parameters<RepoReleases["update"]>[1],
    actor: RefActor,
    expected?: number,
  ) {
    return this.#pullChange(
      "updateRelease",
      actor,
      (caller, prepared) =>
        this.#withIdentity(() => this.releases.update(id, patch, caller, prepared, expected)),
      async () => {
        const current = this.releases.get(id);
        return patch.draft === false && current?.draft
          ? this.#peeledTag(patch.tagName ?? current.tagName)
          : undefined;
      },
    );
  }

  /** Deletes a release; its tag stays. */
  deleteRelease(id: number, actor: RefActor) {
    return this.#pullChange("deleteRelease", actor, (caller) =>
      this.#withIdentity(() => this.releases.delete(id, caller)),
    );
  }

  /**
   * Begins an upload session: its multipart upload is created first, as
   * the change's preparation, and recorded only if the release, the name
   * and the session count still allow once the change runs; otherwise it
   * is aborted, best effort.
   */
  async beginReleaseAsset(
    input: Parameters<RepoReleaseAssets["begin"]>[0],
    actor: RefActor & { readonly tokenId: string },
  ): Promise<UploadAnswer> {
    if (this.#closed) return assetRefusal("repo_not_found");
    let created: { objectId: string; multipartId: string } | undefined;
    try {
      const result = await this.#pullChange(
        "beginReleaseAsset",
        actor,
        (caller, prepared: AssetFailure | { objectId: string; multipartId: string }) => {
          if ("ok" in prepared) return prepared;
          const answer = this.releaseAssets.begin(
            input,
            this.#assetCaller(caller, actor),
            prepared,
          );
          if (answer.ok) created = undefined;
          return answer;
        },
        async () => {
          const refused = this.#captureRefusal();
          if (refused) return { ok: false as const, ...refused };
          const early = this.releaseAssets.beginRefusal(input);
          if (early) return early;
          created = await this.releaseAssets.createUpload();
          return created;
        },
      );
      return "status" in result || result.ok ? result : assetRefusal(result.code);
    } finally {
      if (created) await this.releaseAssets.dropUpload(created);
    }
  }

  #assetCaller(caller: PullCaller, actor: RefActor & { readonly tokenId: string }): AssetCaller {
    return {
      principal: actor.principal,
      tokenId: actor.tokenId,
      grantId: actor.grantId ?? null,
      writes: () => caller.role !== null && atLeast(caller.role, "write"),
    };
  }

  /** Where a part of a session goes, if it takes the part now: a read. */
  async releaseAssetPartTarget(
    uploadId: string,
    caller: SessionHolder,
    part: number,
    length: number,
  ) {
    return this.#measured("releaseAssetPartTarget", async () => {
      await this.checkEpoch();
      return this.releaseAssets.partTarget(uploadId, caller, part, length);
    });
  }

  async releaseAssetUpload(uploadId: string, caller: SessionHolder): Promise<UploadAnswer> {
    return this.#measured("releaseAssetUpload", async () => {
      await this.checkEpoch();
      return this.releaseAssets.view(uploadId, caller);
    });
  }

  /**
   * Completes a session (see `RepoReleaseAssets.complete`): `decision` is
   * the token's check on the primary, and the caller's role is read again,
   * with no await, before the outcome.
   */
  completeReleaseAsset(input: {
    readonly uploadId: string;
    readonly actor: RefActor & { readonly tokenId: string };
    readonly parts: readonly { readonly partNumber: number; readonly etag: string }[];
    readonly decision: PushDecision;
  }): Promise<UploadAnswer> {
    return this.#measured("completeReleaseAsset", async () => {
      await this.checkEpoch();
      const { actor } = input;
      // The owner generation the roles are pulled under: a transfer landing after drops them.
      const ownerGen = this.events.account()?.ownerGen;
      const ceilings = await this.#authority.rolesPulled(actor.principal, actor.grantId ?? null);
      return this.releaseAssets.complete({
        uploadId: input.uploadId,
        parts: input.parts,
        decision: input.decision,
        caller: {
          principal: actor.principal,
          tokenId: actor.tokenId,
          grantId: actor.grantId ?? null,
          writes: () => {
            const role = this.#authority.roleNow(actor.principal, ceilings);
            return role !== null && atLeast(role, "write");
          },
          moved: () => this.events.account()?.ownerGen !== ownerGen,
        },
      });
    });
  }

  abortReleaseAsset(uploadId: string, caller: SessionHolder): Promise<UploadAnswer> {
    return this.#measured("abortReleaseAsset", async () => {
      await this.checkEpoch();
      return this.releaseAssets.abort(uploadId, caller);
    });
  }

  /** One asset; null when the repository is gone. */
  getReleaseAsset(id: number) {
    return this.#measured("getReleaseAsset", () =>
      this.#refusesReads() ? null : (this.releaseAssets.get(id) ?? undefined),
    );
  }

  /** Deletes an asset; its object is retained for 30 days. */
  deleteReleaseAsset(id: number, actor: RefActor) {
    return this.#pullChange("deleteReleaseAsset", actor, (caller) => {
      return this.#withIdentity(() =>
        caller.role === null || !atLeast(caller.role, "write")
          ? assetRefusal("forbidden")
          : this.releaseAssets.deleteAsset(id, caller.actor),
      );
    });
  }

  /** What is retained; null when the repository is gone. */
  retainedReleaseAssets() {
    return this.#measured("retainedReleaseAssets", () =>
      this.#refusesReads() ? null : this.releaseAssets.retained(),
    );
  }

  /** Purges every object retained before now, past the restore fence (an admin). */
  purgeRetainedAssets(actor: RefActor) {
    return this.#pullChange("purgeRetainedAssets", actor, (caller) => {
      return this.#withIdentity(() =>
        caller.role === null || !atLeast(caller.role, "admin")
          ? assetRefusal("forbidden")
          : this.releaseAssets.purgeEarly(caller.actor),
      );
    });
  }

  /** The stops of the repository's maintenance (`maintenanceStops`), each with the restore generation; null when it is gone. */
  maintenanceStops() {
    return this.#measured("maintenanceStops", async () => {
      await this.#epochFirst();
      if (this.#refusesReads()) return null;
      const epoch = this.events.epochGen();
      return maintenanceStops(this.git).map((s) => ({ ...s, epoch }));
    });
  }

  /**
   * Clears the maintenance stop `stop` of `job` (an admin) listed in restore
   * generation `epoch`; the clear and its audit entry commit together.
   */
  clearMaintenanceStop(job: MaintenanceJobId, stop: number, epoch: number, actor: RefActor) {
    return this.#pullChange("clearMaintenanceStop", actor, (caller) =>
      this.#withIdentity(() => {
        if (caller.role === null || !atLeast(caller.role, "admin"))
          return { ok: false as const, code: "forbidden" as const };
        if (epoch !== this.events.epochGen())
          return { ok: false as const, code: "stop_changed" as const };
        return this.git.context.storage.transactionSync(() => {
          const outcome = clearMaintenanceStop(this.git, job, stop);
          if (outcome !== "cleared") return { ok: false as const, code: outcome };
          this.events.auditChange("maintenance.clear_stop", caller.actor, { job, stop, epoch });
          return { ok: true as const };
        });
      }),
    );
  }

  /**
   * An asset to download, by its release's tag and its folded name, from
   * rows alone; null when the repository is gone, undefined for none.
   */
  releaseAssetForDownload(tag: string, fold: string) {
    return this.#measured("releaseAssetForDownload", async () => {
      await this.#epochFirst();
      if (this.#refusesReads()) return null;
      const release = this.releases.byTag(tag);
      const asset = release && this.releaseAssets.byName(release.id, fold);
      return release && asset ? { draft: release.draft, asset } : undefined;
    });
  }

  /**
   * For the repository's deletion: its upload sessions settled, so no
   * object can appear once its asset keys are listed and deleted (see
   * `RepoReleaseAssets.settle`).
   */
  settleReleaseUploads(): Promise<"more" | "wait" | "settled"> {
    // Erased (or being erased) here, by a run of the deletion before it was reopened: no session
    // is left to complete anything.
    if (this.#closed) return Promise.resolve("settled");
    return this.#measured("settleReleaseUploads", async () => {
      await this.#epochFirst();
      return this.releaseAssets.settle();
    });
  }

  /** For a transfer's arrival: the release assets' total, under a tuple of its own. */
  releaseAssetUsage() {
    return this.#measured("releaseAssetUsage", async () => {
      await this.checkEpoch();
      return this.releaseAssets.usage();
    });
  }

  async #peeledTag(tag: string): Promise<PreparedTag> {
    const browse = new RepoBrowse({ git: this.git, memoryBlocks: this.#memoryBlocks() });
    try {
      return await browse.tagTarget(tag);
    } finally {
      browse.close();
    }
  }

  /** A page of the repository's milestones (see `RepoSubjectMeta.milestones`); null when gone. */
  listMilestones(query: MilestoneQuery) {
    return this.#measured("listMilestones", () =>
      this.#refusesReads() ? null : this.subjectMeta.milestones(query),
    );
  }

  /** One milestone; null when gone, undefined for none. */
  getMilestone(number: number) {
    return this.#measured("getMilestone", () =>
      this.#refusesReads() ? null : this.subjectMeta.milestone(number),
    );
  }

  createMilestone(input: Parameters<RepoSubjectMeta["createMilestone"]>[0], actor: RefActor) {
    return this.#pullChange("createMilestone", actor, (caller) =>
      this.#withIdentity(() => this.subjectMeta.createMilestone(input, caller)),
    );
  }

  updateMilestone(
    number: number,
    patch: Parameters<RepoSubjectMeta["updateMilestone"]>[1],
    actor: RefActor,
  ) {
    return this.#updateMilestone(undefined, number, patch, actor);
  }

  /** As `updateMilestone`, only while the milestone is still at `expected` (see `changeIssueAt`). */
  updateMilestoneAt(
    expected: number,
    number: number,
    patch: Parameters<RepoSubjectMeta["updateMilestone"]>[1],
    actor: RefActor,
  ) {
    return this.#updateMilestone(expected, number, patch, actor);
  }

  #updateMilestone(
    expected: number | undefined,
    number: number,
    patch: Parameters<RepoSubjectMeta["updateMilestone"]>[1],
    actor: RefActor,
  ) {
    return this.#pullChange("updateMilestone", actor, (caller) =>
      this.#withIdentity(() => {
        const current = this.subjectMeta.milestone(number);
        if (expected !== undefined && current && current.version !== expected)
          return { ok: false as const, code: "stale" as const, version: current.version };
        return this.subjectMeta.updateMilestone(number, patch, caller);
      }),
    );
  }

  deleteMilestone(number: number, actor: RefActor) {
    return this.#pullChange("deleteMilestone", actor, (caller) =>
      this.#withIdentity(() => this.subjectMeta.deleteMilestone(number, caller)),
    );
  }

  /** A change that records events, refused for an object from before identities (it has none to record them with). */
  #withIdentity<R>(change: () => R): R | { ok: false; code: "repo_not_ready" } {
    return this.events.hasIdentity() ? change() : { ok: false, code: "repo_not_ready" };
  }

  /** Before a change: the ceilings of the principals it assigns (an agent is capped by its owners). */
  async #assigneeCeilings(meta: MetaInput): Promise<Map<string, string[]>> {
    const ceilings = new Map<string, string[]>();
    const op = meta.assignees;
    if (!op || "remove" in op) return ceilings;
    for (const id of new Set("add" in op ? op.add : op.set))
      ceilings.set(id, await this.#authority.rolesPulled(id, null));
    return ceilings;
  }

  /** In the change: what `meta` asks, each assignee with its root identity and role now. */
  #metaPatch(meta: MetaInput, ceilings: ReadonlyMap<string, readonly string[]>): MetaPatch {
    const op = meta.assignees;
    const assignee = (id: string): Assignee => {
      const owners = [...(ceilings.get(id) ?? [])];
      return {
        id,
        root: rootIdentity({ principalId: id, grantId: null, ceilingIds: owners }),
        role: this.#authority.roleNow(id, owners),
      };
    };
    return {
      ...(meta.labels && { labels: meta.labels }),
      ...(op && {
        assignees:
          "remove" in op
            ? { remove: op.remove }
            : "add" in op
              ? { add: op.add.map(assignee) }
              : { set: op.set.map(assignee) },
      }),
      ...(meta.milestone !== undefined && { milestone: meta.milestone }),
    };
  }

  setConversationLock(
    number: number,
    lock: { readonly locked: boolean; readonly reason: LockReason | null },
    actor: RefActor,
    kinds: readonly SubjectKind[],
  ) {
    return this.#pullChange("setConversationLock", actor, (caller) =>
      this.issues.setLock(number, lock, caller, kinds),
    );
  }

  /** Deletes an issue for good (admin). */
  deleteIssue(number: number, actor: RefActor) {
    return this.#pullChange("deleteIssue", actor, (caller) => this.issues.delete(number, caller));
  }

  /**
   * Requests reviews of principals and of teams of the repository's
   * organization (by slug), each one's access checked here (see `PullDiscussion`).
   */
  requestReviewers(
    number: number,
    reviewerIds: readonly string[],
    actor: RefActor,
    teamSlugs: readonly string[] = [],
  ) {
    return this.#discussion.requestReviewers(number, reviewerIds, actor, teamSlugs);
  }

  /**
   * As `requestReviewers`, its teams only of `teamAccount` (the account the
   * request resolved): when the repository belongs to another now, nothing
   * is asked. A method of its own: an earlier object (while a deploy rolls
   * out) refuses it rather than ask the teams unchecked.
   */
  requestReviewersOwnedBy(
    number: number,
    reviewerIds: readonly string[],
    actor: RefActor,
    teamSlugs: readonly string[],
    teamAccount: string,
  ) {
    return this.#discussion.requestReviewers(number, reviewerIds, actor, teamSlugs, teamAccount);
  }

  /** Withdraws review requests of principals and of teams (by the slugs they were asked by). */
  removeRequestedReviewers(
    number: number,
    reviewerIds: readonly string[],
    actor: RefActor,
    teamSlugs: readonly string[] = [],
  ) {
    return this.#discussion.removeRequestedReviewers(number, reviewerIds, actor, teamSlugs);
  }

  /**
   * As `removeRequestedReviewers`, teams named by id too. A method of its
   * own: an earlier object (while a deploy rolls out) refuses it rather
   * than ignore the ids it does not know.
   */
  removeRequestedReviewersById(
    number: number,
    reviewerIds: readonly string[],
    actor: RefActor,
    teamSlugs: readonly string[],
    teamIds: readonly string[],
  ) {
    return this.#discussion.removeRequestedReviewers(
      number,
      reviewerIds,
      actor,
      teamSlugs,
      teamIds,
    );
  }

  /**
   * A pull request's diff comments, oldest first, with what its diff
   * compares now (whether each is outdated); null when the repository is
   * gone, undefined without the pull request.
   */
  listReviewComments(number: number, after: number, limit: number) {
    return this.#measured("listReviewComments", async () =>
      this.#refusesReads() ? null : this.#discussion.reviewComments(number, after, limit),
    );
  }

  /** One diff comment, with what its pull request's diff compares now; null when the repository is gone. */
  getReviewComment(id: number) {
    return this.#measured("getReviewComment", async () =>
      this.#refusesReads() ? null : this.#discussion.reviewComment(id),
    );
  }

  /** A pull request's threads, oldest first, as `listReviewComments`. */
  listReviewThreads(number: number, after: number, limit: number) {
    return this.#measured("listReviewThreads", async () =>
      this.#refusesReads() ? null : this.#discussion.threads(number, after, limit),
    );
  }

  /** Starts a thread on a pull request's diff, at an anchor checked against the file it names. */
  createReviewComment(number: number, input: NewReviewComment, actor: RefActor) {
    return this.#discussion.createReviewComment(number, input, actor);
  }

  /** Replies in the thread of comment `to`. */
  replyReviewComment(number: number, to: number, body: string, actor: RefActor) {
    return this.#discussion.replyReviewComment(number, to, body, actor);
  }

  editReviewComment(id: number, body: string, actor: RefActor) {
    return this.#discussion.editReviewComment(id, body, actor);
  }

  resolveReviewThread(number: number, threadId: number, resolved: boolean, actor: RefActor) {
    return this.#discussion.resolveReviewThread(number, threadId, resolved, actor);
  }

  deleteReviewComment(id: number, actor: RefActor) {
    return this.#pullChange("deleteReviewComment", actor, (caller) =>
      this.reviewComments.delete(id, caller),
    );
  }

  /** Who wrote the diff comments `ids` (missing ones left out): a suggestion's author is credited. */
  reviewCommentAuthors(ids: readonly number[]) {
    return this.#measured("reviewCommentAuthors", () => {
      if (this.#refusesReads()) return null;
      return ids.flatMap((id) => {
        const comment = this.reviewComments.get(id);
        return comment ? [{ id, authorId: comment.authorId }] : [];
      });
    });
  }

  /** Applies diff comments' suggestions to a pull request's head branch as one commit. */
  applySuggestions(
    input: ApplySuggestionsInput,
    actor: RefActor,
  ): Promise<
    Browsed<
      FileWriteResult & { readonly paths: readonly string[]; readonly threadsResolved: boolean }
    >
  > {
    return this.#measured("applySuggestions", () =>
      this.#headWrites.applySuggestions(input, actor),
    );
  }

  /** The conflicts of merging an open pull request's base branch into its head. */
  /**
   * The required checks of a pull request's base branch, judged on its
   * head; undefined for no such pull request, null once the repository is
   * gone.
   */
  requiredChecks(number: number) {
    return this.#measured("requiredChecks", () => {
      if (this.#refusesReads()) return null;
      const pull = this.pulls.get(number);
      return pull ? this.#authority.pullRequiredChecks(pull) : undefined;
    });
  }

  /**
   * A pull request's readiness snapshot, with its required checks and
   * failing CI jobs only for the `sections` the caller may read; undefined
   * for no such pull request, null once the repository is gone.
   */
  pullStatus(number: number, sections: PullStatusSections) {
    return this.#measured("pullStatus", async () =>
      this.#refusesReads() ? null : this.#pullStatus.read(number, sections, undefined, "read"),
    );
  }

  /** A page of the repository's audit log, newest first; null once the repository is gone. */
  auditLog(query: AuditLogQuery) {
    return this.#measured("auditLog", async () =>
      this.#refusesReads()
        ? null
        : readAuditLog(this.ctx.storage, this.events.epochGen(), query, this.git.context.now()),
    );
  }

  pullConflicts(number: number): Promise<Browsed<ConflictsView>> {
    return this.#measured("pullConflicts", async () =>
      this.#refusesReads()
        ? fail(404, "repo_not_found", REPO_DELETED)
        : this.#headWrites.conflicts(number),
    );
  }

  /** Resolves an open pull request's conflicts with its base branch, on its head branch. */
  resolvePullConflicts(
    input: ResolveConflictsInput,
    actor: RefActor,
  ): Promise<Browsed<MergedIntoHead>> {
    return this.#measured("resolvePullConflicts", () =>
      this.#headWrites.resolveConflicts(input, actor),
    );
  }

  /** Brings an open pull request's head branch up to date with its base branch. */
  updatePullBranch(input: UpdateBranchInput, actor: RefActor): Promise<Browsed<MergedIntoHead>> {
    return this.#measured("updatePullBranch", () => this.#headWrites.updateBranch(input, actor));
  }

  /**
   * Runs a change of pull requests or reviews for `actor`, as one measured
   * invocation (a deletion waits for it): its ceilings and root identity
   * and anything `prepare` reads are worked out first, then, with no await
   * before `change`, whether the repository takes changes and the caller's
   * role now.
   */
  #pullChange<R, P = undefined, L = undefined>(
    method: string,
    actor: RefActor,
    change: (caller: PullCaller, prepared: P, last: L) => R,
    prepare?: () => Promise<P>,
    /** Texts the change writes, whose mentions its activity-feed entries name. */
    texts: readonly (string | null | undefined)[] = [],
    /** Read after everything else, right before the change (its answer goes to `change`). */
    last?: () => Promise<L>,
  ): Promise<R | { ok: false; code: PullChangeRefusal }> {
    return this.#measured(method, async () => {
      await this.checkEpoch();
      const ceilings = await this.#authority.rolesPulled(actor.principal, actor.grantId ?? null);
      const root = rootIdentity({
        principalId: actor.principal,
        grantId: actor.grantId ?? null,
        ceilingIds: ceilings,
      });
      const prepared = (prepare ? await prepare() : undefined) as P;
      const mentioned = await this.feed.prepare(texts);
      await this.changeHooks.beforeChange?.(method);
      const lastly = (last ? await last() : undefined) as L;
      const refused = this.#captureRefusal();
      if (refused) return { ok: false as const, code: refused.code as PullChangeRefusal };
      const role = this.#authority.roleNow(actor.principal, ceilings);
      if (role === null) return { ok: false as const, code: "access_lost" as const };
      const result = this.feed.within({ root, role, mentioned }, () =>
        change({ actor, root, role }, prepared, lastly),
      );
      this.#armOutbox();
      this.#ensureAuditArchive();
      return result;
    });
  }

  /**
   * A transfer's first step: no change is taken from here on (pushes,
   * writes, settings, rulesets) until it lands or is called off. Refused
   * unless the repository still belongs to `from`.
   */
  freezeForTransfer(transfer: {
    readonly transferId: string;
    readonly from: string;
    readonly to: string;
  }): Promise<
    | { ok: true }
    | {
        ok: false;
        code:
          | "repo_deleted"
          | "other_transfer"
          | "not_owner"
          | "no_identity"
          | "ended"
          | "generating"
          | "repo_exporting";
      }
  > {
    return this.#measured("freezeForTransfer", async () => {
      await this.checkEpoch();
      // Not while its generation from a template may still finish or fail (and delete it).
      if (this.#generation.templateId() !== undefined && !this.events.isTransferring())
        return { ok: false as const, code: "generating" as const };
      // Not while an export captures it: the transfer tries again once the fence ends.
      if (this.#exportFenced() && !this.events.isTransferring())
        return { ok: false as const, code: "repo_exporting" as const };
      const frozen = this.events.freezeForTransfer(transfer);
      if (frozen === "frozen" || frozen === "landed") return { ok: true as const };
      return {
        ok: false as const,
        code: frozen === "deleted" ? ("repo_deleted" as const) : frozen,
      };
    });
  }

  /** Transfer `transferId` called off: the repository takes changes again. */
  unfreezeTransfer(transferId: string): void {
    this.events.unfreezeTransfer(transferId);
    // Team requests are settled or checked by nothing while it moves: what was left resumes.
    this.#scheduleReviewTeams();
  }

  /** The owner generation transfer `transferId` lands the repository in (for the read model's fence). */
  transferGeneration(transferId: string): number {
    return this.events.transferGeneration(transferId);
  }

  /**
   * A transfer's last step here: the repository belongs to `to` under its
   * new name, in a new owner generation; its ACL snapshot is pulled from
   * the new account. Returns the owner generation.
   */
  completeTransfer(
    to: {
      readonly transferId: string;
      readonly ownerId: string;
      readonly name: string;
      readonly nameGen: number;
    },
    actor: JobActor | string | null,
  ): Promise<number> {
    return this.#measured("completeTransfer", async () => {
      await this.checkEpoch();
      // Its release assets' total is told to the new account afresh: what the arrival took may
      // have fallen since (a session ended), and the old account no longer takes statements.
      const { ownerGen, changed } = this.events.completeTransfer(to, actor, () =>
        this.releaseAssets.landed(),
      );
      // Only when it moved: the old account's snapshot and floor mean nothing now, nor its
      // teams' review requests (settled by a job).
      if (changed) {
        this.acl.reset();
        this.#scheduleReviewTeams();
        // Its code owners qualify by the new account's access: asked of or taken back again.
        this.ctx.storage.transactionSync(() => this.#codeOwnerRequests.queueAll());
        this.#armOutbox();
        this.#ensureAuditArchive();
      }
      return ownerGen;
    });
  }

  /** The receive-pack ref advertisement (protocol v0, or v1 with its version line). */
  receivePackAdvertisement(version: 0 | 1): Promise<Uint8Array> {
    return this.#measured("receivePackAdvertisement", () =>
      receivePackAdvertisement(this.git, version),
    );
  }

  /**
   * Plans a protocol v2 `fetch`: the response as literal pkt-lines and
   * stored objects, which stay read-leased until `releaseFetchLease`.
   * Refusals and failures are returned as values (an `ERR` message).
   */
  async planFetch(request: FetchPlanRequest): Promise<FetchPlanReply> {
    const memoryBlocks = this.#memoryBlocks();
    return this.#measured("planFetch", async () => {
      if (request.publicGen !== undefined) await this.checkEpoch();
      return answerFetchPlan(
        {
          git: this.git,
          memoryBlocks,
          ownedAsGranted: (grant) => this.events.ownedAsGranted(grant),
          publicGeneration: () => this.#publicGeneration(),
        },
        request,
      );
    });
  }

  /**
   * The object check: whether a commit, a path of a commit, or a diff may
   * be shown through this repository, from its own verified commits.
   * Callers get an `ObjectGrant` from it with `ObjectGrant.authorize`
   * after the access check, and only then consult a response cache.
   */
  async objectAccess(request: ObjectAccessRequest): Promise<ObjectAccessAnswer> {
    const memoryBlocks = this.#memoryBlocks();
    return this.#measured("objectAccess", () =>
      checkObjectAccess({ git: this.git, memoryBlocks }, request),
    );
  }

  /** One browse request, its reader released when it ends. */
  #browse<R>(
    method: string,
    use: (browse: RepoBrowse) => R | Promise<R>,
    policy?: Partial<BrowsePolicy>,
  ): Promise<R> {
    return this.#measured(method, () => this.#withBrowse(use, policy));
  }

  async #withBrowse<R>(
    use: (browse: RepoBrowse) => R | Promise<R>,
    policy?: Partial<BrowsePolicy>,
  ): Promise<R> {
    const browse = new RepoBrowse({
      git: this.git,
      memoryBlocks: this.#memoryBlocks(),
      ...(policy && { policy }),
    });
    try {
      return await use(browse);
    } finally {
      browse.close();
    }
  }

  /** The repository's branches after `after`, by name. */
  browseBranches(after: string, limit: number): Promise<BranchView[]> {
    return this.#browse("browseBranches", (b) => {
      const branches = b.branches(after, limit);
      const protection = this.protectedBranches(branches.map((branch) => branch.name));
      return branches.map((branch, i) => ({ ...branch, protected: protection[i] ?? false }));
    });
  }

  browseBranch(name: string): Promise<Browsed<BranchView>> {
    return this.#browse("browseBranch", (b) => {
      const found = b.branch(name);
      if (!found.ok) return found;
      const [isProtected] = this.protectedBranches([found.value.name]);
      return { ok: true, value: { ...found.value, protected: isProtected ?? false } };
    });
  }

  /** The repository's tags after `after`, by name, peeled to commits. */
  browseTags(after: string, limit: number): Promise<Browsed<TagPage>> {
    return this.#browse("browseTags", (b) => b.tags(after, limit));
  }

  browseCommit(ref: string | undefined): Promise<Browsed<CommitView>> {
    return this.#browse("browseCommit", (b) => b.commit(ref));
  }

  browseLog(input: LogInput): Promise<Browsed<LogView>> {
    return this.#browse("browseLog", (b) => b.log(input));
  }

  browseCompare(base: string, head: string): Promise<Browsed<CompareView>> {
    return this.#browse("browseCompare", (b) => b.compare(base, head));
  }

  listCommitFiles(ref: string, from: DiffFilesCursor | null, limit: number) {
    return this.#browse("listCommitFiles", async (browse) =>
      this.#refusesReads()
        ? fail(404, "repo_not_found", REPO_DELETED)
        : commitFilesListing(browse, this.git.commitGraph, this.changeLists, { ref, from, limit }),
    );
  }

  listCompareFiles(base: string, head: string, from: DiffFilesCursor | null, limit: number) {
    return this.#browse("listCompareFiles", async (browse) =>
      this.#refusesReads()
        ? fail(404, "repo_not_found", REPO_DELETED)
        : compareFilesListing(browse, this.git.commitGraph, this.changeLists, {
            base,
            head,
            from,
            limit,
          }),
    );
  }

  /** What a write this object makes itself needs (file writes, generation from a template). */
  async #writeDeps(): Promise<FileWriteDeps> {
    // The commits it makes are signed with the platform's key, when one is set.
    const signer = await platformSigner(this.env);
    return { ...this.#unsignedWriteDeps(), ...(signer && { signer }) };
  }

  #unsignedWriteDeps(): FileWriteDeps {
    return {
      git: this.git,
      push: this.#push(),
      db: this.env.DIRECTORY,
      memoryBlocks: this.#memoryBlocks(),
      metrics: this.git.context.metrics,
      writerRole: (principalId) => this.acl.roleOf(principalId, "write"),
      precheck: (principal, updates, grantId) =>
        this.#authority.precheckUpdates(principal, updates, grantId),
    };
  }

  /**
   * Writes files as one commit on a branch, through the push path (see
   * `writeFiles`): the Worker has checked `contents:write`; the token is
   * checked again at the commit point.
   */
  writeFiles(input: FileWriteInput): Promise<Browsed<FileWriteResult>> {
    const refused = this.#captureRefusal();
    if (refused) return Promise.resolve(fail(refused.status, refused.code, refused.error));
    return this.#measured("writeFiles", async () => {
      // Its commit needs the restore generation taken (a cold instance has not yet).
      await this.checkEpoch();
      return writeFiles(await this.#writeDeps(), input);
    });
  }

  /**
   * Creates or deletes a branch or tag through the push path (see
   * `writeRef`): the Worker has checked `contents:write`; the token is
   * checked again at the commit point.
   */
  writeRef(input: RefWriteInput): Promise<Browsed<RefWriteResult>> {
    const refused = this.#captureRefusal();
    if (refused) return Promise.resolve(fail(refused.status, refused.code, refused.error));
    return this.#measured("writeRef", async () => {
      await this.checkEpoch();
      return writeRef(this.#unsignedWriteDeps(), input);
    });
  }

  /** The trees and files of the default branch, for a repository generated from this one. */
  templateTree(): Promise<Browsed<TemplateTree>> {
    // Called by id (a generation's source): what the restore generation says decides.
    if (this.#gone()) return Promise.resolve(fail(404, "repo_not_found", REPO_DELETED));
    return this.#browse("templateTree", (b) =>
      this.#refusesReads() ? fail(404, "repo_not_found", REPO_DELETED) : templateTree(b),
    );
  }

  /**
   * Makes this new repository's first commit from the template it is
   * generated from (see `writeTemplate`): the Worker has checked that the
   * caller may read the template and write here; the token is checked
   * again at the commit point. Until it succeeds, the repository takes no
   * other write.
   */
  async generateFrom(
    input: TemplateWriteInput,
  ): Promise<Browsed<{ branch: string; commit: string }>> {
    const template = await this.#generation.template();
    if (!template.ok) return template;
    return this.#measured("generateFrom", () => this.#generation.write(input, template.value));
  }

  /**
   * Settles a generation its request could not confirm (see
   * `TemplateGeneration.abandon`).
   */
  abandonGeneration(): Promise<"committed" | "abandoned" | "none"> {
    return this.#measured("abandonGeneration", async () => this.#generation.abandon());
  }

  #archiver: RepoArchives | undefined;

  #archives(): RepoArchives {
    this.#archiver ??= new RepoArchives({
      git: this.git,
      memoryBlocks: this.#memoryBlocks(),
      invocationCalls: internalCallLimit(this.env),
    });
    return this.#archiver;
  }

  /**
   * The archive of the commit `ref` names (the default branch without one)
   * in `format`, everything under `prefix` (`prefix-<short id>`): ready, or
   * being built (it is started, and built here for a few seconds).
   */
  archive(input: {
    readonly ref?: string;
    readonly format: ArchiveFormat;
    readonly prefix: string;
  }): Promise<Browsed<ArchiveStatus>> {
    if (this.#refusesReads()) return Promise.resolve(fail(404, "repo_not_found", REPO_DELETED));
    return this.#browse("archive", async (b) => {
      const at = await b.resolveTree(input.ref);
      if (!at.ok) return at;
      const commit = oidToHex(at.value.commit);
      const [row] = this.git.commitGraph.readSync([at.value.commit], "verified");
      return this.#archives().request({
        commit,
        mtime: row?.commitTime ?? 0,
        format: input.format,
        prefix: `${input.prefix}-${commit.slice(0, 7)}`,
        budgetMs: ARCHIVE_REQUEST_BUDGET_MS,
      });
    });
  }

  /** What a path names at a commit: a directory page, a file, a symlink or a submodule. */
  browseContents(input: {
    readonly ref?: string;
    readonly path: string;
    readonly after?: DirCursor;
    readonly limit: number;
    readonly window?: LineWindow;
  }): Promise<Browsed<{ commit: string; view: ContentsView }>> {
    return this.#browse("browseContents", (b) => contents(b, input));
  }

  browseReadme(ref: string | undefined): Promise<Browsed<{ commit: string; view: ContentsView }>> {
    return this.#browse("browseReadme", (b) => readme(b, ref));
  }

  /** The errors of the CODEOWNERS file at `ref` (see `code-owners-errors.ts`). */
  codeOwnersErrors(ref: string | undefined): Promise<Browsed<CodeOwnersErrors>> {
    const policy = this.codeOwnersErrorsPolicy;
    const browse = new RepoBrowse({
      git: this.git,
      memoryBlocks: this.#memoryBlocks(),
      policy: { maxBuiltBytes: policy.maxBuiltBytes },
    });
    return this.#measured("codeOwnersErrors", async () => {
      try {
        return await guarded(() => codeOwnersErrors(browse, this.git.memory, ref, policy));
      } finally {
        browse.close();
      }
    });
  }

  browseTree(ref: string | undefined, recursive: boolean): Promise<Browsed<TreeListing>> {
    return this.#browse("browseTree", (b) =>
      treeListing(b, ref === undefined ? { recursive } : { ref, recursive }),
    );
  }

  browseTreePage(input: TreeListingInput): Promise<Browsed<TreeListing>> {
    return this.#browse("browseTreePage", (b) => treeListing(b, input));
  }

  browsePaths(input: PathsInput): Promise<Browsed<PathsPage>> {
    const { walkReads, maxReads, maxBuiltBytes } = this.pathsPolicy;
    return this.#browse(
      "browsePaths",
      (b) =>
        // Past `#measured`'s epoch check: a stored list outlives the start of a deletion.
        this.#refusesReads()
          ? fail(404, "repo_not_found", REPO_DELETED)
          : guarded(() =>
              new PathLists({
                git: this.git,
                epochGen: () => this.events.epochGen(),
                policy: () => this.pathsPolicy,
                log: () => this.#log(),
              }).page(b, input),
            ),
      { walkReads, maxReads, maxBuiltBytes },
    );
  }

  browseRaw(
    ref: string | undefined,
    path: string,
  ): Promise<Browsed<{ sha: string; bytes: Uint8Array }>> {
    return this.#browse("browseRaw", (b) => rawFile(b, ref, path));
  }

  /** Extends a fetch's read lease while its response streams; null once it has expired. */
  renewFetchLease(leaseId: string): number | null {
    return this.git.leases.renew(leaseId, FETCH_LEASE_TTL_MS) ?? null;
  }

  /** Releases a fetch's read lease when its response is complete or abandoned. */
  releaseFetchLease(leaseId: string): void {
    this.git.leases.release(leaseId);
  }

  #pushes: RepoPush | undefined;

  /**
   * The pack-count cap and its merge budget: the defaults, overridden by
   * Worker variables. Read at each push commit; tests may replace it.
   */
  packCap: PackCapPolicy = packCapPolicy(this.env);

  /** Repack and garbage-collection budgets and timings. Tests may replace them. */
  maintenance: MaintenancePolicy = MAINTENANCE_DEFAULTS;
  /**
   * Options of the pack retire job (retention, deletion fence, the fork
   * network, which packs it shares are released to, and the view
   * compaction's merges into a pack, forgotten with its row). Tests may
   * replace them.
   */
  retireOptions: PackRetireOptions;
  gcHooks: GcHooks = {};

  /** What garbage collection keeps besides what the refs and the reflog reach. */
  gcRoots(): Oid[] {
    return [...this.pulls.recordedBases(), ...this.releases.roots()];
  }

  /**
   * The commits of the CI runs this repository records, kept by garbage
   * collection while it holds them: a queued job checks one out, and a re-run
   * may until the run's retention ends. Retention bounds them.
   */
  gcRunRoots(): Oid[] {
    return this.git.context.storage.sql
      .exec<{ sha: string }>("SELECT DISTINCT sha FROM ci_runs")
      .toArray()
      .map((row) => oidFromHex(row.sha) as Oid);
  }

  /**
   * Asks the runs holding commits whose holds stood a day whether they still
   * run: a report applies as any does, and a run that can no longer report
   * (erased while a restore brought its hold back) is forgotten as its
   * retirement would have. One that cannot be asked is asked at the next check.
   */
  async #checkHolds(now: number): Promise<void> {
    for (const { sha, runIds } of this.checkExpiry.holdsToCheck(now)) {
      for (const runId of runIds) {
        try {
          this.git.context.metrics.count("do.request", { class: "RunDO", method: "runReport" });
          const report = await this.env.RUN.getByName(runId).runReport();
          if (report === undefined) await this.forgetRun({ runId });
          // Jobs run through a transfer's freeze; a run record is not written then, as
          // `reportRun` refuses it: the hold is asked about again at its next check.
          else if (!this.#runRecordRefusal()) {
            const state = validRunReport(report as RunReport);
            this.git.context.storage.transactionSync(() => {
              if (this.runs.apply(state)) this.#runReported(state);
            });
          }
        } catch (error) {
          this.#log().warn("a run holding a commit's checks could not be asked", { error, runId });
        }
      }
      this.git.context.storage.transactionSync(() => this.checkExpiry.holdChecked(sha, now));
    }
  }

  /** When the schema upgrade that queued the checks backfill ran: its job's creation. */
  #backfillUpgradeAt(): number {
    return (
      this.git.context.storage.sql
        .exec<{ created_at: number }>(
          "SELECT created_at FROM jobs WHERE job_id = ?",
          CHECKS_BACKFILL_JOB,
        )
        .toArray()[0]?.created_at ?? this.git.context.now()
    );
  }

  /** In a run report's transaction: the run holds or moves its commit's check expiry. */
  #runReported(report: RunReport): void {
    this.checkExpiry.runReported(report.sha, {
      completedAt: report.phase === "completed" ? report.completedAt : null,
      days: report.retentionDays ?? this.#deploymentRetentionDays(),
      at: report.updatedAt,
    });
  }

  #deploymentRetentionDays(): number {
    return runRetentionDays(this.env, (m) => this.#log().warn(m));
  }

  /**
   * The deployment's CI cutoff (see `ciSince`). An unreadable one applies
   * none, and says so; so does one more than {@link MAX_CUTOFF_LEAD_MS}
   * ahead of the clock: it names when CI was switched on, so one that far
   * ahead is a mistake, and applying it would close every event and move
   * every schedule past it, the moved ones staying so once it is put right.
   * A cutoff less far ahead applies: work before it stays closed, and the
   * rest waits for the clock.
   */
  #ciSince(): number | null {
    const since = ciSince(this.env);
    if (since === "unreadable") {
      this.#log().warn("FYRDEN_CI_SINCE is not a time: no CI cutoff applies");
      return null;
    }
    if (since !== null && since > this.git.context.now() + MAX_CUTOFF_LEAD_MS) {
      this.#log().warn(
        "FYRDEN_CI_SINCE is more than 5 minutes ahead of the clock: no CI cutoff applies",
      );
      return null;
    }
    return since;
  }

  #log() {
    return createLogger({
      do: "RepoDO",
      ...(this.ctx.id.name === undefined ? {} : { repoId: this.ctx.id.name }),
    });
  }

  #push(): RepoPush {
    this.#pushes ??= new RepoPush(
      this.git,
      this.git.context.metrics,
      this.#log(),
      () => this.packCap,
      () => this.#memoryBlocks(),
    );
    this.#pushes.accessCheck = async (principal) => {
      // Pulls a snapshot past its write window first (fail closed).
      await this.acl.roleOf(principal, "write");
      return this.acl.allows(principal, "write") ? undefined : ACCESS_LOST;
    };
    this.#pushes.frozen = () =>
      this.events.frozen() ?? this.#exportFenced() ?? this.#generation.abandoned();
    this.#pushes.passing = (refusal) => refusal === REPO_EXPORTING;
    this.#pushes.rules = this.#authority.pushRules();
    this.#pushes.storage = this.#storageCharges.quota();
    return this.#pushes;
  }

  /** Opens a push: the upload and its pack rows, before any byte is stored. Returns the body's R2 key. */
  beginPush(input: BeginPushInput): BeginPushResult {
    const refused = this.#captureRefusal();
    if (refused) return { ok: false, error: refused.error };
    const begun = this.#push().begin(input);
    return begun.ok && hasPrecheckRules(this.rulesetStore) ? { ...begun, precheck: true } : begun;
  }

  /**
   * The rulesets' check of a push's commands before its body is stored
   * (`head` is the start of the body): the git response refusing it when no
   * command may go on; otherwise the push goes on, and its refused commands
   * are refused again at its commit. A head that does not hold the whole
   * command section is not checked here.
   */
  precheckPush(
    uploadId: string,
    head: Uint8Array,
  ): Promise<{ ok: true } | { ok: false; response: Uint8Array }> {
    return this.#authority.precheckPush(uploadId, head);
  }

  /** Records the multipart upload storing a push's body, before its first part; false if the push is not open. */
  recordPushMultipart(uploadId: string, multipartId: string): Promise<boolean> {
    return this.#measured("recordPushMultipart", () =>
      this.#push().recordMultipart(uploadId, multipartId),
    );
  }

  /** The push body is stored: plan it and index for up to `budgetMs`, then the alarm continues. */
  runPush(uploadId: string, bodyBytes: number, budgetMs: number): Promise<PushProgress> {
    return this.#measured("runPush", () => this.#push().run(uploadId, bodyBytes, budgetMs));
  }

  /** Where a push stands; runs due indexing for up to `budgetMs`. */
  pushStatus(uploadId: string, budgetMs: number): Promise<PushProgress> {
    return this.#measured("pushStatus", () => this.#push().status(uploadId, budgetMs));
  }

  /** Commits an indexed push with the Worker's re-authorization; returns the response body. */
  finalizePush(
    uploadId: string,
    decision: PushDecision,
    meta: PushLogMeta = {},
  ): Promise<Uint8Array> {
    return this.#measured("finalizePush", async () => {
      await this.checkEpoch();
      return this.#push().finalize(uploadId, decision, meta);
    });
  }

  /** Ends a push whose body could not be stored. */
  abortPush(uploadId: string): Promise<void> {
    return this.#push().abort(uploadId);
  }

  #chunkedUploads: ChunkedUploads | undefined;

  #chunked(): ChunkedUploads {
    this.#chunkedUploads ??= new ChunkedUploads(
      this.git,
      this.#push(),
      this.git.context.metrics,
      this.#log(),
      () => this.#exportFenced(),
    );
    return this.#chunkedUploads;
  }

  /** Starts a chunked upload session: the upload, its command section and its multipart upload. */
  beginChunked(input: BeginChunked): Promise<{ ok: true; view: ChunkedView } | ChunkedFailure> {
    // Measured: a deletion waits for an admission that is setting up R2.
    if (this.#closed)
      return Promise.resolve({
        ok: false,
        status: 404,
        code: "repo_not_found",
        error: REPO_DELETED,
      });
    return this.#measured("beginChunked", async () => {
      const closed = this.#captureRefusal();
      if (closed) return { ok: false, ...closed } as const;
      // A session commits all its updates or none: one refused update refuses it.
      const refused = await this.#authority.precheckUpdates(
        input.principal,
        input.updates,
        input.grantId ?? null,
      );
      if (refused)
        return { ok: false, status: 409, code: "ruleset_violation", error: refused } as const;
      return this.#chunked().begin(input);
    });
  }

  /** Where part `part` of `bytes` bytes goes (key, multipart id, R2 part number), if the session takes it now, and the token reserving it. */
  chunkedPartTarget(
    uploadId: string,
    caller: SessionHolder,
    part: number,
    bytes: number,
  ):
    | { ok: true; key: string; multipartId: string; partNumber: number; token: string }
    | ChunkedFailure {
    return this.#chunked().partTarget(uploadId, caller, part, bytes);
  }

  /** Records a stored part's etag under its reservation `token`. */
  recordChunkedPart(
    uploadId: string,
    caller: SessionHolder,
    part: number,
    etag: string,
    token: string,
  ): { ok: true; view: ChunkedView } | ChunkedFailure {
    return this.#chunked().recordPart(uploadId, caller, part, etag, token);
  }

  /** Releases a part's reservation after its upload failed. */
  releaseChunkedPart(uploadId: string, caller: SessionHolder, part: number, token: string): void {
    this.#chunked().releasePart(uploadId, caller, part, token);
  }

  /** Assembles the parts and indexes for up to `budgetMs`; then as a push (`pushStatus`, `finalizePush`). */
  completeChunked(
    uploadId: string,
    principal: string,
    tokenId: string,
    budgetMs: number,
    grantId: string | null,
  ): Promise<{ ok: true; progress: PushProgress } | ChunkedFailure> {
    return this.#measured("completeChunked", () =>
      this.#chunked().complete(uploadId, principal, tokenId, budgetMs, grantId),
    );
  }

  chunkedView(
    uploadId: string,
    caller: SessionHolder,
  ): Promise<{ ok: true; view: ChunkedView } | ChunkedFailure> {
    return this.#chunked().view(uploadId, caller);
  }

  abortChunked(
    uploadId: string,
    caller: SessionHolder,
  ): Promise<{ ok: true; view: ChunkedView } | ChunkedFailure> {
    return this.#chunked().abort(uploadId, caller);
  }

  /** How imports reach the network: the guarded fetch. Tests may replace it. */
  importNetwork: ImportNetwork = defaultImportNetwork();

  /** The time an import's fetch is watched by (how slow its source may be). Tests may replace it. */
  importClock: WatchClock = systemClock;

  #importer: RepoImports | undefined;

  #imports(): RepoImports {
    this.#importer ??= new RepoImports(
      this.git,
      this.#push(),
      this.env,
      this.ctx.storage,
      this.git.context.metrics,
      this.#log(),
      () => this.importNetwork,
      () => this.importClock,
      (principalId) => this.acl.roleOf(principalId, "write"),
      () => this.events.account()?.ownerGen,
      (principal, updates, grantId, head) =>
        this.#authority.precheckUpdates(principal, updates, grantId, head),
      () => this.#exportFenced() !== undefined,
    );
    return this.#importer;
  }

  /** Starts a server-side import into this (empty) repository; it runs in the alarm. */
  beginImport(
    input: BeginImport,
  ): Promise<{ ok: true; record: ImportRecord } | { ok: false; code: string; error: string }> {
    if (this.#closed)
      return Promise.resolve({ ok: false, code: "repo_not_found", error: REPO_DELETED });
    return this.#measured("beginImport", () => {
      const refused = this.#captureRefusal();
      return refused
        ? { ok: false as const, code: refused.code, error: refused.error }
        : this.#imports().begin(input);
    });
  }

  /**
   * The row and data of an event too large for its queue message, as the
   * JSON `{ row, data }`, by event key; null once its retention has passed.
   */
  async eventPayload(key: string): Promise<string | null> {
    await this.#epochFirst();
    const stored = this.ctx.storage.sql
      .exec<{ payload: string }>("SELECT payload FROM event_payloads WHERE event_key = ?", key)
      .toArray()[0];
    return stored?.payload ?? null;
  }

  /** The latest import's progress or outcome. */
  importRecord(): Promise<ImportRecord | undefined> {
    return this.#imports().record();
  }

  /** Committed uploads the account has not been told of yet. */
  owedStorage(): { uploadId: string; bytes: number }[] {
    return this.#storageCharges.owed();
  }

  /** Runs due background jobs; the job queue re-arms the alarm for the next one. */
  override async alarm(): Promise<void> {
    // One tally of the platform invocation's calls and D1 statements, its epoch check included
    // (the alarm's own invocation, measured inside it, shares it).
    await measureInvocation(
      this.git.context.metrics,
      { where: "do", op: "alarm.epoch", doClass: "RepoDO" },
      () => this.#alarm(),
    );
  }

  async #alarm(): Promise<void> {
    // Nothing runs before the restore generation is taken: a restored object may be one the
    // directory deleted since. Unknown (the directory unreachable): tried again later.
    try {
      await this.checkEpoch();
    } catch (error) {
      this.#log().warn("checking the repository's epoch failed", { error });
      await this.ctx.storage.setAlarm(this.git.context.now() + EPOCH_RETRY_MS);
      return;
    }
    await this.#measured("alarm", async () => {
      // Maintenance changes the packs without a commit.
      this.#recordStorage();
      try {
        await this.#drainOutbox();
        this.#parkJobs();
        await this.#runJobs();
      } finally {
        this.#ensureAuditArchive();
        this.#armOutbox();
      }
    });
  }

  /**
   * Sends events when they are due (a backoff stands), and deletes stored
   * payloads past their retention; a failure backs off and never fails the
   * alarm or stops the jobs.
   */
  async #drainOutbox(): Promise<void> {
    try {
      const now = this.git.context.now();
      const sendAt = this.outbox.sendDueAt();
      if (sendAt !== null && sendAt <= now) {
        const result = await this.outbox.drain(this.#repoId());
        if (!result.ok) this.#log().warn("sending events failed", { error: result.error });
      } else {
        const due = this.outbox.dueAt();
        if (due !== null && due <= now) this.outbox.prunePayloads();
      }
    } catch (error) {
      this.#log().warn("draining the outbox failed", { error });
    }
  }

  #auditArchiver() {
    return auditArchiveHandler({
      storage: this.ctx.storage,
      bucket: this.auditBucket,
      now: this.git.context.now,
      org: () => this.events.orgId() ?? "unknown",
      source: () => this.#repoId(),
      metrics: this.git.context.metrics,
    });
  }

  /**
   * Once its deletion froze it, stops every job but the audit archive (their
   * cursors stay, for the erase to find what they stored), so neither runs
   * nor the alarm waits for them. A slice still running requeues itself
   * when it ends and is stopped again on the next alarm.
   */
  #parkJobs(): void {
    if (!this.events.isDeleted() || !this.#hasGitStorage()) return;
    this.ctx.storage.sql.exec(
      `UPDATE jobs SET state = 'failed', last_error = 'the repository is being deleted'
       WHERE kind <> 'audit_archive'
         AND (state = 'queued' OR (state = 'running' AND lease_expires_at <= ?))`,
      this.git.context.now(),
    );
  }

  #runJobs(): Promise<unknown> {
    const handlers = this.#jobHandlers();
    // Once its deletion froze it, nothing but the audit archive may run.
    return this.git.jobs.runDue(
      this.events.isDeleted() ? { audit_archive: handlers.audit_archive } : handlers,
      this.git.memory,
      this.git.context.now() + ALARM_BUDGET_MS,
    );
  }

  #jobHandlers() {
    return {
      storage_confirm: this.#storageCharges.confirmHandler(),
      mergeability: this.mergeability.handler(),
      code_owners: this.codeOwners.handler(),
      code_owner_requests: this.#codeOwnerRequests.handler(),
      merge_saga: this.rebases.handler("alarm"),
      stack_land: this.#stackLands.handler(),
      pull_notices: this.pullSource.noticesHandler(),
      revision_import: this.pullImports.handler(),
      pull_follow: this.#forkPulls.followHandler(),
      pull_refollow: this.pullSource.refollowHandler(),
      network_reclaim: networkReclaimHandler({
        git: this.git,
        network: (networkId) => this.env.NETWORK.getByName(networkId),
        repoId: () => this.#repoId(),
        log: () => this.#log(),
      }),
      view_compact: viewCompactionHandler({
        git: this.git,
        policy: () => this.maintenance,
        blocks: () => this.#memoryBlocks(),
        ownCap: () => this.packCap.cap,
        record: async (output) => {
          await this.env.NETWORK.getByName(this.git.networkId()).recordCompaction({
            networkId: this.git.networkId(),
            forkRepoId: this.#repoId(),
            output,
          });
        },
      }),
      reflog_prune: reflogPruneHandler(
        this.git.context,
        REFLOG_PRUNE_BATCH,
        this.maintenance.reflogRetentionMs,
      ),
      detach: this.#network().detachHandler(),
      index: this.#push().indexHandler(),
      compact: packCapCompactionHandler(this.git, () => this.packCap, this.#log()),
      import: this.#imports().handler(),
      archive: this.#archives().handler(),
      audit_archive: this.#auditArchiver(),
      [CI_TRIGGERS_JOB]: this.ciTriggers.handler(),
      [CI_APPROVALS_JOB]: this.ciApprovals.handler(),
      [CI_SCHEDULE_JOB]: this.ciSchedules.handler(),
      review_teams: {
        runSlice: async () => {
          await this.checkEpoch();
          // Left queued while an export's fence stands: what it settles is captured.
          if (this.#exportFenced())
            return { done: false, cursor: null, runAfterMs: REVIEW_TEAMS_RETRY_MS };
          if (this.teamRequests.settleSlice()) {
            this.#armOutbox();
            return { done: false, cursor: null };
          }
          let more: boolean;
          try {
            more = await this.teamRequests.reconcileSlice((accountId, teamIds) => {
              this.git.context.metrics.count("do.request", {
                class: "OrgDO",
                method: "teamsPresent",
              });
              return this.env.ORG.getByName(accountId).teamsPresent(teamIds);
            });
          } catch (error) {
            // The organization could not answer (or answered from an older restore generation):
            // tried again later however long that takes, never given up as a failed job.
            this.#log().warn("checking the requested teams failed", { error });
            return { done: false, cursor: null, runAfterMs: REVIEW_TEAMS_RETRY_MS };
          }
          this.#armOutbox();
          // Done only if nothing is left now, read with no await before the job records it: a
          // transfer or restore landing while the organization was asked left work behind.
          return more || this.teamRequests.hasWork()
            ? { done: false, cursor: null }
            : { done: true };
        },
      },
      [DIGEST_SEAL_JOB]: { runSlice: () => this.#digestSealSlice() },
      release_assets: {
        runSlice: async () => {
          await this.checkEpoch();
          const result = await this.releaseAssets.slice();
          return result.done ? result : { ...result, cursor: null };
        },
      },
      [DIGEST_CREDIT_JOB]: { runSlice: () => this.#digestCreditSlice() },
      [PREFERENCE_CLEANUP_JOB]: {
        // A page an invocation: its rows are written with no I/O to bound it otherwise.
        runSlice: async () =>
          this.threads.forgetStep()
            ? { done: false, cursor: null, endInvocation: true }
            : { done: true },
      },
      [PREFERENCE_RECOVERY_JOB]: {
        runSlice: async () => {
          await this.checkEpoch();
          let more: boolean;
          try {
            // Watchers first, then issue preferences, then pull requests'.
            more = this.watching.recovering()
              ? await this.watching.recoverStep((after, limit) => this.#watchCopy(after, limit))
              : await this.threads.recoverStep((kind, after, limit) =>
                  this.#threadCopy(kind, after, limit),
                );
          } catch (error) {
            // The directory could not answer: tried again later however long that takes, never
            // given up as a failed job (commands wait for it).
            this.#log().warn("taking the preferences back failed", { error });
            return { done: false, cursor: null, runAfterMs: PREFERENCE_RECOVERY_RETRY_MS };
          }
          // A full page's step ends the invocation (its rows are written with no I/O to bound it
          // otherwise); done only when no recovery is left, read with no await before the job
          // records it (a restore meanwhile starts another).
          if (more) return { done: false, cursor: null, endInvocation: true };
          return this.watching.recovering() || this.threads.recovering()
            ? { done: false, cursor: null }
            : { done: true };
        },
      },
      blame_prune: blamePruneHandler({
        git: this.git,
        active: () => this.blameRuns.activeRuns(),
        repoId: () => this.#repoId(),
      }),
      checks_prune: {
        runSlice: async () => {
          await this.#checkHolds(this.git.context.now());
          const now = this.git.context.now();
          const { nextAt } = this.checkExpiry.slice(now);
          return nextAt === null
            ? { done: true }
            : { done: false, cursor: null, runAfterMs: Math.max(0, nextAt - now) };
        },
      },
      checks_backfill: {
        runSlice: async (job) => {
          const from = job.cursor ? new TextDecoder().decode(job.cursor) : "";
          const next = this.checkExpiry.backfill(from, this.#backfillUpgradeAt());
          return next === null
            ? { done: true }
            : { done: false, cursor: new TextEncoder().encode(next) };
        },
      },
      feed_pages_prune: {
        runSlice: async () => {
          const now = this.git.context.now();
          const { nextAt } = this.feed.prunePages(now, FEED_PAGES_PRUNE_BATCH);
          return nextAt === null
            ? { done: true }
            : { done: false, cursor: null, runAfterMs: Math.max(0, nextAt - now) };
        },
      },
      webhook_blobs_prune: {
        runSlice: async () => {
          const now = this.git.context.now();
          const { nextAt } = this.webhookBlobStore.prune(now, WEBHOOK_BLOBS_PRUNE_BATCH);
          return nextAt === null
            ? { done: true }
            : { done: false, cursor: null, runAfterMs: Math.max(0, nextAt - now) };
        },
      },
      reap_orphans: orphanReaperHandler(this.git, {
        sweepNetwork: () => soleNetworkMember(this.env, this.git.networkId(), this.#repoId()),
      }),
      ...maintenanceHandlers(this.git, {
        policy: () => this.maintenance,
        log: this.#log(),
        blocks: () => this.#memoryBlocks(),
        retire: this.retireOptions,
        gc: this.gcHooks,
        roots: () => this.gcRoots(),
        heldRoots: () => this.gcRunRoots(),
        collectionCompletes: (beganAt) => collectionCompletes(this.git, beganAt),
      }),
    } satisfies Partial<Record<JobKind, JobHandler>>;
  }

  detachHooks: DetachHooks = {};

  /** The largest repository a detach starts for. Tests may replace it. */
  detachLimits: DetachLimits = DETACH_LIMITS;

  /** Hooks into a generation from a template. For tests. */
  generationHooks: { beforeWrite?: () => Promise<void> } = {};

  forkPullHooks: { beforePublish?: () => Promise<void> } = {};

  mergeHooks: { beforeFinish?: () => Promise<void> } = {};
  stackHooks: {
    beforeStep?: () => Promise<void>;
    afterStatusRead?: (number: number) => Promise<void>;
  } = {};

  headMergeHooks: { beforeFinish?: () => Promise<void> } = {};

  headWriteHooks: { beforeFinish?: () => Promise<void> } = {};

  suggestionHooks: { beforeWrite?: () => Promise<void> } = {};

  /**
   * Hooks into a change of pull requests, issues or comments: after what it
   * prepared (and awaited), right before its checks and write. For tests.
   */
  changeHooks: { beforeChange?: (method: string) => Promise<void> } = {};

  /** A merge's budgets. Tests may replace them. */
  mergePolicy: MergePolicy = MERGE_POLICY;

  /** A rebase merge's budgets. Tests may replace them. */
  rebasePolicy: RebasePolicy = REBASE_POLICY;
  stackLandPolicy: StackLandPolicy = STACK_LAND_POLICY;

  rebaseHooks: {
    beforeFinish?: (queries: number) => void;
    beforeFinalize?: () => Promise<void>;
    afterFinalize?: () => Promise<void>;
  } = {};

  /** A revision import's budgets. Tests may replace them. */
  importPolicy: ImportPolicy = IMPORT_POLICY;

  /** A mergeability slice's budgets. Tests may replace them. */
  mergeabilityPolicy: MergePolicy = MERGEABILITY_POLICY;

  mergeabilityHooks: { beforeWrite?: () => Promise<void> } = {};

  #networkOps: RepoNetwork | undefined;

  #network(): RepoNetwork {
    this.#networkOps ??= new RepoNetwork({
      git: this.git,
      env: this.env,
      repoId: () => this.#repoId(),
      blocks: () => this.#memoryBlocks(),
      policy: () => this.maintenance,
      log: () => this.#log(),
      detachHooks: () => this.detachHooks,
      roots: () => this.releases.roots(),
      heldRoots: () => this.gcRunRoots(),
    });
    return this.#networkOps;
  }

  /**
   * A parent's half of fork creation into `networkId`: branches, tags, tips
   * and live packs, read-leased by `holder`. Refused while the repository
   * is detaching or in another network.
   */
  async exportForForkIn(
    networkId: string,
    holder: string,
    ttlMs: number,
  ): Promise<ForkExportResult> {
    await this.#epochFirst();
    // Its packs are about to be erased: a fork must not borrow them.
    if (this.events.isDeleted()) throw new Error(REPO_DELETED);
    return this.#network().exportForForkIn(networkId, holder, ttlMs);
  }

  /**
   * `exportForForkIn` without the network check: what the network object
   * asks for until every repository object it may reach during a deploy
   * serves `exportForForkIn`.
   */
  async exportForFork(holder: string, ttlMs: number): Promise<ForkExport> {
    await this.#epochFirst();
    if (this.events.isDeleted()) throw new Error(REPO_DELETED);
    return this.#network().exportForFork(holder, ttlMs);
  }

  /** One page of the commit-graph closure from `frontier` (a fork's graph copy). */
  async forkCommitPage(frontier: readonly string[], limit: number): Promise<CommitPage> {
    await this.#epochFirst();
    return this.#network().commitPage(frontier, limit);
  }

  #importDeps(): ImportDeps {
    return {
      git: this.git,
      env: this.env,
      repoId: () => this.#repoId(),
      ownCap: () => this.packCap.cap,
      rewriteBudget: () => this.maintenance,
      log: () => this.#log(),
    };
  }

  /**
   * Whether `root` reads `headRepoId` (a repository of the network), asked
   * of its object; a failure to ask is thrown (tried again later), never a
   * refusal.
   */
  #headReadable(headRepoId: string, root: string): Promise<boolean> {
    return this.env.REPO.getByName(headRepoId).readableBy(root);
  }

  /**
   * One run of the digest seal job: the windows due are sealed, at most
   * `sealsPerRun` an invocation (each in one transaction: its members
   * written as pages, one `repository.digest` event; a deleted
   * conversation whose rows are still being deleted counts for nothing),
   * or with audiences off discarded; then a cleanup slice. A slice that
   * deleted anything ends the invocation (the next goes on at once). A repository that cannot publish now (a
   * transfer freezes it, it is taking its watchers back after a restore,
   * or its access cannot be read) waits, doubling from a minute to an
   * hour, spending no attempt; its cleanup goes on meanwhile.
   */
  async #digestSealSlice(): Promise<SliceResult> {
    await this.checkEpoch();
    const ended: SliceResult = { done: false, cursor: null, endInvocation: true };
    const audiences = this.watchAudiences ?? watchAudiencesOn(this.env);
    let waiting: number | null = null;
    let due = this.digests.dueWindows();
    if (due.length > 0 && !audiences)
      this.ctx.storage.transactionSync(() => {
        for (const window of due) this.digests.discard(window);
      });
    else if (due.length > 0 && this.git.context.now() < this.#digestWaitUntil)
      waiting = this.#digestWaitUntil - this.git.context.now();
    else if (due.length > 0) {
      // Members are those who read the repository now: its access pulled if stale (a failed pull
      // leaves none to judge by, and the seal waits).
      await this.acl.refresh().catch(() => undefined);
      // No await from here: what is sealed, and by whom, is decided as it is written.
      due = this.digests.dueWindows();
      const readers = this.#feedReaders();
      if (
        !this.events.canEmit() ||
        this.watching.recovering() ||
        (readers.key === null && due.length > 0)
      ) {
        this.#digestWaits = Math.min(
          this.#digestWaits * 2 || DIGEST_POLICY.sealRetryMs,
          DIGEST_POLICY.sealRetryMaxMs,
        );
        this.#digestWaitUntil = this.git.context.now() + this.#digestWaits;
        waiting = this.#digestWaits;
      } else {
        this.#digestWaits = 0;
        this.#digestWaitUntil = 0;
        for (const window of due) this.#sealDigest(window, readers.mayRead);
        if (due.length > 0) this.#armOutbox();
      }
    }
    if (!audiences) this.ctx.storage.transactionSync(() => this.digests.dropCredit());
    // A cleanup slice an invocation, as a run's seals are (their rows are written with no I/O to
    // bound an invocation otherwise).
    if (
      this.ctx.storage.transactionSync(() => this.digests.cleanupStep()) ||
      (waiting === null && due.length >= DIGEST_POLICY.sealsPerRun)
    )
      return ended;
    if (waiting !== null) return { done: false, cursor: null, runAfterMs: waiting };
    const next = this.digests.nextDue();
    return next === null
      ? { done: true }
      : { done: false, cursor: null, runAfterMs: Math.max(0, next - this.git.context.now()) };
  }

  /** Seals one window in one transaction (see `#digestSealSlice`). */
  #sealDigest(window: number, mayRead: (principal: string) => boolean): void {
    this.ctx.storage.transactionSync(() => {
      const buckets = this.digests.liveBuckets(window);
      const members =
        buckets.length === 0
          ? []
          : this.digests.members(
              buckets,
              (floor, limit) => this.watching.after(floor, limit),
              mayRead,
            );
      if (members.length > 0) {
        const epochGen = this.events.epochGen();
        const ownerGen = this.events.account()?.ownerGen ?? 0;
        const deadline = (window + 1) * DIGEST_POLICY.windowMs + DIGEST_POLICY.deliveryMs;
        const key = `digest:${this.#repoId()}:${epochGen}:${window}`;
        const pages = this.feed.keepMemberPages(
          key,
          members,
          { epochGen, ownerGen },
          deadline + FEED_PAGE_GRACE_MS,
        );
        this.events.emitActivity(DIGEST_EVENT, null, {
          digest: {
            key,
            window,
            epochGen,
            ownerGen,
            subjects: buckets.map((b) => b.subject),
            pages,
            deadline,
          },
        });
      }
      this.digests.sealed(window);
    });
  }

  /** How long a seal that cannot publish last waited (doubling while it cannot), and until when. */
  #digestWaits = 0;
  #digestWaitUntil = 0;

  /**
   * One run of the digest credit job: asks the read model's ledger for a
   * block of each wanted kind's credit (admitted against the deployment's
   * daily allowance), installed only while that request is still the
   * kind's and the generation the one it was asked in, spendable for an
   * hour and never past the end of the hour after the one the ledger
   * charged it to. A refused request waits and asks again with a new one;
   * one whose answer was lost asks again by its own id. What is wanted is
   * kept in storage, so a kind wanting credit meanwhile is asked for next.
   */
  async #digestCreditSlice(): Promise<SliceResult> {
    await this.checkEpoch();
    const allowance = discretionaryAllowance(this.env);
    if (!(this.watchAudiences ?? watchAudiencesOn(this.env)) || allowance === null) {
      this.ctx.storage.transactionSync(() => this.digests.dropCredit());
      return { done: true };
    }
    // The read model's maintenance holds its writes back: the asks wait, as they are.
    if (readModelMaintenance(this.env))
      return { done: false, cursor: null, runAfterMs: MAINTENANCE_RETRY_MS };
    const asks = this.ctx.storage.transactionSync(() => this.digests.creditAsks());
    for (const ask of asks) {
      const units = DIGEST_POLICY.creditBlock;
      const id = `credit:${this.#repoId()}:${ask.subject}:${ask.request}`;
      // How long the credit may be spent, by the ledger's clock (`left`), counted from before it
      // was asked (on this object's clock): never later than the ledger allows.
      const asked = this.git.context.now();
      let answer: { admitted: boolean; left: number } | undefined;
      try {
        this.git.context.metrics.count("d1.query", { db: "org", op: "digest_credit" });
        const db = readModelFor(this.env, DEFAULT_ORG_SHARD);
        // The database's time first: the grant is charged to its hour or a later one.
        const [clock, ...results] = await db.batch<{ at?: number; admitted?: string }>([
          db.prepare("SELECT unixepoch() AS at"),
          ...admissionStatements(
            db,
            id,
            this.#repoId(),
            {
              price: digestCreditPrice(units),
              maxAttempts: 1,
              windowMs: DIGEST_POLICY.creditTtlMs,
              warnMs: FEED_HORIZON_MS,
            },
            allowance,
            "1 = 1",
          ),
        ]);
        const at = clock?.results[0]?.at;
        if (typeof at !== "number") throw new Error("the ledger's clock was not answered");
        // Spendable until the end of the hour after the one it was charged to, an hour at most.
        const left = Math.min(
          DIGEST_POLICY.creditTtlMs,
          (Math.floor(at / 3600) + 2) * 3_600_000 - at * 1000,
        );
        answer = {
          admitted: results.some((r) => r.results.some((row) => row.admitted === id)),
          left,
        };
      } catch (error) {
        this.#log().warn("asking for digest credit failed", { error });
      }
      // No await from here: the generation and the pending request are as `grant` reads them.
      this.ctx.storage.transactionSync(() => {
        if (!answer) this.digests.unanswered(ask);
        else if (!answer.admitted) this.digests.refused(ask);
        else this.digests.grant(ask, units, asked + answer.left);
      });
    }
    const next = this.digests.nextCreditDue();
    return next === null
      ? { done: true }
      : { done: false, cursor: null, runAfterMs: Math.max(0, next - this.git.context.now()) };
  }

  /** Who reads the repository now, as the feed's audiences and digests' members are judged. */
  #feedReaders(): { mayRead: (principal: string) => boolean; key: string | null } {
    // Anyone reads a public repository: no participant's place is ever reclaimed there.
    if (this.events.visibility() === "public") return { mayRead: () => true, key: "public" };
    const { roleOf, key } = this.acl.lastRoles();
    return { mayRead: (principal) => roleOf(principal) !== null, key };
  }

  /**
   * For a reader of an activity feed: whether `principal` reads the
   * repository now, its role, and the excerpts of `members` (see
   * `RepoFeedView.view`).
   */
  feedView(
    principal: string,
    grantId: string | null,
    members: readonly FeedMember[],
    threads: readonly string[] = [],
    identify = false,
  ): Promise<FeedViewAnswer> {
    return this.#measured("feedView", () =>
      this.#feedView.view(principal, grantId, members, threads, identify),
    );
  }

  /** Whether `principalId` may read this repository (public, or a role here). */
  async readableBy(principalId: string): Promise<boolean> {
    if (this.#gone()) return false;
    await this.checkEpoch();
    if (this.#refusesReads()) return false;
    if (this.events.visibility() === "public") return true;
    const ceilings = await this.#authority.rolesPulled(principalId, null);
    return this.#authority.roleNow(principalId, ceilings) !== null;
  }

  /**
   * `principal`'s watch level here (null: participating by default), or
   * that the repository is gone or taking its watchers back after a restore.
   */
  async watchLevel(
    principal: string,
  ): Promise<{ status: "gone" | "recovering" } | { status: "ok"; row: WatchRow | null }> {
    if (this.#gone()) return { status: "gone" };
    await this.checkEpoch();
    if (this.#refusesReads()) return { status: "gone" };
    if (this.watching.recovering()) return { status: "recovering" };
    return { status: "ok", row: this.watching.get(principal) ?? null };
  }

  /**
   * For a listing of what `principal` (its own credentials) watches, in one
   * call: whether it reads the repository now and whether it watches it,
   * or that the repository is gone or taking its watchers back. `publicGen`:
   * it reads with no role, only because the repository is public, at this
   * count of visibility changes (as `readerOf`); `role`: it reads with its
   * role.
   */
  async watchedBy(
    principal: string,
  ): Promise<
    | { status: "gone" | "recovering" }
    | { status: "ok"; watching: boolean; role: true }
    | { status: "ok"; watching: boolean; publicGen: number }
  > {
    // Before the measured wrapper, which refuses a repository being erased outright.
    if (this.#gone()) return { status: "gone" };
    return this.#measured("watchedBy", async () => {
      await this.checkEpoch();
      if (this.#refusesReads()) return { status: "gone" as const };
      const ceilings = await this.#authority.rolesPulled(principal, null);
      const withRole = this.#authority.roleNow(principal, ceilings) !== null;
      const state = this.events.visibilityState();
      if (!withRole && state?.visibility !== "public") return { status: "gone" as const };
      if (this.watching.recovering()) return { status: "recovering" as const };
      const watching = this.watching.get(principal)?.level === "watching";
      return withRole || !state
        ? { status: "ok" as const, watching, role: true as const }
        : { status: "ok" as const, watching, publicGen: state.gen };
    });
  }

  /**
   * What a kind's digest of a window holds for `principal` (see
   * `RepoDigests.resolve`), its root identity worked out here. The caller
   * decided it may read the repository and the kind under `owner` (the
   * account and ownership generation); judged again here, with no await
   * before the answer: `gone` for a repository deleted, not to be read,
   * owned otherwise now or not read by `principal`, or a digest that no
   * longer shows; `recovering` while the kind's preferences are taken back
   * after a restore.
   */
  async feedDigest(
    principal: string,
    grantId: string | null,
    owner: { readonly accountId: string; readonly ownerGen: number },
    ask: { readonly subject: FeedSubjectKind; readonly window: number; readonly epoch: number },
    limit: number,
  ): Promise<DigestResolution> {
    if (this.#gone()) return { status: "gone" };
    return this.#measured("feedDigest", async () => {
      await this.checkEpoch();
      const ceilings = await this.#authority.rolesPulled(principal, grantId);
      const root = rootIdentity({ principalId: principal, grantId, ceilingIds: ceilings });
      // No await from here: access, ownership and the window are judged as they stand.
      const account = this.events.account();
      if (
        this.#gone() ||
        this.#refusesReads() ||
        account?.accountId !== owner.accountId ||
        account.ownerGen !== owner.ownerGen ||
        (this.events.visibility() !== "public" &&
          this.#authority.roleNow(principal, ceilings) === null)
      )
        return { status: "gone" as const };
      if (this.threads.recovering(ask.subject)) return { status: "recovering" as const };
      const sql = this.git.context.storage.sql;
      return this.digests.resolve(ask, { principal, root }, limit, (number) => {
        const subject = this.threads.subjectOf(number);
        if (!subject || subject.kind !== ask.subject) return undefined;
        const [row] = sql
          .exec<{ title: string }>(
            ask.subject === "pull"
              ? "SELECT title FROM pull_requests WHERE number = ?"
              : "SELECT title FROM issues WHERE number = ?",
            number,
          )
          .toArray();
        return row ? { conversation: subject.conversation, title: row.title } : undefined;
      });
    });
  }

  /**
   * Sets `principal`'s watch level (see `RepoWatching.set`), when it reads
   * the repository now (its root identity worked out here, as a change's
   * is). At the cap, the watchers among the counted whose principals are
   * deleted for good are cleared first (one directory read), and the
   * command tried again.
   */
  async setWatch(
    principal: string,
    grantId: string | null,
    level: WatchLevel,
  ): Promise<WatchCommand | { status: "gone" }> {
    if (this.#gone()) return { status: "gone" };
    return this.#measured("setWatch", async () => {
      await this.checkEpoch();
      if (this.#refusesReads()) return { status: "gone" as const };
      const ceilings = await this.#authority.rolesPulled(principal, grantId);
      const root = rootIdentity({ principalId: principal, grantId, ceilingIds: ceilings });
      // Judged again right before each attempt, with no await between: an access lost or a
      // deletion started while the directory was read writes nothing.
      const command = (): WatchCommand | { status: "gone" } => {
        const reads =
          this.events.visibility() === "public" ||
          this.#authority.roleNow(principal, ceilings) !== null;
        if (this.#gone() || this.#refusesReads() || !reads) return { status: "gone" };
        return this.ctx.storage.transactionSync(() => this.watching.set(principal, root, level));
      };
      const first = command();
      if (first.status !== "full") return first;
      const deleted = await this.#deletedPrincipals(first.watchers);
      if (deleted.length > 0) this.ctx.storage.transactionSync(() => this.watching.forget(deleted));
      return command();
    });
  }

  /** Of `principals`, those being deleted or deleted (for good), from the directory's primary. */
  async #deletedPrincipals(principals: readonly string[]): Promise<string[]> {
    this.git.context.metrics.count("d1.query", { db: "directory", op: "watch_lifecycle" });
    const { results } = await this.env.DIRECTORY.withSession("first-primary")
      .prepare(
        `SELECT id FROM principals WHERE id IN (SELECT value FROM json_each(?))
           AND lifecycle IN ('deleting', 'deleted')`,
      )
      .bind(JSON.stringify(principals))
      .all<{ id: string }>();
    return results.map((r) => r.id);
  }

  /**
   * A page of the directory's copy of this repository's watchers, after
   * `after` in principal order, each saying whether its principal is still
   * there (active or suspended: a suspension keeps its preferences).
   */
  async #watchCopy(
    after: string | null,
    limit: number,
  ): Promise<(WatchRow & { active: boolean })[]> {
    this.git.context.metrics.count("d1.query", { db: "directory", op: "watch_copy" });
    const { results } = await this.env.DIRECTORY.withSession("first-primary")
      .prepare(
        `SELECT w.principal_id, w.root_id, w.level, w.revision, w.epoch_gen, w.at,
           coalesce(p.lifecycle IN ('active', 'suspended'), 0) AS active
         FROM watch_preferences w LEFT JOIN principals p ON p.id = w.principal_id
         WHERE w.repo_id = ?1 AND w.principal_id > ?2
         ORDER BY w.principal_id LIMIT ?3`,
      )
      .bind(this.#repoId(), after ?? "", limit)
      .all<{
        principal_id: string;
        root_id: string;
        level: WatchLevel;
        revision: number;
        epoch_gen: number;
        at: number;
        active: number;
      }>();
    return results.map((r) => ({
      principal: r.principal_id,
      root: r.root_id,
      level: r.level,
      revision: r.revision,
      epochGen: r.epoch_gen,
      at: r.at,
      active: r.active === 1,
    }));
  }

  /**
   * `principal`'s preference for conversation `number` (null: none), when
   * it is of `kinds` (those the caller may read; any other answers as no
   * conversation), or that the repository is gone or taking the kind's
   * preferences back after a restore.
   */
  async threadPreference(
    principal: string,
    number: number,
    kinds: readonly SubjectKind[],
    expected?: string,
  ): Promise<
    { status: "gone" | "not_found" | "recovering" } | { status: "ok"; row: ThreadRow | null }
  > {
    if (this.#gone()) return { status: "gone" };
    await this.checkEpoch();
    if (this.#refusesReads()) return { status: "gone" };
    const subject = this.threads.subjectOf(number);
    if (
      !subject ||
      !kinds.includes(subject.kind) ||
      (expected !== undefined && subject.conversation !== expected)
    )
      return { status: "not_found" };
    if (this.threads.recovering(subject.kind)) return { status: "recovering" };
    return { status: "ok", row: this.threads.get(principal, subject.conversation) ?? null };
  }

  /**
   * Sets `principal`'s preference for conversation `number` of `kinds`
   * (null: deletes it; see `RepoThreadPreferences.set`), when it reads the
   * repository now. At a conversation's cap, its counted principals that
   * are deleted for good are cleared first (one directory read), and the
   * command tried again on the same conversation.
   */
  async setThreadPreference(
    principal: string,
    grantId: string | null,
    number: number,
    kinds: readonly SubjectKind[],
    state: ThreadState | null,
    expected?: string,
  ): Promise<ThreadCommand | { status: "gone" | "not_found" }> {
    if (this.#gone()) return { status: "gone" };
    return this.#measured("setThreadPreference", async () => {
      await this.checkEpoch();
      if (this.#refusesReads()) return { status: "gone" as const };
      const ceilings = await this.#authority.rolesPulled(principal, grantId);
      const root = rootIdentity({ principalId: principal, grantId, ceilingIds: ceilings });
      // The conversation the first attempt found (or the one the caller expects): the second sets
      // that one only (the number given to another meanwhile answers as none).
      let pinned: string | undefined = expected;
      // Judged again right before each attempt, with no await between.
      const command = (): ThreadCommand | { status: "gone" | "not_found" } => {
        const reads =
          this.events.visibility() === "public" ||
          this.#authority.roleNow(principal, ceilings) !== null;
        if (this.#gone() || this.#refusesReads() || !reads) return { status: "gone" };
        const subject = this.threads.subjectOf(number);
        if (
          !subject ||
          !kinds.includes(subject.kind) ||
          (pinned !== undefined && subject.conversation !== pinned)
        )
          return { status: "not_found" };
        pinned = subject.conversation;
        return this.ctx.storage.transactionSync(() =>
          this.threads.set(principal, root, subject, state),
        );
      };
      const first = command();
      if (first.status !== "full" || first.cap !== "thread" || pinned === undefined) return first;
      const [conversation, deleted] = [pinned, await this.#deletedPrincipals(first.principals)];
      if (deleted.length > 0)
        this.ctx.storage.transactionSync(() => this.threads.forget(conversation, deleted));
      return command();
    });
  }

  /**
   * A page of the directory's copy of this repository's preferences of
   * conversations of `kind`, after `after` in `(principal, conversation)`
   * order, each saying whether its principal is still there.
   */
  async #threadCopy(
    kind: SubjectKind,
    after: readonly [string, string] | null,
    limit: number,
  ): Promise<(ThreadRow & { active: boolean })[]> {
    this.git.context.metrics.count("d1.query", { db: "directory", op: "thread_copy" });
    const { results } = await this.env.DIRECTORY.withSession("first-primary")
      .prepare(
        `SELECT t.principal_id, t.conversation, t.number, t.root_id, t.state, t.revision,
           t.epoch_gen, t.at, coalesce(p.lifecycle IN ('active', 'suspended'), 0) AS active
         FROM thread_preferences t INDEXED BY thread_preferences_repo
           LEFT JOIN principals p ON p.id = t.principal_id
         WHERE t.repo_id = ?1 AND t.kind = ?2 AND (t.principal_id, t.conversation) > (?3, ?4)
         ORDER BY t.principal_id, t.conversation LIMIT ?5`,
      )
      .bind(this.#repoId(), kind, after?.[0] ?? "", after?.[1] ?? "", limit)
      .all<{
        principal_id: string;
        conversation: string;
        number: number;
        root_id: string;
        state: ThreadRow["state"];
        revision: number;
        epoch_gen: number;
        at: number;
        active: number;
      }>();
    return results.map((r) => ({
      principal: r.principal_id,
      root: r.root_id,
      conversation: r.conversation,
      number: r.number,
      kind,
      state: r.state,
      revision: r.revision,
      epochGen: r.epoch_gen,
      at: r.at,
      active: r.active === 1,
    }));
  }

  /** Where branch `headRef` is, for a pull request's base. */
  async pullHeadTip(headRef: string): Promise<{ sha: string | null; refVersion: number }> {
    // Versions are ordered by the restore generation: the directory's is taken first.
    await this.checkEpoch();
    return this.pullSource.tip(headRef);
  }

  /** A pull request of `baseRepoId` follows branch `headRef` here (see `PullSource.register`). */
  async registerOutgoingPull(input: Parameters<PullSource["register"]>[0]): Promise<{
    sha: string | null;
    refVersion: number;
  }> {
    await this.checkEpoch();
    return this.pullSource.register(input);
  }

  /**
   * Commits a write a pull request's base made of its head branch here
   * (see `ForkPulls.receiveHeadWrite`).
   */
  pullHeadWrite(input: PullHeadWrite): Promise<Browsed<{ sha: string }>> {
    return this.#measured("pullHeadWrite", () => this.#forkPulls.receiveHeadWrite(input));
  }

  /** A pull request of `baseRepoId` no longer follows a branch here (as of `generation`). */
  async unregisterOutgoingPull(baseRepoId: string, number: number, generation: number) {
    await this.#epochFirst();
    this.pullSource.unregister(baseRepoId, number, generation);
  }

  /** A revision a pull request's base imports: the live packs, leased, if `sha` is a commit here. */
  async exportRevision(input: {
    readonly sha: string;
    readonly holder: string;
    readonly ttlMs: number;
  }) {
    await this.#epochFirst();
    return this.pullSource.exportRevision(input);
  }

  /** A new fork's storage: its network, HEAD and borrowed packs, and the labels it starts with (its account's defaults; needs `identity`). */
  initFork(
    input: { networkId: string; head: string | null; packs: readonly ViewPack[] },
    identity?: RepoIdentity & { readonly actor: string | null },
    labels: readonly LabelSpec[] = [],
  ): void {
    this.#initializeStorage(identity, labels, () => {
      if (isNetworkId(input.networkId))
        recordNetwork(this.ctx.storage, input.networkId, this.git.context.now());
      this.#network().initFork(input);
    });
  }

  /** One bounded step of a new fork's graph copy from its parent (see `RepoNetwork.copyGraphStep`). */
  copyForkGraph(input: CopyStepInput): Promise<CopyStep> {
    return this.#network().copyGraphStep(input);
  }

  /** Sets a new fork's refs, once its commit graph is complete, as `actor` (who forked). */
  async finishFork(refs: readonly ExportedRef[], actor?: RefActor): Promise<void> {
    await this.checkEpoch();
    this.#network().finishFork(refs, actor);
  }

  /**
   * Takes the directory's epoch for this repository if it is newer than the
   * recorded one (after a restore). Runs before this instance's first
   * commit; a restore runbook calls it to take the new epoch at once.
   */
  async checkEpoch(): Promise<void> {
    await this.events.checkEpoch((recorded) =>
      readDirectoryEpoch(
        this.env,
        this.git.context.metrics,
        this.#repoId(),
        recorded,
        this.git.context.now(),
      ),
    );
    // A new epoch's snapshot goes out even if nothing else is written.
    this.#armOutbox();
  }

  /**
   * The restore generation, taken before an entry other objects call by id
   * does any work (they reach it without the directory, which would have
   * missed a deleted repository); not for an erasing or erased object.
   */
  async #epochFirst(): Promise<void> {
    if (!this.#gone()) await this.checkEpoch();
  }

  /** The repository's current snapshot for a read-model rebuild (null without an identity). */
  exportSnapshot(): RepoExport | null {
    return this.events.exportSnapshot();
  }

  /**
   * A page of the repository's entities for a read model's reconciliation
   * (`repo/export.ts`), read once the epoch is checked: null without an
   * identity (or once erased), `stale` under another epoch or ownership
   * than the export's.
   */
  async exportPage(request: ExportPageRequest): Promise<ExportPage | "stale" | null> {
    if (this.#gone()) return null;
    await this.checkEpoch();
    return readExportPage(
      {
        position: () => this.events.exportPosition(),
        entries: (kind, after, limit) =>
          kind === "subjects"
            ? this.issues.exportKeys(after, limit)
            : kind === "labels"
              ? this.subjectMeta.exportLabels(after, limit)
              : this.subjectMeta.exportMilestones(after, limit),
      },
      request,
    );
  }

  /**
   * A page of the repository's entities for an org export
   * (`repo/export-capture.ts`), read once the epoch is checked: `gone`
   * without an identity, once erased or while being deleted; `stale` under
   * another epoch or ownership than the export's.
   */
  async capturePage(request: CapturePageRequest): Promise<CapturePage | "stale" | "gone"> {
    if (this.#gone()) return "gone";
    await this.checkEpoch();
    return readCapturePage(new RepoCapture(this.git), request);
  }

  /**
   * Starts export `exportId`: until it is sealed, released or cancelled, or
   * `fencedUntil` passes, no change to what it captures is taken (409
   * `repo_exporting`); until it is released or cancelled, or `assetHoldMs`
   * passes, no release asset's object is deleted. Each bound is capped
   * (`EXPORT_HOLD_POLICY`). `name` is the directory's, recorded first in
   * the same transaction (a rename the directory took before the export's
   * marker). The same export again answers its hold while it fences under
   * the same marker (`directoryToken`), and is refused by its state
   * otherwise. Refused for a repository being deleted, transferred, still
   * generated or importing (`repo_not_ready`), one no longer `ownerId`'s
   * under a name no newer than `name`'s (`repo_moved`: a transfer or rename
   * landed after the directory's marker was read), and while another
   * export's fence stands. Only through `repos/exports.ts`, which holds
   * the directory first.
   */
  beginExport(input: {
    readonly exportId: string;
    readonly fencedUntil: number;
    readonly assetHoldMs: number;
    readonly directoryToken: string;
    readonly ownerId: string;
    readonly name: NonNullable<RepoUpdate["name"]>;
  }): Promise<BeginExportAnswer> {
    if (this.#gone()) return Promise.resolve({ ok: false, code: "repo_deleted" });
    return this.#measured("beginExport", async () => {
      await this.checkEpoch();
      const begun = this.exportHolds.begin(
        input,
        () => {
          if (this.#gone() || this.events.isDeleted()) return "repo_deleted";
          if (this.events.isTransferring()) return "repo_transferring";
          if (this.#writeRefusal() || !this.events.hasIdentity()) return "repo_not_ready";
          if (!this.events.ownedAsRead(input.ownerId, input.name.gen)) return "repo_moved";
          // An import's commit would wait for the fence, and its refs are not the repository's yet.
          if (this.#importRunning()) return "repo_not_ready";
          return undefined;
        },
        () => this.events.update({ name: input.name, actor: null }),
      );
      this.#armOutbox();
      this.#ensureAuditArchive();
      return begun;
    });
  }

  /**
   * Extends a standing export's fence to `fencedUntil` and its asset hold
   * (a bound left out is kept), never past the export's lifetime; refused
   * once it is released, cancelled or its fence lapsed unsealed, for a
   * fence once it is sealed, and for an asset hold whose bound has passed
   * (`assets_lapsed`). Only through `repos/exports.ts`.
   */
  renewExport(input: {
    readonly exportId: string;
    readonly fencedUntil?: number;
    readonly assetHoldMs?: number;
  }): Promise<RenewExportAnswer> {
    if (this.#gone()) return Promise.resolve({ ok: false, code: "not_found" });
    return this.#measured("renewExport", async () => {
      await this.checkEpoch();
      return this.exportHolds.renew(input);
    });
  }

  /**
   * The export's cutoff: sealed while its fence stands, the export may be
   * published as captured, whatever happens to the repository after but
   * its deletion; the fence ends and the asset hold stays. `cancelled` (a
   * deletion, before or after the seal, or a restore came first),
   * `released` or `lapsed`: it must not be published.
   */
  sealExport(input: { readonly exportId: string }): Promise<SealExportAnswer> {
    if (this.#gone()) return Promise.resolve({ ok: false, code: "not_found" });
    return this.#measured("sealExport", async () => {
      await this.checkEpoch();
      // A deletion's start cancels every export in its own transaction: none is left to seal
      // once the repository is being deleted.
      return this.exportHolds.seal(input.exportId);
    });
  }

  /**
   * Ends the export's fence and asset hold, whatever state it is in (also
   * while being deleted). An export not begun here whose directory marker
   * `directoryToken` stands is kept cancelled (see `RepoExportHolds.release`).
   * When reconciling a lost marker, `onlyUnsealed` preserves a concurrent
   * seal and its asset hold and requires the original marker token.
   */
  releaseExport(input: {
    readonly exportId: string;
    readonly directoryToken: string | null;
    readonly onlyUnsealed?: boolean;
  }): Promise<ReleaseExportAnswer> {
    if (this.#gone()) return Promise.resolve({ ok: false, code: "not_found" });
    return this.#measured("releaseExport", async () => {
      await this.checkEpoch();
      if (input.onlyUnsealed) {
        const hold = this.exportHolds.get(input.exportId);
        if (!hold || hold.directoryToken !== input.directoryToken)
          return { ok: false as const, code: "not_found" as const };
        if (hold.state === "sealed") return { ok: true as const, hold };
      }
      const released = this.exportHolds.release(input.exportId, input.directoryToken);
      // Retained objects due meanwhile go now.
      if (released.ok) this.git.jobs.ensure("release_assets", RELEASE_ASSETS_JOB);
      return released;
    });
  }

  /** The export's hold as it stands; null for no such export (or once erased). */
  exportHold(input: { readonly exportId: string }): Promise<ExportHold | null> {
    if (this.#gone()) return Promise.resolve(null);
    return this.#measured("exportHold", async () => {
      await this.checkEpoch();
      return this.exportHolds.get(input.exportId);
    });
  }

  /** The bound on an export bundle's fallback (see `repo/export-bundle.ts`). Tests may replace it. */
  exportBundlePolicy: ExportBundlePolicy = {};

  /**
   * The bundle export `exportId` gets, planned while its fence stands
   * (`repo/export-bundle.ts`): its header and the stored pack bytes, read-
   * leased for the exporter; refused while the fence does not stand, for a
   * current pull request head that is not a commit, a required object that
   * is gone, or a fallback past its memory bound.
   */
  async planExportBundle(request: ExportBundleRequest): Promise<ExportBundleAnswer | "gone"> {
    if (this.#gone()) return "gone";
    const memoryBlocks = this.#memoryBlocks();
    return this.#measured("planExportBundle", async () => {
      await this.checkEpoch();
      return planExportBundle(
        {
          git: this.git,
          memoryBlocks,
          repoId: this.#repoId(),
          fenced: (exportId) => this.exportHolds.get(exportId)?.state === "fenced",
          releaseRoots: () => this.releases.roots(),
          policy: this.exportBundlePolicy,
        },
        request,
      );
    });
  }

  /**
   * The stored objects of release assets `ids`, for export `exportId` while
   * its fence stands (null otherwise): the export copies them under its
   * asset hold, after its seal.
   */
  async exportAssetObjects(input: {
    readonly exportId: string;
    readonly ids: readonly number[];
  }): Promise<ExportAssetObject[] | null> {
    if (this.#gone()) return null;
    return this.#measured("exportAssetObjects", async () => {
      await this.checkEpoch();
      if (this.exportHolds.get(input.exportId)?.state !== "fenced") return null;
      return exportAssetObjects(this.#repoId(), (id) => this.releaseAssets.get(id), input.ids);
    });
  }

  /** The tombstone the deletion puts into the read model (null without an identity). */
  async deletionTombstone(): Promise<RepoExport | "not_frozen" | null> {
    // Erased (or being erased) here: nothing left to put in.
    if (this.#closed) return null;
    await this.checkEpoch();
    return this.events.deletionTombstone();
  }

  /**
   * The deletion's first steps, each safe to redo: freeze the repository
   * and emit its tombstone (once; from then on no background job but the
   * audit archive runs), send its events and archive its audit rows within
   * `budgetMs`. Ready for the erase when nothing is left to send or archive
   * and no other call or alarm runs in this object.
   */
  prepareDeletion(
    actor: JobActor | string | null,
    budgetMs: number,
  ): Promise<{ ready: boolean; events: number; auditRows: number }> {
    // Erased (or being erased) here, by a run of the deletion before it was reopened: nothing
    // left to send or archive.
    if (this.#closed) return Promise.resolve({ ready: true, events: 0, auditRows: 0 });
    return this.#measured("prepareDeletion", async () => {
      await this.checkEpoch();
      // Every export not released is cancelled as the deletion starts, a sealed one too:
      // deleting a repository cancels its export.
      this.ctx.storage.transactionSync(() => {
        this.events.markDeleted(actor);
        if (this.events.isDeleted()) this.exportHolds.cancelForDeletion();
      });
      this.#parkJobs();
      const deadline = this.git.context.now() + budgetMs;
      if (this.outbox.pending() > 0) {
        const sent = await this.outbox.drain(this.#repoId());
        if (!sent.ok) this.#log().warn("sending events failed", { error: sent.error });
      }
      const archiver = this.#auditArchiver();
      try {
        while (unarchivedAuditRows(this.ctx.storage) > 0 && this.git.context.now() < deadline)
          await archiver.runSlice(DELETION_SLICE);
      } catch (error) {
        this.#log().warn("archiving audit records failed", { error });
      }
      const events = this.outbox.pending();
      const auditRows = unarchivedAuditRows(this.ctx.storage);
      // Whatever is left, the alarm retries meanwhile.
      this.#armOutbox();
      this.#ensureAuditArchive();
      const alone = this.#inFlight === 1;
      return { ready: events === 0 && auditRows === 0 && alone, events, auditRows };
    });
  }

  /**
   * The deletion's last step: erases what the repository stored outside
   * this object (see `eraseRepository`), then this object's storage and
   * alarm. Refused unless the deletion froze the repository first.
   */
  eraseForDeletion(): Promise<EraseOutcome | "not_frozen"> {
    // Concurrent callers (a request and the cron) share one erase.
    this.#erasing ??= this.#erase().finally(() => {
      this.#erasing = undefined;
    });
    return this.#erasing;
  }

  #erasing: Promise<EraseOutcome | "not_frozen"> | undefined;

  #erase(): Promise<EraseOutcome | "not_frozen"> {
    return this.#measured("eraseForDeletion", async () => {
      if (this.#hasGitStorage()) {
        // An object without an identity (created before identities existed)
        // cannot record the freeze; the directory's mark stands for it.
        if (this.events.hasIdentity() && !this.events.isDeleted()) return "not_frozen";
        if (this.#inFlight > 1) return "busy";
        this.#closed = true;
        let outcome: EraseOutcome;
        try {
          outcome = await eraseRepository(
            this.git,
            this.env,
            this.#repoId(),
            this.events.account()?.accountId,
          );
        } catch (error) {
          this.#closed = false;
          throw error;
        }
        if (outcome !== "erased") {
          this.#closed = false;
          return outcome;
        }
      }
      this.#closed = true;
      await this.ctx.storage.deleteAlarm();
      await this.ctx.storage.deleteAll();
      return "erased";
    });
  }

  /**
   * Why no upload, import or write is taken now: 404 when the repository is
   * gone or going (or still being generated from a template), 409 while a
   * transfer moves it.
   */
  #writeRefusal(): WriteRefusal | undefined {
    if (this.#closed || !this.#hasGitStorage() || this.events.isDeleted())
      return { status: 404, code: "repo_not_found", error: REPO_DELETED };
    if (this.events.isTransferring())
      return { status: 409, code: "repo_transferring", error: REPO_TRANSFERRING };
    if (this.#generation.templateId() !== undefined)
      return { status: 404, code: "repo_not_found", error: REPO_DELETED };
    return undefined;
  }

  #captureRefusal(): WriteRefusal | undefined {
    const refused = this.#writeRefusal();
    if (refused) return refused;
    const fenced = this.#exportFenced();
    return fenced ? { status: 409, code: "repo_exporting", error: fenced } : undefined;
  }

  #importRunning(): boolean {
    return (
      this.ctx.storage.sql
        .exec("SELECT 1 FROM jobs WHERE kind = 'import' AND state IN ('queued', 'running') LIMIT 1")
        .toArray().length > 0
    );
  }

  #exportFenced(): string | undefined {
    return this.exportHolds.fencing() ? REPO_EXPORTING : undefined;
  }

  /**
   * Erased, or being erased, here: what an entry may answer before taking
   * the restore generation (anything else may be an object restored from
   * before its deletion, which only the generation tells).
   */
  #gone(): boolean {
    return this.#closed || !this.#hasGitStorage();
  }

  /** No read: the repository is gone or going (a transfer does not stop reads). */
  #refusesReads(): boolean {
    return this.#closed || !this.#hasGitStorage() || this.events.isDeleted();
  }

  #hasGitStorage(): boolean {
    return (
      this.ctx.storage.sql
        .exec<{ n: number }>(
          "SELECT count(*) AS n FROM sqlite_master WHERE type = 'table' AND name = 'git_meta'",
        )
        .one().n > 0 &&
      this.ctx.storage.sql.exec<{ n: number }>("SELECT count(*) AS n FROM git_meta").one().n > 0
    );
  }

  /** One slice of compacting borrowed packs to keep the view under the cap. */
  async compactViewSlice(input: CompactSliceInput) {
    await this.#epochFirst();
    return this.#network().compactSlice(input);
  }

  async swapCompactedView(output: string, sources: readonly string[]): Promise<ViewPack> {
    await this.#epochFirst();
    return this.#network().swapCompacted(output, sources);
  }

  /**
   * The registry rows of packs under `networkId` (the network collection's
   * snapshot), which it claims at `claimSeq`.
   */
  async networkSnapshot(networkId: string, claimSeq: number): Promise<MemberPack[]> {
    // An erased object restarted with empty storage holds nothing: it says
    // so by failing, and the network checks the directory.
    if (!this.#hasGitStorage()) throw new Error("git storage is not initialized");
    await this.#epochFirst();
    return this.#network().networkSnapshot(networkId, claimSeq);
  }

  /**
   * Acknowledges shared packs the network condemns (no new leases), with
   * when leases on them end; refuses for packs its view holds, which the
   * network then claims again at `claim.seq`.
   */
  async condemnShared(
    packIds: readonly string[],
    claim: { readonly networkId: string; readonly seq: number },
  ): Promise<CondemnAnswer> {
    await this.#epochFirst();
    return this.#network().condemnShared(packIds, claim);
  }

  /**
   * Fork networks recorded in this version of the repository. Restoring
   * an earlier bookmark can remove later memberships from this view.
   */
  async restoreNetworks(): Promise<string[]> {
    await this.#epochFirst();
    const ids = this.ctx.storage.sql
      .exec<{ network_id: string }>(
        "SELECT network_id FROM networks UNION SELECT DISTINCT network_id FROM packs",
      )
      .toArray()
      .map((r) => r.network_id);
    if (this.#hasGitStorage()) ids.push(this.git.networkId());
    return [...new Set(ids)].sort();
  }

  /**
   * A page of the restored pack view checked against its networks and the
   * bucket (see restore-check.ts), with the reclaim job's progress;
   * verified only at the generation `expectedEpoch`.
   */
  restoreReconciliation(input: {
    expectedEpoch: number;
    directoryDeleted?: boolean;
    after?: string;
    limit: number;
  }): Promise<Reconciliation> {
    if (this.#closed)
      return Promise.resolve({
        epochGen: 0,
        reclaim: null,
        networks: [],
        packs: [],
        next: null,
        verified: false,
        unverified: ["repository_deleted"],
      });
    return this.#measured("restoreReconciliation", async () => {
      await this.#epochFirst();
      return restoreReconciliation(
        {
          git: this.git,
          bucket: this.env.GIT,
          network: (networkId) => this.env.NETWORK.getByName(networkId),
          repoId: this.#repoId(),
          epochGen: this.events.epochGen(),
          deleted: () => this.events.isDeleted(),
        },
        input,
      );
    });
  }

  /** Of `packIds`, those this registry names (the network's orphan sweep asks every member). */
  async registeredPacks(packIds: readonly string[]): Promise<string[]> {
    await this.#epochFirst();
    return this.#network().registeredPacks(packIds);
  }

  /**
   * Starts a detach into `newNetworkId` as `operation` (the network object
   * calls this); it runs in the alarm. The saved operation is answered ok
   * again, another refused while it is unresolved (`detach_conflict`).
   * Refused (`too_large`) before anything changes when the repository is
   * over `detachLimits`, or has more objects than a rewrite may scan.
   * Throws when its restore generation cannot be read: a refusal would let
   * the network undo a start a later delivery could still accept.
   */
  async beginDetachOperation(
    newNetworkId: string,
    operation: DetachOperation,
  ): Promise<BeginDetachResult> {
    await this.#epochFirst();
    return this.#beginDetach(newNetworkId, operation);
  }

  /**
   * `beginDetachOperation` without an operation, for a network object
   * deployed before starts were saved: it keeps no intent, so a start it
   * cannot make is refused for it to undo, never thrown.
   */
  async beginDetach(newNetworkId: string): Promise<BeginDetachResult> {
    try {
      await this.#epochFirst();
    } catch {
      return { ok: false, error: "the repository's restore generation could not be read" };
    }
    return this.#beginDetach(newNetworkId);
  }

  #beginDetach(newNetworkId: string, operation?: DetachOperation): BeginDetachResult {
    const network = this.#network();
    const decided = network.startedDetach(newNetworkId, operation);
    if (decided) return decided;
    const tooLarge = network.detachTooLarge({
      ...this.detachLimits,
      objects: Math.min(this.detachLimits.objects, this.maintenance.maxRewriteObjects),
    });
    if (tooLarge) return network.refuseDetach(tooLarge, operation);
    const now = this.git.context.now();
    // The one it leaves too (an object older than the history has no record of it).
    if (this.#hasGitStorage()) recordNetwork(this.ctx.storage, this.git.networkId(), now);
    if (isNetworkId(newNetworkId)) recordNetwork(this.ctx.storage, newNetworkId, now);
    return network.beginDetach(newNetworkId, operation);
  }

  /** Where the repository's detach stands (blocked: why, its phase and its cursor), for operators. */
  async detachStatus(): Promise<DetachStatus | undefined> {
    await this.#epochFirst();
    return this.#measured("detachStatus", () => this.#network().detachStatus());
  }

  /**
   * Continues a blocked detach from its saved cursor, for an operator once
   * its cause is mended (see `resumeDetach` in network/detach.ts). Refused
   * for a repository being deleted: its deletion wins.
   */
  async resumeDetach(
    options: { readonly fromStart?: boolean } = {},
  ): Promise<ResumeDetachResult | { ok: false; code: "repo_deleted"; error: string }> {
    const deleted = { ok: false as const, code: "repo_deleted" as const, error: REPO_DELETED };
    await this.#epochFirst();
    if (this.#closed) return deleted;
    return this.#measured("resumeDetach", () => {
      if (this.#closed || this.events.isDeleted()) return deleted;
      return this.#network().resumeDetach(options);
    });
  }

  /** Writes and reads back one value in this object's SQLite storage (used by /healthz). */
  async healthProbe(nonce: string, meta: RequestMeta = {}): Promise<boolean> {
    await this.ctx.storage.put("healthz", nonce);
    createMetrics(this.env.METRICS, { payer: () => DEPLOYMENT }).count("do.rows_written", {
      class: "RepoDO",
      op: "healthProbe",
    });
    const ok = (await this.ctx.storage.get<string>("healthz")) === nonce;
    createLogger({ ...meta, do: "RepoDO" }).debug("healthz probe", { ok });
    return ok;
  }
}

function hasMeta(meta: MetaInput): boolean {
  return meta.labels !== undefined || meta.assignees !== undefined || meta.milestone !== undefined;
}
