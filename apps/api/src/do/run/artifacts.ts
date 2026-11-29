import { countSubrequests, type Logger, type Metrics } from "@fyrden/adapters-cloudflare/obs";
import {
  assemblyParts,
  beginPart,
  checkPartLengths,
  commitPart,
  decodeManifest,
  MAX_BLOCK_BYTES,
  MAX_PART_ETAG_LENGTH,
  parseBlockList,
} from "@fyrden/domain/ci";
import {
  ARTIFACT_GRANT_UNITS,
  type ArtifactGrant,
  type ArtifactPool,
  artifactStorageTotal,
  grantArtifactCredit,
  sendArtifactStorage,
} from "../../ci/artifact-credit.js";
import { artifactR2Code, R2_INVALID_PART, R2_NO_SUCH_UPLOAD } from "../../ci/artifacts/r2.js";
import { CI_DAY_MS } from "../../ci/budget.js";
import { workersPlan } from "../../git/fetch/mode.js";
import { type InstanceRow, type RunRow, runsTask } from "./engine.js";

/*
 * A run's CI artifacts: the state of each upload, Free admission, the
 * storage count it reports to the directory, and the R2 work each owes.
 * Every transition is a conditional update of the row the call read, taken
 * again after each await; work a call cannot finish (an R2 cleanup, a
 * storage sync) stays recorded on its row, owed, and is finished by a later
 * CreateArtifact, a replayed REST delete, or the run's erasure and purge.
 * No job or alarm is ever set for it.
 */

/** Parts an artifact may have: 256 (2 GiB of 8 MiB blocks) on Free, 1,280 on Paid. Proposed. */
export const ARTIFACT_PART_CAP = { free: 256, paid: 1_280 } as const;
/** Artifacts an attempt may hold, live or sealed. Proposed. */
export const MAX_ARTIFACTS_PER_ATTEMPT = 500;
export const MAX_ARTIFACT_NAME_LENGTH = 256;
/** Free's storage cap unless `FYRDEN_CI_ARTIFACT_STORAGE_MIB` is set. Proposed. */
export const DEFAULT_ARTIFACT_STORAGE_MIB = 4_096;
/** How long an artifact is kept unless `FYRDEN_CI_ARTIFACT_RETENTION_DAYS` (1 to 400) is set. */
export const DEFAULT_ARTIFACT_RETENTION_DAYS = 90;
/** Bytes a Finalize's hash reads for each upload unit it is charged. Proposed. */
export const HASH_BYTES_PER_UNIT = 64 * 1024 * 1024;
/** Unfinished rows a Create looks at for a dead task's. */
export const OWED_CANDIDATES = 5;
/** The SHA-256 of no bytes, an empty artifact's digest. */
export const EMPTY_DIGEST =
  "sha256:e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";

/** Units each call is charged on Free. Proposed. */
export const ARTIFACT_UNITS = {
  create: 5,
  block: 1,
  assemble: 2,
  finalize: 1,
  delete: 2,
  listFiltered: 1,
  listAll: 6,
  sign: 1,
  download: 1,
} as const;

const MAX_LISTED = 500;
const UNFINISHED = "('creating', 'uploading', 'assembling', 'assembled')";
const UNFINISHED_STATES: ReadonlySet<string> = new Set([
  "creating",
  "uploading",
  "assembling",
  "assembled",
]);
const LIVE_STATES = "('creating', 'uploading', 'assembling', 'assembled', 'sealed')";
const NAME_FORBIDDEN = /[":<>|*?\r\n\\/]/;
const HASH = /^sha256:[0-9a-f]{64}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const BUCKET = "fyrden-ci";

export type ArtifactState =
  | "creating"
  | "uploading"
  | "assembling"
  | "assembled"
  | "sealed"
  | "failed"
  | "deleted";

interface ArtifactRow {
  id: number;
  attempt: number;
  job_id: number;
  task: number;
  name: string;
  state: ArtifactState;
  r2_key: string;
  upload_id: string | null;
  upload_nonce: string | null;
  block_uuid: string | null;
  manifest: ArrayBuffer;
  part_etags: string;
  next_seq: number;
  parts: number | null;
  size: number | null;
  counted: number;
  cleanup: "abort" | "delete" | null;
  cleanup_tried: number;
  declared_hash: string | null;
  digest: string | null;
  mime_type: string | null;
  version: number;
  created_at: number;
  finalized_at: number | null;
  expires_at: number;
  ended_at: number | null;
}

interface SyncRow {
  rev: number;
  synced_rev: number;
  bytes: number;
  erased: number;
}

interface CreditRow {
  day: number;
  units: number;
  spent_until: number | null;
}

/** A job's task, as its runtime token names it. */
export interface ArtifactCaller {
  readonly jobId: number;
  readonly task: number;
  readonly attempt: number;
}

export interface ArtifactView {
  readonly id: number;
  readonly attempt: number;
  readonly jobId: number;
  readonly name: string;
  readonly size: number;
  readonly digest: string | null;
  readonly mimeType: string | null;
  readonly createdAt: number;
  readonly expiresAt: number;
}

/** An artifact as a principal reads it: `expired` once past its expiry or deleted. */
export interface ArtifactDetail extends ArtifactView {
  readonly expired: boolean;
  readonly finalizedAt: number | null;
}

type Refusal<C extends string> = { readonly ok: false; readonly code: C };
/** The day's units are spent: no grant is asked again before `retryAt`. */
export type QuotaSpent = {
  readonly ok: false;
  readonly code: "quota_spent";
  readonly retryAt: number;
};
/** Retryable: R2 or the directory did not answer, or another call holds the step. */
type Unavailable = Refusal<"unavailable">;

export type ArtifactCreateAnswer =
  | {
      readonly ok: true;
      readonly id: number;
      readonly uploadId: string;
      readonly expiresAt: number;
    }
  | QuotaSpent
  | Unavailable
  | Refusal<
      | "unauthenticated"
      | "invalid_argument"
      | "not_enabled"
      | "too_many"
      | "storage_full"
      | "already_exists"
    >;

export type ArtifactBlockAnswer =
  | { readonly ok: true; readonly seq: number; readonly r2Key: string }
  | QuotaSpent
  | Unavailable
  | Refusal<
      | "not_found"
      | "unauthenticated"
      | "not_uploading"
      | "invalid_block_id"
      | "bad_length"
      | "seq_exhausted"
    >;

export type ArtifactAssembleAnswer =
  | { readonly ok: true }
  | QuotaSpent
  | Unavailable
  | Refusal<
      "not_found" | "unauthenticated" | "not_uploading" | "invalid_block_list" | "upload_gone"
    >;

export type ArtifactFinalizeAnswer =
  | { readonly ok: true; readonly id: number }
  | QuotaSpent
  | Unavailable
  | Refusal<
      | "not_found"
      | "unauthenticated"
      | "invalid_argument"
      | "not_assembled"
      | "over_part_cap"
      | "hash_mismatch"
    >;

export type ArtifactListAnswer =
  | { readonly ok: true; readonly artifacts: readonly ArtifactView[] }
  | QuotaSpent
  | Unavailable
  | Refusal<"unauthenticated">;

export type ArtifactSignAnswer =
  | { readonly ok: true; readonly id: number }
  | QuotaSpent
  | Unavailable
  | Refusal<"unauthenticated" | "not_found">;

export type ArtifactDownloadAnswer =
  | {
      readonly ok: true;
      readonly id: number;
      readonly r2Key: string;
      readonly size: number;
      readonly name: string;
      readonly mimeType: string | null;
    }
  | QuotaSpent
  | Unavailable
  | Refusal<"run_not_found" | "not_found" | "expired">;

export type ArtifactDeleteAnswer =
  | { readonly ok: true; readonly id: number }
  | QuotaSpent
  | Unavailable
  | Refusal<"unauthenticated" | "not_found" | "run_not_found">;

export type ArtifactReadQuery =
  | { readonly id: number }
  | {
      readonly attempt?: number;
      readonly name?: string;
      /** The last id of the previous page. */
      readonly after?: number;
      readonly limit: number;
    };

export type ArtifactReadAnswer =
  | { readonly ok: true; readonly headSha: string; readonly artifact: ArtifactDetail }
  | {
      readonly ok: true;
      readonly headSha: string;
      readonly artifacts: readonly ArtifactDetail[];
      readonly totalCount: number;
      readonly next: number | null;
    }
  | Refusal<"run_not_found" | "not_found" | "invalid_argument">;

/** Pause and fail points in artifact calls, for tests. */
export interface ArtifactHooks {
  /** Before a call asks the directory for a grant. */
  beforeArtifactGrant?: (pool: ArtifactPool) => Promise<void> | void;
  /** Before a Create on Free reads the storage total from the directory. */
  beforeArtifactStorageTotal?: () => Promise<void> | void;
  /** After the directory answered a grant, before the run merges it. */
  afterArtifactGrant?: (pool: ArtifactPool, grant: ArtifactGrant) => Promise<void> | void;
  /** After an assembly's intent, before `complete` (or an empty upload's abort). */
  beforeArtifactComplete?: (id: number) => Promise<void> | void;
  /** A Create reached another Create's multipart upload of the same artifact and waits for it. */
  onArtifactCreateJoin?: (id: number) => void;
  /** A call reached another call's assembly of the same artifact and waits for it. */
  onArtifactAssembleJoin?: (id: number) => void;
  /** A call reached another call's hash of the same artifact and waits for it. */
  onArtifactHashJoin?: (id: number) => void;
  /** Synchronously before an assembly records what R2 answered (a throw stands for lost storage). */
  beforeArtifactRecord?: (id: number) => void;
  /** After a hash is computed, before its result is committed. */
  beforeArtifactHashCommit?: (id: number) => Promise<void> | void;
  /** Before each R2 step of a terminal row's cleanup. */
  beforeArtifactCleanup?: (id: number, phase: "abort" | "delete") => Promise<void> | void;
  /** Before a storage sync's directory batch, with the `rev` it sends. */
  beforeArtifactStorageSync?: (rev: number) => Promise<void> | void;
  /** After the directory answered a storage sync, before the answer is read. */
  afterArtifactStorageSync?: (rev: number) => Promise<void> | void;
}

export interface ArtifactHost {
  readonly storage: DurableObjectStorage;
  readonly hooks: ArtifactHooks;
  readonly metrics: Metrics;
  readonly log: Logger;
  bucket(): R2Bucket;
  db(): D1Database;
  /** The Worker's variables, with CI's test overrides. */
  env(): object;
  now(): number;
  /** The run's id, which names its R2 prefix and directory row. */
  runId(): string | undefined;
  run(): RunRow | undefined;
  instance(jobId: number): InstanceRow | undefined;
  erased(): boolean;
  hidden(): boolean;
  /** How long the run is kept after it completed: its own retention, capped by the deployment's. */
  retentionMs(): number;
  tx<T>(fn: () => T): T;
}

type Admission = { readonly ok: true } | QuotaSpent | Unavailable;

type AssemblyOutcome = ArtifactAssembleAnswer;
type HashOutcome = "sealed" | "failed" | "dropped" | "unavailable";
type HashResult = HashOutcome | QuotaSpent;

const toBuffer = (bytes: Uint8Array): ArrayBuffer =>
  bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;

const hex = (bytes: Uint8Array): string =>
  Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");

/** A random value naming one multipart upload, kept on the row and in the upload's custom metadata. */
const uploadNonce = (): string => hex(crypto.getRandomValues(new Uint8Array(16)));

const PRINTABLE_ETAG = /^[\x20-\x7e]+$/;
const validPartEtag = (etag: unknown): etag is string =>
  typeof etag === "string" && etag.length <= MAX_PART_ETAG_LENGTH && PRINTABLE_ETAG.test(etag);

/** A row's recorded part ETags (`part_etags`), part n at index n − 1. */
function partEtags(row: Pick<ArtifactRow, "part_etags">): string[] {
  const parsed: unknown = JSON.parse(row.part_etags);
  return Array.isArray(parsed) ? parsed.map((etag) => (typeof etag === "string" ? etag : "")) : [];
}

/** Whether a name is one an artifact may have: 1 to 256 characters, none the client refuses. */
export function validArtifactName(name: unknown): name is string {
  return (
    typeof name === "string" &&
    name.length >= 1 &&
    name.length <= MAX_ARTIFACT_NAME_LENGTH &&
    !NAME_FORBIDDEN.test(name)
  );
}

type CreateReplay =
  | { readonly answer: Extract<ArtifactCreateAnswer, { ok: true }> }
  | { readonly creating: number };

export class RunArtifacts {
  readonly #creating = new Map<number, Promise<ArtifactCreateAnswer>>();
  readonly #assemblies = new Map<number, Promise<AssemblyOutcome>>();
  readonly #hashes = new Map<number, Promise<HashResult>>();

  constructor(private readonly host: ArtifactHost) {}

  // ---------------------------------------------------------------- configuration

  #paid(): boolean {
    return workersPlan(this.host.env()) === "paid";
  }

  #partCap(): number {
    return this.#paid() ? ARTIFACT_PART_CAP.paid : ARTIFACT_PART_CAP.free;
  }

  #retentionDays(): number {
    const raw = (this.host.env() as { FYRDEN_CI_ARTIFACT_RETENTION_DAYS?: unknown })
      .FYRDEN_CI_ARTIFACT_RETENTION_DAYS;
    const days = typeof raw === "string" && /^[1-9][0-9]{0,2}$/.test(raw) ? Number(raw) : 0;
    return days >= 1 && days <= 400 ? days : DEFAULT_ARTIFACT_RETENTION_DAYS;
  }

  #storageCapBytes(): number {
    const raw = (this.host.env() as { FYRDEN_CI_ARTIFACT_STORAGE_MIB?: unknown })
      .FYRDEN_CI_ARTIFACT_STORAGE_MIB;
    const mib =
      typeof raw === "string" && /^(0|[1-9][0-9]{0,8})$/.test(raw)
        ? Number(raw)
        : DEFAULT_ARTIFACT_STORAGE_MIB;
    return mib * 1024 * 1024;
  }

  #uploadsOnFree(): boolean {
    return (
      (this.host.env() as { FYRDEN_CI_ARTIFACTS_ON_FREE?: unknown }).FYRDEN_CI_ARTIFACTS_ON_FREE ===
      "1"
    );
  }

  // ---------------------------------------------------------------- rows

  #rows<T>(query: string, ...bindings: (string | number | null | ArrayBuffer)[]): T[] {
    return this.host.storage.sql.exec(query, ...bindings).toArray() as T[];
  }

  #row(id: number): ArtifactRow | undefined {
    if (!Number.isSafeInteger(id)) return undefined;
    return this.#rows<ArtifactRow>("SELECT * FROM ci_artifacts WHERE id = ?", id)[0];
  }

  #liveByName(attempt: number, name: string): ArtifactRow | undefined {
    return this.#rows<ArtifactRow>(
      `SELECT * FROM ci_artifacts INDEXED BY ci_artifacts_name
       WHERE attempt = ? AND name = ? AND state IN ${LIVE_STATES}`,
      attempt,
      name,
    )[0];
  }

  #sync(): SyncRow | undefined {
    return this.#rows<SyncRow>("SELECT * FROM ci_artifact_storage_sync WHERE id = 1")[0];
  }

  #callerLive(caller: ArtifactCaller): boolean {
    const instance = this.host.instance(caller.jobId);
    return instance?.attempt === caller.attempt && runsTask(instance, caller.task);
  }

  #rowLive(row: ArtifactRow): boolean {
    return runsTask(this.host.instance(row.job_id), row.task);
  }

  #expired(row: ArtifactRow): boolean {
    return this.host.now() >= row.expires_at;
  }

  #repoVisible(repoId: string): boolean {
    return !this.host.hidden() && this.host.run()?.repo_id === repoId;
  }

  #view(row: ArtifactRow): ArtifactView {
    return {
      id: row.id,
      attempt: row.attempt,
      jobId: row.job_id,
      name: row.name,
      size: row.size ?? 0,
      digest: row.digest,
      mimeType: row.mime_type,
      createdAt: row.created_at,
      expiresAt: row.expires_at,
    };
  }

  #detail(row: ArtifactRow): ArtifactDetail {
    return {
      ...this.#view(row),
      expired: row.state === "deleted" || this.#expired(row),
      finalizedAt: row.finalized_at,
    };
  }

  #end(row: ArtifactRow, state: "failed" | "deleted"): void {
    this.host.storage.sql.exec(
      "UPDATE ci_artifacts SET state = ?, ended_at = ?, cleanup = ? WHERE id = ?",
      state,
      this.host.now(),
      row.upload_id === null ? "delete" : "abort",
      row.id,
    );
    this.host.storage.sql.exec(
      "UPDATE ci_artifact_attempts SET live = max(0, live - 1) WHERE attempt = ?",
      row.attempt,
    );
  }

  #liveCount(attempt: number): number {
    return (
      this.#rows<{ live: number }>(
        "SELECT live FROM ci_artifact_attempts WHERE attempt = ?",
        attempt,
      )[0]?.live ?? 0
    );
  }

  #count(delta: number): void {
    this.host.storage.sql.exec(
      `INSERT INTO ci_artifact_storage_sync (id, rev, synced_rev, bytes) VALUES (1, 1, 0, max(0, ?1))
       ON CONFLICT (id) DO UPDATE SET bytes = max(0, bytes + ?1), rev = rev + 1`,
      delta,
    );
  }

  // ---------------------------------------------------------------- admission

  /**
   * Admits `units` of `pool` on Free, leaving at least `more` units
   * admissible after them. Credit is taken from the directory's day 64
   * units at a time, merged with the pool's row and spent in one step.
   */
  async #admit(pool: ArtifactPool, units: number, more = 0): Promise<Admission> {
    if (this.#paid()) return { ok: true };
    for (let grants = 0; ; grants++) {
      const local = this.host.tx(() => this.#spend(pool, units, more));
      if (local.ok) return this.#admitted(pool);
      if (local.retryAt !== null) return this.#refused(pool, "spent", local.retryAt);
      if (grants >= 2) {
        this.host.metrics.count("ci.artifact_refused", { pool, reason: "contended" });
        return { ok: false, code: "unavailable" };
      }
      await this.host.hooks.beforeArtifactGrant?.(pool);
      let grant: ArtifactGrant;
      try {
        this.host.metrics.count("d1.query", { db: "directory", op: "ci_artifact_grant" });
        grant = await grantArtifactCredit(this.host.db(), pool);
      } catch (error) {
        this.host.log.warn("an artifact grant was not answered", {
          pool,
          error: error instanceof Error ? error.message : String(error),
        });
        this.host.metrics.count("ci.artifact_refused", { pool, reason: "unavailable" });
        return { ok: false, code: "unavailable" };
      }
      await this.host.hooks.afterArtifactGrant?.(pool, grant);
      const merged = this.host.tx(() => {
        if (this.host.erased()) return { ok: false, retryAt: null, discarded: true } as const;
        this.#merge(pool, grant);
        const spent = this.#spend(pool, units, more);
        // A grant of a day already past on the run's clock is spent by no call: never asked again here.
        const stale = grant.day < Math.floor(this.host.now() / CI_DAY_MS);
        return { ...spent, discarded: stale };
      });
      if (merged.ok) return this.#admitted(pool);
      if (merged.retryAt !== null) return this.#refused(pool, "spent", merged.retryAt);
      if (merged.discarded) {
        this.host.metrics.count("ci.artifact_refused", { pool, reason: "unavailable" });
        return { ok: false, code: "unavailable" };
      }
    }
  }

  #admitted(pool: ArtifactPool): Admission {
    this.host.metrics.count("ci.artifact_admitted", { pool });
    return { ok: true };
  }

  #refused(pool: ArtifactPool, reason: string, retryAt: number): QuotaSpent {
    this.host.metrics.count("ci.artifact_refused", { pool, reason });
    return { ok: false, code: "quota_spent", retryAt };
  }

  #credit(pool: ArtifactPool): CreditRow | undefined {
    return this.#rows<CreditRow>(
      "SELECT day, units, spent_until FROM ci_artifact_credit WHERE pool = ?",
      pool,
    )[0];
  }

  #spend(
    pool: ArtifactPool,
    units: number,
    more: number,
  ): { readonly ok: true } | { readonly ok: false; readonly retryAt: number | null } {
    if (this.host.erased()) return { ok: false, retryAt: null };
    const now = this.host.now();
    const today = Math.floor(now / CI_DAY_MS);
    const row = this.#credit(pool);
    if (row && row.day >= today && row.units >= units + more) {
      this.host.storage.sql.exec(
        "UPDATE ci_artifact_credit SET units = units - ? WHERE pool = ?",
        units,
        pool,
      );
      return { ok: true };
    }
    return {
      ok: false,
      retryAt: row?.spent_until != null && now < row.spent_until ? row.spent_until : null,
    };
  }

  /**
   * In a transaction: a grant's answer joins the pool's row. A grant of the
   * row's day adds to it, of a later day replaces it, of an earlier day is
   * discarded (charged, and lost); a refusal records when the day turns.
   */
  #merge(pool: ArtifactPool, grant: ArtifactGrant): void {
    const row = this.#credit(pool);
    const sql = this.host.storage.sql;
    if (grant.status === "granted") {
      if (!row)
        sql.exec(
          "INSERT INTO ci_artifact_credit (pool, day, units) VALUES (?, ?, ?)",
          pool,
          grant.day,
          ARTIFACT_GRANT_UNITS,
        );
      else if (row.day === grant.day)
        sql.exec(
          "UPDATE ci_artifact_credit SET units = units + ?, spent_until = NULL WHERE pool = ?",
          ARTIFACT_GRANT_UNITS,
          pool,
        );
      else if (row.day < grant.day)
        sql.exec(
          "UPDATE ci_artifact_credit SET day = ?, units = ?, spent_until = NULL WHERE pool = ?",
          grant.day,
          ARTIFACT_GRANT_UNITS,
          pool,
        );
      else this.host.metrics.count("ci.artifact_refused", { pool, reason: "grant_discarded" });
      return;
    }
    if (!row)
      sql.exec(
        "INSERT INTO ci_artifact_credit (pool, day, units, spent_until) VALUES (?, ?, 0, ?)",
        pool,
        grant.day,
        grant.retryAt,
      );
    else
      sql.exec(
        "UPDATE ci_artifact_credit SET spent_until = max(coalesce(spent_until, 0), ?) WHERE pool = ?",
        grant.retryAt,
        pool,
      );
  }

  // ---------------------------------------------------------------- upload

  async create(
    caller: ArtifactCaller,
    input: {
      readonly name: string;
      readonly version: number;
      readonly expiresAt?: number | null;
      readonly mimeType?: string | null;
    },
  ): Promise<ArtifactCreateAnswer> {
    if (!this.#callerLive(caller)) return { ok: false, code: "unauthenticated" };
    if (
      !validArtifactName(input.name) ||
      !Number.isSafeInteger(input.version) ||
      input.version < 1 ||
      (input.expiresAt != null && !Number.isSafeInteger(input.expiresAt)) ||
      (input.mimeType != null &&
        (typeof input.mimeType !== "string" || input.mimeType.length > 255))
    )
      return { ok: false, code: "invalid_argument" };
    if (!this.#paid() && !this.#uploadsOnFree()) return { ok: false, code: "not_enabled" };
    // At the cap only a dead task's upload frees a slot, so the call is admitted (and charged)
    // only when one is within reach.
    const atCap = this.#atCap(caller.attempt, input.name);
    const candidate = atCap ? this.#deadCandidate(caller.attempt) : undefined;
    if (atCap && candidate === undefined) return { ok: false, code: "too_many" };

    const admitted = await this.#admit("upload", ARTIFACT_UNITS.create);
    if (!admitted.ok) return admitted;
    if (atCap) await this.#reclaimDead(candidate);
    else await this.#takeOwed();
    if (this.#atCap(caller.attempt, input.name)) return { ok: false, code: "too_many" };

    const replay = this.host.tx(() => {
      if (!this.#callerLive(caller)) return { code: "unauthenticated" } as const;
      const row = this.#liveByName(caller.attempt, input.name);
      return row && this.#replayOf(row, caller, input.version);
    });
    if (replay && "code" in replay) return { ok: false, code: replay.code };
    if (replay) return this.#replayed(replay, caller);

    if (!this.#paid()) {
      let total: number;
      try {
        await this.host.hooks.beforeArtifactStorageTotal?.();
        this.host.metrics.count("d1.query", { db: "directory", op: "ci_artifact_storage_total" });
        total = await artifactStorageTotal(this.host.db());
      } catch (error) {
        this.host.log.warn("the artifact storage total was not read", {
          error: error instanceof Error ? error.message : String(error),
        });
        return { ok: false, code: "unavailable" };
      }
      if (total >= this.#storageCapBytes()) {
        this.host.metrics.count("ci.artifact_refused", { pool: "upload", reason: "storage_full" });
        return { ok: false, code: "storage_full" };
      }
    }

    const runId = this.host.runId();
    if (!runId) return { ok: false, code: "unavailable" };
    const made = this.host.tx(() => {
      if (!this.#callerLive(caller)) return { code: "unauthenticated" } as const;
      const run = this.host.run();
      if (!run) return { code: "unauthenticated" } as const;
      let reclaimed: number | undefined;
      const existing = this.#liveByName(caller.attempt, input.name);
      if (existing) {
        const replay = this.#replayOf(existing, caller, input.version);
        if (replay) return replay;
        const unfinished = existing.state !== "sealed";
        const reclaimable = this.#expired(existing) || (unfinished && !this.#rowLive(existing));
        if (!reclaimable) return { code: "already_exists" } as const;
        this.#end(existing, unfinished ? "failed" : "deleted");
        reclaimed = existing.id;
      }
      if (this.#liveCount(caller.attempt) >= MAX_ARTIFACTS_PER_ATTEMPT)
        return { code: "too_many" } as const;
      const now = this.host.now();
      const id = run.next_artifact;
      const expiresAt = Math.min(
        Math.max(input.expiresAt ?? Number.MAX_SAFE_INTEGER, now + CI_DAY_MS),
        now + Math.min(this.#retentionDays() * CI_DAY_MS, this.host.retentionMs()),
      );
      const inserted = {
        state: "creating" as const,
        r2_key: `runs/${runId}/artifacts/${id}`,
        upload_nonce: uploadNonce(),
      };
      this.host.storage.sql.exec("UPDATE runs SET next_artifact = next_artifact + 1 WHERE id = 1");
      this.host.storage.sql.exec(
        `INSERT INTO ci_artifacts (id, attempt, job_id, task, name, state, r2_key, upload_nonce,
           mime_type, version, created_at, expires_at)
         VALUES (?, ?, ?, ?, ?, 'creating', ?, ?, ?, ?, ?, ?)`,
        id,
        caller.attempt,
        caller.jobId,
        caller.task,
        input.name,
        inserted.r2_key,
        inserted.upload_nonce,
        input.mimeType ?? null,
        input.version,
        now,
        expiresAt,
      );
      this.host.storage.sql.exec(
        `INSERT INTO ci_artifact_attempts (attempt, live) VALUES (?, 1)
         ON CONFLICT (attempt) DO UPDATE SET live = live + 1`,
        caller.attempt,
      );
      this.host.storage.sql.exec(
        "INSERT OR IGNORE INTO ci_artifact_storage_sync (id, rev, synced_rev, bytes) VALUES (1, 0, 0, 0)",
      );
      if (expiresAt < now + this.host.retentionMs())
        this.host.metrics.count("ci.artifact_short_retention", {});
      return { id, reclaimed, inserted } as const;
    });
    if ("code" in made) return { ok: false, code: made.code };
    if ("answer" in made || "creating" in made) return this.#replayed(made, caller);
    return this.#multipart(made.id, caller, made.inserted, made.reclaimed);
  }

  #replayOf(row: ArtifactRow, caller: ArtifactCaller, version: number): CreateReplay | undefined {
    if (
      row.task !== caller.task ||
      row.job_id !== caller.jobId ||
      row.version !== version ||
      this.#expired(row)
    )
      return undefined;
    if (row.state === "uploading" && row.upload_id !== null)
      return {
        answer: { ok: true, id: row.id, uploadId: row.upload_id, expiresAt: row.expires_at },
      };
    if (row.state === "creating") return { creating: row.id };
    return undefined;
  }

  #replayed(replay: CreateReplay, caller: ArtifactCaller): Promise<ArtifactCreateAnswer> {
    if ("answer" in replay) return Promise.resolve(replay.answer);
    return this.#multipart(replay.creating, caller);
  }

  #atCap(attempt: number, name: string): boolean {
    return (
      this.#liveCount(attempt) >= MAX_ARTIFACTS_PER_ATTEMPT && !this.#liveByName(attempt, name)
    );
  }

  /**
   * The one multipart upload of a `creating` row: a call arriving while
   * another holds it (or the cleanup of the row it reclaimed) waits for that
   * call's answer instead of starting a second.
   */
  #multipart(
    id: number,
    caller: ArtifactCaller,
    inserted?: Pick<ArtifactRow, "state" | "r2_key" | "upload_nonce">,
    reclaimed?: number,
  ): Promise<ArtifactCreateAnswer> {
    const inFlight = this.#creating.get(id);
    if (inFlight) {
      this.host.hooks.onArtifactCreateJoin?.(id);
      return inFlight;
    }
    const call = (async () => {
      if (reclaimed !== undefined) await this.#cleanup(reclaimed);
      return this.#createUpload(id, caller, inserted);
    })().finally(() => this.#creating.delete(id));
    this.#creating.set(id, call);
    return call;
  }

  async #createUpload(
    id: number,
    caller: ArtifactCaller,
    inserted?: Pick<ArtifactRow, "state" | "r2_key" | "upload_nonce">,
  ): Promise<ArtifactCreateAnswer> {
    const row = inserted ?? this.#row(id);
    if (row?.state !== "creating") return { ok: false, code: "unavailable" };
    let upload: R2MultipartUpload;
    try {
      this.host.metrics.count("r2.class_a", { bucket: BUCKET, op: "artifact_create" });
      upload = await this.host.bucket().createMultipartUpload(row.r2_key, {
        customMetadata: { upload: row.upload_nonce ?? "" },
      });
    } catch (error) {
      this.host.log.warn("an artifact upload was not created", {
        artifact: id,
        error: error instanceof Error ? error.message : String(error),
      });
      return { ok: false, code: "unavailable" };
    }
    const recorded = this.host.tx(() => {
      const now = this.#row(id);
      if (now?.state !== "creating" || now.upload_id !== null) return "lost" as const;
      if (this.#callerLive(caller) && !this.#expired(now)) {
        this.host.storage.sql.exec(
          "UPDATE ci_artifacts SET state = 'uploading', upload_id = ? WHERE id = ?",
          upload.uploadId,
          id,
        );
        return { expiresAt: now.expires_at } as const;
      }
      // Inert, but its upload is recorded, so whichever path ends the row aborts it.
      this.host.storage.sql.exec(
        "UPDATE ci_artifacts SET upload_id = ? WHERE id = ?",
        upload.uploadId,
        id,
      );
      return "dead" as const;
    });
    if (recorded === "lost") {
      try {
        countSubrequests("internal");
        await upload.abort();
      } catch {
        // Unrecorded, it gets no parts and no completion; R2 aborts it after 7 days (verified,
        // https://developers.cloudflare.com/r2/objects/upload-objects/#multipart-upload-details).
      }
      return { ok: false, code: "unauthenticated" };
    }
    if (recorded === "dead") return { ok: false, code: "unauthenticated" };
    return { ok: true, id, uploadId: upload.uploadId, expiresAt: recorded.expiresAt };
  }

  #blockRefusal(
    row: ArtifactRow | undefined,
    input: {
      readonly uploadId: string;
      readonly task: number;
      readonly part: number;
      readonly uuid: string;
      readonly length: number;
    },
  ): Exclude<ArtifactBlockAnswer, { ok: true } | QuotaSpent | Unavailable> | undefined {
    if (!row) return { ok: false, code: "not_found" };
    if (row.task !== input.task || !this.#rowLive(row))
      return { ok: false, code: "unauthenticated" };
    if (row.state !== "uploading" || row.upload_id !== input.uploadId || this.#expired(row))
      return { ok: false, code: "not_uploading" };
    if (!Number.isSafeInteger(input.part) || input.part < 1 || input.part > this.#partCap())
      return { ok: false, code: "invalid_block_id" };
    if (typeof input.uuid !== "string" || !UUID.test(input.uuid))
      return { ok: false, code: "invalid_block_id" };
    if (row.block_uuid !== null && row.block_uuid !== input.uuid)
      return { ok: false, code: "invalid_block_id" };
    if (!Number.isSafeInteger(input.length) || input.length < 1 || input.length > MAX_BLOCK_BYTES)
      return { ok: false, code: "bad_length" };
    return undefined;
  }

  async blockBegin(input: {
    readonly id: number;
    readonly uploadId: string;
    readonly task: number;
    readonly part: number;
    readonly uuid: string;
    readonly length: number;
  }): Promise<ArtifactBlockAnswer> {
    const refused = this.#blockRefusal(this.#row(input.id), input);
    if (refused) return refused;
    const admitted = await this.#admit("upload", ARTIFACT_UNITS.block);
    if (!admitted.ok) return admitted;
    return this.host.tx((): ArtifactBlockAnswer => {
      const row = this.#row(input.id);
      const again = this.#blockRefusal(row, input);
      if (again || !row) return again ?? { ok: false, code: "not_found" };
      const began = beginPart(new Uint8Array(row.manifest), input.part, row.next_seq);
      if (!began.ok) return { ok: false, code: "seq_exhausted" };
      this.host.storage.sql.exec(
        `UPDATE ci_artifacts SET manifest = ?, next_seq = ?, block_uuid = coalesce(block_uuid, ?)
         WHERE id = ?`,
        toBuffer(began.manifest),
        began.seq,
        input.uuid,
        row.id,
      );
      return { ok: true, seq: began.seq, r2Key: row.r2_key };
    });
  }

  /** Records a stored block; applied only while `seq` is its part's latest Begin and the row may still take it. */
  blockCommit(input: {
    readonly id: number;
    readonly task: number;
    readonly part: number;
    readonly seq: number;
    readonly etag: string;
    readonly length: number;
  }): { readonly applied: boolean } {
    return this.host.tx(() => {
      const row = this.#row(input.id);
      if (
        row?.state !== "uploading" ||
        row.task !== input.task ||
        !this.#rowLive(row) ||
        this.#expired(row) ||
        !validPartEtag(input.etag) ||
        !Number.isSafeInteger(input.part) ||
        input.part < 1 ||
        input.part > this.#partCap() ||
        !Number.isSafeInteger(input.length) ||
        input.length < 1 ||
        input.length > MAX_BLOCK_BYTES ||
        !Number.isSafeInteger(input.seq)
      )
        return { applied: false };
      const committed = commitPart(
        new Uint8Array(row.manifest),
        partEtags(row),
        input.part,
        input.seq,
        input.length,
        input.etag,
      );
      if (!committed.applied) return { applied: false };
      this.host.storage.sql.exec(
        "UPDATE ci_artifacts SET manifest = ?, part_etags = ? WHERE id = ?",
        toBuffer(committed.manifest),
        JSON.stringify(committed.etags),
        row.id,
      );
      return { applied: true };
    });
  }

  #intent(
    row: ArtifactRow,
    list: { readonly uuid: string | null; readonly count: number },
  ): { readonly parts: number; readonly size: number } | undefined {
    const manifest = new Uint8Array(row.manifest);
    const entries = decodeManifest(manifest);
    if (entries.slice(list.count).some((entry) => entry.seq !== 0)) return undefined;
    if (list.count === 0) return { parts: 0, size: 0 };
    if (list.uuid !== row.block_uuid) return undefined;
    const assembled = assemblyParts(manifest, partEtags(row), list.count);
    if (!assembled.ok) return undefined;
    const lengths = checkPartLengths(assembled.parts);
    if (!lengths.ok) return undefined;
    return { parts: list.count, size: lengths.size };
  }

  #sameList(row: ArtifactRow, list: { readonly uuid: string | null; readonly count: number }) {
    return list.count === row.parts && (list.count === 0 || list.uuid === row.block_uuid);
  }

  #assembleRefusal(
    row: ArtifactRow | undefined,
    task: number,
    list: { readonly uuid: string | null; readonly count: number },
  ): Exclude<ArtifactAssembleAnswer, { ok: true } | QuotaSpent | Unavailable> | undefined {
    if (!row) return { ok: false, code: "not_found" };
    if (row.task !== task || !this.#rowLive(row)) return { ok: false, code: "unauthenticated" };
    switch (row.state) {
      case "uploading":
        if (this.#expired(row)) return { ok: false, code: "not_uploading" };
        return this.#intent(row, list) ? undefined : { ok: false, code: "invalid_block_list" };
      case "assembling":
      case "assembled":
      case "sealed":
        return this.#sameList(row, list) ? undefined : { ok: false, code: "invalid_block_list" };
      case "creating":
        return { ok: false, code: "not_uploading" };
      default:
        return { ok: false, code: "upload_gone" };
    }
  }

  async assemble(input: {
    readonly id: number;
    readonly task: number;
    readonly xml: string;
  }): Promise<ArtifactAssembleAnswer> {
    if (typeof input.xml !== "string") return { ok: false, code: "invalid_block_list" };
    const parsed = parseBlockList(input.xml, this.#partCap());
    if (!parsed.ok) return { ok: false, code: "invalid_block_list" };
    const list = { uuid: parsed.uuid, count: parsed.count };
    const refused = this.#assembleRefusal(this.#row(input.id), input.task, list);
    if (refused) return refused;
    const admitted = await this.#admit("upload", ARTIFACT_UNITS.assemble);
    if (!admitted.ok) return admitted;
    const next = this.host.tx(() => {
      const row = this.#row(input.id);
      const again = this.#assembleRefusal(row, input.task, list);
      if (again || !row) return again ?? ({ ok: false, code: "not_found" } as const);
      if (row.state === "assembled" || row.state === "sealed") return { ok: true } as const;
      if (row.state === "uploading") {
        if (this.#partCap() < list.count) return { ok: false, code: "invalid_block_list" } as const;
        const intent = this.#intent(row, list);
        if (!intent) return { ok: false, code: "invalid_block_list" } as const;
        this.host.storage.sql.exec(
          `UPDATE ci_artifacts SET state = 'assembling', parts = ?, size = ?
           WHERE id = ? AND state = 'uploading'`,
          intent.parts,
          intent.size,
          row.id,
        );
      }
      return "assemble" as const;
    });
    if (next !== "assemble") return next;
    const inFlight = this.#assemblies.get(input.id);
    if (inFlight) {
      this.host.hooks.onArtifactAssembleJoin?.(input.id);
      return inFlight;
    }
    const call = this.#complete(input.id)
      .catch((error: unknown): AssemblyOutcome => {
        this.host.log.warn("an artifact's assembly was not recorded", {
          artifact: input.id,
          error: error instanceof Error ? error.message : String(error),
        });
        return { ok: false, code: "unavailable" };
      })
      .finally(() => this.#assemblies.delete(input.id));
    this.#assemblies.set(input.id, call);
    return call;
  }

  #settled(id: number): AssemblyOutcome {
    const row = this.#row(id);
    if (row?.state === "assembled" || row?.state === "sealed") return { ok: true };
    if (row?.state === "assembling") return { ok: false, code: "unavailable" };
    return { ok: false, code: "upload_gone" };
  }

  /**
   * In a transaction: the row an assembly's result may still commit to, only
   * while it is assembling, its task live and its expiry not reached; else
   * what the call answers, the row left for whichever path ends it.
   */
  #assembling(id: number): { readonly row: ArtifactRow } | { readonly answer: AssemblyOutcome } {
    const row = this.#row(id);
    if (row?.state !== "assembling") return { answer: this.#settled(id) };
    if (!this.#rowLive(row)) return { answer: { ok: false, code: "unauthenticated" } };
    if (this.#expired(row)) return { answer: { ok: false, code: "not_uploading" } };
    return { row };
  }

  async #complete(id: number): Promise<AssemblyOutcome> {
    const row = this.#row(id);
    if (row?.state !== "assembling") return this.#settled(id);
    const bucket = this.host.bucket();
    if (row.parts === 0) {
      await this.host.hooks.beforeArtifactComplete?.(id);
      if (row.upload_id !== null) {
        try {
          countSubrequests("internal");
          await bucket.resumeMultipartUpload(row.r2_key, row.upload_id).abort();
        } catch (error) {
          if (artifactR2Code(error) !== R2_NO_SUCH_UPLOAD)
            return { ok: false, code: "unavailable" };
        }
      }
      this.host.hooks.beforeArtifactRecord?.(id);
      return this.host.tx((): AssemblyOutcome => {
        const current = this.#assembling(id);
        if ("answer" in current) return current.answer;
        this.host.storage.sql.exec(
          "UPDATE ci_artifacts SET state = 'assembled', upload_id = NULL, size = 0 WHERE id = ?",
          id,
        );
        return { ok: true };
      });
    }
    if (row.upload_id === null || row.parts === null || row.size === null)
      return { ok: false, code: "upload_gone" };
    await this.host.hooks.beforeArtifactComplete?.(id);
    const assembled = assemblyParts(new Uint8Array(row.manifest), partEtags(row), row.parts);
    if (!assembled.ok) return { ok: false, code: "upload_gone" };
    let outcome: "assembled" | "invalid_part" | "gone" | "busy";
    try {
      this.host.metrics.count("r2.class_a", { bucket: BUCKET, op: "artifact_complete" });
      await bucket
        .resumeMultipartUpload(row.r2_key, row.upload_id)
        .complete(assembled.parts.map((part) => ({ partNumber: part.part, etag: part.etag })));
      outcome = "assembled";
    } catch (error) {
      const code = artifactR2Code(error);
      if (code === R2_NO_SUCH_UPLOAD) {
        // After a NoSuchUpload no pending completion can still commit, so the key shows the truth
        // (verified, https://developers.cloudflare.com/r2/api/s3/conditional-operations/#reconcile-an-ambiguous-completion).
        // Only this upload's completion carries its nonce: nothing else ever writes the key.
        try {
          this.host.metrics.count("r2.class_b", { bucket: BUCKET, op: "artifact_head" });
          const head = await bucket.head(row.r2_key);
          outcome =
            head !== null &&
            row.upload_nonce !== null &&
            head.customMetadata?.upload === row.upload_nonce &&
            head.size === row.size
              ? "assembled"
              : "gone";
        } catch {
          outcome = "busy";
        }
      } else outcome = code !== undefined && R2_INVALID_PART.has(code) ? "invalid_part" : "busy";
    }
    if (outcome === "busy") return { ok: false, code: "unavailable" };
    this.host.hooks.beforeArtifactRecord?.(id);
    if (outcome === "assembled") {
      const recorded = this.host.tx((): AssemblyOutcome => {
        const current = this.#assembling(id);
        if ("answer" in current) return current.answer;
        this.host.storage.sql.exec(
          "UPDATE ci_artifacts SET state = 'assembled', upload_id = NULL, counted = 1 WHERE id = ?",
          id,
        );
        this.#count(current.row.size ?? 0);
        return { ok: true };
      });
      if (recorded.ok) await this.#sendSync();
      return recorded;
    }
    const ended = this.host.tx((): AssemblyOutcome | undefined => {
      const current = this.#assembling(id);
      if ("answer" in current) return current.answer;
      const now = current.row;
      if (outcome === "gone")
        this.host.storage.sql.exec("UPDATE ci_artifacts SET upload_id = NULL WHERE id = ?", id);
      this.#end({ ...now, upload_id: outcome === "gone" ? null : now.upload_id }, "failed");
      return undefined;
    });
    if (ended) return ended;
    await this.#cleanup(id);
    return { ok: false, code: outcome === "invalid_part" ? "invalid_block_list" : "upload_gone" };
  }

  async finalize(
    caller: ArtifactCaller,
    input: { readonly name: string; readonly size: number; readonly hash?: string | null },
  ): Promise<ArtifactFinalizeAnswer> {
    const declared = { size: input.size, hash: input.hash ?? null };
    if (
      !Number.isSafeInteger(declared.size) ||
      declared.size < 0 ||
      (declared.hash !== null &&
        (typeof declared.hash !== "string" || !HASH.test(declared.hash))) ||
      typeof input.name !== "string"
    )
      return { ok: false, code: "invalid_argument" };
    if (!this.#callerLive(caller)) return { ok: false, code: "unauthenticated" };
    const found = this.#liveByName(caller.attempt, input.name);
    if (!found) return { ok: false, code: "not_found" };
    if (found.task !== caller.task || found.job_id !== caller.jobId)
      return { ok: false, code: "unauthenticated" };
    const admitted = await this.#admit("upload", ARTIFACT_UNITS.finalize);
    if (!admitted.ok) return admitted;

    const row = this.#row(found.id);
    if (!row || row.state === "failed" || row.state === "deleted")
      return { ok: false, code: "not_found" };
    if (row.state === "sealed") return this.#finalAnswer(row.id, caller, declared, "sealed");
    if (row.state !== "assembled") return { ok: false, code: "not_assembled" };
    if ((row.parts ?? 0) > this.#partCap()) return { ok: false, code: "over_part_cap" };
    if (row.parts === 0) {
      const matched =
        declared.size === 0 && (declared.hash === null || declared.hash === EMPTY_DIGEST);
      const outcome = this.#commitHash(row.id, matched ? EMPTY_DIGEST : null, declared.hash);
      if (outcome === "failed") await this.#cleanup(row.id);
      return this.#finalAnswer(row.id, caller, declared, outcome);
    }
    const inFlight = this.#hashes.get(row.id);
    if (inFlight) {
      this.host.hooks.onArtifactHashJoin?.(row.id);
      return this.#finalAnswer(row.id, caller, declared, await inFlight);
    }
    // The hash is this call's before its admission awaits: a call arriving meanwhile joins it.
    const call = this.#admitHash(row.id, row.size ?? 0, declared)
      .catch((error: unknown): HashResult => {
        this.host.log.warn("an artifact's hash was not recorded", {
          artifact: row.id,
          error: error instanceof Error ? error.message : String(error),
        });
        return "unavailable";
      })
      .finally(() => this.#hashes.delete(row.id));
    this.#hashes.set(row.id, call);
    return this.#finalAnswer(row.id, caller, declared, await call);
  }

  async #admitHash(
    id: number,
    size: number,
    declared: { readonly size: number; readonly hash: string | null },
  ): Promise<HashResult> {
    const units = Math.ceil(size / HASH_BYTES_PER_UNIT);
    if (units > 0) {
      const more = await this.#admit("upload", units);
      if (!more.ok) return more.code === "quota_spent" ? more : "unavailable";
    }
    return this.#hash(id, declared);
  }

  async #hash(
    id: number,
    declared: { readonly size: number; readonly hash: string | null },
  ): Promise<HashOutcome> {
    const row = this.#row(id);
    if (row?.state !== "assembled") return "dropped";
    let digest: string | null = null;
    try {
      this.host.metrics.count("r2.class_b", { bucket: BUCKET, op: "artifact_hash" });
      const object = await this.host.bucket().get(row.r2_key);
      if (object) {
        const hasher = new crypto.DigestStream("SHA-256");
        await object.body.pipeTo(hasher);
        const computed = `sha256:${hex(new Uint8Array(await hasher.digest))}`;
        if (object.size === row.size) digest = computed;
      }
    } catch (error) {
      this.host.log.warn("an artifact was not read for its hash", {
        artifact: id,
        error: error instanceof Error ? error.message : String(error),
      });
      return "unavailable";
    }
    await this.host.hooks.beforeArtifactHashCommit?.(id);
    const matched =
      digest !== null &&
      declared.size === row.size &&
      (declared.hash === null || declared.hash === digest);
    const outcome = this.#commitHash(id, matched ? digest : null, declared.hash);
    if (outcome === "failed") await this.#cleanup(id);
    return outcome;
  }

  /**
   * One step: a hash's result commits only while the row is assembled, its
   * task live and its expiry not reached; otherwise it is dropped, a match
   * and a mismatch alike, and whichever path ends the row owns its key.
   */
  #commitHash(id: number, digest: string | null, declaredHash: string | null): HashOutcome {
    return this.host.tx((): HashOutcome => {
      const row = this.#row(id);
      if (row?.state !== "assembled" || !this.#rowLive(row) || this.#expired(row)) return "dropped";
      if (digest === null) {
        this.#end(row, "failed");
        return "failed";
      }
      this.host.storage.sql.exec(
        `UPDATE ci_artifacts SET state = 'sealed', digest = ?, declared_hash = ?, finalized_at = ?
         WHERE id = ?`,
        digest,
        declaredHash,
        this.host.now(),
        id,
      );
      return "sealed";
    });
  }

  #finalAnswer(
    id: number,
    caller: ArtifactCaller,
    declared: { readonly size: number; readonly hash: string | null },
    outcome: HashResult,
  ): ArtifactFinalizeAnswer {
    if (typeof outcome === "object") return outcome;
    if (outcome === "unavailable") return { ok: false, code: "unavailable" };
    const row = this.#row(id);
    if (row?.state === "sealed")
      return declared.size === row.size && (declared.hash === null || declared.hash === row.digest)
        ? { ok: true, id }
        : { ok: false, code: "hash_mismatch" };
    if (outcome === "failed" || (row?.state === "failed" && outcome !== "dropped"))
      return { ok: false, code: "hash_mismatch" };
    if (!this.#callerLive(caller)) return { ok: false, code: "unauthenticated" };
    return { ok: false, code: "not_found" };
  }

  // ---------------------------------------------------------------- download

  async list(
    caller: ArtifactCaller,
    filter: { readonly name?: string | null; readonly id?: number | null } = {},
  ): Promise<ArtifactListAnswer> {
    if (!this.#callerLive(caller)) return { ok: false, code: "unauthenticated" };
    const filtered = filter.name != null || filter.id != null;
    const admitted = await this.#admit(
      "read",
      filtered ? ARTIFACT_UNITS.listFiltered : ARTIFACT_UNITS.listAll,
    );
    if (!admitted.ok) return admitted;
    if (!this.#callerLive(caller)) return { ok: false, code: "unauthenticated" };
    const listed = (row: ArtifactRow | undefined): row is ArtifactRow =>
      row?.state === "sealed" &&
      row.attempt === caller.attempt &&
      !this.#expired(row) &&
      (filter.name == null || row.name === filter.name) &&
      (filter.id == null || row.id === filter.id);
    const rows =
      filter.id != null
        ? [this.#row(filter.id)]
        : filter.name != null
          ? [this.#liveByName(caller.attempt, filter.name)]
          : this.#rows<ArtifactRow>(
              `SELECT * FROM ci_artifacts INDEXED BY ci_artifacts_sealed
               WHERE attempt = ? AND state = 'sealed' ORDER BY id LIMIT ${MAX_LISTED}`,
              caller.attempt,
            );
    return { ok: true, artifacts: rows.filter(listed).map((row) => this.#view(row)) };
  }

  #signable(caller: ArtifactCaller, name: string, jobId: number): ArtifactRow | undefined {
    const row = this.#liveByName(caller.attempt, name);
    return row?.state === "sealed" && row.job_id === jobId && !this.#expired(row) ? row : undefined;
  }

  /** The check a signed download URL needs, charging the sign and keeping one unit admissible for its GET. */
  async sign(
    caller: ArtifactCaller,
    input: { readonly name: string; readonly jobId: number },
  ): Promise<ArtifactSignAnswer> {
    if (!this.#callerLive(caller)) return { ok: false, code: "unauthenticated" };
    if (!this.#signable(caller, input.name, input.jobId)) return { ok: false, code: "not_found" };
    const admitted = await this.#admit("read", ARTIFACT_UNITS.sign, ARTIFACT_UNITS.download);
    if (!admitted.ok) return admitted;
    if (!this.#callerLive(caller)) return { ok: false, code: "unauthenticated" };
    const row = this.#signable(caller, input.name, input.jobId);
    return row ? { ok: true, id: row.id } : { ok: false, code: "not_found" };
  }

  #downloadable(
    id: number,
    repoId: string | undefined,
  ): ArtifactRow | Refusal<"run_not_found" | "not_found" | "expired"> {
    if (repoId !== undefined ? !this.#repoVisible(repoId) : this.host.hidden())
      return repoId !== undefined
        ? { ok: false, code: "run_not_found" }
        : { ok: false, code: "not_found" };
    const row = this.#row(id);
    if (row?.state !== "sealed") return { ok: false, code: "not_found" };
    if (this.#expired(row)) return { ok: false, code: "expired" };
    return row;
  }

  /** Before an artifact's bytes are read from R2: by a signed URL, or (with `repoId`) by a principal. */
  async downloadBegin(input: {
    readonly id: number;
    readonly repoId?: string;
  }): Promise<ArtifactDownloadAnswer> {
    const before = this.#downloadable(input.id, input.repoId);
    if ("code" in before) return before;
    const admitted = await this.#admit("read", ARTIFACT_UNITS.download);
    if (!admitted.ok) return admitted;
    const row = this.#downloadable(input.id, input.repoId);
    if ("code" in row) return row;
    return {
      ok: true,
      id: row.id,
      r2Key: row.r2_key,
      size: row.size ?? 0,
      name: row.name,
      mimeType: row.mime_type,
    };
  }

  /** A principal's reads of repository `repoId`'s run: uncharged. */
  read(repoId: string, query: ArtifactReadQuery): ArtifactReadAnswer {
    const run = this.host.run();
    if (!run || !this.#repoVisible(repoId)) return { ok: false, code: "run_not_found" };
    const headSha = run.sha;
    if ("id" in query) {
      const row = this.#row(query.id);
      if (row?.state !== "sealed" && row?.state !== "deleted")
        return { ok: false, code: "not_found" };
      return { ok: true, headSha, artifact: this.#detail(row) };
    }
    if (!Number.isSafeInteger(query.limit) || query.limit < 1 || query.limit > 100)
      return { ok: false, code: "invalid_argument" };
    const bindings = [query.attempt ?? null, query.name ?? null] as const;
    const where = `state = 'sealed' AND (?1 IS NULL OR attempt = ?1) AND (?2 IS NULL OR name = ?2)`;
    const rows = this.#rows<ArtifactRow>(
      `SELECT * FROM ci_artifacts WHERE ${where} AND id > ?3 ORDER BY id LIMIT ?4`,
      ...bindings,
      query.after ?? 0,
      query.limit + 1,
    );
    const total = this.#rows<{ n: number }>(
      `SELECT count(*) AS n FROM ci_artifacts WHERE ${where}`,
      ...bindings,
    )[0];
    const page = rows.slice(0, query.limit);
    return {
      ok: true,
      headSha,
      artifacts: page.map((row) => this.#detail(row)),
      totalCount: total?.n ?? 0,
      next: rows.length > query.limit ? (page.at(-1)?.id ?? null) : null,
    };
  }

  // ---------------------------------------------------------------- delete

  /** The job's DeleteArtifact: a sealed artifact of the caller's attempt, by name and its own job. */
  async deleteByName(
    caller: ArtifactCaller,
    input: { readonly name: string; readonly jobId: number },
  ): Promise<ArtifactDeleteAnswer> {
    if (!this.#callerLive(caller)) return { ok: false, code: "unauthenticated" };
    const found = this.#signable(caller, input.name, input.jobId);
    if (!found) return { ok: false, code: "not_found" };
    const admitted = await this.#admit("upload", ARTIFACT_UNITS.delete);
    if (!admitted.ok) return admitted;
    return this.#delete(
      found.id,
      (row) => row.state === "sealed" && !this.#expired(row) && this.#callerLive(caller),
      "not_found",
    );
  }

  /**
   * A principal's delete of repository `repoId`'s artifact, expired or not.
   * Replayed on a deleted artifact, it finishes the cleanup or sync it still owes.
   */
  async deleteById(repoId: string, id: number): Promise<ArtifactDeleteAnswer> {
    if (!this.#repoVisible(repoId)) return { ok: false, code: "run_not_found" };
    const found = this.#row(id);
    if (found?.state !== "sealed" && found?.state !== "deleted")
      return { ok: false, code: "not_found" };
    const admitted = await this.#admit("upload", ARTIFACT_UNITS.delete);
    if (!admitted.ok) return admitted;
    if (!this.#repoVisible(repoId)) return { ok: false, code: "run_not_found" };
    if (this.#row(id)?.state === "deleted") {
      await this.#cleanup(id);
      await this.#sendSync();
      return { ok: true, id };
    }
    return this.#delete(
      id,
      (row) => row.state === "sealed" && this.#repoVisible(repoId),
      "not_found",
    );
  }

  async #delete(
    id: number,
    deletable: (row: ArtifactRow) => boolean,
    missing: "not_found",
  ): Promise<ArtifactDeleteAnswer> {
    const ended = this.host.tx(() => {
      const row = this.#row(id);
      if (!row) return "missing" as const;
      if (!deletable(row))
        return row.state === "deleted" ? ("already" as const) : ("missing" as const);
      this.#end(row, "deleted");
      return "ended" as const;
    });
    if (ended === "missing") return { ok: false, code: missing };
    await this.#cleanup(id);
    return { ok: true, id };
  }

  // ---------------------------------------------------------------- owed work

  /**
   * Finishes R2 work a terminal row owes: the abort of its upload, then its
   * key's delete, each step fenced on the phase it expects, so a row's
   * counted bytes come off exactly once whichever call gets there first.
   * A failure leaves it owed. True when nothing is left for this call.
   */
  async #cleanup(id: number): Promise<boolean> {
    const bucket = this.host.bucket();
    let row = this.#row(id);
    if (row?.cleanup === "abort" && row.upload_id !== null) {
      const uploadId = row.upload_id;
      const hook = this.host.hooks.beforeArtifactCleanup;
      if (hook) {
        await hook(id, "abort");
        row = this.#row(id);
        if (row?.cleanup !== "abort" || row.upload_id !== uploadId) return true;
      }
      try {
        countSubrequests("internal");
        await bucket.resumeMultipartUpload(row.r2_key, uploadId).abort();
      } catch (error) {
        if (artifactR2Code(error) !== R2_NO_SUCH_UPLOAD) return this.#cleanupFailed(id, error);
      }
      const advanced = this.host.tx(
        () =>
          this.#rows(
            `UPDATE ci_artifacts SET upload_id = NULL, cleanup = 'delete'
             WHERE id = ? AND cleanup = 'abort' AND upload_id = ? RETURNING id`,
            id,
            uploadId,
          ).length > 0,
      );
      if (!advanced) return true;
      row = this.#row(id);
    }
    if (row?.cleanup === "delete") {
      const hook = this.host.hooks.beforeArtifactCleanup;
      if (hook) {
        await hook(id, "delete");
        row = this.#row(id);
        if (row?.cleanup !== "delete") return true;
      }
      try {
        countSubrequests("internal");
        await bucket.delete(row.r2_key);
      } catch (error) {
        return this.#cleanupFailed(id, error);
      }
      const cleared = this.host.tx(() => {
        const now = this.#row(id);
        if (now?.cleanup !== "delete") return false;
        this.host.storage.sql.exec(
          "UPDATE ci_artifacts SET cleanup = NULL, counted = 0 WHERE id = ?",
          id,
        );
        if (now.counted === 1) this.#count(-(now.size ?? 0));
        return now.counted === 1;
      });
      if (cleared) await this.#sendSync();
    }
    return true;
  }

  #cleanupFailed(id: number, error: unknown): false {
    this.host.metrics.count("ci.artifact_cleanup_failed", {});
    this.host.log.warn("an artifact's R2 cleanup is owed", {
      artifact: id,
      error: error instanceof Error ? error.message : String(error),
    });
    this.host.tx(() => {
      if (this.#row(id)?.cleanup != null)
        this.host.storage.sql.exec("UPDATE ci_artifacts SET cleanup_tried = 1 WHERE id = ?", id);
    });
    return false;
  }

  /**
   * Sends the run's storage count once its `rev` is durable, unless the
   * directory acknowledged it already. A failure leaves it owed; the next
   * send carries the current `rev`. Only the purge sends an erased run's.
   */
  async #sendSync(purge = false): Promise<boolean> {
    const pending = this.#sync();
    if (!pending || pending.rev <= pending.synced_rev) return true;
    if (pending.erased === 1 && !purge) return false;
    const runId = this.host.runId();
    if (!runId) return false;
    try {
      await this.host.storage.sync();
      await this.host.hooks.beforeArtifactStorageSync?.(pending.rev);
      this.host.metrics.count("d1.query", { db: "directory", op: "ci_artifact_storage" });
      const acknowledged = await sendArtifactStorage(this.host.db(), {
        runId,
        bytes: pending.bytes,
        rev: pending.rev,
        erased: pending.erased === 1,
        at: this.host.now(),
      });
      await this.host.hooks.afterArtifactStorageSync?.(pending.rev);
      if (!acknowledged) throw new Error("the directory did not keep the run's storage count");
      this.host.tx(() =>
        this.host.storage.sql.exec(
          "UPDATE ci_artifact_storage_sync SET synced_rev = max(synced_rev, ?) WHERE id = 1",
          pending.rev,
        ),
      );
      return true;
    } catch (error) {
      this.host.metrics.count("ci.artifact_sync_owed", {});
      this.host.log.warn("a run's artifact storage count is owed to the directory", {
        error: error instanceof Error ? error.message : String(error),
      });
      return false;
    }
  }

  async #takeOwed(): Promise<void> {
    const sync = this.#sync();
    if (sync && sync.rev > sync.synced_rev && sync.erased === 0) {
      this.host.metrics.count("ci.artifact_owed_taken", { kind: "sync" });
      await this.#sendSync();
      return;
    }
    const [cleanup] = this.#rows<{ id: number }>(
      `SELECT id FROM ci_artifacts INDEXED BY ci_artifacts_cleanup WHERE cleanup IS NOT NULL
       ORDER BY cleanup_tried, id LIMIT 1`,
    );
    if (cleanup) {
      this.host.metrics.count("ci.artifact_owed_taken", { kind: "cleanup" });
      await this.#cleanup(cleanup.id);
      return;
    }
    await this.#reclaimDead();
  }

  #deadCandidate(attempt?: number): number | undefined {
    // Not live, as runsTask has it: no instance, another task, or not in progress or cancelling.
    const [first] = this.#rows<{ id: number }>(
      `SELECT c.id FROM (
         SELECT id, attempt, task, job_id FROM ci_artifacts INDEXED BY ci_artifacts_unfinished
         WHERE ${attempt === undefined ? "" : "attempt = ? AND "}state IN ${UNFINISHED}
         ORDER BY attempt, task LIMIT ${OWED_CANDIDATES}
       ) AS c
       LEFT JOIN run_instances AS i ON i.job_id = c.job_id
       WHERE i.job_id IS NULL OR i.task IS NOT c.task
         OR i.status NOT IN ('in_progress', 'cancelling')
       ORDER BY c.attempt, c.task LIMIT 1`,
      ...(attempt === undefined ? [] : [attempt]),
    );
    return first?.id;
  }

  /** Ends a dead task's unfinished upload: `known`, found before an await, is checked again. */
  async #reclaimDead(known?: number): Promise<void> {
    const ended = this.host.tx(() => {
      const id = known ?? this.#deadCandidate();
      const dead = id === undefined ? undefined : this.#row(id);
      if (!dead || !UNFINISHED_STATES.has(dead.state) || this.#rowLive(dead)) return undefined;
      this.#end(dead, "failed");
      return dead.id;
    });
    if (ended === undefined) return;
    this.host.metrics.count("ci.artifact_owed_taken", { kind: "dead_task" });
    await this.#cleanup(ended);
  }

  /** Whether any artifact work is owed: a storage sync, a cleanup, or an unfinished upload. */
  owed(): boolean {
    const sync = this.#sync();
    if (sync && sync.rev > sync.synced_rev) return true;
    return (
      this.#rows(
        "SELECT 1 FROM ci_artifacts INDEXED BY ci_artifacts_cleanup WHERE cleanup IS NOT NULL LIMIT 1",
      ).length > 0 ||
      this.#rows(
        `SELECT 1 FROM ci_artifacts INDEXED BY ci_artifacts_unfinished WHERE state IN ${UNFINISHED} LIMIT 1`,
      ).length > 0
    );
  }

  // ---------------------------------------------------------------- erasure

  /**
   * In the erasure's transaction, before its tables go: the open uploads are
   * kept for the purge to abort, and the storage count becomes a tombstone
   * (bytes 0) under a `rev` past anything owed.
   */
  erase(): void {
    const sql = this.host.storage.sql;
    sql.exec(
      `INSERT OR IGNORE INTO ci_artifact_aborts (r2_key, upload_id)
       SELECT r2_key, upload_id FROM ci_artifacts WHERE upload_id IS NOT NULL`,
    );
    sql.exec(
      "UPDATE ci_artifact_storage_sync SET bytes = 0, erased = 1, rev = rev + 1 WHERE id = 1",
    );
  }

  /**
   * The purge's first steps: aborts the uploads the erasure kept, at most
   * `calls` of them; a failure other than "no such upload" throws.
   */
  async purgeAborts(
    calls: number,
    beforeCall: () => Promise<void> | void,
  ): Promise<{ readonly made: number; readonly done: boolean }> {
    let made = 0;
    for (;;) {
      const [next] = this.#rows<{ r2_key: string; upload_id: string }>(
        "SELECT r2_key, upload_id FROM ci_artifact_aborts LIMIT 1",
      );
      if (!next) return { made, done: true };
      if (made >= calls) return { made, done: false };
      await beforeCall();
      made++;
      try {
        countSubrequests("internal");
        await this.host.bucket().resumeMultipartUpload(next.r2_key, next.upload_id).abort();
      } catch (error) {
        if (artifactR2Code(error) !== R2_NO_SUCH_UPLOAD) throw error;
      }
      this.host.storage.sql.exec(
        "DELETE FROM ci_artifact_aborts WHERE r2_key = ? AND upload_id = ?",
        next.r2_key,
        next.upload_id,
      );
    }
  }

  /** Whether the erased run's tombstone still waits for the directory's acknowledgement. */
  tombstoneOwed(): boolean {
    const sync = this.#sync();
    return sync !== undefined && sync.rev > sync.synced_rev;
  }

  sendTombstone(): Promise<boolean> {
    return this.#sendSync(true);
  }
}
