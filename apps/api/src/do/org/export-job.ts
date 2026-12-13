import { type Job, type JobHandler, type JobQueue, newUlid } from "@fyrden/adapters-cloudflare/git";
import { createLogger, type Metrics } from "@fyrden/adapters-cloudflare/obs";
import { FYRDEN_RELEASE } from "@fyrden/api-contract";
import {
  ArchiveEntriesCheck,
  checkBundleRefs,
  EXPORT_BOUNDS,
  EXPORT_FILE_LINE_KIND,
  EXPORT_FORMAT_MAJOR,
  EXPORT_FORMAT_MINOR,
  EXPORT_FORMAT_NAME,
  EXPORT_VALIDATION_ORDER,
  ExportEligibility,
  type ExportEligibilityTally,
  type ExportEntityFile,
  type ExportManifest,
  type ExportRelease,
  type ExportRepoEntry,
  type ExportValidatedFile,
  encodeExportLine,
  encodeExportManifest,
  estimateRowsWritten,
  exportPaths,
  externalAuthorSource,
  type ImportLimits,
  isPrincipalId,
  MAX_EXPORT_PRINCIPALS,
  MAX_EXPORT_REPOS,
  type OrgRole,
  parseExportLine,
  RepoArchiveValidator,
  validationKeysOf,
} from "@fyrden/domain";
import { isValidRefname } from "@fyrden/git-core";
import { FETCH_LEASE_TTL_MS } from "../../git/fetch/plan.js";
import {
  beginRepoExport,
  releaseRepoExport,
  renewRepoExport,
  sealRepoExport,
} from "../../repos/exports.js";
import type { ExportPackPart, PlannedBundle } from "../repo/export-bundle.js";
import type { CapturedEntity, CapturedRepo, CaptureKey } from "../repo/export-capture.js";
import {
  bundleBytes,
  deleteObjects,
  exportPrefix,
  holdsRecorded,
  LeaseLapsedError,
  listObjects,
  ObjectTooLargeError,
  type ObjectWriter,
  openStoredObject,
  putHashed,
  type RecordedObject,
  renewingWhile,
  UnreadableObjectError,
  type WrittenObject,
} from "./export-objects.js";

/*
 * An organization export, run as the account's `org_export` job (its id is
 * the export's). Its state lives in the account's tables, each step
 * recorded under the job's claim before the effect it leads to, so a slice
 * that lost its claim records nothing and its successor resumes from the
 * last recorded step. Per repository: begin under a fresh export id per
 * attempt (the repository's write fence and asset hold), capture its
 * entities page by page, validate them, plan its bundle, seal, copy the
 * bundle and the release assets (hashing each), release. Then the cutoff
 * drops the repositories deleted since, `principals.jsonl` is read from the
 * directory, each repository's files are written and validated again, every
 * object is checked to hold what its put wrote (its writer's token, length
 * and MD5, read back with a HEAD), the repositories' entries are cataloged
 * a page a slice, and `repos.jsonl` and finally `manifest.json` publish
 * the archive. Nothing is deleted while the export runs: once it is
 * published (or has failed), the `org_export_cleanup` job deletes every
 * key under its prefix the archive does not name (or every key). Assignees
 * that are not principals (an earlier import's external authors) are
 * dropped from the lines; release assets carry a stand-in digest of the
 * same length until their objects are copied and hashed.
 */

/** Proposed. Tests may replace fields. */
export const ORG_EXPORT_POLICY = {
  /** The write fence a begin or renewal asks for. */
  fenceMs: 5 * 60_000,
  /** The asset hold a begin or renewal asks for. */
  assetHoldMs: 60 * 60_000,
  /** Capture pages read per slice. */
  pagesPerSlice: 10,
  /** Attempts at one repository before the export fails. */
  maxRepoAttempts: 5,
  maxSettingsWaits: 5,
  /** Wait before a repository's next attempt. */
  retryMs: 30_000,
  /** Repositories listed per directory read. */
  listBatch: 100,
  /** Ids per directory lookup (D1 binds at most 100 parameters), one lookup a slice. */
  lookupBatch: 90,
  /** Keys per delete from the assets bucket (R2 takes at most 1,000), one delete a slice. */
  deleteBatch: 1000,
  /** Holds a failed export's cleanup releases a slice. */
  releaseBatch: 10,
  /** Bytes of lines per staged chunk row (one line always fits). */
  chunkBytes: 1024 * 1024,
  /** Validation keys one repository may hold in a slice; past it the export is refused. */
  maxValidationKeys: 2_000_000,
  /**
   * Times a sweep whose listing cursor R2 refused starts again from the
   * prefix's first key; past them it stops, its leftovers logged.
   */
  sweepRestarts: 3,
  /** Repositories whose entries are cataloged a slice before publication. */
  catalogBatch: 50,
  /** Objects checked a slice before publication, one HEAD each. */
  verifyBatch: 100,
  /** Times a file a stale put overwrote is written again before the export is refused. */
  rewrites: 2,
};

interface RepoCatalog {
  readonly after: string;
  readonly tally: ExportEligibilityTally | null;
  readonly totals: ExportManifest["totals"];
}

/** A file an export writes and then checks, `chunks(first)` giving its bytes for each write. */
interface CheckedWrite {
  readonly key: string;
  readonly bytes: number;
  readonly chunks: (first: boolean) => AsyncIterable<Uint8Array>;
}

/**
 * What the archive records for each plan. Free: the format note's example
 * values. Paid: Proposed. Neither is an importer's real limit yet.
 */
export const EXPORT_IMPORT_LIMITS: readonly ImportLimits[] = [
  {
    plan: "free",
    maxPackBytesPerRepo: 30 * 1024 * 1024,
    maxDeclaredObjectsPerRepo: 100_000,
    maxHeaderEntriesPerRepo: 10_000,
    maxHeaderBytesPerRepo: 1024 * 1024,
    maxValidationKeysPerRepo: 500_000,
    maxRowsWritten: 50_000,
  },
  {
    plan: "paid",
    maxPackBytesPerRepo: 2 * 1024 * 1024 * 1024,
    maxDeclaredObjectsPerRepo: 5_000_000,
    maxHeaderEntriesPerRepo: 100_000,
    maxHeaderBytesPerRepo: 16 * 1024 * 1024,
    maxValidationKeysPerRepo: 2_000_000,
    maxRowsWritten: 5_000_000,
  },
];

export type ExportEffect =
  | "begin"
  | "renew"
  | "capture"
  | "plan"
  | "seal"
  | "copy"
  | "release"
  | "recheck"
  | "principals"
  | "purge"
  | "cutoff"
  | "write"
  | "verify";

/** Pause points before each effect, and after a cutoff decision, for tests. */
export const orgExportHooks: {
  beforeEffect?: (effect: ExportEffect, repoId: string | null) => Promise<void>;
  afterEffect?: (effect: ExportEffect, repoId: string | null) => Promise<void>;
} = {};

export interface OrgExportHost {
  readonly env: Env;
  readonly storage: DurableObjectStorage;
  readonly jobs: JobQueue;
  readonly metrics: Metrics;
  now(): number;
  /** The organization's id; null for a user's account or one not set up. */
  orgId(): string | null;
  accountRole(principalId: string): OrgRole | null;
}

export type StartExportAnswer =
  | { ok: true; exportId: string }
  | { ok: false; code: "not_an_org" | "invalid_request" | "org_not_found" | "forbidden" }
  | { ok: false; code: "export_running"; exportId: string };

/** A start as the account answers it: an export inserted whose alarm could not be armed is `arming_failed`. */
export type ArmedStartAnswer =
  | StartExportAnswer
  | { ok: false; code: "arming_failed"; exportId: string };

/** What a published export recorded of its archive: as its manifest says. */
export interface ExportSummary {
  readonly repos: number;
  readonly totals: ExportManifest["totals"];
  /** Null for an export published before its eligibility was recorded. */
  readonly eligibility: ExportManifest["eligibility"] | null;
}

export interface ExportStatus {
  readonly exportId: string;
  readonly state: "running" | "published" | "failed";
  readonly phase: string;
  readonly error: string | null;
  readonly prefix: string | null;
  readonly requestedBy: string | null;
  readonly createdAt: number;
  readonly updatedAt: number;
  /** Null until published. */
  readonly summary: ExportSummary | null;
  readonly counts: {
    readonly repos: number;
    readonly kept: number;
    readonly excluded: number;
    readonly pending: number;
  };
  readonly repos: readonly {
    readonly repoId: string;
    readonly phase: string;
    readonly outcome: "kept" | "excluded" | null;
    readonly reason: string | null;
  }[];
}

type ExportPhase =
  | "listing"
  | "repos"
  | "cutoff"
  | "principals"
  | "assembling"
  | "verifying"
  | "cataloging"
  | "publishing"
  | "sweeping"
  | "failing"
  | "finished";

type RepoPhase =
  | "pending"
  | "beginning"
  | "capturing"
  | "planning"
  | "sealing"
  | "copying"
  | "releasing"
  | "unwinding"
  | "done"
  | "cut"
  | "assembled"
  | "excluded";

/** Phases in which the repository's current attempt may hold a fence, an asset hold or a lease. */
const HOLDING: readonly RepoPhase[] = [
  "beginning",
  "capturing",
  "planning",
  "sealing",
  "copying",
  "releasing",
  "unwinding",
];

type PrincipalRow = { id: string; type: string; handle: string | null };

type ExportRow = {
  export_id: string;
  state: "running" | "published" | "failed";
  phase: ExportPhase;
  deployment_id: string;
  requested_by: string | null;
  list_after: string | null;
  cutoff_at: number | null;
  verified_after: string | null;
  sweep_cursor: string | null;
  sweep_restarts: number;
  catalog: string | null;
  summary: string | null;
  repo_count: number;
  kept_count: number;
  excluded_count: number;
  error: string | null;
  created_at: number;
  updated_at: number;
};

type RepoRow = {
  repo_id: string;
  phase: RepoPhase;
  attempt: number;
  settings_waits: number;
  attempt_id: string | null;
  run_after: number;
  state: string | null;
};

/** Staged files of a planned bundle: its header's refs, its header's bytes (base64 slices). */
const BUNDLE_REFS = "bundleRefs";
const BUNDLE_HEADER = "bundleHeader";

const CAPTURE_FILES = EXPORT_VALIDATION_ORDER.filter(
  (f): f is ExportEntityFile => f !== "missingObjects",
);

/** How often a streaming bundle's read lease is renewed: as a fetch renews its own. */
const LEASE_RENEW_MS = Math.floor(FETCH_LEASE_TTL_MS / 3);

/**
 * A bundle as recorded between its plan and its copy; its header's refs,
 * its header's bytes and its missing objects are staged lines.
 */
interface StoredBundle {
  readonly state: PlannedBundle["state"];
  readonly head: PlannedBundle["head"];
  readonly prefix: string;
  readonly refs: number;
  readonly headerEntries: number;
  readonly syntheticRefs: number;
  readonly headerBytes: number;
  readonly pack: {
    readonly part: StoredPart;
    readonly length: number;
    readonly objectCount: number;
    readonly leaseId: string | null;
  } | null;
}

type StoredPart =
  | Extract<ExportPackPart, { kind: "stored" }>
  | (Omit<Extract<ExportPackPart, { kind: "stitched" }>, "header"> & { readonly header: string });

interface RepoState {
  /** Index into `["repo", ...CAPTURE_FILES]` of the kind being captured. */
  kind: number;
  after: CaptureKey | null;
  captured?: CapturedRepo;
  subjectLinks: number;
  bundle?: StoredBundle;
  bundleFile?: { bytes: number; sha256: string };
  /** The last of the repository's copied objects checked before its release. */
  checkedAfter?: string;
  /** Times the repository's copies were made again because a stale put overwrote one. */
  recopies?: number;
  /** Why an unwinding repository unwinds, and what follows. */
  unwind?: { next: "retry" | "exclude"; reason: string; retryAt?: number };
  /** The validated entry (eligibility recorded at publication). */
  entry?: Omit<ExportRepoEntry, "eligibility">;
}

const STAND_IN_SHA256 = "0".repeat(64);
const encoder = new TextEncoder();
const utf8 = (text: string) => encoder.encode(text).length;

function toBase64(bytes: Uint8Array): string {
  let text = "";
  for (let at = 0; at < bytes.length; at += 0x8000)
    text += String.fromCharCode(...bytes.subarray(at, at + 0x8000));
  return btoa(text);
}
const fromBase64 = (text: string) => Uint8Array.from(atob(text), (c) => c.charCodeAt(0));

/** `bytes` as base64 lines of at most `lineBytes` characters. */
function base64Slices(bytes: Uint8Array, lineBytes: number): string[] {
  const step = Math.max(3, Math.floor((lineBytes - 1) / 4) * 3);
  const lines: string[] = [];
  for (let at = 0; at < bytes.length; at += step)
    lines.push(toBase64(bytes.subarray(at, at + step)));
  return lines;
}

function* mapLines<T>(lines: Iterable<string>, of: (line: string) => T): Generator<T> {
  for (const line of lines) yield of(line);
}

const parseRef = (line: string) => JSON.parse(line) as PlannedBundle["header"][number];

export type ArchiveObjectAnswer =
  | { ok: true; key: string; bytes: number; sha256: string; etag: string }
  | { ok: false; code: "export_not_found" | "export_not_published" | "file_not_found" };

const UNEXPECTED_FAILURE = "the export stopped on an unexpected error";

/** The slice's claim is no longer the job's: nothing more of it is recorded. */
class ClaimLost extends Error {}

const CLEANUP_SUFFIX = ".cleanup";
const cleanupJobId = (exportId: string) => `${exportId}${CLEANUP_SUFFIX}`;
/** A refusal no retry mends: the export fails with this message. */
class ExportRefused extends Error {}

export class OrgExports {
  constructor(private readonly host: OrgExportHost) {}

  get #sql() {
    return this.host.storage.sql;
  }

  #exec(query: string, ...bindings: unknown[]) {
    return this.#sql.exec(query, ...bindings);
  }

  /** Starts an export of the organization's repositories, as deployment `deploymentId` names itself. */
  start(input: { deploymentId: string; requestedBy: string }): StartExportAnswer {
    if (
      typeof input.deploymentId !== "string" ||
      input.deploymentId.length > EXPORT_BOUNDS.deploymentId
    )
      return { ok: false, code: "invalid_request" };
    if (this.host.orgId() === null) return { ok: false, code: "not_an_org" };
    const now = this.host.now();
    const exportId = newUlid(now);
    return this.host.storage.transactionSync((): StartExportAnswer => {
      const role = this.host.accountRole(input.requestedBy);
      if (role === null) return { ok: false, code: "org_not_found" };
      if (role !== "owner") return { ok: false, code: "forbidden" };
      const running = this.#sql
        .exec<{ export_id: string }>(
          "SELECT export_id FROM exports WHERE state = 'running' LIMIT 1",
        )
        .toArray()[0];
      if (running) {
        this.host.jobs.rearm();
        return { ok: false, code: "export_running", exportId: running.export_id };
      }
      this.#exec(
        `INSERT INTO exports (export_id, state, phase, deployment_id, requested_by, created_at,
           updated_at) VALUES (?, 'running', 'listing', ?, ?, ?, ?)`,
        exportId,
        input.deploymentId,
        input.requestedBy,
        now,
        now,
      );
      this.host.jobs.ensure("org_export", exportId, { runAt: now });
      return { ok: true, exportId };
    });
  }

  /** Where an export stands; its repositories in id order, a page of them when `page` is given. */
  status(exportId: string, page?: { offset: number; limit: number }): ExportStatus | null {
    const ex = this.#export(exportId);
    if (!ex) return null;
    const orgId = this.host.orgId();
    const stored = ex.summary === null ? null : (JSON.parse(ex.summary) as Partial<ExportSummary>);
    const summary: ExportSummary | null =
      stored === null
        ? null
        : {
            repos: stored.repos as number,
            totals: stored.totals as ExportSummary["totals"],
            eligibility: stored.eligibility ?? null,
          };
    return {
      exportId,
      state: ex.state,
      phase: ex.phase,
      error: ex.error,
      prefix: ex.state === "published" && orgId ? exportPrefix(orgId, exportId) : null,
      requestedBy: ex.requested_by,
      createdAt: ex.created_at,
      updatedAt: ex.updated_at,
      summary,
      counts: {
        repos: ex.repo_count,
        kept: ex.kept_count,
        excluded: ex.excluded_count,
        pending: ex.repo_count - ex.kept_count - ex.excluded_count,
      },
      repos: this.#sql
        .exec<{
          repo_id: string;
          phase: string;
          outcome: "kept" | "excluded" | null;
          reason: string | null;
        }>(
          `SELECT repo_id, phase, outcome, reason FROM export_repos WHERE export_id = ?
           ORDER BY repo_id LIMIT ? OFFSET ?`,
          exportId,
          page && page.offset >= ex.repo_count ? 0 : (page?.limit ?? -1),
          page?.offset ?? 0,
        )
        .toArray()
        .map((r) => ({ repoId: r.repo_id, phase: r.phase, outcome: r.outcome, reason: r.reason })),
    };
  }

  /**
   * The object at archive path `path` of a published export: only a path
   * its archive names, never another key under its prefix.
   */
  archiveObject(exportId: string, path: string): ArchiveObjectAnswer {
    const ex = this.#export(exportId);
    const orgId = this.host.orgId();
    if (!ex || orgId === null) return { ok: false, code: "export_not_found" };
    if (ex.state !== "published") return { ok: false, code: "export_not_published" };
    const key = `${exportPrefix(orgId, exportId)}${path}`;
    const named = this.#sql
      .exec<{ bytes: number | null; sha256: string | null; etag: string | null }>(
        "SELECT bytes, sha256, etag FROM export_objects WHERE export_id = ? AND object_key = ?",
        exportId,
        key,
      )
      .toArray()[0];
    if (!named || named.bytes === null || named.sha256 === null || named.etag === null)
      return { ok: false, code: "file_not_found" };
    return { ok: true, key, bytes: named.bytes, sha256: named.sha256, etag: named.etag };
  }

  handler(): JobHandler {
    return {
      runSlice: (job) => this.#slice(job),
      exhausted: async (job) => {
        const ex = this.#export(job.jobId);
        if (!ex || ex.phase === "finished") return;
        if (ex.state === "running") this.#fail(job, "the export stopped too many times");
        this.host.jobs.ensure("org_export_cleanup", cleanupJobId(job.jobId));
      },
    };
  }

  /**
   * The `org_export_cleanup` job, a batch a slice: a published export's
   * deletion of what its archive does not name, or a failed export's
   * cleanup after a refusal or exhausted retries.
   */
  cleanupHandler(): JobHandler {
    return {
      runSlice: async (job) => {
        const exportId = job.jobId.slice(0, -CLEANUP_SUFFIX.length);
        const ex = this.#export(exportId);
        if (!ex || ex.phase === "finished") return { done: true };
        try {
          return (await this.#cleanUpBatch(exportId, job)) === "done"
            ? { done: true }
            : { done: false, cursor: this.#cursor("failing"), progress: true };
        } catch (error) {
          if (error instanceof ClaimLost) return { done: false, cursor: null };
          // Never failed for good: its holds are released and its sweep finishes in the end,
          // though a sweep whose restarts ran out leaves the keys it could not list.
          createLogger({ op: "org.export_cleanup" }).warn("an export's cleanup failed", { error });
          return {
            done: false,
            cursor: this.#cursor("failing"),
            runAfterMs: ORG_EXPORT_POLICY.retryMs,
          };
        }
      },
    };
  }

  #export(exportId: string): ExportRow | undefined {
    return this.#sql
      .exec<ExportRow>(
        `SELECT export_id, state, phase, deployment_id, requested_by, list_after, cutoff_at,
           verified_after, sweep_cursor, sweep_restarts, catalog, summary, error, created_at,
           updated_at, repo_count, kept_count, excluded_count
         FROM exports WHERE export_id = ?`,
        exportId,
      )
      .toArray()[0];
  }

  async #slice(job: Job) {
    try {
      const ex = this.#export(job.jobId);
      if (!ex || ex.phase === "finished") return { done: true as const };
      return await this.#step(job, ex);
    } catch (error) {
      if (error instanceof ClaimLost) return { done: false as const, cursor: null };
      if (
        error instanceof ExportRefused ||
        error instanceof UnreadableObjectError ||
        error instanceof ObjectTooLargeError ||
        job.lastAttempt
      ) {
        const refused =
          error instanceof ExportRefused ||
          error instanceof UnreadableObjectError ||
          error instanceof ObjectTooLargeError;
        if (!refused)
          createLogger({ op: "org.export" }).error("an export stopped on an unexpected error", {
            error,
          });
        try {
          this.#fail(job, refused ? error.message : UNEXPECTED_FAILURE);
        } catch (lost) {
          if (lost instanceof ClaimLost) return { done: false as const, cursor: null };
          throw lost;
        }
        return { done: false as const, cursor: this.#cursor("failing"), progress: true };
      }
      throw error;
    }
  }

  #cursor(phase: string): Uint8Array {
    return encoder.encode(phase);
  }

  #recordUnderClaim(job: Job, phase: string, write: () => void): void {
    const kept = this.host.storage.transactionSync(() => {
      if (!this.host.jobs.checkpoint(job, this.#cursor(phase))) return false;
      write();
      return true;
    });
    if (!kept) throw new ClaimLost();
  }

  async #effectUnderClaim<T>(
    job: Job,
    effect: ExportEffect,
    repoId: string | null,
    run: () => T,
  ): Promise<Awaited<T>> {
    await orgExportHooks.beforeEffect?.(effect, repoId);
    this.#assertClaim(job);
    return await run();
  }

  #assertClaim(job: Job): void {
    const row = this.#sql
      .exec<{ claim: number; state: string }>(
        "SELECT claim, state FROM jobs WHERE job_id = ?",
        job.jobId,
      )
      .toArray()[0];
    if (row?.claim !== job.claim || row.state !== "running") throw new ClaimLost();
  }

  #fail(job: Job, message: string): void {
    this.#recordUnderClaim(job, "failing", () =>
      this.#exec(
        `UPDATE exports SET state = 'failed', phase = 'failing', error = ?, updated_at = ?
         WHERE export_id = ? AND state = 'running'`,
        message.slice(0, 500),
        this.host.now(),
        job.jobId,
      ),
    );
  }

  #setPhase(job: Job, phase: ExportPhase, extra = "", ...bindings: unknown[]): void {
    this.#recordUnderClaim(job, phase, () =>
      this.#exec(
        `UPDATE exports SET phase = ?, updated_at = ?${extra} WHERE export_id = ?`,
        phase,
        this.host.now(),
        ...bindings,
        job.jobId,
      ),
    );
  }

  #repoObject(repoId: string, method: string) {
    this.host.metrics.count("do.request", { class: "RepoDO", method });
    return this.host.env.REPO.getByName(repoId);
  }

  #orgId(): string {
    const orgId = this.host.orgId();
    if (!orgId) throw new ExportRefused("the account is not an organization");
    return orgId;
  }

  #key(exportId: string, path: string): string {
    return `${exportPrefix(this.#orgId(), exportId)}${path}`;
  }

  async #step(job: Job, ex: ExportRow) {
    const progress = { done: false as const, cursor: this.#cursor(ex.phase), progress: true };
    switch (ex.phase) {
      case "listing":
        await this.#list(job, ex);
        return progress;
      case "repos":
        return this.#repos(job, ex);
      case "cutoff":
        await this.#cutoff(job, ex);
        return progress;
      case "principals":
        await this.#principals(job, ex);
        return progress;
      case "assembling":
        await this.#assemble(job, ex);
        return progress;
      case "verifying":
        await this.#verify(job, ex);
        return progress;
      case "cataloging":
        this.#catalog(job, ex);
        return progress;
      case "publishing":
        await this.#publish(job, ex);
        return { done: true as const };
      case "failing":
      case "sweeping":
        this.host.jobs.ensure("org_export_cleanup", cleanupJobId(ex.export_id));
        return { done: true as const };
      case "finished":
        return { done: true as const };
    }
  }

  async #list(job: Job, ex: ExportRow): Promise<void> {
    const orgId = this.#orgId();
    const { results } = await this.host.env.DIRECTORY.withSession("first-primary")
      .prepare(
        `SELECT id FROM repos WHERE owner_id = ?1 AND state = 'active' AND id > ?2
         ORDER BY id LIMIT ?3`,
      )
      .bind(orgId, ex.list_after ?? "", ORG_EXPORT_POLICY.listBatch)
      .all<{ id: string }>();
    const last = results.at(-1)?.id ?? ex.list_after;
    const done = results.length < ORG_EXPORT_POLICY.listBatch;
    this.#recordUnderClaim(job, "listing", () => {
      for (const { id } of results)
        this.#exec(
          "INSERT OR IGNORE INTO export_repos (export_id, repo_id, phase) VALUES (?, ?, 'pending')",
          ex.export_id,
          id,
        );
      this.#exec(
        "UPDATE exports SET list_after = ?, phase = ?, updated_at = ? WHERE export_id = ?",
        last,
        done ? "repos" : "listing",
        this.host.now(),
        ex.export_id,
      );
    });
  }

  async #repos(job: Job, ex: ExportRow) {
    const now = this.host.now();
    const repo = this.#sql
      .exec<RepoRow>(
        `SELECT repo_id, phase, attempt, settings_waits, attempt_id, run_after, state FROM export_repos
         WHERE export_id = ? AND phase NOT IN ('done', 'excluded') ORDER BY run_after, repo_id
         LIMIT 1`,
        ex.export_id,
      )
      .toArray()[0];
    if (!repo) {
      this.#setPhase(job, "cutoff");
      return { done: false as const, cursor: this.#cursor("cutoff"), progress: true };
    }
    if (repo.run_after > now)
      return {
        done: false as const,
        cursor: this.#cursor("repos"),
        runAfterMs: repo.run_after - now,
      };
    const state: RepoState = repo.state
      ? (JSON.parse(repo.state) as RepoState)
      : { kind: 0, after: null, subjectLinks: 0 };
    try {
      await this.#repoStep(job, ex, repo, state);
    } catch (error) {
      if (
        !(
          error instanceof ExportRefused ||
          error instanceof UnreadableObjectError ||
          error instanceof ObjectTooLargeError
        )
      )
        throw error;
      const instead = await this.#passingCauseOf(job, repo, state);
      if (!instead) throw error;
      await this.#endAttempt(job, ex, repo, state, instead.next, instead.reason);
    }
    return { done: false as const, cursor: this.#cursor("repos"), progress: true };
  }

  async #passingCauseOf(
    job: Job,
    repo: RepoRow,
    state: RepoState,
  ): Promise<{ next: "retry" | "exclude"; reason: string } | null> {
    const held =
      repo.phase === "planning" || repo.phase === "sealing"
        ? "fenced"
        : repo.phase === "copying"
          ? "sealed"
          : null;
    if (held === null || repo.attempt_id === null) return null;
    const attemptId = repo.attempt_id;
    return this.#effectUnderClaim(job, "recheck", repo.repo_id, async () => {
      const row = await this.host.env.DIRECTORY.withSession("first-primary")
        .prepare("SELECT owner_id, state FROM repos WHERE id = ?")
        .bind(repo.repo_id)
        .first<{ owner_id: string; state: string }>();
      if (row?.state !== "active") return { next: "exclude", reason: "repo_deleted" };
      if (row.owner_id !== this.#orgId()) return { next: "retry", reason: "repo_moved" };
      const hold = await this.#repoObject(repo.repo_id, "exportHold").exportHold({
        exportId: attemptId,
      });
      if (!hold) return { next: "exclude", reason: "repo_deleted" };
      if (hold.state !== held) return { next: "retry", reason: "not_fenced" };
      if (held === "sealed" && !hold.assetsHeld) return { next: "retry", reason: "assets_lapsed" };
      const leaseId = state.bundleFile ? null : (state.bundle?.pack?.leaseId ?? null);
      if (held !== "sealed" || leaseId === null) return null;
      this.#assertClaim(job);
      if (
        (await this.#repoObject(repo.repo_id, "renewFetchLease").renewFetchLease(leaseId)) === null
      )
        return { next: "retry", reason: "lease_lapsed" };
      return null;
    });
  }

  #saveRepo(
    job: Job,
    ex: ExportRow,
    repo: RepoRow,
    phase: RepoPhase,
    state: RepoState | null,
    more?: () => void,
  ) {
    this.#recordUnderClaim(job, `repo:${phase}`, () => {
      this.#exec(
        "UPDATE export_repos SET phase = ?, state = ? WHERE export_id = ? AND repo_id = ?",
        phase,
        state && JSON.stringify(state),
        ex.export_id,
        repo.repo_id,
      );
      more?.();
    });
  }

  async #repoStep(job: Job, ex: ExportRow, repo: RepoRow, state: RepoState): Promise<void> {
    switch (repo.phase) {
      case "pending":
        return this.#begin(job, ex, repo);
      case "beginning":
        // A begin that a lost slice issued: its answer is unknown, so the attempt is unwound.
        return this.#endAttempt(job, ex, repo, state, "retry", "begin_interrupted");
      case "capturing":
        return this.#capture(job, ex, repo, state);
      case "planning":
        return this.#plan(job, ex, repo, state);
      case "sealing":
        return this.#seal(job, ex, repo, state);
      case "copying":
        return this.#copyNextObject(job, ex, repo, state);
      case "releasing":
        return this.#release(job, ex, repo, state);
      case "unwinding":
        return this.#finishUnwind(job, ex, repo, state);
      case "done":
      case "cut":
      case "assembled":
      case "excluded":
        return;
    }
  }

  async #begin(job: Job, ex: ExportRow, repo: RepoRow): Promise<void> {
    const orgId = this.#orgId();
    const row = await this.host.env.DIRECTORY.withSession("first-primary")
      .prepare("SELECT owner_id, state FROM repos WHERE id = ?")
      .bind(repo.repo_id)
      .first<{ owner_id: string; state: string }>();
    if (row?.state !== "active") return this.#exclude(job, ex, repo, "repo_deleted");
    if (row.owner_id !== orgId) return this.#exclude(job, ex, repo, "repo_moved");
    if (repo.attempt >= ORG_EXPORT_POLICY.maxRepoAttempts)
      throw new ExportRefused(`repository ${repo.repo_id} could not be exported`);
    const attempt = repo.attempt + 1;
    const attemptId = `${ex.export_id}.${repo.repo_id}.${attempt + repo.settings_waits}`;
    const fresh: RepoState = { kind: 0, after: null, subjectLinks: 0 };
    this.#recordUnderClaim(job, "repo:beginning", () =>
      this.#exec(
        `UPDATE export_repos SET phase = 'beginning', attempt = ?, attempt_id = ?, state = ?
         WHERE export_id = ? AND repo_id = ?`,
        attempt,
        attemptId,
        JSON.stringify(fresh),
        ex.export_id,
        repo.repo_id,
      ),
    );
    const begun = await this.#effectUnderClaim(job, "begin", repo.repo_id, () =>
      beginRepoExport(
        this.host.env,
        repo.repo_id,
        {
          exportId: attemptId,
          ownerId: orgId,
          beforeFence: () => this.#assertClaim(job),
          fenceMs: ORG_EXPORT_POLICY.fenceMs,
          assetHoldMs: ORG_EXPORT_POLICY.assetHoldMs,
        },
        this.host.metrics,
      ),
    );
    const now = { ...repo, phase: "beginning" as const, attempt, attempt_id: attemptId };
    if (begun.ok) return this.#saveRepo(job, ex, now, "capturing", fresh);
    if (begun.code === "repo_not_ready" && "retryAt" in begun) {
      if (repo.settings_waits >= ORG_EXPORT_POLICY.maxSettingsWaits)
        throw new ExportRefused(`repository ${repo.repo_id} is still updating its settings`);
      this.#recordUnderClaim(job, "repo:pending", () =>
        this.#exec(
          `UPDATE export_repos SET phase = 'pending', attempt = ?, attempt_id = NULL,
             settings_waits = settings_waits + 1, state = NULL, reason = ?, run_after = ?
           WHERE export_id = ? AND repo_id = ?`,
          repo.attempt,
          begun.code,
          Math.max(begun.retryAt, this.host.now() + ORG_EXPORT_POLICY.retryMs),
          ex.export_id,
          repo.repo_id,
        ),
      );
      return;
    }
    switch (begun.code) {
      case "invalid_request":
        throw new ExportRefused(`repository ${repo.repo_id}: its begin was refused as invalid`);
      case "repo_not_found":
      case "repo_deleted":
        return this.#endAttempt(job, ex, now, fresh, "exclude", "repo_deleted");
      case "export_conflict":
        return this.#endAttempt(job, ex, now, fresh, "retry", begun.code, begun.fencedUntil);
      case "repo_moved":
      case "repo_transferring":
      case "repo_not_ready":
      case "sealed":
      case "released":
      case "cancelled":
      case "lapsed":
      case "marker_lapsed":
        return this.#endAttempt(job, ex, now, fresh, "retry", begun.code);
    }
  }

  async #capture(job: Job, ex: ExportRow, repo: RepoRow, state: RepoState): Promise<void> {
    const attemptId = repo.attempt_id as string;
    const renewed = await this.#effectUnderClaim(job, "renew", repo.repo_id, () =>
      renewRepoExport(
        this.host.env,
        repo.repo_id,
        {
          exportId: attemptId,
          fenceMs: ORG_EXPORT_POLICY.fenceMs,
          beforeMutation: () => this.#assertClaim(job),
        },
        this.host.metrics,
      ),
    );
    if (!renewed.ok)
      return this.#endAttempt(job, ex, repo, state, "retry", `renew_${renewed.code}`);
    for (let page = 0; page < ORG_EXPORT_POLICY.pagesPerSlice; page++) {
      const file = state.kind === 0 ? null : (CAPTURE_FILES[state.kind - 1] as ExportEntityFile);
      const expected = state.captured && {
        epochGen: state.captured.consistency.epochGen,
        ownerGen: state.captured.consistency.ownerGen,
      };
      const answer = await this.#effectUnderClaim(job, "capture", repo.repo_id, () =>
        this.#repoObject(repo.repo_id, "capturePage").capturePage(
          file === null
            ? { kind: "repo", after: null, limit: 1 }
            : { kind: file, after: state.after, limit: 200, ...(expected && { expected }) },
        ),
      );
      if (answer === "gone")
        return this.#endAttempt(job, ex, repo, state, "exclude", "repo_deleted");
      if (answer === "stale") return this.#endAttempt(job, ex, repo, state, "retry", "stale");
      const next: RepoState = { ...state };
      let lines: string[] = [];
      let assets: { id: number; key: string; bytes: number }[] = [];
      if (file === null) next.captured = answer.entities[0] as CapturedRepo;
      else {
        lines = answer.entities.map((e) => this.#archiveLine(file, e, next));
        if (file === "releases") {
          const ids = answer.entities.flatMap((r) => (r as ExportRelease).assets.map((a) => a.id));
          if (ids.length > 0) {
            const found = await this.#effectUnderClaim(job, "capture", repo.repo_id, () =>
              this.#repoObject(repo.repo_id, "exportAssetObjects").exportAssetObjects({
                exportId: attemptId,
                ids,
              }),
            );
            if (found === null || found.length !== ids.length)
              return this.#endAttempt(job, ex, repo, state, "retry", "assets_changed");
            assets = found;
          }
        }
      }
      const done = file === null || answer.next === null;
      if (done) {
        next.kind = state.kind + 1;
        next.after = null;
      } else next.after = answer.next;
      const finished = next.kind > CAPTURE_FILES.length;
      this.#saveRepo(job, ex, repo, finished ? "planning" : "capturing", next, () => {
        if (file !== null) this.#stageLines(ex.export_id, repo.repo_id, file, lines);
        for (const a of assets)
          this.#exec(
            `INSERT OR REPLACE INTO export_assets (export_id, repo_id, asset_id, object_key, bytes)
             VALUES (?, ?, ?, ?, ?)`,
            ex.export_id,
            repo.repo_id,
            a.id,
            a.key,
            a.bytes,
          );
      });
      if (finished) return;
      Object.assign(state, next);
    }
  }

  #archiveLine(file: ExportEntityFile, entity: CapturedEntity, state: RepoState): string {
    let value: unknown = entity;
    if (file === "issues" || file === "pulls") {
      const subject = entity as { labels: unknown[]; assignees: { principal: string }[] };
      const assignees = subject.assignees.filter((a) => isPrincipalId(a.principal));
      state.subjectLinks += subject.labels.length + assignees.length;
      value = { ...subject, assignees };
    } else if (file === "releases") {
      const release = entity as ExportRelease;
      value = {
        ...release,
        assets: release.assets.map((a) => ({ ...a, sha256: STAND_IN_SHA256 })),
      };
    }
    return encodeExportLine(EXPORT_FILE_LINE_KIND[file], value);
  }

  #stageLines(exportId: string, repoId: string, file: string, lines: readonly string[]): void {
    let seq =
      (this.#sql
        .exec<{ seq: number | null }>(
          "SELECT max(seq) AS seq FROM export_chunks WHERE export_id = ? AND repo_id = ? AND file = ?",
          exportId,
          repoId,
          file,
        )
        .one().seq ?? -1) + 1;
    let chunk: string[] = [];
    let bytes = 0;
    const flush = () => {
      if (chunk.length === 0) return;
      this.#exec(
        `INSERT INTO export_chunks (export_id, repo_id, file, seq, lines, bytes, text)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
        exportId,
        repoId,
        file,
        seq++,
        chunk.length,
        bytes,
        chunk.join("\n"),
      );
      chunk = [];
      bytes = 0;
    };
    for (const line of lines) {
      const size = utf8(line) + 1;
      if (bytes + size > ORG_EXPORT_POLICY.chunkBytes) flush();
      chunk.push(line);
      bytes += size;
    }
    flush();
  }

  *#lines(exportId: string, repoId: string, file: string): Generator<string> {
    let seq = -1;
    for (;;) {
      const row = this.#sql
        .exec<{ seq: number; text: string }>(
          `SELECT seq, text FROM export_chunks WHERE export_id = ? AND repo_id = ? AND file = ?
             AND seq > ? ORDER BY seq LIMIT 1`,
          exportId,
          repoId,
          file,
          seq,
        )
        .toArray()[0];
      if (!row) return;
      seq = row.seq;
      yield* row.text.split("\n");
    }
  }

  #staged(exportId: string, repoId: string, file: string): { count: number; bytes: number } {
    const row = this.#sql
      .exec<{ count: number | null; bytes: number | null }>(
        `SELECT sum(lines) AS count, sum(bytes) AS bytes FROM export_chunks
         WHERE export_id = ? AND repo_id = ? AND file = ?`,
        exportId,
        repoId,
        file,
      )
      .one();
    return { count: row.count ?? 0, bytes: row.bytes ?? 0 };
  }

  #assetTotals(exportId: string, repoId: string) {
    const row = this.#sql
      .exec<{ count: number; bytes: number | null }>(
        "SELECT count(*) AS count, sum(bytes) AS bytes FROM export_assets WHERE export_id = ? AND repo_id = ?",
        exportId,
        repoId,
      )
      .one();
    return { count: row.count, bytes: row.bytes ?? 0 };
  }

  #draftEntry(
    exportId: string,
    repoId: string,
    state: RepoState,
    bundle: StoredBundle | null,
  ): ExportRepoEntry {
    const captured = state.captured as CapturedRepo;
    const descriptor = (path: string, counted: { count: number; bytes: number }) => ({
      path,
      count: counted.count,
      bytes: counted.bytes,
      sha256: STAND_IN_SHA256,
    });
    const prefix = bundle?.prefix ?? "refs/fyrden-export/";
    return {
      sourceRepoId: captured.sourceRepoId,
      repo: captured.repo,
      sequences: captured.sequences,
      consistency: captured.consistency,
      git: {
        state: bundle?.state ?? "empty",
        bundle:
          bundle?.state === "bundle"
            ? {
                path: exportPaths.bundle(repoId),
                bytes: state.bundleFile?.bytes ?? 0,
                sha256: state.bundleFile?.sha256 ?? STAND_IN_SHA256,
              }
            : null,
        head: bundle?.head ?? (captured.repo.defaultBranch === null ? "none" : "unborn"),
        refs: bundle?.refs ?? 0,
        syntheticPrefix: prefix,
        syntheticRefs: bundle?.syntheticRefs ?? 0,
        missingObjects: descriptor(
          exportPaths.missingObjects(repoId),
          this.#staged(exportId, repoId, "missingObjects"),
        ),
      },
      files: Object.fromEntries(
        CAPTURE_FILES.map((f) => [
          f,
          descriptor(exportPaths.entities(repoId, f), this.#staged(exportId, repoId, f)),
        ]),
      ) as ExportRepoEntry["files"],
      assets: this.#assetTotals(exportId, repoId),
      measures: {
        packBytes: 0,
        declaredObjects: 0,
        headerEntries: 0,
        headerBytes: 0,
        validationKeys: 0,
        estimatedRowsWritten: 0,
      },
      eligibility: [],
    };
  }

  async #plan(job: Job, ex: ExportRow, repo: RepoRow, state: RepoState): Promise<void> {
    const entry = this.#draftEntry(ex.export_id, repo.repo_id, state, null);
    this.#refuseUnvalidatable(repo.repo_id, entry);
    const actors = new Set<string>();
    const validator = new RepoArchiveValidator(entry, {
      hasPrincipal: (id) => {
        actors.add(id);
        return true;
      },
    });
    for (const file of CAPTURE_FILES)
      for (const line of this.#lines(ex.export_id, repo.repo_id, file)) validator.add(file, line);
    const checked = validator.finish();
    if (!checked.ok)
      throw new ExportRefused(
        `repository ${repo.repo_id} does not validate: ${checked.errors[0]?.message ?? ""}`,
      );
    const required = checked.value;
    const answer = await this.#effectUnderClaim(job, "plan", repo.repo_id, () =>
      this.#repoObject(repo.repo_id, "planExportBundle").planExportBundle({
        exportId: repo.attempt_id as string,
        mustHave: required.mustHave,
        historical: required.historical,
        currentHeads: required.currentHeads,
      }),
    );
    if (answer === "gone") return this.#endAttempt(job, ex, repo, state, "exclude", "repo_deleted");
    if (!answer.ok)
      switch (answer.code) {
        case "not_fenced":
          return this.#endAttempt(job, ex, repo, state, "retry", "not_fenced");
        case "head_not_commit":
          throw new ExportRefused(
            `repository ${repo.repo_id}: a pull request's head is not a commit (${answer.oids.join(", ")})`,
          );
        case "required_object_missing":
          throw new ExportRefused(
            `repository ${repo.repo_id}: required objects are gone (${answer.oids.join(", ")})`,
          );
        case "bundle_too_large":
          throw new ExportRefused(
            `repository ${repo.repo_id}: its bundle needs ${answer.neededBytes} bytes to build, past ${answer.limitBytes}`,
          );
        case "bundle_refused":
          throw new ExportRefused(`repository ${repo.repo_id}: ${answer.message}`);
      }
    try {
      this.#savePlan(job, ex, repo, state, answer.bundle, actors);
    } catch (error) {
      // Only this plan owns the fresh lease. No successor can see it after rollback.
      const leaseId = answer.bundle.pack?.leaseId;
      if (leaseId) {
        try {
          await this.#repoObject(repo.repo_id, "releaseFetchLease").releaseFetchLease(leaseId);
        } catch (releaseError) {
          createLogger({ op: "org.export" }).warn("could not release an unsaved bundle's lease", {
            error: releaseError,
          });
        }
      }
      throw error;
    }
  }

  #savePlan(
    job: Job,
    ex: ExportRow,
    repo: RepoRow,
    state: RepoState,
    b: PlannedBundle,
    actors: ReadonlySet<string>,
  ): void {
    const bundle: StoredBundle = {
      state: b.state,
      head: b.head,
      prefix: b.prefix,
      refs: b.refs,
      headerEntries: b.header.length,
      syntheticRefs: b.header.filter((r) => r.name.startsWith(b.prefix)).length,
      headerBytes: b.headerBytes.length,
      pack: b.pack && {
        part: storedPart(b.pack.parts[0] as ExportPackPart),
        length: b.pack.length,
        objectCount: b.pack.objectCount,
        leaseId: b.pack.leaseId,
      },
    };
    this.#saveRepo(job, ex, repo, "sealing", { ...state, bundle }, () => {
      const stage = (file: string, lines: readonly string[]) =>
        this.#stageLines(ex.export_id, repo.repo_id, file, lines);
      stage(
        BUNDLE_REFS,
        b.header.map((r) => JSON.stringify(r)),
      );
      stage(BUNDLE_HEADER, base64Slices(b.headerBytes, ORG_EXPORT_POLICY.chunkBytes));
      stage(
        "missingObjects",
        [...b.missing].sort().map((oid) => encodeExportLine("missingObject", { oid })),
      );
      for (const actor of actors)
        this.#exec(
          "INSERT OR IGNORE INTO export_actors (export_id, actor_id, repo_id) VALUES (?, ?, ?)",
          ex.export_id,
          actor,
          repo.repo_id,
        );
    });
  }

  #refuseUnvalidatable(repoId: string, entry: ExportRepoEntry): void {
    if (validationKeysOf(entry) > ORG_EXPORT_POLICY.maxValidationKeys)
      throw new ExportRefused(`repository ${repoId} is too large to validate in one step`);
  }

  async #seal(job: Job, ex: ExportRow, repo: RepoRow, state: RepoState): Promise<void> {
    this.#refuseUnvalidatable(
      repo.repo_id,
      this.#draftEntry(ex.export_id, repo.repo_id, state, state.bundle ?? null),
    );
    const sealed = await this.#effectUnderClaim(job, "seal", repo.repo_id, () =>
      sealRepoExport(this.host.env, repo.repo_id, repo.attempt_id as string, this.host.metrics, {
        beforeMutation: () => this.#assertClaim(job),
      }),
    );
    if (!sealed.ok) return this.#endAttempt(job, ex, repo, state, "retry", `seal_${sealed.code}`);
    this.#saveRepo(job, ex, repo, "copying", state);
  }

  async #copyNextObject(job: Job, ex: ExportRow, repo: RepoRow, state: RepoState): Promise<void> {
    const bundle = state.bundle as StoredBundle;
    if (bundle.pack && !state.bundleFile) {
      const pack = bundle.pack;
      const key = this.#key(ex.export_id, exportPaths.bundle(repo.repo_id));
      let writer: ObjectWriter | undefined;
      this.#recordUnderClaim(job, "repo:copying", () => {
        writer = this.#object(job, ex.export_id, key, repo.repo_id, repo.attempt_id as string);
      });
      const leased = await this.#effectUnderClaim(
        job,
        "renew",
        repo.repo_id,
        async () =>
          pack.leaseId === null ||
          (await this.#repoObject(repo.repo_id, "renewFetchLease").renewFetchLease(
            pack.leaseId,
          )) !== null,
      );
      if (!leased) return this.#endAttempt(job, ex, repo, state, "retry", "lease_lapsed");
      const renewal = {
        since: this.host.now(),
        everyMs: LEASE_RENEW_MS,
        now: () => this.host.now(),
      };
      const header = mapLines(this.#lines(ex.export_id, repo.repo_id, BUNDLE_HEADER), fromBase64);
      let stopped: ClaimLost | LeaseLapsedError | undefined;
      const renew = async () => {
        try {
          this.#assertClaim(job);
          if (
            pack.leaseId !== null &&
            (await this.#repoObject(repo.repo_id, "renewFetchLease").renewFetchLease(
              pack.leaseId,
            )) === null
          )
            throw new LeaseLapsedError("the bundle's read lease lapsed while it streamed");
        } catch (error) {
          if (error instanceof ClaimLost || error instanceof LeaseLapsedError) stopped = error;
          throw error;
        }
      };
      let file: WrittenObject;
      try {
        file = await this.#effectUnderClaim(job, "copy", repo.repo_id, () =>
          putHashed(
            this.host.env.ASSETS,
            key,
            bundle.headerBytes + pack.length,
            renewingWhile(
              bundleBytes(header, packPart(pack.part), this.host.env.GIT, this.host.metrics),
              renewal,
              renew,
            ),
            this.host.metrics,
            writer as ObjectWriter,
          ),
        );
      } catch (error) {
        if (stopped instanceof LeaseLapsedError)
          return this.#endAttempt(job, ex, repo, state, "retry", "lease_lapsed");
        throw stopped ?? error;
      }
      const bundleFile = { bytes: file.bytes, sha256: file.sha256 };
      return this.#saveRepo(job, ex, repo, "copying", { ...state, bundleFile }, () =>
        this.#written(ex.export_id, key, writer as ObjectWriter, file),
      );
    }
    const asset = this.#sql
      .exec<{ asset_id: number; object_key: string; bytes: number }>(
        `SELECT asset_id, object_key, bytes FROM export_assets
         WHERE export_id = ? AND repo_id = ? AND sha256 IS NULL ORDER BY asset_id LIMIT 1`,
        ex.export_id,
        repo.repo_id,
      )
      .toArray()[0];
    if (!asset) return this.#checkCopies(job, ex, repo, state);
    const key = this.#key(ex.export_id, exportPaths.asset(repo.repo_id, asset.asset_id));
    let writer: ObjectWriter | undefined;
    this.#recordUnderClaim(job, "repo:copying", () => {
      writer = this.#object(job, ex.export_id, key, repo.repo_id, repo.attempt_id as string);
    });
    const held = await this.#effectUnderClaim(job, "renew", repo.repo_id, () =>
      renewRepoExport(
        this.host.env,
        repo.repo_id,
        {
          exportId: repo.attempt_id as string,
          assetHoldMs: ORG_EXPORT_POLICY.assetHoldMs,
          beforeMutation: () => this.#assertClaim(job),
        },
        this.host.metrics,
      ),
    );
    if (!held.ok) return this.#endAttempt(job, ex, repo, state, "retry", `assets_${held.code}`);
    const source = await this.#effectUnderClaim(job, "copy", repo.repo_id, () =>
      openStoredObject(this.host.env.ASSETS, asset.object_key, asset.bytes, this.host.metrics),
    );
    try {
      this.#assertClaim(job);
    } catch (lost) {
      await source.cancel().catch(() => undefined);
      throw lost;
    }
    const copied = await putHashed(
      this.host.env.ASSETS,
      key,
      asset.bytes,
      source.chunks,
      this.host.metrics,
      writer as ObjectWriter,
    );
    this.#recordUnderClaim(job, "repo:copying", () => {
      this.#written(ex.export_id, key, writer as ObjectWriter, copied);
      this.#exec(
        "UPDATE export_assets SET sha256 = ? WHERE export_id = ? AND repo_id = ? AND asset_id = ?",
        copied.sha256,
        ex.export_id,
        repo.repo_id,
        asset.asset_id,
      );
    });
  }

  async #checkCopies(job: Job, ex: ExportRow, repo: RepoRow, state: RepoState): Promise<void> {
    const bundleKey = this.#key(ex.export_id, exportPaths.bundle(repo.repo_id));
    const repoPrefix = bundleKey.slice(0, bundleKey.lastIndexOf("/") + 1);
    const objects = this.#recordedObjects(
      `export_id = ? AND repo_id = ? AND object_key > ? AND object_key < ?`,
      ex.export_id,
      repo.repo_id,
      state.checkedAfter ?? repoPrefix,
      `${repoPrefix}\uffff`,
    );
    const last = objects.at(-1)?.key;
    if (last === undefined) {
      const { checkedAfter: _, ...checked } = state;
      return this.#saveRepo(job, ex, repo, "releasing", checked);
    }
    const overwritten = await this.#effectUnderClaim(job, "verify", repo.repo_id, () =>
      this.#overwritten(objects),
    );
    if (overwritten.size === 0)
      return this.#saveRepo(job, ex, repo, "copying", { ...state, checkedAfter: last });
    const recopies = (state.recopies ?? 0) + 1;
    if (recopies > ORG_EXPORT_POLICY.rewrites)
      return this.#endAttempt(job, ex, repo, state, "retry", "copies_overwritten");
    const { checkedAfter: _, bundleFile, ...unchecked } = state;
    const again: RepoState = { ...unchecked, recopies };
    if (bundleFile && !overwritten.has(bundleKey)) again.bundleFile = bundleFile;
    const assetIds = [...overwritten].flatMap((key) => {
      const id = Number(/\/(\d+)$/.exec(key)?.[1]);
      return Number.isSafeInteger(id) &&
        id >= 1 &&
        key === this.#key(ex.export_id, exportPaths.asset(repo.repo_id, id))
        ? [id]
        : [];
    });
    this.#saveRepo(job, ex, repo, "copying", again, () =>
      this.#exec(
        `UPDATE export_assets SET sha256 = NULL WHERE export_id = ? AND repo_id = ?
           AND asset_id IN (SELECT value FROM json_each(?))`,
        ex.export_id,
        repo.repo_id,
        JSON.stringify(assetIds),
      ),
    );
  }

  #recordedObjects(where: string, ...bindings: unknown[]): RecordedObject[] {
    return this.#sql
      .exec<{
        object_key: string;
        token: string | null;
        bytes: number | null;
        md5: string | null;
        etag: string | null;
      }>(
        `SELECT object_key, token, bytes, md5, etag FROM export_objects WHERE ${where}
         ORDER BY object_key LIMIT ?`,
        ...bindings,
        ORG_EXPORT_POLICY.verifyBatch,
      )
      .toArray()
      .map((o) => ({
        key: o.object_key,
        token: o.token ?? "",
        bytes: o.bytes,
        md5: o.md5,
        etag: o.etag,
      }));
  }

  #object(job: Job, exportId: string, key: string, repoId: string, attempt: string): ObjectWriter {
    const writer = { attempt: `${attempt}:${job.claim}`, token: crypto.randomUUID() };
    this.#exec(
      `INSERT INTO export_objects (export_id, object_key, repo_id, token) VALUES (?, ?, ?, ?)
       ON CONFLICT (export_id, object_key) DO UPDATE SET token = excluded.token,
         bytes = NULL, sha256 = NULL, md5 = NULL, etag = NULL`,
      exportId,
      key,
      repoId,
      writer.token,
    );
    return writer;
  }

  #written(exportId: string, key: string, writer: ObjectWriter, written: WrittenObject): void {
    this.#exec(
      `UPDATE export_objects SET bytes = ?, sha256 = ?, md5 = ?, etag = ?
       WHERE export_id = ? AND object_key = ? AND token = ?`,
      written.bytes,
      written.sha256,
      written.md5,
      written.etag,
      exportId,
      key,
      writer.token,
    );
  }

  async #overwritten(objects: readonly RecordedObject[]): Promise<Set<string>> {
    const overwritten = new Set<string>();
    for (const object of objects)
      if (!(await holdsRecorded(this.host.env.ASSETS, object, this.host.metrics)))
        overwritten.add(object.key);
    return overwritten;
  }

  async #writeChecked(
    job: Job,
    ex: ExportRow,
    phase: ExportPhase,
    repoId: string | null,
    files: readonly CheckedWrite[],
  ): Promise<Map<string, WrittenObject>> {
    const written = new Map<string, WrittenObject>();
    let pending = files;
    for (let rewrites = 0; pending.length > 0; rewrites++) {
      if (rewrites > ORG_EXPORT_POLICY.rewrites)
        throw new ExportRefused(
          `${(pending[0]?.key ?? "").slice(exportPrefix(this.#orgId(), ex.export_id).length)} was overwritten by another put each time it was written`,
        );
      const writers = new Map<string, ObjectWriter>();
      this.#recordUnderClaim(job, phase, () => {
        for (const file of pending)
          writers.set(
            file.key,
            this.#object(job, ex.export_id, file.key, repoId ?? "", ex.export_id),
          );
      });
      const recorded: RecordedObject[] = [];
      for (const file of pending) {
        const writer = writers.get(file.key) as ObjectWriter;
        const put = await this.#effectUnderClaim(job, "write", repoId, () =>
          putHashed(
            this.host.env.ASSETS,
            file.key,
            file.bytes,
            file.chunks(rewrites === 0),
            this.host.metrics,
            writer,
          ),
        );
        written.set(file.key, put);
        recorded.push({
          key: file.key,
          token: writer.token,
          bytes: put.bytes,
          md5: put.md5,
          etag: put.etag,
        });
      }
      this.#recordUnderClaim(job, phase, () => {
        for (const file of pending)
          this.#written(
            ex.export_id,
            file.key,
            writers.get(file.key) as ObjectWriter,
            written.get(file.key) as WrittenObject,
          );
      });
      const overwritten = await this.#effectUnderClaim(job, "verify", repoId, () =>
        this.#overwritten(recorded),
      );
      pending = pending.filter((file) => overwritten.has(file.key));
    }
    return written;
  }

  async #releaseHoldAndLease(job: Job, repoId: string, attemptId: string, state: RepoState | null) {
    const leaseId = state?.bundle?.pack?.leaseId ?? null;
    await this.#effectUnderClaim(job, "release", repoId, async () => {
      if (leaseId !== null)
        await this.#repoObject(repoId, "releaseFetchLease").releaseFetchLease(leaseId);
      await releaseRepoExport(this.host.env, repoId, attemptId, this.host.metrics, {
        beforeMutation: () => this.#assertClaim(job),
      });
    });
  }

  async #release(job: Job, ex: ExportRow, repo: RepoRow, state: RepoState): Promise<void> {
    await this.#releaseHoldAndLease(job, repo.repo_id, repo.attempt_id as string, state);
    this.#saveRepo(job, ex, repo, "done", state, () =>
      this.#exec(
        "UPDATE export_repos SET outcome = 'kept' WHERE export_id = ? AND repo_id = ?",
        ex.export_id,
        repo.repo_id,
      ),
    );
  }

  async #endAttempt(
    job: Job,
    ex: ExportRow,
    repo: RepoRow,
    state: RepoState,
    next: "retry" | "exclude",
    reason: string,
    notBefore = 0,
  ): Promise<void> {
    const retryAt = Math.max(this.host.now() + ORG_EXPORT_POLICY.retryMs, notBefore);
    const unwinding = { ...state, unwind: { next, reason, retryAt } };
    this.#saveRepo(job, ex, repo, "unwinding", unwinding);
    await this.#finishUnwind(job, ex, repo, unwinding);
  }

  async #finishUnwind(job: Job, ex: ExportRow, repo: RepoRow, state: RepoState): Promise<void> {
    if (repo.attempt_id !== null)
      await this.#releaseHoldAndLease(job, repo.repo_id, repo.attempt_id, state);
    const unwind = state.unwind ?? { next: "retry", reason: "unknown" };
    this.#recordUnderClaim(job, "repo:unwound", () => {
      this.#dropStaged(ex.export_id, repo.repo_id);
      if (unwind.next === "exclude")
        this.#exec(
          `UPDATE export_repos SET phase = 'excluded', outcome = 'excluded', reason = ?, state = NULL
           WHERE export_id = ? AND repo_id = ?`,
          unwind.reason,
          ex.export_id,
          repo.repo_id,
        );
      else
        this.#exec(
          `UPDATE export_repos SET phase = 'pending', reason = ?, state = NULL, run_after = ?
           WHERE export_id = ? AND repo_id = ?`,
          unwind.reason,
          unwind.retryAt ?? this.host.now() + ORG_EXPORT_POLICY.retryMs,
          ex.export_id,
          repo.repo_id,
        );
    });
  }

  #exclude(job: Job, ex: ExportRow, repo: RepoRow, reason: string): void {
    this.#recordUnderClaim(job, "repo:excluded", () =>
      this.#exec(
        `UPDATE export_repos SET phase = 'excluded', outcome = 'excluded', reason = ?, state = NULL
         WHERE export_id = ? AND repo_id = ?`,
        reason,
        ex.export_id,
        repo.repo_id,
      ),
    );
  }

  #dropStaged(exportId: string, repoId: string): void {
    for (const table of ["export_chunks", "export_assets", "export_actors", "export_objects"])
      this.#exec(`DELETE FROM ${table} WHERE export_id = ? AND repo_id = ?`, exportId, repoId);
  }

  async #cutoff(job: Job, ex: ExportRow): Promise<void> {
    // One batch of decisions a slice, each written once to the directory in the statement that
    // reads the repository's state (so a deletion is ordered against it) and read back as it was.
    const batch = this.#keptRepos(ex.export_id, "done", ORG_EXPORT_POLICY.lookupBatch);
    if (batch.length === 0) return this.#setPhase(job, "principals");
    if (ex.cutoff_at === null)
      this.#recordUnderClaim(job, "cutoff", () =>
        this.#exec(
          "UPDATE exports SET cutoff_at = ? WHERE export_id = ?",
          this.host.now(),
          ex.export_id,
        ),
      );
    const decided = await this.#effectUnderClaim(job, "cutoff", batch[0] ?? null, async () => {
      const db = this.host.env.DIRECTORY;
      const ids = JSON.stringify(batch);
      const [, read] = await db.batch<{ repo_id: string; kept: number }>([
        db
          .prepare(
            `INSERT INTO export_cutoffs (export_id, repo_id, kept, decided_at)
             SELECT ?1, j.value, EXISTS (SELECT 1 FROM repos WHERE id = j.value AND state = 'active'),
               ?3 FROM json_each(?2) j WHERE true
             ON CONFLICT (export_id, repo_id) DO NOTHING`,
          )
          .bind(ex.export_id, ids, this.host.now()),
        db
          .prepare(
            `SELECT repo_id, kept FROM export_cutoffs
             WHERE export_id = ?1 AND repo_id IN (SELECT value FROM json_each(?2))`,
          )
          .bind(ex.export_id, ids),
      ]);
      return new Map((read?.results ?? []).map((r) => [r.repo_id, r.kept === 1]));
    });
    await orgExportHooks.afterEffect?.("cutoff", batch[0] ?? null);
    this.#recordUnderClaim(job, "cutoff", () => {
      for (const id of batch) {
        if (decided.get(id) === true) {
          const kept = this.#exec(
            "UPDATE OR IGNORE export_repos SET phase = 'cut' WHERE export_id = ? AND repo_id = ? RETURNING repo_id",
            ex.export_id,
            id,
          ).toArray();
          if (kept.length === 0)
            throw new ExportRefused(
              `repository ${id} shares a captured name with another repository. Let renames finish and start a new export`,
            );
          continue;
        }
        this.#exec(
          `UPDATE export_repos SET phase = 'excluded', outcome = 'excluded', reason = 'repo_deleted',
             state = NULL WHERE export_id = ? AND repo_id = ?`,
          ex.export_id,
          id,
        );
        this.#dropStaged(ex.export_id, id);
      }
    });
  }

  #keptRepos(exportId: string, phase: RepoPhase, limit = -1): string[] {
    return this.#sql
      .exec<{ repo_id: string }>(
        `SELECT repo_id FROM export_repos WHERE export_id = ? AND outcome = 'kept' AND phase = ?
         ORDER BY repo_id LIMIT ?`,
        exportId,
        phase,
        limit,
      )
      .toArray()
      .map((r) => r.repo_id);
  }

  async #principals(job: Job, ex: ExportRow): Promise<void> {
    const ids = this.#sql
      .exec<{ actor_id: string }>(
        `SELECT DISTINCT a.actor_id FROM export_actors a JOIN export_repos r
           ON r.export_id = a.export_id AND r.repo_id = a.repo_id
         WHERE a.export_id = ? AND r.outcome = 'kept' AND a.actor_id > ?
         ORDER BY a.actor_id LIMIT ?`,
        ex.export_id,
        this.#lastStagedPrincipal(ex.export_id) ?? "",
        ORG_EXPORT_POLICY.lookupBatch,
      )
      .toArray()
      .map((r) => r.actor_id);
    if (ids.length === 0) return this.#setPhase(job, "assembling");
    const principalIds = ids.filter(isPrincipalId);
    const found = await this.#effectUnderClaim(job, "principals", null, async () => {
      if (principalIds.length === 0) return new Map<string, PrincipalRow>();
      const { results } = await this.host.env.DIRECTORY.withSession("first-primary")
        .prepare(
          `SELECT id, type, handle FROM principals
           WHERE id IN (${principalIds.map(() => "?").join(", ")})`,
        )
        .bind(...principalIds)
        .all<PrincipalRow>();
      return new Map(results.map((r) => [r.id, r]));
    });
    const lines = ids.map((id) => {
      const external = externalAuthorSource(id);
      if (external)
        return encodeExportLine("principal", {
          kind: "external",
          id,
          system: external.system,
          sourceId: external.id,
          login: null,
        });
      const principal = found.get(id);
      if (!principal) throw new ExportRefused(`principal ${id} the archive names is gone`);
      return encodeExportLine("principal", {
        kind: "principal",
        id,
        type: principal.type,
        handle: principal.type === "installation" ? null : principal.handle,
      });
    });
    this.#recordUnderClaim(job, "principals", () =>
      this.#stageLines(ex.export_id, "", "principals", lines),
    );
  }

  #lastStagedPrincipal(exportId: string): string | null {
    const row = this.#sql
      .exec<{ text: string }>(
        `SELECT text FROM export_chunks WHERE export_id = ? AND repo_id = '' AND file = 'principals'
         ORDER BY seq DESC LIMIT 1`,
        exportId,
      )
      .toArray()[0];
    const last = row?.text.slice(row.text.lastIndexOf("\n") + 1);
    return last === undefined ? null : (JSON.parse(last) as { id: string }).id;
  }

  async #assemble(job: Job, ex: ExportRow): Promise<void> {
    const [repoId] = this.#keptRepos(ex.export_id, "cut", 1);
    if (repoId === undefined) return this.#setPhase(job, "verifying");
    const row = this.#sql
      .exec<RepoRow>(
        `SELECT repo_id, phase, attempt, settings_waits, attempt_id, run_after, state FROM export_repos
         WHERE export_id = ? AND repo_id = ?`,
        ex.export_id,
        repoId,
      )
      .one();
    const state = JSON.parse(row.state as string) as RepoState;
    const bundle = state.bundle as StoredBundle;
    const entry = this.#draftEntry(ex.export_id, repoId, state, bundle);
    const sha = new Map(
      this.#sql
        .exec<{ asset_id: number; sha256: string }>(
          "SELECT asset_id, sha256 FROM export_assets WHERE export_id = ? AND repo_id = ?",
          ex.export_id,
          repoId,
        )
        .toArray()
        .map((a) => [a.asset_id, a.sha256]),
    );
    const validator = new RepoArchiveValidator(entry, {
      hasPrincipal: (id) =>
        this.#sql
          .exec(
            "SELECT 1 FROM export_actors WHERE export_id = ? AND actor_id = ? LIMIT 1",
            ex.export_id,
            id,
          )
          .toArray().length > 0,
    });
    const linesOf = (file: ExportValidatedFile): Iterable<string> => {
      const staged = this.#lines(ex.export_id, repoId, file);
      if (file !== "releases") return staged;
      return (function* () {
        for (const line of staged) {
          const release = JSON.parse(line) as ExportRelease;
          yield encodeExportLine("release", {
            ...release,
            assets: release.assets.map((a) => ({ ...a, sha256: sha.get(a.id) })),
          });
        }
      })();
    };
    const files = { ...entry.files };
    let missingFile = entry.git.missingObjects;
    const declaredOf = (file: ExportValidatedFile) =>
      file === "missingObjects" ? missingFile : files[file];
    const written = await this.#writeChecked(
      job,
      ex,
      "assembling",
      repoId,
      EXPORT_VALIDATION_ORDER.map((file) => ({
        key: this.#key(ex.export_id, declaredOf(file).path),
        bytes: declaredOf(file).bytes,
        chunks: (first) =>
          feeding(linesOf(file), first ? (line) => validator.add(file, line) : () => undefined),
      })),
    );
    for (const file of EXPORT_VALIDATION_ORDER) {
      const declared = declaredOf(file);
      const { sha256 } = written.get(this.#key(ex.export_id, declared.path)) as WrittenObject;
      if (file === "missingObjects") missingFile = { ...declared, sha256 };
      else files[file] = { ...declared, sha256 };
    }
    const checked = validator.finish();
    if (!checked.ok)
      throw new ExportRefused(
        `repository ${repoId} does not validate: ${checked.errors[0]?.message ?? ""}`,
      );
    const required = checked.value;
    const refErrors = checkBundleRefs({
      git: entry.git,
      defaultBranch: entry.repo.defaultBranch,
      header: [...mapLines(this.#lines(ex.export_id, repoId, BUNDLE_REFS), parseRef)],
      mustHave: new Set(required.mustHave),
      historical: new Set(required.historical),
      missing: new Set(required.missing),
      isValidRefName: (name) => isValidRefname(encoder.encode(name)),
    });
    if (refErrors.length > 0)
      throw new ExportRefused(`repository ${repoId}: bundle refs refused (${refErrors[0]?.code})`);
    const entityLines = CAPTURE_FILES.reduce((n, f) => n + files[f].count, 0);
    const final: ExportRepoEntry = {
      ...entry,
      files,
      git: { ...entry.git, missingObjects: missingFile },
    };
    const measures = {
      packBytes: bundle.pack?.length ?? 0,
      declaredObjects: bundle.pack?.objectCount ?? 0,
      headerEntries: bundle.headerEntries,
      headerBytes: bundle.headerBytes,
      validationKeys: validationKeysOf(final),
      estimatedRowsWritten: estimateRowsWritten({
        entityLines,
        subjectLinks: state.subjectLinks,
        assets: final.assets.count,
        packObjects: bundle.pack?.objectCount ?? 0,
      }),
    };
    const { eligibility: _, ...recorded } = { ...final, measures };
    const assembled: RepoState = {
      kind: state.kind,
      after: null,
      subjectLinks: 0,
      entry: recorded,
    };
    this.#saveRepo(job, ex, row, "assembled", assembled, () => {
      for (const table of ["export_chunks", "export_assets"])
        this.#exec(
          `DELETE FROM ${table} WHERE export_id = ? AND repo_id = ?`,
          ex.export_id,
          repoId,
        );
    });
  }

  async #verify(job: Job, ex: ExportRow): Promise<void> {
    const objects = this.#recordedObjects(
      "export_id = ? AND object_key > ? AND repo_id != ''",
      ex.export_id,
      ex.verified_after ?? "",
    );
    const last = objects.at(-1)?.key;
    if (last === undefined) return this.#setPhase(job, "cataloging");
    const overwritten = await this.#effectUnderClaim(job, "verify", null, () =>
      this.#overwritten(objects),
    );
    const [key] = overwritten;
    if (key !== undefined)
      throw new ExportRefused(
        `${key.slice(exportPrefix(this.#orgId(), ex.export_id).length)} was overwritten after it was written`,
      );
    this.#recordUnderClaim(job, "verifying", () =>
      this.#exec("UPDATE exports SET verified_after = ? WHERE export_id = ?", last, ex.export_id),
    );
  }

  #catalogOf(ex: ExportRow): RepoCatalog {
    return ex.catalog === null
      ? {
          after: "",
          tally: null,
          totals: {
            packBytes: 0,
            declaredObjects: 0,
            estimatedRowsWritten: 0,
            assets: 0,
            assetBytes: 0,
          },
        }
      : (JSON.parse(ex.catalog) as RepoCatalog);
  }

  #catalog(job: Job, ex: ExportRow): void {
    const catalog = this.#catalogOf(ex);
    const rows = this.#sql
      .exec<{ repo_id: string; state: string }>(
        `SELECT repo_id, state FROM export_repos
         WHERE export_id = ? AND outcome = 'kept' AND phase = 'assembled' AND repo_id > ?
         ORDER BY repo_id LIMIT ?`,
        ex.export_id,
        catalog.after,
        ORG_EXPORT_POLICY.catalogBatch,
      )
      .toArray();
    const last = rows.at(-1)?.repo_id;
    if (last === undefined) {
      this.#setPhase(job, "publishing");
      return;
    }
    const eligibility = new ExportEligibility(EXPORT_IMPORT_LIMITS, catalog.tally ?? undefined);
    const totals = { ...catalog.totals };
    const lines = rows.map((row) => {
      const recorded = (JSON.parse(row.state) as RepoState).entry as Omit<
        ExportRepoEntry,
        "eligibility"
      >;
      const entry: ExportRepoEntry = {
        ...recorded,
        eligibility: eligibility.entry({ repo: row.repo_id, ...recorded.measures }),
      };
      totals.packBytes += entry.measures.packBytes;
      totals.declaredObjects += entry.measures.declaredObjects;
      totals.estimatedRowsWritten += entry.measures.estimatedRowsWritten;
      totals.assets += entry.assets.count;
      totals.assetBytes += entry.assets.bytes;
      return encodeExportLine("repoEntry", entry);
    });
    const next: RepoCatalog = { after: last, tally: eligibility.tally(), totals };
    this.#recordUnderClaim(job, "cataloging", () => {
      this.#stageLines(ex.export_id, "", "repos", lines);
      this.#exec(
        "UPDATE exports SET catalog = ? WHERE export_id = ?",
        JSON.stringify(next),
        ex.export_id,
      );
    });
  }

  async #publish(job: Job, ex: ExportRow): Promise<void> {
    const orgId = this.#orgId();
    const catalog = this.#catalogOf(ex);
    const judged = new ExportEligibility(EXPORT_IMPORT_LIMITS, catalog.tally ?? undefined).finish();
    if (!judged.ok) throw new ExportRefused("the rows the archive writes pass the safe range");
    const principals = this.#staged(ex.export_id, "", "principals");
    const repos = this.#staged(ex.export_id, "", "repos");
    if (repos.count > MAX_EXPORT_REPOS)
      throw new ExportRefused(`repos.jsonl exceeds the limit of ${MAX_EXPORT_REPOS} repositories`);
    if (principals.count > MAX_EXPORT_PRINCIPALS)
      throw new ExportRefused(
        `principals.jsonl exceeds the limit of ${MAX_EXPORT_PRINCIPALS} principals`,
      );
    const handle = await this.host.env.DIRECTORY.withSession("first-primary")
      .prepare("SELECT handle FROM principals WHERE id = ?")
      .bind(orgId)
      .first<{ handle: string | null }>();
    const draft: ExportManifest = {
      format: { name: EXPORT_FORMAT_NAME, major: EXPORT_FORMAT_MAJOR, minor: EXPORT_FORMAT_MINOR },
      producer: { release: String(FYRDEN_RELEASE) },
      source: { deploymentId: ex.deployment_id, orgId, orgHandle: handle?.handle ?? "" },
      createdAt: ex.created_at,
      principals: {
        path: exportPaths.principals,
        count: principals.count,
        bytes: principals.bytes,
        sha256: STAND_IN_SHA256,
      },
      repos: {
        path: exportPaths.repos,
        count: repos.count,
        bytes: repos.bytes,
        sha256: STAND_IN_SHA256,
      },
      totals: catalog.totals,
      eligibility: judged.eligibility,
    };
    const check = new ArchiveEntriesCheck(draft);
    for (const line of this.#lines(ex.export_id, "", "repos")) {
      const entry = parseExportLine("repoEntry", line);
      const error = entry.ok ? check.add(entry.value) : entry.error;
      if (error) throw new ExportRefused(`the archive's entries disagree: ${error.message}`);
    }
    const errors = check.finish();
    if (errors.length > 0)
      throw new ExportRefused(`the archive's entries disagree: ${errors[0]?.message}`);
    const principalsKey = this.#key(ex.export_id, exportPaths.principals);
    const reposKey = this.#key(ex.export_id, exportPaths.repos);
    const written = await this.#writeChecked(job, ex, "publishing", null, [
      {
        key: principalsKey,
        bytes: principals.bytes,
        chunks: () => feeding(this.#lines(ex.export_id, "", "principals"), () => undefined),
      },
      {
        key: reposKey,
        bytes: repos.bytes,
        chunks: () => feeding(this.#lines(ex.export_id, "", "repos"), () => undefined),
      },
    ]);
    const principalsFile = written.get(principalsKey) as WrittenObject;
    const reposFile = written.get(reposKey) as WrittenObject;
    const manifest: ExportManifest = {
      ...draft,
      principals: {
        ...draft.principals,
        bytes: principalsFile.bytes,
        sha256: principalsFile.sha256,
      },
      repos: { ...draft.repos, bytes: reposFile.bytes, sha256: reposFile.sha256 },
    };
    const text = encodeExportManifest(manifest);
    await this.#writeChecked(job, ex, "publishing", null, [
      {
        key: this.#key(ex.export_id, exportPaths.manifest),
        bytes: utf8(text),
        chunks: async function* () {
          yield encoder.encode(text);
        },
      },
    ]);
    this.#recordUnderClaim(job, "published", () => {
      this.#exec(
        `UPDATE exports SET state = 'published', phase = 'sweeping', summary = ?, updated_at = ?
         WHERE export_id = ?`,
        JSON.stringify({
          repos: manifest.repos.count,
          totals: manifest.totals,
          eligibility: manifest.eligibility,
        } satisfies ExportSummary),
        this.host.now(),
        ex.export_id,
      );
    });
    this.host.jobs.ensure("org_export_cleanup", cleanupJobId(ex.export_id));
  }

  async #forgetCutoffs(exportId: string): Promise<void> {
    await this.host.env.DIRECTORY.prepare("DELETE FROM export_cutoffs WHERE export_id = ?")
      .bind(exportId)
      .run();
  }

  #dropStagedBatch(job: Job, ex: ExportRow): "done" | "more" {
    const limit = ORG_EXPORT_POLICY.deleteBatch;
    const tables = ["export_chunks", "export_assets", "export_actors"];
    if (ex.state !== "published") tables.push("export_objects");
    let more = false;
    this.#recordUnderClaim(job, ex.phase, () => {
      for (const table of tables) {
        const dropped = this.#exec(
          `DELETE FROM ${table} WHERE rowid IN
             (SELECT rowid FROM ${table} WHERE export_id = ? LIMIT ?) RETURNING 1`,
          ex.export_id,
          limit,
        ).toArray().length;
        if (dropped === limit) more = true;
      }
      const cleared = this.#exec(
        `UPDATE export_repos SET state = NULL WHERE export_id = ? AND repo_id IN
           (SELECT repo_id FROM export_repos WHERE export_id = ? AND state IS NOT NULL LIMIT ?)
         RETURNING 1`,
        ex.export_id,
        ex.export_id,
        limit,
      ).toArray().length;
      if (cleared === limit) more = true;
    });
    return more ? "more" : "done";
  }

  async #sweepBatch(job: Job, exportId: string): Promise<"done" | "more"> {
    const ex = this.#export(exportId) as ExportRow;
    const prefix = exportPrefix(this.#orgId(), exportId);
    const page = () =>
      listObjects(
        this.host.env.ASSETS,
        prefix,
        ex.sweep_cursor,
        ORG_EXPORT_POLICY.deleteBatch,
        this.host.metrics,
      );
    let listed: Awaited<ReturnType<typeof listObjects>>;
    try {
      listed = await this.#effectUnderClaim(job, "purge", null, page);
    } catch (error) {
      if (ex.sweep_cursor === null || error instanceof ClaimLost) throw error;
      await listObjects(this.host.env.ASSETS, prefix, null, 1, this.host.metrics);
      try {
        listed = await page();
      } catch (again) {
        return this.#restartSweep(job, ex, again);
      }
    }
    const named = new Set(
      ex.state === "published"
        ? this.#sql
            .exec<{ object_key: string }>(
              `SELECT object_key FROM export_objects
               WHERE export_id = ? AND object_key IN (SELECT value FROM json_each(?))`,
              exportId,
              JSON.stringify(listed.keys),
            )
            .toArray()
            .map((r) => r.object_key)
        : [],
    );
    const unnamed = listed.keys.filter((key) => !named.has(key));
    if (unnamed.length > 0) {
      this.#assertClaim(job);
      await deleteObjects(this.host.env.ASSETS, unnamed);
    }
    if (listed.cursor === null) return "done";
    this.#recordUnderClaim(job, ex.phase, () =>
      this.#exec(
        "UPDATE exports SET sweep_cursor = ? WHERE export_id = ?",
        listed.cursor,
        exportId,
      ),
    );
    return "more";
  }

  #restartSweep(job: Job, ex: ExportRow, error: unknown): "done" | "more" {
    const log = createLogger({ op: "org.export_cleanup" });
    if (ex.sweep_restarts >= ORG_EXPORT_POLICY.sweepRestarts) {
      log.warn("an export's sweep stopped with keys under its prefix left unlisted", { error });
      return "done";
    }
    log.warn("an export's sweep starts again: its listing cursor was refused", { error });
    this.#recordUnderClaim(job, ex.phase, () =>
      this.#exec(
        `UPDATE exports SET sweep_cursor = NULL, sweep_restarts = sweep_restarts + 1
         WHERE export_id = ?`,
        ex.export_id,
      ),
    );
    return "more";
  }

  async #cleanUpBatch(exportId: string, job: Job): Promise<"done" | "more"> {
    const holding = this.#sql
      .exec<RepoRow>(
        `SELECT repo_id, phase, attempt, settings_waits, attempt_id, run_after, state FROM export_repos
         WHERE export_id = ? AND attempt_id IS NOT NULL
           AND phase IN (${HOLDING.map(() => "?").join(", ")}) LIMIT ?`,
        exportId,
        ...HOLDING,
        ORG_EXPORT_POLICY.releaseBatch,
      )
      .toArray();
    for (const repo of holding) {
      await this.#releaseHoldAndLease(
        job,
        repo.repo_id,
        repo.attempt_id as string,
        repo.state ? (JSON.parse(repo.state) as RepoState) : null,
      );
      this.#recordUnderClaim(job, "failing", () =>
        this.#exec(
          "UPDATE export_repos SET phase = 'excluded', reason = coalesce(reason, 'export_failed') WHERE export_id = ? AND repo_id = ?",
          exportId,
          repo.repo_id,
        ),
      );
    }
    if (holding.length === ORG_EXPORT_POLICY.releaseBatch) return "more";
    if (this.#dropStagedBatch(job, this.#export(exportId) as ExportRow) === "more") return "more";
    if ((await this.#sweepBatch(job, exportId)) === "more") return "more";
    await this.#effectUnderClaim(job, "write", null, () => this.#forgetCutoffs(exportId));
    this.#recordUnderClaim(job, "finished", () => {
      this.#exec(
        "UPDATE exports SET phase = 'finished', updated_at = ? WHERE export_id = ?",
        this.host.now(),
        exportId,
      );
    });
    return "done";
  }
}

/** `lines` as newline-ended UTF-8, each handed to `see` as it passes. */
async function* feeding(
  lines: Iterable<string>,
  see: (line: string) => unknown,
): AsyncGenerator<Uint8Array> {
  let batch = "";
  for (const line of lines) {
    see(line);
    batch += `${line}\n`;
    if (batch.length >= ORG_EXPORT_POLICY.chunkBytes) {
      yield encoder.encode(batch);
      batch = "";
    }
  }
  if (batch.length > 0) yield encoder.encode(batch);
}

function storedPart(part: ExportPackPart): StoredPart {
  return part.kind === "stored" ? part : { ...part, header: toBase64(part.header) };
}

function packPart(part: StoredPart): ExportPackPart {
  return part.kind === "stored" ? part : { ...part, header: fromBase64(part.header) };
}
