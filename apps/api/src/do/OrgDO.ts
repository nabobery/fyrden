import {
  createDoMemoryBudget,
  type GitStorageContext,
  type JobHandler,
  type JobKind,
  JobQueue,
} from "@fyrden/adapters-cloudflare/git";
import {
  countedD1,
  createLogger,
  createMetrics,
  measureInvocation,
} from "@fyrden/adapters-cloudflare/obs";
import type { BranchPolicy, DeploymentSubject, RepoVisibility } from "@fyrden/domain";
import {
  atLeast,
  GITHUB_DEFAULT_LABELS,
  type LabelSpec,
  MAX_TEAM_REVIEWERS,
  membershipKey,
  type OrgRole,
  orgRepoRole,
  REPO_ROLES,
  type RepoRole,
  strongestRole,
} from "@fyrden/domain";
import type { SecretReferences } from "@fyrden/domain/ci";
import { recordAllMembers, recordMembers } from "../accounts/memberships.js";
import { ciEnv } from "../ci/budget.js";
import { jobPolicy } from "../invocation-calls.js";
import { MigratingDO } from "./base/MigratingDO.js";
import { Outbox } from "./base/outbox.js";
import {
  AccountEnvironments,
  type BranchPolicyItem,
  type EnvironmentAdmission,
  type EnvironmentItem,
} from "./org/ci-environments.js";
import {
  CiMinutes,
  type CiMinutesAnswer,
  type CiMinutesRequest,
  type CiMinutesSettlement,
  ciMinuteLimits,
} from "./org/ci-minutes.js";
import {
  AccountRetention,
  type RetentionLevelsFor,
  type RetentionSetting,
} from "./org/ci-retention.js";
import {
  AccountCi,
  type CiActor,
  type CiDataKeyReplaced,
  type CiDataKeyStatus,
  type CiHost,
  type CiKind,
  type CiPage,
  type CiRepoViewItem,
  type CiResult,
  type CiSecretItem,
  type CiSecretsDelivery,
  type CiVariableItem,
} from "./org/ci-secrets.js";
import {
  type ArchiveObjectAnswer,
  type ArmedStartAnswer,
  type ExportStatus,
  OrgExports,
} from "./org/export-job.js";
import {
  AccountQuotas,
  CONFIRMED_KEEP_MS,
  defaultLimits,
  type QuotaLimits,
  type StorageStatus,
} from "./org/quotas.js";
import { runRetentionDays } from "./run/retention.js";
import { orgSchema } from "./schema/org.js";

export interface AccountInit {
  readonly accountId: string;
  readonly kind: "org" | "user";
  /** An organization's first owner; a user owns its own account. */
  readonly owner: { readonly id: string; readonly handle: string };
  /** Allocated from the directory before the object is created. */
  readonly epochGen: number;
}

/** Who asks for a change, for its authorization and its audit row. */
export interface ChangeActor {
  readonly principalId: string;
  readonly requestId?: string;
}

export const accountHooks: {
  /** After a delivery read what it writes, before its write. */
  beforeDelivery?: (account: OrgDO) => Promise<void>;
  /** After a removal's precheck (and the directory's record gone, if it passed), before its transaction. */
  beforeRemoval?: (account: OrgDO) => Promise<void>;
  /** After an addition read its principals' lifecycle, before its transaction. */
  afterLifecycleRead?: (account: OrgDO) => Promise<void>;
  /** Before the object reads its restore generation from the directory. */
  beforeEpochRead?: () => Promise<void>;
  /** After a CI write read its listed repositories from the directory, before it checks them. */
  ciListed?: (account: OrgDO) => Promise<void>;
  /** After a CI write is prepared (a secret sealed, listed repositories checked), before its commit. */
  ciPrepared?: (account: OrgDO) => Promise<void>;
  /** After a new CI data key generation is prepared, before its commit. */
  ciKeyPrepared?: (account: OrgDO) => Promise<void>;
  /** After a CI data key is wrapped again, before its guarded commit. */
  ciRewrapPrepared?: (account: OrgDO) => Promise<void>;
  /** After a rewrap read the data keys it counts, before it counts them. */
  ciRewrapCounted?: (account: OrgDO) => Promise<void>;
  /** After a replacement CI data key is wrapped, before its guarded commit. */
  ciReplacePrepared?: (account: OrgDO) => Promise<void>;
  /** When a run asks for a job's secrets, before anything is read. */
  ciSecretsRead?: (account: OrgDO) => Promise<void>;
} = {};

/** What a user deletion asks of each account object (see `retirePrincipals`). */
export interface RetireInput {
  /** The principals retired: the deleted user and its agents (up to 100 a call). */
  readonly ids: readonly string[];
  readonly jobId: string;
  /** Who deletes them, for the audit row. */
  readonly actor: ChangeActor;
  /** Whether an organization keeps an owner (false for an object whose organization was never published). */
  readonly ownerCheck: boolean;
  /** Most rows removed this call. */
  readonly budget: number;
}

export type RetireAnswer =
  | {
      /** `more`: rows of theirs are left for another call. */
      readonly state: "done" | "more";
      readonly removed: number;
      readonly epochGen: number;
      readonly version: number;
    }
  /** One of them is the organization's only owner: nothing was removed. */
  | { readonly state: "sole_owner" };

export type AclChange =
  | {
      readonly ok: true;
      readonly epochGen: number;
      readonly version: number;
      readonly changed: boolean;
      /** The repositories whose access changed; absent: possibly all of the account's. */
      readonly repos?: readonly string[];
    }
  | {
      readonly ok: false;
      readonly code:
        | "not_an_org"
        | "not_recorded"
        | "forbidden"
        | "last_owner"
        | "not_a_member"
        | "team_not_found"
        | "team_taken"
        | "too_many"
        | "repo_gone"
        | "principal_gone";
      readonly error: string;
    };

export interface CollaboratorRow {
  readonly id: string;
  readonly handle: string;
  readonly role: RepoRole;
}

export interface TeamRow {
  readonly slug: string;
  readonly name: string;
}

export interface MemberRow {
  readonly id: string;
  readonly handle: string;
  readonly role: OrgRole;
}

/** A team a review is asked of, as the account has it now. */
export interface TeamAudienceEntry {
  /** Its stable id (a slug may be taken by another team later). */
  readonly id: string;
  readonly slug: string;
  readonly name: string;
  /** The role every member has on the repository at least: the base role or the team's grant. */
  readonly role: RepoRole | null;
  /** Every member, in id order; null when there are more than a request may ask. */
  readonly members: readonly string[] | null;
}

/**
 * Teams of the account asked to review a pull request of one of its
 * repositories, read together, with the ACL `(epochGen, version)` they
 * were read at; `missing`, the slugs that name no team.
 */
export interface TeamAudience {
  readonly accountId: string;
  readonly epochGen: number;
  readonly version: number;
  readonly teams: readonly TeamAudienceEntry[];
  readonly missing: readonly string[];
}

/**
 * Who may do what on one repository of the account, at one ACL version: each
 * principal's strongest role there. A repository object caches it.
 */
export interface AclSnapshot {
  readonly accountId: string;
  readonly epochGen: number;
  readonly version: number;
  /** Principal id → role. */
  readonly roles: Readonly<Record<string, RepoRole>>;
  /** The organization's and the repository's CI run retention, in days; null where unset. */
  readonly ciRetention?: { readonly org: number | null; readonly repo: number | null };
}

/**
 * Principals' and teams' current roles on one repository and team
 * memberships, confirmed at one ACL version (see `confirmRoles`).
 */
export interface RoleConfirmation {
  readonly accountId: string;
  readonly epochGen: number;
  readonly version: number;
  /** Principal id → role, null for none. */
  readonly roles: Readonly<Record<string, RepoRole | null>>;
  /** Team id → its role, null for none (or no such team). */
  readonly teamRoles: Readonly<Record<string, RepoRole | null>>;
  /** The memberships asked about (`membershipKey`s) that hold. */
  readonly members: readonly string[];
}

/** An organization's teams as a merge's code owners name them (see `codeOwnerTeams`). */
export interface CodeOwnerTeams {
  /** Slug → its team and role on the repository; a slug left out names no team. */
  readonly teams: Readonly<
    Record<string, { readonly teamId: string; readonly role: RepoRole | null }>
  >;
  /** Memberships (`membershipKey`s) of the principals asked about. */
  readonly members: readonly string[];
}

/**
 * What a request job reads of the organization's teams its code owners
 * name (see `codeOwnerTeamFacts`), read after the epoch check with the ACL
 * `(epochGen, version)` it was read at.
 */
export interface CodeOwnerTeamFacts {
  readonly accountId: string;
  readonly epochGen: number;
  readonly version: number;
  /** Slug (lowercased) → its team and role on the repository; a slug left out names no team. */
  readonly teams: Readonly<
    Record<string, { readonly teamId: string; readonly role: RepoRole | null }>
  >;
  /**
   * Each group of slugs probed, in order, until the probes ran out: one of
   * the candidates is a member of one of its teams with write (`member`),
   * none is (`none`), or where the probes stopped (the team's index in the
   * group and the candidate to go on from).
   */
  readonly groups: readonly (
    | { readonly outcome: "member" | "none" }
    | { readonly outcome: "stopped"; readonly team: number; readonly from: number }
  )[];
}

/** Most principals one confirmation reads (a merge's reviewers, owners and their owners). Proposed. */
export const MAX_CONFIRMED_PRINCIPALS = 1_024;

/** Most repositories, and principals, one confirmation of feed readers reads. Proposed. */
export const MAX_READER_REPOS = 100;
export const MAX_READER_PRINCIPALS = 16;
/** Most team grants a live check reads on one repository; past them only an independently known admin role is resolved. */
export const LIVE_TEAM_GRANTS = 100;

/** What `confirmReadersLive` answers: as `confirmReaders`, with roles unresolved within its work bound marked "unknown". */
export interface LiveReaderConfirmation extends Omit<ReaderConfirmation, "repos"> {
  readonly repos: Readonly<
    Record<
      string,
      {
        readonly held: boolean;
        readonly roles: Readonly<Record<string, RepoRole | null | "unknown">>;
      }
    >
  >;
}

/** What `confirmReaders` answers: per repository, whether the account holds it, and the roles there. */
export interface ReaderConfirmation {
  /** The account's id as recorded; empty for an account never recorded (no roles but implicit ones). */
  readonly accountId: string;
  readonly epochGen: number;
  readonly version: number;
  readonly repos: Readonly<
    Record<
      string,
      {
        /** False for one it released (a transfer took it away): nothing reads it through this account. */
        readonly held: boolean;
        /** Principal id → role, null for none (empty when not held). */
        readonly roles: Readonly<Record<string, RepoRole | null>>;
      }
    >
  >;
}

/** Most teams one read of code owners' team facts names. Proposed. */
export const MAX_TEAM_FACTS_SLUGS = 16;

/** Most team memberships one confirmation reads. Proposed. */
export const MAX_CONFIRMED_PAIRS = 4_096;

/** The role members of an organization get on its repositories (GitHub's default; unverified). */
export const BASE_ROLE: RepoRole = "read";

/** Most entries one snapshot carries. Proposed. */
export const MAX_SNAPSHOT_ENTRIES = 10_000;

/** A transfer's room never lapses: it is held until the transfer is adopted or called off. */
const HELD_UNTIL_ENDED = Number.MAX_SAFE_INTEGER;

/** How long an ended arrival is remembered, so a late runner makes no room for it. Proposed. */
const ENDED_ARRIVAL_KEEP_MS = 30 * 24 * 60 * 60 * 1000;

/** What a repository leaving an account takes with it to the next (`releaseRepo`). */
export type RepoHandover = {
  collaborators: { principalId: string; handle: string; role: RepoRole }[];
  usageBytes: number;
};

type Meta = {
  account_id: string;
  kind: "org" | "user";
  acl_version: number;
  epoch_gen: number;
};

type ReconcilePage = {
  readonly gone: readonly string[];
  readonly last: string | null;
  readonly full: boolean;
};

/** Rows a restored object's reconciliation removes an alarm at most. Proposed. */
const RECONCILE_ROWS = 500;

/** Principals one directory query reads the lifecycle of (D1 binds at most 100 parameters; unverified). */
const LIFECYCLE_BATCH = 90;

const REVOKED_REPOS = 100;

const AUDIT_BATCH = 50;
const DELIVERY_BATCHES = 20;
const RECORD_OWED = "memberships.record_owed";
/** Wait before the alarm retries a delivery that failed. Proposed. */
export const AUDIT_RETRY_MS = 60_000;

/** Wall-clock budget for the account's jobs in one alarm run. Proposed. */
const JOBS_BUDGET_MS = 5_000;

/**
 * One account (an organization, or a user's own namespace): the source of
 * truth for access to its repositories. Every change of access is checked
 * against the actor's role, bumps the ACL version and records its audit row
 * in one transaction, and returns only after it; the caller then tells the
 * repositories, whose cached snapshots expire anyway (writes within 60
 * seconds). Audit rows are then delivered to the directory.
 */
export class OrgDO extends MigratingDO {
  static readonly schema = orgSchema;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, { ...env, DIRECTORY: countedD1(env.DIRECTORY), ORG_READ: countedD1(env.ORG_READ) });
  }

  #now(): number {
    return Date.now();
  }

  #context: GitStorageContext | undefined;
  get context(): GitStorageContext {
    const account = this.ctx.id.name;
    this.#context ??= {
      storage: this.ctx.storage,
      now: () => this.#now(),
      metrics: createMetrics(this.env.METRICS, {
        payer: () =>
          account === undefined ? undefined : { kind: "account", account, agent: null },
      }),
      doClass: "OrgDO",
    };
    return this.#context;
  }

  #jobs: JobQueue | undefined;
  #lastJobArming: Promise<void> = Promise.resolve();
  /**
   * The account's background work. Its alarm is armed earliest-wins with the
   * object's others; a claim is durable only once its lease's alarm is armed
   * too, so no slice runs that a reset would strand.
   */
  get jobs(): JobQueue {
    this.#jobs ??= new JobQueue(
      this.context,
      (at) => {
        const armed = this.#armBy(at);
        armed.catch(() => {});
        this.#lastJobArming = armed;
      },
      jobPolicy(this.env),
      undefined,
      undefined,
      async () => {
        await this.ctx.storage.sync();
        await this.#lastJobArming;
      },
    );
    return this.#jobs;
  }

  readonly #memory = createDoMemoryBudget(16 * 1024 * 1024, {
    isolate: { objectId: this.ctx.id.toString() },
  });

  /** When the alarm rings next, once every arming started so far has settled. */
  async nextAlarm(): Promise<number | null> {
    await this.#arming;
    return this.ctx.storage.getAlarm();
  }

  #jobHandlers(): Partial<Record<JobKind, JobHandler>> {
    return {
      org_export: this.exports.handler(),
      org_export_cleanup: this.exports.cleanupHandler(),
    };
  }

  #exports: OrgExports | undefined;
  /** The organization's exports (`org/export-job.ts`). */
  get exports(): OrgExports {
    this.#exports ??= new OrgExports({
      env: this.env,
      storage: this.ctx.storage,
      jobs: this.jobs,
      metrics: this.context.metrics,
      now: () => this.#now(),
      accountRole: (principalId) => this.accountRole(principalId),
      orgId: () => {
        const meta = this.#meta();
        return meta?.kind === "org" ? meta.account_id : null;
      },
    });
    return this.#exports;
  }

  /**
   * Starts an export of the organization's repositories; `deploymentId`
   * names this deployment in the archive. Answered once the alarm that runs
   * it is armed; `arming_failed` when arming failed (the export stays
   * queued, run by the account's next alarm). A start refused while another
   * export runs is refused whether or not that export's alarm could be armed
   * again.
   */
  async startExport(input: {
    deploymentId: string;
    requestedBy: string;
  }): Promise<ArmedStartAnswer> {
    const started = this.exports.start(input);
    if (!started.ok && started.code !== "export_running") return started;
    try {
      await this.#lastJobArming;
    } catch (error) {
      createLogger({ op: "org.export", doClass: "OrgDO" }).warn("arming an export's alarm failed", {
        exportId: started.exportId,
        error,
      });
      if (started.ok) return { ok: false, code: "arming_failed", exportId: started.exportId };
    }
    return started;
  }

  /** Where export `exportId` stands; null when the account has none by that id. */
  exportStatus(exportId: string, page?: { offset: number; limit: number }): ExportStatus | null {
    return this.exports.status(exportId, page);
  }

  exportArchiveObject(exportId: string, path: string): ArchiveObjectAnswer {
    return this.exports.archiveObject(exportId, path);
  }

  #outboxOf: Outbox | undefined;
  get #outbox(): Outbox {
    this.#outboxOf ??= new Outbox(this.ctx.storage, {
      now: () => this.#now(),
      send: async (envelope) => {
        await this.env.EVENTS.send(envelope, { contentType: "json" });
      },
      metrics: this.context.metrics,
      doClass: "OrgDO",
    });
    return this.#outboxOf;
  }

  /** In a change's transaction. */
  #revoked(
    actor: ChangeActor | null,
    principals: readonly string[],
    repos: readonly string[],
    version: number,
  ): void {
    if (principals.length === 0) return;
    for (let at = 0; at < repos.length; at += REVOKED_REPOS) {
      const meta = this.ctx.storage.sql
        .exec<{ account_id: string; epoch_gen: number; source_seq: number }>(
          `UPDATE org_meta SET source_seq = source_seq + 1 WHERE id = 1
           RETURNING account_id, epoch_gen, source_seq`,
        )
        .one();
      this.#outbox.append(
        { sourceId: meta.account_id, epochGen: meta.epoch_gen, sourceSeq: meta.source_seq },
        {
          type: "access.revoked",
          at: this.#now(),
          actor: actor?.principalId ?? null,
          actChain: [],
          ownerGen: 1,
          entity: null,
          data: {
            principals: [...principals],
            repos: repos.slice(at, at + REVOKED_REPOS),
            acl_version: version,
          },
        },
      );
    }
  }

  /**
   * The data of an event too large for its queue message, as the JSON
   * `{ row, data }`, by event key; null once its retention has passed.
   */
  eventPayload(key: string): string | null {
    const stored = this.ctx.storage.sql
      .exec<{ payload: string }>("SELECT payload FROM event_payloads WHERE event_key = ?", key)
      .toArray()[0];
    return stored?.payload ?? null;
  }

  async #armOutbox(): Promise<void> {
    const due = this.#outbox.dueAt();
    if (due !== null) await this.#armBy(due);
  }

  #arming: Promise<void> = Promise.resolve();

  #armBy(at: number): Promise<void> {
    const arming = this.#arming.then(async () => {
      const current = await this.ctx.storage.getAlarm();
      if (current === null || current > at) await this.ctx.storage.setAlarm(at);
    });
    this.#arming = arming.catch(() => {});
    return arming;
  }

  #meta(): Meta | undefined {
    return this.ctx.storage.sql
      .exec<Meta>("SELECT account_id, kind, acl_version, epoch_gen FROM org_meta WHERE id = 1")
      .toArray()[0];
  }

  /**
   * Records the account and, for an organization, its first owner (never
   * one being deleted). Idempotent for the same account.
   */
  async init(
    input: AccountInit,
  ): Promise<{ ok: true } | { ok: false; code: "conflict" | "owner_gone"; error: string }> {
    const remaining = input.kind === "org" ? await this.#remaining([input.owner.id]) : undefined;
    return this.ctx.storage.transactionSync(() => {
      const meta = this.#meta();
      if (meta) {
        return meta.account_id === input.accountId && meta.kind === input.kind
          ? { ok: true as const }
          : {
              ok: false as const,
              code: "conflict" as const,
              error: "the object records another account",
            };
      }
      if (remaining && this.#gone([input.owner.id], remaining))
        return {
          ok: false as const,
          code: "owner_gone" as const,
          error: "the first owner is being deleted",
        };
      const now = this.#now();
      this.ctx.storage.sql.exec(
        `INSERT INTO org_meta (id, account_id, kind, epoch_gen, epoch_uuid, created_at)
         VALUES (1, ?, ?, ?, ?, ?)`,
        input.accountId,
        input.kind,
        input.epochGen,
        crypto.randomUUID(),
        now,
      );
      if (input.kind === "org")
        this.ctx.storage.sql.exec(
          "INSERT INTO members (principal_id, handle, role, added_at) VALUES (?, ?, 'owner', ?)",
          input.owner.id,
          input.owner.handle,
          now,
        );
      // The generation was just allocated from the directory.
      this.#epochChecked = true;
      return { ok: true as const };
    });
  }

  /** `principalId`'s role in the account: a user owns its own account; null for none. */
  accountRole(principalId: string): OrgRole | null {
    const meta = this.#meta();
    if (!meta) return null;
    if (meta.kind === "user") return principalId === meta.account_id ? "owner" : null;
    return (
      this.ctx.storage.sql
        .exec<{ role: OrgRole }>("SELECT role FROM members WHERE principal_id = ?", principalId)
        .toArray()[0]?.role ?? null
    );
  }

  /** The current ACL version (0 before the account is recorded). */
  aclVersion(): number {
    return this.#meta()?.acl_version ?? 0;
  }

  /**
   * The snapshot of who may do what on repository `repoId` of the account.
   * An account not recorded yet (a user's, before anything needed its
   * object) has version 0 and no entries: its owner's access needs none.
   * Throws when the account has more entries than a snapshot may carry.
   */
  async snapshotFor(repoId: string): Promise<AclSnapshot> {
    await this.#checkEpoch();
    const meta = this.#meta();
    if (!meta) return { accountId: "", epochGen: 0, version: 0, roles: {} };
    return {
      accountId: meta.account_id,
      epochGen: meta.epoch_gen,
      version: meta.acl_version,
      roles: Object.fromEntries(this.#rolesFor(repoId, meta)),
      ciRetention: this.#retention.levelsFor(repoId),
    };
  }

  /**
   * For activity feeds' readers: for each of `repoIds`, whether the account
   * still holds it (not released to another by a transfer) and then each of
   * `principals`' strongest role there now (null for none), as
   * `snapshotFor` gives it (the account's implicit roles are the caller's to
   * add), read after the epoch check with no await between them. An account
   * never recorded holds what it is asked about, with no roles. At most
   * `MAX_READER_REPOS` repositories and `MAX_READER_PRINCIPALS` principals.
   */
  async confirmReaders(
    repoIds: readonly string[],
    principals: readonly string[],
  ): Promise<ReaderConfirmation> {
    const repos = [...new Set(repoIds)];
    const unique = [...new Set(principals)];
    if (repos.length > MAX_READER_REPOS)
      throw new Error(`more than ${MAX_READER_REPOS} repositories to confirm`);
    if (unique.length > MAX_READER_PRINCIPALS)
      throw new Error(`more than ${MAX_READER_PRINCIPALS} principals to confirm`);
    await this.#checkEpoch();
    const meta = this.#meta();
    const sql = this.ctx.storage.sql;
    const answer: Record<string, ReaderConfirmation["repos"][string]> = {};
    for (const repoId of repos) {
      const held =
        sql.exec("SELECT 1 FROM released_repos WHERE repo_id = ?", repoId).toArray().length === 0;
      answer[repoId] = {
        held,
        roles:
          held && meta
            ? Object.fromEntries(unique.map((p) => [p, this.#roleOn(repoId, p, meta)]))
            : {},
      };
    }
    return {
      accountId: meta?.account_id ?? "",
      epochGen: meta?.epoch_gen ?? 0,
      version: meta?.acl_version ?? 0,
      repos: answer,
    };
  }

  /**
   * As `confirmReaders`, for live hints: every read bounded, each
   * repository's team grants read at most `LIVE_TEAM_GRANTS` (then each
   * principal's membership of them by its key). Past that bound, only an
   * admin role established without teams is resolved; other roles are unknown.
   */
  confirmReadersLive(
    repoIds: readonly string[],
    principals: readonly string[],
  ): Promise<LiveReaderConfirmation> {
    return measureInvocation(
      this.context.metrics,
      { where: "do", op: "confirmReadersLive", doClass: "OrgDO", d1Counting: "binding" },
      () => this.#confirmReadersLive(repoIds, principals),
    );
  }

  async #confirmReadersLive(
    repoIds: readonly string[],
    principals: readonly string[],
  ): Promise<LiveReaderConfirmation> {
    const repos = [...new Set(repoIds)];
    const unique = [...new Set(principals)];
    if (repos.length > MAX_READER_REPOS)
      throw new Error(`more than ${MAX_READER_REPOS} repositories to confirm`);
    if (unique.length > MAX_READER_PRINCIPALS)
      throw new Error(`more than ${MAX_READER_PRINCIPALS} principals to confirm`);
    await this.#checkEpoch();
    const meta = this.#meta();
    const sql = this.ctx.storage.sql;
    const answer: Record<string, LiveReaderConfirmation["repos"][string]> = {};
    for (const repoId of repos) {
      const held =
        sql.exec("SELECT 1 FROM released_repos WHERE repo_id = ?", repoId).toArray().length === 0;
      if (!held || !meta) {
        answer[repoId] = { held, roles: {} };
        continue;
      }
      const grants = sql
        .exec<{ team_id: string; role: RepoRole }>(
          "SELECT team_id, role FROM team_repos INDEXED BY team_repos_repo WHERE repo_id = ? LIMIT ?",
          repoId,
          LIVE_TEAM_GRANTS + 1,
        )
        .toArray();
      answer[repoId] = {
        held,
        roles: Object.fromEntries(
          unique.map((p) => [
            p,
            grants.length > LIVE_TEAM_GRANTS
              ? this.#roleWithGrants(repoId, p, meta, []) === "admin"
                ? "admin"
                : "unknown"
              : this.#roleWithGrants(repoId, p, meta, grants),
          ]),
        ),
      };
    }
    return {
      accountId: meta?.account_id ?? "",
      epochGen: meta?.epoch_gen ?? 0,
      version: meta?.acl_version ?? 0,
      repos: answer,
    };
  }

  /**
   * Each of `principals`' strongest role on repository `repoId` now (null
   * for none), as `snapshotFor` gives it, each of `teams`' role on it (null
   * for none, or no such team) and which of the `pairs` (`membershipKey`s)
   * are memberships, at the account's current ACL version and restore
   * generation: read after the epoch check, all with no await between
   * them, so a merge's confirmation of its reviewers and code owners is one
   * linearized read here. At most `MAX_CONFIRMED_PRINCIPALS` principals and
   * `MAX_CONFIRMED_PAIRS` pairs.
   */
  async confirmRoles(
    repoId: string,
    principals: readonly string[],
    teams: readonly string[] = [],
    pairs: readonly string[] = [],
  ): Promise<RoleConfirmation> {
    const unique = [...new Set(principals)];
    if (unique.length > MAX_CONFIRMED_PRINCIPALS)
      throw new Error(`more than ${MAX_CONFIRMED_PRINCIPALS} principals to confirm`);
    if (pairs.length > MAX_CONFIRMED_PAIRS)
      throw new Error(`more than ${MAX_CONFIRMED_PAIRS} memberships to confirm`);
    await this.#checkEpoch();
    const meta = this.#meta();
    if (!meta)
      return { accountId: "", epochGen: 0, version: 0, roles: {}, teamRoles: {}, members: [] };
    return {
      accountId: meta.account_id,
      epochGen: meta.epoch_gen,
      version: meta.acl_version,
      roles: Object.fromEntries(unique.map((p) => [p, this.#roleOn(repoId, p, meta)])),
      teamRoles: Object.fromEntries(
        [...new Set(teams)].map((t) => [t, this.#teamRoleOn(repoId, t)]),
      ),
      members: this.#memberships(pairs),
    };
  }

  /**
   * What a merge's code owners need of the organization's teams: for each
   * of `slugs`, its id and role on repository `repoId` (absent: no such
   * team), and which of `principals` are members of those found. An
   * account that is not an organization has no teams.
   */
  async codeOwnerTeams(
    repoId: string,
    slugs: readonly string[],
    principals: readonly string[],
  ): Promise<CodeOwnerTeams> {
    await this.#checkEpoch();
    const meta = this.#meta();
    if (meta?.kind !== "org") return { teams: {}, members: [] };
    const sql = this.ctx.storage.sql;
    const teams: Record<string, { teamId: string; role: RepoRole | null }> = {};
    for (const slug of new Set(slugs)) {
      const found = sql
        // Slugs are stored lowercase.
        .exec<{ team_id: string }>("SELECT team_id FROM teams WHERE slug = ?", slug.toLowerCase())
        .toArray()[0];
      if (found)
        teams[slug] = { teamId: found.team_id, role: this.#teamRoleOn(repoId, found.team_id) };
    }
    const ids = Object.values(teams).map((t) => t.teamId);
    const members = sql
      .exec<{ team_id: string; principal_id: string }>(
        `SELECT team_id, principal_id FROM team_members
         WHERE team_id IN (SELECT value FROM json_each(?))
           AND principal_id IN (SELECT value FROM json_each(?))`,
        JSON.stringify(ids),
        JSON.stringify([...new Set(principals)]),
      )
      .toArray()
      .map((m) => membershipKey(m.team_id, m.principal_id));
    return { teams, members };
  }

  /**
   * What a request job needs of the organization's teams its code owners
   * name: for each of `slugs` (at most `MAX_TEAM_FACTS_SLUGS`), its id and
   * role on repository `repoId` (absent: no such team); and, for each of
   * `probe.groups` in order (one rule's teams each, as slugs among
   * `slugs`), whether one of `probe.candidates` is a member of one of its
   * teams with at least write, the first group from `probe.start`, by
   * indexed lookups of at most `probe.probes` candidates in all, saying
   * where they stopped. Read after the epoch check with no await between,
   * answered with the ACL version and restore generation they hold at. An
   * account that is not an organization has no teams.
   */
  async codeOwnerTeamFacts(
    repoId: string,
    slugs: readonly string[],
    probe: {
      readonly groups: readonly (readonly string[])[];
      readonly candidates: readonly string[];
      readonly start: { readonly team: number; readonly from: number };
      readonly probes: number;
    },
  ): Promise<CodeOwnerTeamFacts> {
    const unique = [...new Set(slugs.map((slug) => slug.toLowerCase()))];
    if (unique.length > MAX_TEAM_FACTS_SLUGS)
      throw new Error(`more than ${MAX_TEAM_FACTS_SLUGS} teams to read`);
    await this.#checkEpoch();
    const meta = this.#meta();
    const none = probe.groups.map(() => ({ outcome: "none" as const }));
    if (!meta) return { accountId: "", epochGen: 0, version: 0, teams: {}, groups: none };
    const basis = {
      accountId: meta.account_id,
      epochGen: meta.epoch_gen,
      version: meta.acl_version,
    };
    if (meta.kind !== "org") return { ...basis, teams: {}, groups: none };
    const sql = this.ctx.storage.sql;
    const teams: Record<string, { teamId: string; role: RepoRole | null }> = {};
    for (const slug of unique) {
      const found = sql
        .exec<{ team_id: string }>("SELECT team_id FROM teams WHERE slug = ?", slug)
        .toArray()[0];
      if (found)
        teams[slug] = { teamId: found.team_id, role: this.#teamRoleOn(repoId, found.team_id) };
    }
    const { candidates } = probe;
    let left = probe.probes;
    const groups: CodeOwnerTeamFacts["groups"][number][] = [];
    probing: for (const [g, group] of probe.groups.entries()) {
      const first = g === 0 ? probe.start : { team: 0, from: 0 };
      for (let t = first.team; t < group.length; t++) {
        const team = teams[(group[t] as string).toLowerCase()];
        if (!team || !atLeast(team.role, "write")) continue;
        let from = t === first.team ? first.from : 0;
        while (from < candidates.length) {
          if (left === 0) {
            groups.push({ outcome: "stopped", team: t, from });
            break probing;
          }
          const take = Math.min(left, candidates.length - from);
          left -= take;
          const member =
            sql
              .exec(
                `SELECT 1 FROM team_members WHERE team_id = ?
                   AND principal_id IN (SELECT value FROM json_each(?)) LIMIT 1`,
                team.teamId,
                JSON.stringify(candidates.slice(from, from + take)),
              )
              .toArray().length > 0;
          if (member) {
            groups.push({ outcome: "member" });
            continue probing;
          }
          from += take;
        }
      }
      groups.push({ outcome: "none" });
    }
    return { ...basis, teams, groups };
  }

  #teamRoleOn(repoId: string, teamId: string): RepoRole | null {
    const row = this.ctx.storage.sql
      .exec<{ role: RepoRole }>(
        "SELECT role FROM team_repos WHERE team_id = ? AND repo_id = ?",
        teamId,
        repoId,
      )
      .toArray()[0];
    return row?.role ?? null;
  }

  #memberships(pairs: readonly string[]): string[] {
    const sql = this.ctx.storage.sql;
    return pairs.filter((pair) => {
      const at = pair.indexOf(" ");
      return (
        sql
          .exec(
            "SELECT 1 FROM team_members WHERE team_id = ? AND principal_id = ?",
            pair.slice(0, at),
            pair.slice(at + 1),
          )
          .toArray().length > 0
      );
    });
  }

  /** Whether the account is recorded (a user's is created when something first needs it). */
  isRecorded(): boolean {
    return this.#meta() !== undefined;
  }

  #rolesFor(repoId: string, meta: Meta): Map<string, RepoRole> {
    const roles = new Map<string, RepoRole>();
    const grant = (principal: string, role: RepoRole | null) => {
      const strongest = strongestRole([roles.get(principal) ?? null, role]);
      if (strongest) roles.set(principal, strongest);
    };
    const sql = this.ctx.storage.sql;
    const cap = MAX_SNAPSHOT_ENTRIES + 1;
    if (meta.kind === "user") grant(meta.account_id, "admin");
    else
      for (const m of sql
        .exec<{ principal_id: string; role: OrgRole }>(
          "SELECT principal_id, role FROM members LIMIT ?",
          cap,
        )
        .toArray())
        grant(m.principal_id, orgRepoRole(m.role, BASE_ROLE));
    // Each principal's strongest team grant, so the limit counts principals, not grants.
    for (const g of sql
      .exec<{ principal_id: string; rank: number }>(
        `SELECT tm.principal_id, MAX(${RANK}) AS rank FROM team_repos tr
         JOIN team_members tm ON tm.team_id = tr.team_id WHERE tr.repo_id = ?
         GROUP BY tm.principal_id LIMIT ?`,
        repoId,
        cap,
      )
      .toArray())
      grant(g.principal_id, REPO_ROLES[g.rank] as RepoRole);
    for (const c of sql
      .exec<{ principal_id: string; role: RepoRole }>(
        "SELECT principal_id, role FROM collaborators WHERE repo_id = ? LIMIT ?",
        repoId,
        cap,
      )
      .toArray())
      grant(c.principal_id, c.role);
    if (roles.size > MAX_SNAPSHOT_ENTRIES)
      throw new Error(`more than ${MAX_SNAPSHOT_ENTRIES} principals have access to ${repoId}`);
    return roles;
  }

  #roleOn(repoId: string, principalId: string, meta: Meta): RepoRole | null {
    const team = this.ctx.storage.sql
      .exec<{ rank: number | null }>(
        `SELECT MAX(${RANK}) AS rank FROM team_repos tr
         JOIN team_members tm ON tm.team_id = tr.team_id
         WHERE tr.repo_id = ? AND tm.principal_id = ?`,
        repoId,
        principalId,
      )
      .one().rank;
    return strongestRole([
      meta.kind === "user"
        ? principalId === meta.account_id
          ? "admin"
          : null
        : orgRepoRole(this.accountRole(principalId), BASE_ROLE),
      team === null ? null : (REPO_ROLES[team] as RepoRole),
      this.#collaboratorRole(repoId, principalId),
    ]);
  }

  #roleWithGrants(
    repoId: string,
    principalId: string,
    meta: Meta,
    grants: readonly { team_id: string; role: RepoRole }[],
  ): RepoRole | null {
    const viaTeams = grants
      .filter(
        (g) =>
          this.ctx.storage.sql
            .exec(
              "SELECT 1 FROM team_members WHERE team_id = ? AND principal_id = ?",
              g.team_id,
              principalId,
            )
            .toArray().length > 0,
      )
      .map((g) => g.role);
    return strongestRole([
      meta.kind === "user"
        ? principalId === meta.account_id
          ? "admin"
          : null
        : orgRepoRole(this.accountRole(principalId), BASE_ROLE),
      ...viaTeams,
      this.#collaboratorRole(repoId, principalId),
    ]);
  }

  #widestAccess(meta: Meta, repoId?: string): number {
    const base =
      meta.kind === "user"
        ? 1
        : this.ctx.storage.sql.exec<{ n: number }>("SELECT count(*) AS n FROM members").one().n;
    const outside = `c.principal_id <> ?
      AND NOT EXISTS (SELECT 1 FROM members m WHERE m.principal_id = c.principal_id)`;
    const others = (
      repoId === undefined
        ? this.ctx.storage.sql.exec<{ n: number | null }>(
            `SELECT MAX(n) AS n FROM (
               SELECT count(*) AS n FROM collaborators c WHERE ${outside} GROUP BY c.repo_id)`,
            meta.account_id,
          )
        : this.ctx.storage.sql.exec<{ n: number | null }>(
            `SELECT count(*) AS n FROM collaborators c WHERE c.repo_id = ? AND ${outside}`,
            repoId,
            meta.account_id,
          )
    ).one().n;
    const arriving = this.ctx.storage.sql
      .exec<{ n: number | null }>(
        `SELECT MAX(n) AS n FROM (
           SELECT count(*) AS n FROM transfer_arrival_collaborators c
           JOIN transfer_arrivals a ON a.transfer_id = c.transfer_id
           WHERE a.state = 'held' AND ${outside}
           GROUP BY c.transfer_id)`,
        meta.account_id,
      )
      .one().n;
    return base + Math.max(others ?? 0, arriving ?? 0);
  }

  /** In a change's transaction: undoes it (by throwing) if a snapshot would grow past its limit. */
  #keepWithinLimit(meta: Meta, repoId?: string): void {
    if (this.#widestAccess(meta, repoId) > MAX_SNAPSHOT_ENTRIES) throw new TooMany();
  }

  /** An organization's members after handle `after` (ignoring case), at most `limit`. */
  members(after: string, limit: number): MemberRow[] {
    return this.ctx.storage.sql
      .exec<{ principal_id: string; handle: string; role: OrgRole }>(
        `SELECT principal_id, handle, role FROM members WHERE handle > ? COLLATE NOCASE
         ORDER BY handle COLLATE NOCASE LIMIT ?`,
        after,
        limit,
      )
      .toArray()
      .map((row) => ({ id: row.principal_id, handle: row.handle, role: row.role }));
  }

  /**
   * Adds a member or changes its role, if `actor` is an owner now. The last
   * owner cannot be demoted. Unchanged, it bumps nothing.
   */
  async setMember(
    actor: ChangeActor,
    member: { readonly id: string; readonly handle: string },
    role: OrgRole,
  ): Promise<AclChange> {
    return this.#change(
      actor,
      { owner: true },
      (meta) => {
        const current = this.accountRole(member.id);
        if (current === role) return this.#unchanged(meta);
        if (current === "owner" && this.#owners() === 1) return LAST_OWNER;
        this.ctx.storage.sql.exec(
          `INSERT INTO members (principal_id, handle, role, added_at) VALUES (?, ?, ?, ?)
         ON CONFLICT (principal_id) DO UPDATE SET role = excluded.role, handle = excluded.handle`,
          member.id,
          member.handle,
          role,
          this.#now(),
        );
        if (current === null) this.#keepWithinLimit(meta);
        return this.#changed(actor, "org.member.set", { user: member.id, role });
      },
      [member.id],
    );
  }

  /**
   * Makes `member` an owner, for an instance administrator (`actor`, who
   * the Worker checked is one): an organization's owners need not agree,
   * as when they can no longer act. Already an owner, it bumps nothing.
   */
  async handOwnership(
    actor: ChangeActor,
    member: { readonly id: string; readonly handle: string },
  ): Promise<AclChange> {
    return this.#change(
      actor,
      { instanceAdmin: true },
      (meta) => {
        const current = this.accountRole(member.id);
        if (current === "owner") return this.#unchanged(meta);
        this.ctx.storage.sql.exec(
          `INSERT INTO members (principal_id, handle, role, added_at) VALUES (?, ?, 'owner', ?)
           ON CONFLICT (principal_id) DO UPDATE SET role = excluded.role, handle = excluded.handle`,
          member.id,
          member.handle,
          this.#now(),
        );
        if (current === null) this.#keepWithinLimit(meta);
        return this.#changed(actor, "org.owner_handoff", { user: member.id });
      },
      [member.id],
    );
  }

  /**
   * Removes a member, if `actor` is an owner now; the last owner cannot
   * leave. Gone already, it bumps nothing. `held`: the repositories the
   * account holds, as the caller read them from the directory just before
   * (see `heldRepos`); the member's feed forgets them all but those it is a
   * collaborator of and those it released since. One that arrived after the
   * read is not named: the member's feed forgets it when next read, unless the
   * member can read it again by then. The directory's record of the member
   * goes before the membership does, so a list read after it ended never asks
   * this object.
   */
  async removeMember(
    actor: ChangeActor,
    memberId: string,
    held: readonly string[],
  ): Promise<AclChange> {
    return this.#write(async () => {
      const owedHere = await this.#forgetBeforeRemoval(actor, memberId);
      await accountHooks.beforeRemoval?.(this);
      const change = await this.#removeMember(actor, memberId, held);
      if (owedHere && change.ok) await this.ctx.storage.delete(RECORD_OWED);
      return change;
    });
  }

  /**
   * A whole record is owed (durably, with an alarm) until the removal goes
   * through, so one refused or cut short puts it back. True when this call
   * owes it.
   */
  async #forgetBeforeRemoval(actor: ChangeActor, memberId: string): Promise<boolean> {
    await this.#checkEpoch();
    if (this.#refuse(actor)) return false;
    const current = this.accountRole(memberId);
    if (current === null || (current === "owner" && this.#owners() === 1)) return false;
    const owedBefore = (await this.ctx.storage.get(RECORD_OWED)) === true;
    if (!owedBefore) await this.ctx.storage.put(RECORD_OWED, true);
    await this.#armBy(this.#now() + AUDIT_RETRY_MS);
    const { account_id } = this.#meta() as Meta;
    await this.env.DIRECTORY.batch(recordMembers(this.env.DIRECTORY, account_id, [memberId], []));
    return !owedBefore;
  }

  #removeMember(actor: ChangeActor, memberId: string, held: readonly string[]): Promise<AclChange> {
    return this.#change(actor, { owner: true }, (meta) => {
      const current = this.accountRole(memberId);
      if (current === null) return this.#unchanged(meta);
      if (current === "owner" && this.#owners() === 1) return LAST_OWNER;
      this.ctx.storage.sql.exec("DELETE FROM members WHERE principal_id = ?", memberId);
      this.ctx.storage.sql.exec("DELETE FROM team_members WHERE principal_id = ?", memberId);
      const changed = this.#changed(actor, "org.member.remove", { user: memberId });
      const kept = new Set(this.collaboratorRepos(memberId, "read"));
      this.#revoked(
        actor,
        [memberId],
        held.filter((id) => !kept.has(id) && !this.#leftAccount(id)),
        (changed as { version: number }).version,
      );
      return changed;
    });
  }

  /**
   * Gives `user` a role on repository `repoId` of the account, if `actor`
   * administers that repository now (the caller checked the repository is
   * the account's).
   */
  async setCollaborator(
    actor: ChangeActor,
    repoId: string,
    user: { readonly id: string; readonly handle: string },
    role: RepoRole,
  ): Promise<AclChange> {
    return this.#change(
      actor,
      { repoAdmin: repoId },
      (meta) => {
        if (this.#leftAccount(repoId)) return REPO_GONE;
        const current = this.#collaboratorRole(repoId, user.id);
        if (current === role) return this.#unchanged(meta, [repoId]);
        this.ctx.storage.sql.exec(
          `INSERT INTO collaborators (repo_id, principal_id, handle, role, added_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT (repo_id, principal_id) DO UPDATE SET role = excluded.role,
           handle = excluded.handle`,
          repoId,
          user.id,
          user.handle,
          role,
          this.#now(),
        );
        if (current === null) this.#keepWithinLimit(meta, repoId);
        return this.#changed(
          actor,
          "repo.collaborator.set",
          { repo: repoId, user: user.id, role },
          [repoId],
        );
      },
      [user.id],
    );
  }

  /**
   * Takes `userId`'s collaborator role on `repoId` away, if `actor`
   * administers it now. Gone already, it bumps nothing.
   */
  async removeCollaborator(actor: ChangeActor, repoId: string, userId: string): Promise<AclChange> {
    return this.#change(actor, { repoAdmin: repoId }, (meta) => {
      const removed = this.ctx.storage.sql.exec(
        "DELETE FROM collaborators WHERE repo_id = ? AND principal_id = ?",
        repoId,
        userId,
      ).rowsWritten;
      if (removed === 0) return this.#unchanged(meta, [repoId]);
      const changed = this.#changed(
        actor,
        "repo.collaborator.remove",
        { repo: repoId, user: userId },
        [repoId],
      );
      if (this.#roleOn(repoId, userId, meta) === null)
        this.#revoked(actor, [userId], [repoId], (changed as { version: number }).version);
      return changed;
    });
  }

  /**
   * Retires principals a user deletion deletes (`input.ids`): from now on
   * this instance adds none of them (see `#retired`), and in one
   * transaction their memberships, team memberships and collaborator
   * grants go, at most `input.budget` rows (`more` when rows are left).
   * Never an organization's only owner (`sole_owner`, nothing removed),
   * unless `input.ownerCheck` is off. The access version is bumped once
   * when anything went; no lost-access notice is sent (their feeds are
   * retired). Again, it removes what is left.
   */
  async retirePrincipals(input: RetireInput): Promise<RetireAnswer> {
    await this.#checkEpoch();
    for (const id of input.ids) this.#retired.add(id);
    const answer = this.ctx.storage.transactionSync((): RetireAnswer => {
      const meta = this.#meta();
      if (!meta) return { state: "done", removed: 0, epochGen: 0, version: 0 };
      const ids = JSON.stringify(input.ids);
      const theirs = "principal_id IN (SELECT value FROM json_each(?))";
      if (meta.kind === "org" && input.ownerCheck) {
        const sole = this.ctx.storage.sql
          .exec<{ sole: number }>(
            `SELECT EXISTS (SELECT 1 FROM members WHERE role = 'owner' AND ${theirs})
               AND NOT EXISTS (SELECT 1 FROM members WHERE role = 'owner'
                 AND principal_id NOT IN (SELECT value FROM json_each(?))) AS sole`,
            ids,
            ids,
          )
          .one().sole;
        if (sole) return { state: "sole_owner" };
      }
      let budget = input.budget;
      let removed = 0;
      for (const table of ["members", "team_members", "collaborators"] as const) {
        if (budget <= 0) break;
        // Rows deleted, not rows written (index updates count there too; unverified).
        const gone = this.ctx.storage.sql
          .exec(
            `DELETE FROM ${table} WHERE rowid IN (SELECT rowid FROM ${table} WHERE ${theirs} LIMIT ?)
             RETURNING rowid`,
            ids,
            budget,
          )
          .toArray().length;
        removed += gone;
        budget -= gone;
      }
      const left = this.ctx.storage.sql
        .exec<{ left: number }>(
          `SELECT EXISTS (SELECT 1 FROM members WHERE ${theirs})
             OR EXISTS (SELECT 1 FROM team_members WHERE ${theirs})
             OR EXISTS (SELECT 1 FROM collaborators WHERE ${theirs}) AS left`,
          ids,
          ids,
          ids,
        )
        .one().left;
      let version = meta.acl_version;
      if (removed > 0) {
        version = this.#bump();
        this.#audit(input.actor, "principal.retire", {
          principals: input.ids,
          job: input.jobId,
          removed,
          acl_version: version,
        });
      }
      return { state: left ? "more" : "done", removed, epochGen: meta.epoch_gen, version };
    });
    if (answer.state !== "sole_owner" && answer.removed > 0) this.#scheduleAudit();
    return answer;
  }

  /**
   * Repository `repoId` was deleted: its collaborators and team grants go
   * with it, and a grant that reaches this object later is refused.
   */
  forgetRepo(repoId: string): void {
    this.ctx.storage.transactionSync(() => {
      this.ctx.storage.sql.exec(
        "INSERT INTO forgotten_repos (repo_id, forgotten_at) VALUES (?, ?) ON CONFLICT DO NOTHING",
        repoId,
        this.#now(),
      );
      this.ctx.storage.sql.exec("DELETE FROM collaborators WHERE repo_id = ?", repoId);
      this.ctx.storage.sql.exec("DELETE FROM team_repos WHERE repo_id = ?", repoId);
      this.#quotas().forgetRepo(repoId);
      this.#ci.forgetRepo(repoId);
    });
  }

  #ciOf: AccountCi | undefined;
  get #ci(): AccountCi {
    this.#ciOf ??= new AccountCi(this.#ciHost());
    return this.#ciOf;
  }

  #ciHost(): CiHost {
    return {
      storage: this.ctx.storage,
      env: this.env,
      now: () => this.#now(),
      account: () => {
        const meta = this.#meta();
        return meta && { id: meta.account_id, kind: meta.kind };
      },
      notHere: (repoId) => this.#leftAccount(repoId),
      audit: (actor, action, details) => this.#audit(actor, action, details),
      audited: () => this.#scheduleAudit(),
      pause: async (point) => {
        const hook = {
          listed: accountHooks.ciListed,
          prepared: accountHooks.ciPrepared,
          keyPrepared: accountHooks.ciKeyPrepared,
          rewrapPrepared: accountHooks.ciRewrapPrepared,
          rewrapCounted: accountHooks.ciRewrapCounted,
          replacePrepared: accountHooks.ciReplacePrepared,
          secretsRead: accountHooks.ciSecretsRead,
        }[point];
        await hook?.(this);
      },
    };
  }

  #environmentsOf: AccountEnvironments | undefined;
  get #environments(): AccountEnvironments {
    this.#environmentsOf ??= new AccountEnvironments(this.#ciHost());
    return this.#environmentsOf;
  }

  /** A page of repository `repoId`'s deployment environments by name (`page` from 1). */
  ciEnvironments(repoId: string, page: number, perPage: number): CiResult<CiPage<EnvironmentItem>> {
    return this.#environments.list(repoId, page, perPage);
  }

  ciEnvironment(repoId: string, name: string): CiResult<EnvironmentItem> {
    return this.#environments.get(repoId, name);
  }

  ciPutEnvironment(
    actor: CiActor,
    repoId: string,
    name: string,
    branchPolicy: BranchPolicy | undefined,
  ): CiResult<{ created: boolean; environment: EnvironmentItem }> {
    return this.#environments.put(actor, repoId, name, branchPolicy);
  }

  /** Deletes an environment with its branch and tag name patterns, secrets and variables. */
  ciDeleteEnvironment(actor: CiActor, repoId: string, name: string): CiResult<null> {
    return this.#environments.remove(actor, repoId, name);
  }

  ciBranchPolicies(
    repoId: string,
    name: string,
    page: number,
    perPage: number,
  ): CiResult<CiPage<BranchPolicyItem>> {
    return this.#environments.policies(repoId, name, page, perPage);
  }

  ciBranchPolicy(repoId: string, name: string, id: number): CiResult<BranchPolicyItem> {
    return this.#environments.policy(repoId, name, id);
  }

  ciCreateBranchPolicy(
    actor: CiActor,
    repoId: string,
    name: string,
    pattern: string,
    kind: "branch" | "tag",
  ): CiResult<BranchPolicyItem> {
    return this.#environments.createPolicy(actor, repoId, name, pattern, kind);
  }

  ciUpdateBranchPolicy(
    actor: CiActor,
    repoId: string,
    name: string,
    id: number,
    pattern: string,
  ): CiResult<BranchPolicyItem> {
    return this.#environments.updatePolicy(actor, repoId, name, id, pattern);
  }

  ciDeleteBranchPolicy(actor: CiActor, repoId: string, name: string, id: number): CiResult<null> {
    return this.#environments.removePolicy(actor, repoId, name, id);
  }

  /** The public key secrets of `scope` (`org`, a repository id or an environment's scope) are sealed for. */
  #retentionOf: AccountRetention | undefined;
  get #retention(): AccountRetention {
    this.#retentionOf ??= new AccountRetention({
      storage: this.ctx.storage,
      env: this.env,
      now: () => this.#now(),
      account: () => {
        const meta = this.#meta();
        return meta && { id: meta.account_id, kind: meta.kind };
      },
      notHere: (repoId) => this.#leftAccount(repoId),
      bumpAcl: () => {
        const meta = this.#meta();
        return meta && { epochGen: meta.epoch_gen, version: this.#bump() };
      },
      deploymentDays: () =>
        runRetentionDays(this.env, (message) =>
          createLogger({ op: "org.ci_retention", doClass: "OrgDO" }).warn(message),
        ),
      audit: (actor, action, details) => this.#audit(actor, action, details),
      audited: () => this.#scheduleAudit(),
    });
    return this.#retentionOf;
  }

  /** How long runs of `scope` (`org` or a repository id) are kept. */
  ciRetention(scope: string): Promise<CiResult<RetentionSetting>> {
    return this.#retention.get(scope);
  }

  // Both move the ACL version: the restore generation is taken first, so a restored object's
  // first call never tells repositories a version under the generation before it.
  async ciSetRetention(
    actor: CiActor,
    scope: string,
    days: number,
  ): Promise<CiResult<RetentionSetting>> {
    await this.#checkEpoch();
    return this.#retention.set(actor, scope, days);
  }

  async ciClearRetention(actor: CiActor, scope: string): Promise<CiResult<RetentionSetting>> {
    await this.#checkEpoch();
    return this.#retention.clear(actor, scope);
  }

  /** What the organization and repository `repoId` set, for a run created now. */
  ciRetentionFor(repoId: string): Promise<CiResult<RetentionLevelsFor>> {
    return this.#retention.forRun(repoId);
  }

  /** The public key secrets of `scope` (`org` or a repository id) are sealed for. */
  ciPublicKey(actor: CiActor, scope: string): Promise<CiResult<{ keyId: string; key: string }>> {
    return this.#ci.publicKey(actor, scope);
  }

  /** Sets a secret from a value sealed for the scope's public key `keyId`. */
  ciSetSecret(
    input: Parameters<AccountCi["setSecret"]>[0],
  ): Promise<CiResult<{ created: boolean }>> {
    return this.#ci.setSecret(input);
  }

  /** A page of a scope's secrets by name (`page` from 1), never their values. */
  ciSecrets(scope: string, page: number, perPage: number): Promise<CiResult<CiPage<CiSecretItem>>> {
    return this.#ci.secrets(scope, page, perPage);
  }

  ciSecret(scope: string, name: string): Promise<CiResult<CiSecretItem>> {
    return this.#ci.secret(scope, name);
  }

  ciDelete(actor: CiActor, kind: CiKind, scope: string, name: string): CiResult<null> {
    return this.#ci.remove(actor, kind, scope, name);
  }

  ciCreateVariable(input: Parameters<AccountCi["createVariable"]>[0]): Promise<CiResult<null>> {
    return this.#ci.createVariable(input);
  }

  ciUpdateVariable(input: Parameters<AccountCi["updateVariable"]>[0]): Promise<CiResult<null>> {
    return this.#ci.updateVariable(input);
  }

  /** A page of a scope's variables by name (`page` from 1). */
  ciVariables(scope: string, page: number, perPage: number): CiResult<CiPage<CiVariableItem>> {
    return this.#ci.variables(scope, page, perPage);
  }

  ciVariable(scope: string, name: string): CiResult<CiVariableItem> {
    return this.#ci.variable(scope, name);
  }

  /** The repository ids an organization secret or variable of visibility `selected` lists. */
  ciSelectedRepos(kind: CiKind, name: string): CiResult<string[]> {
    return this.#ci.selectedRepos(kind, name);
  }

  ciChangeSelected(
    actor: CiActor,
    kind: CiKind,
    name: string,
    change: Parameters<AccountCi["changeSelected"]>[3],
  ): Promise<CiResult<null>> {
    return this.#ci.changeSelected(actor, kind, name, change);
  }

  /** A page of the organization secrets or variables that reach repository `repoId`. */
  ciRepoView(
    kind: CiKind,
    repoId: string,
    visibility: RepoVisibility,
    page: number,
    perPage: number,
  ): Promise<CiResult<CiPage<CiRepoViewItem>>> {
    return this.#ci.repoView(kind, repoId, visibility, page, perPage);
  }

  /** The variables a run of repository `repoId` gets now (a trigger's snapshot). */
  ciVariablesFor(repoId: string): Promise<CiResult<Record<string, string>>> {
    return this.#ci.variablesFor(repoId);
  }

  /**
   * The secrets a job of repository `repoId` gets now, of those `refs` names:
   * sealed, with the wrapped data keys that open them, for its run to open;
   * none when their values are more than `maxBytes` of text together
   * (`oversize`).
   * Never throws: whatever fails while the secrets are read is answered as
   * the stable refusal `secrets_read_failed`, so no exception carrying what
   * was being read leaves the object (an exception escaping an RPC is
   * printed with its text by the runtime; unverified).
   */
  async ciSecretsFor(
    repoId: string,
    refs: SecretReferences,
    maxBytes: number,
  ): Promise<CiResult<CiSecretsDelivery>> {
    try {
      return await this.#ci.secretsFor(repoId, refs, maxBytes);
    } catch {
      // The error's text is not logged: it may hold what was being read.
      createLogger({ op: "org.ci_secrets", doClass: "OrgDO" }).warn(
        "a run's secrets were not read",
        { repoId },
      );
      return {
        ok: false,
        status: 503,
        code: "secrets_read_failed",
        error: "The secrets could not be read.",
      };
    }
  }

  /**
   * A job's admission to environment `name` of repository `repoId`: its ref
   * checked against the policy (with the protection facts the run read from
   * the repository now), the environment made when it does not exist and
   * `create` (within the quota), and, once admitted to one that exists, the
   * secrets `secrets` asks for (the environment's over the repository's and
   * the organization's, as `ciSecretsFor`) and, with `vars`, its variables.
   * Never throws, as `ciSecretsFor`.
   */
  async ciEnvironmentAdmission(input: {
    readonly repoId: string;
    readonly name: string;
    readonly subject: DeploymentSubject;
    readonly protection: { readonly protectedBranch: boolean; readonly anyProtected: boolean };
    readonly create: boolean;
    readonly secrets?: { readonly refs: SecretReferences; readonly maxBytes: number };
    readonly vars: boolean;
  }): Promise<
    CiResult<{
      readonly admission: EnvironmentAdmission;
      readonly secrets?: CiSecretsDelivery;
      readonly vars?: Readonly<Record<string, string>>;
    }>
  > {
    try {
      const admit = () =>
        this.#environments.admit(
          input.repoId,
          input.name,
          input.subject,
          input.protection,
          input.create,
        );
      // A job its policy refuses reads nothing, the directory included. One it admits is admitted
      // again after the directory's answer, with no await from there, so the policy, the secrets
      // and the variables are of one state.
      let visibility: CiResult<RepoVisibility | null> | undefined;
      if (input.secrets) {
        const first = admit();
        if (!first.ok || first.value.kind !== "admitted")
          return first.ok ? { ok: true, value: { admission: first.value } } : first;
        visibility = await this.#ci.repoVisibility(input.repoId);
        if (!visibility.ok) return visibility;
      }
      const admitted = admit();
      if (!admitted.ok) return admitted;
      const admission = admitted.value;
      if (admission.kind !== "admitted") return { ok: true, value: { admission } };
      const key = admission.generation === null ? undefined : admission.key;
      let secrets: CiSecretsDelivery | undefined;
      if (input.secrets && visibility?.ok) {
        const read = this.#ci.secretsOf(
          input.repoId,
          visibility.value,
          input.secrets.refs,
          input.secrets.maxBytes,
          key,
        );
        if (!read.ok) return read;
        secrets = read.value;
      }
      const vars =
        input.vars && key !== undefined
          ? this.#ci.environmentVariables(input.repoId, key)
          : undefined;
      return {
        ok: true,
        value: { admission, ...(secrets && { secrets }), ...(vars && { vars }) },
      };
    } catch {
      createLogger({ op: "org.ci_environment", doClass: "OrgDO" }).warn(
        "a job's environment was not read",
        { repoId: input.repoId },
      );
      return {
        ok: false,
        status: 503,
        code: "secrets_read_failed",
        error: "The environment could not be read.",
      };
    }
  }

  /** The generation of environment `name` now, or null when it does not exist. */
  ciEnvironmentGeneration(repoId: string, name: string): number | null {
    return this.#environments.generation(repoId, name);
  }

  /** Wraps the account's data keys again under the current CI master key. */
  ciRewrap(
    expectedKeyId?: string,
  ): Promise<{ rewrapped: number; remaining: number; unreadable: number }> {
    return this.#ci.rewrap(expectedKeyId);
  }

  /**
   * Replaces the account's CI data key: starts generation `generation + 1`
   * and retires every older one (see `AccountCi.replaceDataKey`).
   */
  ciReplaceDataKey(actor: CiActor, generation: number): Promise<CiResult<CiDataKeyReplaced>> {
    return this.#ci.replaceDataKey(actor, generation);
  }

  /** The account's newest CI data key generation and its unreadable secrets. */
  ciDataKeyStatus(): Promise<CiDataKeyStatus> {
    return this.#ci.dataKeyStatus();
  }

  #quotas(): AccountQuotas {
    return new AccountQuotas(this.ctx.storage, defaultLimits(this.env), () => this.#now());
  }

  quotaLimits(): QuotaLimits {
    return this.#quotas().limits();
  }

  quotaStatus(): StorageStatus {
    return this.#quotas().status();
  }

  /**
   * Sets the account's limits (an instance administrator; the Worker
   * checked it), with its audit row in the same transaction; the row is
   * delivered to the directory like any other.
   */
  setQuotaLimits(
    change: { readonly maxRepos?: number | null; readonly maxStorageBytes?: number | null },
    audit: { readonly accountId: string; readonly actor: ChangeActor },
  ): QuotaLimits {
    const limits = this.#quotas().setLimits(change, () =>
      this.ctx.storage.sql.exec(
        `INSERT INTO pending_audit (at, actor_id, action, target_id, details, request_id)
         VALUES (?, ?, 'quota.set', ?, ?, ?)`,
        this.#now(),
        audit.actor.principalId,
        audit.accountId,
        // Only what the change names: null is a return to the instance default.
        JSON.stringify({
          ...(change.maxRepos !== undefined && { max_repos: change.maxRepos }),
          ...(change.maxStorageBytes !== undefined && {
            max_storage_bytes: change.maxStorageBytes,
          }),
        }),
        audit.actor.requestId ?? null,
      ),
    );
    void this.#armBy(this.#now() + AUDIT_RETRY_MS);
    return limits;
  }

  /**
   * The labels the account's new repositories get, in order: the set its
   * owners last set, or GitHub's until they set one.
   */
  defaultLabels(): LabelSpec[] {
    const meta = this.ctx.storage.sql
      .exec<{ set: number }>('SELECT default_labels_set AS "set" FROM org_meta')
      .toArray()[0];
    if (!meta?.set) return GITHUB_DEFAULT_LABELS.map((l) => ({ ...l }));
    return this.ctx.storage.sql
      .exec<{ name: string; color: string; description: string | null }>(
        "SELECT name, color, description FROM default_labels ORDER BY position",
      )
      .toArray();
  }

  /**
   * Replaces the organization's default labels, if `audit.actor` is an
   * owner now (checked in the change's transaction; the Worker checked that
   * names are unique), with its audit row in the same transaction.
   * Repositories made before keep theirs.
   */
  setDefaultLabels(
    labels: readonly LabelSpec[],
    audit: { readonly accountId: string; readonly actor: ChangeActor },
  ):
    | { ok: true; labels: LabelSpec[] }
    | { ok: false; code: "not_an_org" | "forbidden"; error: string } {
    const sql = this.ctx.storage.sql;
    const refused = this.ctx.storage.transactionSync(() => {
      const refused = this.#refuse(audit.actor);
      if (refused) return refused as typeof NOT_AN_ORG | typeof FORBIDDEN;
      sql.exec("DELETE FROM default_labels");
      for (const [position, label] of labels.entries())
        sql.exec(
          "INSERT INTO default_labels (position, name, color, description) VALUES (?, ?, ?, ?)",
          position,
          label.name,
          label.color.toLowerCase(),
          label.description,
        );
      sql.exec("UPDATE org_meta SET default_labels_set = 1");
      sql.exec(
        `INSERT INTO pending_audit (at, actor_id, action, target_id, details, request_id)
         VALUES (?, ?, 'org.default_labels', ?, ?, ?)`,
        this.#now(),
        audit.actor.principalId,
        audit.accountId,
        JSON.stringify({ labels: labels.map((l) => l.name) }),
        audit.actor.requestId ?? null,
      );
      return undefined;
    });
    if (refused) return { ok: false, code: refused.code, error: refused.error };
    void this.#armBy(this.#now() + AUDIT_RETRY_MS);
    return { ok: true, labels: this.defaultLabels() };
  }

  /** Reserves storage for an upload being stored (see `AccountQuotas.reserve`). */
  reserveStorage(input: Parameters<AccountQuotas["reserve"]>[0]): {
    reserved: number;
    freeBytes: number;
  } {
    if (this.#leftAccount(input.repoId)) return { reserved: 0, freeBytes: 0 };
    return this.#quotas().reserve(input);
  }

  /** Holds a committing upload's bytes (see `AccountQuotas.charge`); false when they do not fit. */
  chargeStorage(input: Parameters<AccountQuotas["charge"]>[0]): boolean {
    // A deleted or moved repository's storage is not counted here again.
    if (this.#leftAccount(input.repoId)) return false;
    return this.#quotas().charge(input);
  }

  /**
   * An upload committed: its bytes become its repository's usage (see
   * `AccountQuotas.confirm`). False when the repository is not this
   * account's (moved, or deleted): nothing is counted here, so the caller
   * still owes it.
   */
  confirmStorage(input: Parameters<AccountQuotas["confirm"]>[0]): boolean {
    if (this.#leftAccount(input.repoId)) return false;
    this.#quotas().confirm(input);
    return true;
  }

  /** An upload ended without committing: what it holds is free again. */
  releaseStorage(uploadId: string): void {
    this.#quotas().release(uploadId);
  }

  #ciMinutes(): CiMinutes {
    return new CiMinutes(this.ctx.storage, ciMinuteLimits(ciEnv(this.env)), () => this.#now());
  }

  reserveCiMinutes(input: CiMinutesRequest): CiMinutesAnswer {
    return this.#ciMinutes().reserve(input);
  }

  settleCiMinutes(key: string, actualMs: number): CiMinutesSettlement {
    return this.#ciMinutes().settle(key, actualMs);
  }

  releaseCiMinutes(key: string): "released" | "settled" {
    return this.#ciMinutes().release(key);
  }

  /**
   * A repository states its release assets' total (see
   * `AccountQuotas.setAssets`); `not_here` when it is not this account's
   * (moved, or deleted), with nothing checked or written.
   */
  setReleaseAssetStorage(
    input: Parameters<AccountQuotas["setAssets"]>[0],
  ): "not_here" | ReturnType<AccountQuotas["setAssets"]> {
    if (this.#leftAccount(input.repoId)) return "not_here";
    return this.#quotas().setAssets(input);
  }

  /**
   * A repository leaving this account (a transfer): what it hands over, and
   * its release assets' last stated total, for a transfer's first check.
   * The total is not handed over: the repository states it to the new
   * account itself, where a copy kept here may lag.
   */
  repoForTransfer(repoId: string): RepoHandover & { assetBytes: number } {
    return { ...this.#handover(repoId), assetBytes: this.#quotas().assetBytes(repoId) };
  }

  /** Team grants stay behind: they are this account's. */
  #handover(repoId: string): RepoHandover {
    const collaborators = this.ctx.storage.sql
      .exec<{ principal_id: string; handle: string; role: RepoRole }>(
        "SELECT principal_id, handle, role FROM collaborators WHERE repo_id = ? ORDER BY principal_id",
        repoId,
      )
      .toArray()
      .map((r) => ({ principalId: r.principal_id, handle: r.handle, role: r.role }));
    const usage = this.ctx.storage.sql
      .exec<{ bytes: number }>("SELECT bytes FROM quota_usage WHERE repo_id = ?", repoId)
      .toArray()[0];
    return { collaborators, usageBytes: usage?.bytes ?? 0 };
  }

  /**
   * A repository arriving from another account in transfer `transferId`:
   * the collaborators and storage usage the old account handed over
   * (`releaseRepo`), once for the transfer (again, nothing changes); a
   * grant made here since it arrived wins. Returns the ACL version to tell
   * the repository of.
   */
  async adoptRepo(
    transferId: string,
    repoId: string,
    from: RepoHandover,
  ): Promise<{ epochGen: number; version: number }> {
    // Collaborators being deleted are not taken (a deletion may have begun since they were
    // handed over).
    const remaining = await this.#remaining(from.collaborators.map((c) => c.principalId));
    // Its admission made its room (`reserveArrival`); it is not refused here, where the
    // repository has moved already.
    return this.ctx.storage.transactionSync(() => {
      const meta = this.#meta();
      if (!meta) throw new Error("the account is not recorded");
      if (!this.#firstTime(transferId, "adopt"))
        return { epochGen: meta.epoch_gen, version: meta.acl_version };
      // Its release assets' total as its arrival held it, never as handed over (which may lag):
      // room and usage change in one step, so no other upload takes the space meanwhile.
      const arrived = this.ctx.storage.sql
        .exec<{ assets: string | null }>(
          "SELECT assets FROM transfer_arrivals WHERE transfer_id = ? AND state = 'held'",
          transferId,
        )
        .toArray()[0]?.assets;
      this.#endArrival(transferId, true);
      // A repository that left before may come back.
      this.ctx.storage.sql.exec("DELETE FROM forgotten_repos WHERE repo_id = ?", repoId);
      this.ctx.storage.sql.exec("DELETE FROM released_repos WHERE repo_id = ?", repoId);
      // A CI write prepared before it left is refused, though it is here again.
      this.#ci.bumpEpoch(repoId);
      const now = this.#now();
      for (const c of from.collaborators.filter((c) => !this.#gone([c.principalId], remaining)))
        this.ctx.storage.sql.exec(
          `INSERT INTO collaborators (repo_id, principal_id, handle, role, added_at)
           VALUES (?, ?, ?, ?, ?) ON CONFLICT (repo_id, principal_id) DO NOTHING`,
          repoId,
          c.principalId,
          c.handle,
          c.role,
          now,
        );
      if (from.usageBytes > 0)
        this.ctx.storage.sql.exec(
          `INSERT INTO quota_usage (repo_id, bytes) VALUES (?, ?)
           ON CONFLICT (repo_id) DO UPDATE SET bytes = excluded.bytes`,
          repoId,
          from.usageBytes,
        );
      if (arrived) this.#quotas().adoptAssets(repoId, JSON.parse(arrived));
      return { epochGen: meta.epoch_gen, version: this.#bump() };
    });
  }

  /**
   * A repository leaving for another account in transfer `transferId`: in
   * one transaction, what it hands over (its collaborators and storage
   * usage) and its removal here (collaborators, team grants, storage), so
   * no grant changed meanwhile is lost; from then on no grant, storage
   * charge or confirmation of it is taken here. It is not forgotten (it
   * lives on). Done once per transfer: again, it answers the same.
   */
  async releaseRepo(
    transferId: string,
    repoId: string,
  ): Promise<
    RepoHandover & {
      acl: { epochGen: number; version: number } | undefined;
    }
  > {
    // The event it writes takes the directory's restore generation (also first after a restore).
    await this.#checkEpoch();
    const released = this.ctx.storage.transactionSync(() => {
      const meta = this.#meta();
      const acl = meta && { epochGen: meta.epoch_gen, version: meta.acl_version };
      const done = this.ctx.storage.sql
        .exec<{ handed_over: string | null }>(
          "SELECT handed_over FROM transfer_ops WHERE transfer_id = ? AND op = 'release'",
          transferId,
        )
        .toArray()[0];
      if (done?.handed_over) return { ...(JSON.parse(done.handed_over) as RepoHandover), acl };
      const handedOver = this.#handover(repoId);
      this.ctx.storage.sql.exec(
        "INSERT INTO transfer_ops (transfer_id, op, handed_over, done_at) VALUES (?, 'release', ?, ?)",
        transferId,
        JSON.stringify(handedOver),
        this.#now(),
      );
      // Who read it here and does not go with it (its collaborators do) no longer reads it:
      // their activity feeds forget it.
      const moving = new Set(handedOver.collaborators.map((c) => c.principalId));
      let readers: string[] = [];
      try {
        if (meta) readers = [...this.#rolesFor(repoId, meta).keys()].filter((p) => !moving.has(p));
      } catch {
        // Past the snapshot's limit: feeds check access when read, so the release goes on.
      }
      this.ctx.storage.sql.exec("DELETE FROM collaborators WHERE repo_id = ?", repoId);
      this.ctx.storage.sql.exec("DELETE FROM team_repos WHERE repo_id = ?", repoId);
      this.#quotas().forgetRepo(repoId);
      // Its Actions secrets and variables stay behind, deleted: the new account sets its own.
      this.#ci.forgetRepo(repoId);
      this.ctx.storage.sql.exec(
        `INSERT INTO released_repos (repo_id, transfer_id, released_at) VALUES (?, ?, ?)
         ON CONFLICT (repo_id) DO UPDATE SET transfer_id = excluded.transfer_id,
           released_at = excluded.released_at`,
        repoId,
        transferId,
        this.#now(),
      );
      const bumped = meta && { epochGen: meta.epoch_gen, version: this.#bump() };
      if (bumped) this.#revoked(null, readers, [repoId], bumped.version);
      return { ...handedOver, acl: bumped };
    });
    void this.#armOutbox();
    return released;
  }

  /**
   * Whether a repository could arrive in account `accountId` (this one,
   * recorded or not yet) with `collaborators`: its snapshot (the owner or
   * members, and those collaborators) stays within its limit.
   */
  canAdopt(accountId: string, collaborators: readonly { readonly principalId: string }[]): boolean {
    const meta = this.#meta();
    const sql = this.ctx.storage.sql;
    const isMember = (id: string) =>
      sql.exec("SELECT 1 FROM members WHERE principal_id = ?", id).toArray().length > 0;
    const base =
      meta?.kind === "org"
        ? sql.exec<{ n: number }>("SELECT count(*) AS n FROM members").one().n
        : 1;
    const outside = collaborators.filter(
      (c) => c.principalId !== accountId && !isMember(c.principalId),
    );
    return base + outside.length <= MAX_SNAPSHOT_ENTRIES;
  }

  /**
   * Makes room for a repository on its way in (transfer `transferId`,
   * before the directory moves it here): its storage, held under the
   * transfer's id, and its outside collaborators, counted against members
   * added meanwhile; or why it does not fit. Once per transfer: asked
   * again, it answers "ok". `adoptRepo` takes the room; `releaseArrival`
   * gives it back.
   */
  reserveArrival(input: {
    readonly transferId: string;
    readonly accountId: string;
    readonly repoId: string;
    readonly usageBytes: number;
    /** Uploads it committed whose confirmations it still owes (told here once it lands). */
    readonly owed?: readonly { readonly uploadId: string; readonly bytes: number }[];
    /** Its release assets' total, as the frozen repository stated it: held, and taken at adoption. */
    readonly assets?: { readonly bytes: number; readonly epochGen: number; readonly seq: number };
    readonly collaborators: readonly { readonly principalId: string }[];
  }): "ok" | "quota_exceeded" | "too_many_collaborators" {
    return this.ctx.storage.transactionSync(() => {
      const sql = this.ctx.storage.sql;
      const now = this.#now();
      sql.exec("DELETE FROM transfer_arrivals WHERE state = 'done' AND expires_at < ?", now);
      const arrival = sql
        .exec<{ state: string }>(
          "SELECT state FROM transfer_arrivals WHERE transfer_id = ?",
          input.transferId,
        )
        .toArray()[0];
      const adopted =
        sql
          .exec(
            "SELECT 1 FROM transfer_ops WHERE transfer_id = ? AND op = 'adopt'",
            input.transferId,
          )
          .toArray().length > 0;
      // Held already (a step tried again), adopted or called off (a late runner): as it was.
      if (adopted || arrival) return "ok";
      if (!this.canAdopt(input.accountId, input.collaborators)) return "too_many_collaborators";
      const owed = input.owed ?? [];
      // Its usage until it lands; each owed upload charged until it is confirmed here (or for
      // as long as a confirmation is remembered, should it be told elsewhere).
      const held = this.#quotas().holdAll([
        {
          uploadId: input.transferId,
          repoId: input.repoId,
          kind: "reserved",
          bytes: input.usageBytes + (input.assets?.bytes ?? 0),
          expiresAt: HELD_UNTIL_ENDED,
        },
        ...owed.map((o) => ({
          uploadId: o.uploadId,
          repoId: input.repoId,
          kind: "charged" as const,
          bytes: o.bytes,
          expiresAt: now + CONFIRMED_KEEP_MS,
        })),
      ]);
      if (!held) return "quota_exceeded";
      sql.exec(
        `INSERT INTO transfer_arrivals (transfer_id, repo_id, state, owed, expires_at, assets)
         VALUES (?, ?, 'held', ?, ?, ?)`,
        input.transferId,
        input.repoId,
        JSON.stringify(owed.map((o) => o.uploadId)),
        HELD_UNTIL_ENDED,
        input.assets ? JSON.stringify(input.assets) : null,
      );
      for (const c of input.collaborators)
        sql.exec(
          `INSERT INTO transfer_arrival_collaborators (transfer_id, principal_id) VALUES (?, ?)
           ON CONFLICT DO NOTHING`,
          input.transferId,
          c.principalId,
        );
      return "ok";
    });
  }

  /** A transfer called off: the room it made here is free again, and none is made for it again. */
  releaseArrival(transferId: string): void {
    this.ctx.storage.transactionSync(() => this.#endArrival(transferId, false));
  }

  /**
   * In a transaction: the arrival of `transferId` ends here, adopted (its
   * owed uploads stay charged until they are confirmed here) or called off.
   */
  #endArrival(transferId: string, adopted: boolean): void {
    if (!adopted) {
      const row = this.ctx.storage.sql
        .exec<{ owed: string }>(
          "SELECT owed FROM transfer_arrivals WHERE transfer_id = ?",
          transferId,
        )
        .toArray()[0];
      for (const uploadId of JSON.parse(row?.owed ?? "[]") as string[])
        this.#quotas().release(uploadId);
    }
    this.#dropArrival(transferId);
    this.ctx.storage.sql.exec(
      "INSERT INTO transfer_arrivals (transfer_id, repo_id, state, expires_at) VALUES (?, '', 'done', ?)",
      transferId,
      this.#now() + ENDED_ARRIVAL_KEEP_MS,
    );
  }

  /** In a transaction. */
  #dropArrival(transferId: string): void {
    const sql = this.ctx.storage.sql;
    sql.exec("DELETE FROM transfer_arrivals WHERE transfer_id = ?", transferId);
    sql.exec("DELETE FROM transfer_arrival_collaborators WHERE transfer_id = ?", transferId);
    this.#quotas().release(transferId);
  }

  #firstTime(transferId: string, op: "adopt" | "release"): boolean {
    const done = this.ctx.storage.sql.exec(
      `INSERT INTO transfer_ops (transfer_id, op, done_at) VALUES (?, ?, ?)
       ON CONFLICT (transfer_id, op) DO NOTHING`,
      transferId,
      op,
      this.#now(),
    );
    return done.rowsWritten > 0;
  }

  #leftAccount(repoId: string): boolean {
    return (
      this.#forgotten(repoId) ||
      this.ctx.storage.sql.exec("SELECT 1 FROM released_repos WHERE repo_id = ?", repoId).toArray()
        .length > 0
    );
  }

  #forgotten(repoId: string): boolean {
    return (
      this.ctx.storage.sql.exec("SELECT 1 FROM forgotten_repos WHERE repo_id = ?", repoId).toArray()
        .length > 0
    );
  }

  /**
   * The repositories of the account `principalId` collaborates on with
   * `min` or stronger (in a user's account, the only roles another
   * principal can hold).
   */
  collaboratorRepos(principalId: string, min: RepoRole): string[] {
    return this.ctx.storage.sql
      .exec<{ repo_id: string; role: RepoRole }>(
        "SELECT repo_id, role FROM collaborators WHERE principal_id = ?",
        principalId,
      )
      .toArray()
      .filter((row) => atLeast(row.role, min))
      .map((row) => row.repo_id);
  }

  /** The collaborators of `repoId` after handle `after` (ignoring case), at most `limit`. */
  collaborators(repoId: string, after: string, limit: number): CollaboratorRow[] {
    return this.ctx.storage.sql
      .exec<{ principal_id: string; handle: string; role: RepoRole }>(
        `SELECT principal_id, handle, role FROM collaborators
         WHERE repo_id = ? AND handle > ? COLLATE NOCASE
         ORDER BY handle COLLATE NOCASE LIMIT ?`,
        repoId,
        after,
        limit,
      )
      .toArray()
      .map((r) => ({ id: r.principal_id, handle: r.handle, role: r.role }));
  }

  /** Creates a team (no members, no repositories), if `actor` owns the organization now. */
  async createTeam(actor: ChangeActor, slug: string, name: string): Promise<AclChange> {
    return this.#change(actor, { owner: true }, (meta) => {
      if (this.#teamId(slug))
        return { ok: false, code: "team_taken", error: `A team ${slug} already exists.` };
      this.ctx.storage.sql.exec(
        "INSERT INTO teams (team_id, slug, name, created_at) VALUES (?, ?, ?, ?)",
        crypto.randomUUID(),
        slug,
        name,
        this.#now(),
      );
      this.#audit(actor, "org.team.create", { slug, name });
      return {
        ok: true,
        epochGen: meta.epoch_gen,
        version: meta.acl_version,
        changed: true,
        repos: [],
      };
    });
  }

  /** The organization's teams after slug `after`, at most `limit`. */
  teams(after: string, limit: number): TeamRow[] {
    return this.ctx.storage.sql
      .exec<{ slug: string; name: string }>(
        "SELECT slug, name FROM teams WHERE slug > ? ORDER BY slug LIMIT ?",
        after,
        limit,
      )
      .toArray()
      .map((r) => ({ slug: r.slug, name: r.name }));
  }

  /**
   * Teams `slugs` as a review request of repository `repoId` asks them
   * (see `TeamAudience`), read without an await between them, after the
   * restore generation is checked. Members are listed up to `maxMembers`
   * a team; a team with more answers none.
   */
  async teamAudience(
    repoId: string,
    slugs: readonly string[],
    maxMembers: number = MAX_TEAM_REVIEWERS,
  ): Promise<TeamAudience> {
    await this.#checkEpoch();
    const meta = this.#meta();
    if (meta?.kind !== "org")
      return {
        accountId: meta?.account_id ?? "",
        epochGen: meta?.epoch_gen ?? 0,
        version: meta?.acl_version ?? 0,
        teams: [],
        missing: [...new Set(slugs)],
      };
    const sql = this.ctx.storage.sql;
    const teams: TeamAudienceEntry[] = [];
    const missing: string[] = [];
    for (const slug of new Set(slugs)) {
      const [team] = sql
        .exec<{ team_id: string; name: string }>(
          "SELECT team_id, name FROM teams WHERE slug = ?",
          slug,
        )
        .toArray();
      if (!team) {
        missing.push(slug);
        continue;
      }
      const granted = sql
        .exec<{ role: RepoRole }>(
          "SELECT role FROM team_repos WHERE team_id = ? AND repo_id = ?",
          team.team_id,
          repoId,
        )
        .toArray()[0]?.role;
      const members = sql
        .exec<{ principal_id: string }>(
          "SELECT principal_id FROM team_members WHERE team_id = ? ORDER BY principal_id LIMIT ?",
          team.team_id,
          maxMembers + 1,
        )
        .toArray()
        .map((m) => m.principal_id);
      teams.push({
        id: team.team_id,
        slug,
        name: team.name,
        // Only members of the organization are on its teams: each has the base role at least.
        role: strongestRole([orgRepoRole("member", BASE_ROLE), granted ?? null]),
        members: members.length > maxMembers ? null : members,
      });
    }
    return {
      accountId: meta.account_id,
      epochGen: meta.epoch_gen,
      version: meta.acl_version,
      teams,
      missing,
    };
  }

  /**
   * Which of the teams `teamIds` (stable ids) the account has now, after
   * its restore generation is checked, with that generation.
   */
  async teamsPresent(
    teamIds: readonly string[],
  ): Promise<{ accountId: string; epochGen: number; present: string[] }> {
    await this.#checkEpoch();
    const meta = this.#meta();
    if (!meta) return { accountId: "", epochGen: 0, present: [] };
    const present = this.ctx.storage.sql
      .exec<{ team_id: string }>(
        "SELECT team_id FROM teams WHERE team_id IN (SELECT value FROM json_each(?))",
        JSON.stringify([...new Set(teamIds)]),
      )
      .toArray()
      .map((row) => row.team_id);
    return { accountId: meta.account_id, epochGen: meta.epoch_gen, present };
  }

  /** Adds a member of the organization to a team, if `actor` owns the organization now. */
  async setTeamMember(actor: ChangeActor, slug: string, userId: string): Promise<AclChange> {
    return this.#change(
      actor,
      { owner: true },
      (meta) => {
        const teamId = this.#teamId(slug);
        if (!teamId) return teamNotFound(slug);
        if (this.accountRole(userId) === null)
          return {
            ok: false,
            code: "not_a_member",
            error: "Only members of the organization join its teams.",
          };
        const added = this.ctx.storage.sql.exec(
          "INSERT INTO team_members (team_id, principal_id, added_at) VALUES (?, ?, ?) ON CONFLICT DO NOTHING",
          teamId,
          userId,
          this.#now(),
        ).rowsWritten;
        const repos = this.#teamRepos(teamId);
        if (added === 0) return this.#unchanged(meta, repos);
        return this.#changed(actor, "org.team.member.add", { team: slug, user: userId }, repos);
      },
      [userId],
    );
  }

  /** Removes a member from a team, if `actor` owns the organization now. */
  async removeTeamMember(actor: ChangeActor, slug: string, userId: string): Promise<AclChange> {
    return this.#change(actor, { owner: true }, (meta) => {
      const teamId = this.#teamId(slug);
      if (!teamId) return teamNotFound(slug);
      const removed = this.ctx.storage.sql.exec(
        "DELETE FROM team_members WHERE team_id = ? AND principal_id = ?",
        teamId,
        userId,
      ).rowsWritten;
      const repos = this.#teamRepos(teamId);
      if (removed === 0) return this.#unchanged(meta, repos);
      const changed = this.#changed(
        actor,
        "org.team.member.remove",
        { team: slug, user: userId },
        repos,
      );
      const lost = repos.filter((repoId) => this.#roleOn(repoId, userId, meta) === null);
      this.#revoked(actor, [userId], lost, (changed as { version: number }).version);
      return changed;
    });
  }

  /** Gives a team a role on repository `repoId` of the organization, if `actor` owns it now. */
  async setTeamRepo(
    actor: ChangeActor,
    slug: string,
    repoId: string,
    role: RepoRole,
  ): Promise<AclChange> {
    return this.#change(actor, { owner: true }, (meta) => {
      const teamId = this.#teamId(slug);
      if (!teamId) return teamNotFound(slug);
      if (this.#leftAccount(repoId)) return REPO_GONE;
      const current = this.ctx.storage.sql
        .exec<{ role: RepoRole }>(
          "SELECT role FROM team_repos WHERE team_id = ? AND repo_id = ?",
          teamId,
          repoId,
        )
        .toArray()[0]?.role;
      if (current === role) return this.#unchanged(meta, [repoId]);
      this.ctx.storage.sql.exec(
        `INSERT INTO team_repos (team_id, repo_id, role, added_at) VALUES (?, ?, ?, ?)
         ON CONFLICT (team_id, repo_id) DO UPDATE SET role = excluded.role`,
        teamId,
        repoId,
        role,
        this.#now(),
      );
      return this.#changed(actor, "org.team.repo.set", { team: slug, repo: repoId, role }, [
        repoId,
      ]);
    });
  }

  /** Takes a team's role on `repoId` away, if `actor` owns the organization now. */
  async removeTeamRepo(actor: ChangeActor, slug: string, repoId: string): Promise<AclChange> {
    return this.#change(actor, { owner: true }, (meta) => {
      const teamId = this.#teamId(slug);
      if (!teamId) return teamNotFound(slug);
      const removed = this.ctx.storage.sql.exec(
        "DELETE FROM team_repos WHERE team_id = ? AND repo_id = ?",
        teamId,
        repoId,
      ).rowsWritten;
      if (removed === 0) return this.#unchanged(meta, [repoId]);
      const changed = this.#changed(actor, "org.team.repo.remove", { team: slug, repo: repoId }, [
        repoId,
      ]);
      const lost = this.ctx.storage.sql
        .exec<{ principal_id: string }>(
          "SELECT principal_id FROM team_members WHERE team_id = ?",
          teamId,
        )
        .toArray()
        .map((m) => m.principal_id)
        .filter((principal) => this.#roleOn(repoId, principal, meta) === null);
      this.#revoked(actor, lost, [repoId], (changed as { version: number }).version);
      return changed;
    });
  }

  /**
   * In one transaction, `actor`'s authority is checked, then `apply` runs. A
   * change that would take a snapshot past its limit is undone.
   */
  async #change(
    actor: ChangeActor,
    needs:
      | { readonly owner: true }
      | { readonly repoAdmin: string }
      /** An instance administrator's change of an organization (the Worker checked the role). */
      | { readonly instanceAdmin: true },
    apply: (meta: Meta) => AclChange,
    /** The principals the change gives access: none being deleted (see `#gone`). */
    incoming: readonly string[] = [],
  ): Promise<AclChange> {
    await this.#checkEpoch();
    const remaining = incoming.length > 0 ? await this.#remaining(incoming) : undefined;
    let change: AclChange;
    try {
      change = this.ctx.storage.transactionSync((): AclChange => {
        const meta = this.#meta();
        if ("owner" in needs) {
          const refused = this.#refuse(actor);
          if (refused) return refused;
        } else if ("instanceAdmin" in needs) {
          if (meta?.kind !== "org") return NOT_AN_ORG;
        } else {
          if (!meta) return NOT_RECORDED;
          if (!atLeast(this.#roleOn(needs.repoAdmin, actor.principalId, meta), "admin"))
            return FORBIDDEN;
        }
        if (remaining && this.#gone(incoming, remaining)) return PRINCIPAL_GONE;
        return apply(this.#meta() as Meta);
      });
    } catch (error) {
      if (error instanceof TooMany) return TOO_MANY;
      throw error;
    }
    this.#scheduleDelivery(change);
    await this.#armOutbox();
    return change;
  }

  /** Nothing changed; `repos` (absent: all of the account's) are still told the current version, so a retry repeats a lost notice. */
  #unchanged(meta: Meta, repos?: readonly string[]): AclChange {
    return {
      ok: true,
      epochGen: meta.epoch_gen,
      version: meta.acl_version,
      changed: false,
      ...(repos && { repos }),
    };
  }

  /** In a change's transaction: a new version and the audit row. */
  #changed(
    actor: ChangeActor,
    action: string,
    details: Record<string, unknown>,
    repos?: readonly string[],
  ): AclChange {
    const version = this.#bump();
    this.#audit(actor, action, { ...details, acl_version: version });
    return {
      ok: true,
      epochGen: (this.#meta() as Meta).epoch_gen,
      version,
      changed: true,
      ...(repos && { repos }),
    };
  }

  #collaboratorRole(repoId: string, principalId: string): RepoRole | null {
    return (
      this.ctx.storage.sql
        .exec<{ role: RepoRole }>(
          "SELECT role FROM collaborators WHERE repo_id = ? AND principal_id = ?",
          repoId,
          principalId,
        )
        .toArray()[0]?.role ?? null
    );
  }

  #teamId(slug: string): string | undefined {
    return this.ctx.storage.sql
      .exec<{ team_id: string }>("SELECT team_id FROM teams WHERE slug = ?", slug)
      .toArray()[0]?.team_id;
  }

  #teamRepos(teamId: string): string[] {
    return this.ctx.storage.sql
      .exec<{ repo_id: string }>("SELECT repo_id FROM team_repos WHERE team_id = ?", teamId)
      .toArray()
      .map((r) => r.repo_id);
  }

  /**
   * Delivers waiting audit rows to the directory, oldest first, deleting
   * each batch once written (at least once: a batch written whose delete
   * was lost is written again), each batch with the directory's record of
   * the members its rows name, as they are then. A failure leaves them for
   * the alarm, and so does a backlog past `DELIVERY_BATCHES`. Concurrent
   * callers share one delivery. The record is written here and by a removal
   * alone, one at a time, so an older state never replaces a newer one.
   */
  deliverAudit(): Promise<void> {
    this.#delivering ??= this.#write(() => this.#deliver()).finally(() => {
      this.#delivering = undefined;
    });
    return this.#delivering;
  }

  #delivering: Promise<void> | undefined;

  /** Makes the directory's record of an organization's members equal to them. */
  async mirrorMembers(): Promise<void> {
    this.#recordAll = true;
    while (this.#recordAll) await this.deliverAudit();
  }

  #recordAll = false;

  #writing: Promise<unknown> = Promise.resolve();

  #write<T>(write: () => Promise<T>): Promise<T> {
    const run = this.#writing.then(write);
    this.#writing = run.catch(() => {});
    return run;
  }

  async #deliver(): Promise<void> {
    for (let batch = 0; batch < DELIVERY_BATCHES; batch++) {
      const rows = this.ctx.storage.sql
        .exec<AuditRow>(
          `SELECT seq, at, actor_id, action, target_id, details, request_id FROM pending_audit
           ORDER BY seq LIMIT ?`,
          AUDIT_BATCH,
        )
        .toArray();
      const owed = (await this.ctx.storage.get(RECORD_OWED)) === true;
      const all = this.#recordAll || owed;
      if (rows.length === 0 && !all) return;
      this.#recordAll = false;
      const db = this.env.DIRECTORY;
      const statements = rows.map((row) =>
        db
          .prepare(
            `INSERT INTO audit_log (at, actor_id, action, target_id, details, request_id)
             VALUES (?, ?, ?, ?, ?, ?)`,
          )
          .bind(row.at, row.actor_id, row.action, row.target_id, row.details, row.request_id),
      );
      statements.push(...this.#memberRecord(all ? "all" : changedMembers(rows)));
      try {
        await accountHooks.beforeDelivery?.(this);
        if (statements.length > 0) await db.batch(statements);
      } catch (error) {
        this.#recordAll ||= all;
        throw error;
      }
      if (owed) await this.ctx.storage.delete(RECORD_OWED);
      const last = rows.at(-1)?.seq;
      if (last !== undefined)
        this.ctx.storage.sql.exec("DELETE FROM pending_audit WHERE seq <= ?", last);
    }
    await this.#armBy(this.#now());
  }

  #memberRecord(principals: "all" | readonly string[]): D1PreparedStatement[] {
    const meta = this.#meta();
    if (!meta || principals.length === 0) return [];
    const columns = "SELECT principal_id AS id, role, added_at AS at FROM members";
    const { sql } = this.ctx.storage;
    if (principals === "all")
      return recordAllMembers(
        this.env.DIRECTORY,
        meta.account_id,
        sql.exec<MemberRecord>(columns).toArray(),
      );
    const members = sql
      .exec<MemberRecord>(
        `${columns} WHERE principal_id IN (SELECT value FROM json_each(?))`,
        JSON.stringify(principals),
      )
      .toArray();
    return recordMembers(this.env.DIRECTORY, meta.account_id, principals, members);
  }

  /**
   * Runs as a measured invocation, its D1 counted by the bindings: the job
   * queue starts no slice once its calls near the invocation's budget. Every arming the run started is
   * settled before it ends, and the jobs' next run is armed or the alarm fails.
   */
  override async alarm(): Promise<void> {
    await measureInvocation(
      this.context.metrics,
      { where: "do", op: "alarm", doClass: "OrgDO", d1Counting: "binding" },
      async () => {
        try {
          await this.#alarm();
        } finally {
          await this.#arming;
        }
      },
    );
  }

  async #alarm(): Promise<void> {
    // The restore generation first (a restored object's first call may be its alarm): nothing
    // runs before it is taken; unknown (the directory unreachable), tried again later.
    try {
      await this.#checkEpoch();
    } catch (error) {
      createLogger({ op: "org.epoch", doClass: "OrgDO" }).warn("taking the epoch failed", {
        error,
      });
      await this.#armBy(this.#now() + AUDIT_RETRY_MS);
      return;
    }
    try {
      if (await this.#reconcileSlice()) await this.#armBy(this.#now());
    } catch (error) {
      createLogger({ op: "org.reconcile", doClass: "OrgDO" }).warn("reconciling failed", {
        error,
      });
      await this.#armBy(this.#now() + AUDIT_RETRY_MS);
    }
    // Events first (a failure backs off and never stops the audit delivery).
    let outboxUnscheduled: { error: unknown } | undefined;
    try {
      const outbox = this.#outbox;
      const now = this.#now();
      const sendAt = outbox.sendDueAt();
      const accountId = this.#meta()?.account_id;
      if (accountId && sendAt !== null && sendAt <= now) {
        const sent = await outbox.drain(accountId);
        if (!sent.ok)
          createLogger({ op: "org.outbox", doClass: "OrgDO" }).warn("sending events failed", {
            error: sent.error,
          });
      } else {
        const due = outbox.dueAt();
        if (due !== null && due <= now) outbox.prunePayloads();
      }
      await this.#armOutbox();
    } catch (error) {
      createLogger({ op: "org.outbox", doClass: "OrgDO" }).warn("draining the outbox failed", {
        error,
      });
      try {
        await this.#armBy(this.#now() + AUDIT_RETRY_MS);
      } catch (armError) {
        outboxUnscheduled = { error: armError };
      }
    }
    try {
      await this.deliverAudit();
    } catch (error) {
      createLogger({ op: "org.audit", doClass: "OrgDO" }).warn("delivering audit rows failed", {
        error,
      });
      await this.#armBy(this.#now() + AUDIT_RETRY_MS);
    }
    let due: number | null = null;
    try {
      await this.jobs.runDue(this.#jobHandlers(), this.#memory, this.#now() + JOBS_BUDGET_MS);
      due = this.jobs.nextAt();
    } catch (error) {
      createLogger({ op: "org.jobs", doClass: "OrgDO" }).warn("running jobs failed", { error });
      await this.#armBy(this.#now() + AUDIT_RETRY_MS);
    }
    if (due !== null) await this.#armBy(due);
    if (outboxUnscheduled) throw outboxUnscheduled.error;
  }

  /**
   * Until this instance takes the directory's restore generation, a restored
   * object's ACL versions could repeat ones repositories have seen.
   */
  #epochChecked = false;
  #epochCheck: Promise<void> | undefined;

  #checkEpoch(): Promise<void> {
    if (this.#epochChecked) return Promise.resolve();
    this.#epochCheck ??= this.#takeEpoch().finally(() => {
      this.#epochCheck = undefined;
    });
    return this.#epochCheck;
  }

  async #takeEpoch(): Promise<void> {
    const meta = this.#meta();
    // Nothing recorded yet: `init` records the generation just allocated.
    if (!meta) return;
    await accountHooks.beforeEpochRead?.();
    const row = await this.env.DIRECTORY.withSession("first-primary")
      .prepare("SELECT epoch_gen FROM source_epochs WHERE source_id = ?")
      .bind(meta.account_id)
      .first<{ epoch_gen: number }>();
    if (row && row.epoch_gen > (this.#meta() as Meta).epoch_gen) {
      // Restored: it may hold principals deleted since its backup; its alarm forgets them, from
      // the start (a page the backup was in the middle of was decided before it).
      this.ctx.storage.sql.exec(
        `UPDATE org_meta SET epoch_gen = ?, epoch_uuid = ?, reconcile_cursor = '',
           reconcile_pending = NULL WHERE id = 1`,
        row.epoch_gen,
        crypto.randomUUID(),
      );
      await this.#armBy(this.#now());
    }
    this.#epochChecked = true;
  }

  #refuse(actor: ChangeActor): AclChange | undefined {
    const meta = this.#meta();
    if (meta?.kind !== "org") return NOT_AN_ORG;
    if (this.accountRole(actor.principalId) !== "owner") return FORBIDDEN;
    return undefined;
  }

  /**
   * Principals retired here while this instance lives. An addition checks
   * this set in its transaction after its last await, so a retirement that
   * lands during its lifecycle read is caught (this is the object's one live
   * instance; a replaced one can no longer write its storage, unverified).
   */
  #retired = new Set<string>();

  /** Of `ids`, those not being deleted, read from the directory's primary. */
  async #remaining(ids: readonly string[]): Promise<Set<string>> {
    const remaining = new Set<string>();
    const db = this.env.DIRECTORY.withSession("first-primary");
    const unique = [...new Set(ids)];
    for (let at = 0; at < unique.length; at += LIFECYCLE_BATCH) {
      const batch = unique.slice(at, at + LIFECYCLE_BATCH);
      const { results } = await db
        .prepare(
          `SELECT id FROM principals WHERE id IN (${batch.map(() => "?").join(", ")})
             AND lifecycle IN ('active', 'suspended')`,
        )
        .bind(...batch)
        .all<{ id: string }>();
      for (const row of results) remaining.add(row.id);
    }
    await accountHooks.afterLifecycleRead?.(this);
    return remaining;
  }

  #gone(ids: readonly string[], remaining: ReadonlySet<string>): boolean {
    return ids.some((id) => !remaining.has(id) || this.#retired.has(id));
  }

  /**
   * One page of a restored object's reconciliation: principals being deleted
   * or deleted since its backup are forgotten as a retirement forgets them,
   * an organization's last owners kept. True while pages are left.
   */
  async #reconcileSlice(): Promise<boolean> {
    const state = this.ctx.storage.sql
      .exec<{ c: string | null; p: string | null }>(
        "SELECT reconcile_cursor AS c, reconcile_pending AS p FROM org_meta WHERE id = 1",
      )
      .toArray()[0];
    const cursor = state?.c;
    if (cursor === null || cursor === undefined) return false;
    // A page whose rows are not all removed yet goes on as it was read (neither the page nor
    // the directory read again); a new one is read from the cursor.
    let page: ReconcilePage;
    if (state?.p) page = JSON.parse(state.p) as ReconcilePage;
    else {
      const ids = this.ctx.storage.sql
        .exec<{ p: string }>(
          `SELECT principal_id AS p FROM members WHERE principal_id > ?1
           UNION SELECT principal_id FROM team_members WHERE principal_id > ?1
           UNION SELECT principal_id FROM collaborators WHERE principal_id > ?1
           ORDER BY 1 LIMIT ?2`,
          cursor,
          LIFECYCLE_BATCH,
        )
        .toArray()
        .map((r) => r.p);
      const remaining = ids.length > 0 ? await this.#remaining(ids) : new Set<string>();
      page = {
        gone: ids.filter((id) => this.#gone([id], remaining)),
        last: ids.at(-1) ?? null,
        full: ids.length === LIFECYCLE_BATCH,
      };
    }
    for (const id of page.gone) this.#retired.add(id);
    return this.ctx.storage.transactionSync(() => {
      // Moved on in the meantime (another alarm): leave it to that one.
      const now = this.ctx.storage.sql
        .exec<{ c: string | null }>("SELECT reconcile_cursor AS c FROM org_meta WHERE id = 1")
        .one().c;
      if (now !== cursor) return now !== null;
      const meta = this.#meta() as Meta;
      const theirs = JSON.stringify(page.gone);
      const keepOwners =
        meta.kind === "org" &&
        this.ctx.storage.sql
          .exec<{ others: number }>(
            `SELECT NOT EXISTS (SELECT 1 FROM members WHERE role = 'owner'
               AND principal_id NOT IN (SELECT value FROM json_each(?))) AS others`,
            theirs,
          )
          .one().others === 1;
      // A page of rows at most (as a retirement's); the page stays until none is left.
      const kept = keepOwners ? "AND role <> 'owner'" : "";
      const theirsIn = "principal_id IN (SELECT value FROM json_each(?))";
      let budget = RECONCILE_ROWS;
      let removed = 0;
      for (const table of ["members", "team_members", "collaborators"] as const) {
        if (budget <= 0) break;
        const gone = this.ctx.storage.sql
          .exec(
            `DELETE FROM ${table} WHERE rowid IN (SELECT rowid FROM ${table} WHERE ${theirsIn}
               ${table === "members" ? kept : ""} LIMIT ?) RETURNING rowid`,
            theirs,
            budget,
          )
          .toArray().length;
        removed += gone;
        budget -= gone;
      }
      const left =
        this.ctx.storage.sql
          .exec<{ left: number }>(
            `SELECT EXISTS (SELECT 1 FROM members WHERE ${theirsIn} ${kept})
               OR EXISTS (SELECT 1 FROM team_members WHERE ${theirsIn})
               OR EXISTS (SELECT 1 FROM collaborators WHERE ${theirsIn}) AS left`,
            theirs,
            theirs,
            theirs,
          )
          .one().left === 1;
      if (removed > 0) {
        const version = this.#bump();
        this.#audit(null, "principal.retire", {
          principals: page.gone,
          job: "restore",
          removed,
          acl_version: version,
        });
        this.#scheduleAudit();
      }
      if (left) {
        this.ctx.storage.sql.exec(
          "UPDATE org_meta SET reconcile_pending = ? WHERE id = 1",
          JSON.stringify(page),
        );
        return true;
      }
      this.ctx.storage.sql.exec(
        "UPDATE org_meta SET reconcile_cursor = ?, reconcile_pending = NULL WHERE id = 1",
        page.full && page.last !== null ? page.last : null,
      );
      return page.full;
    });
  }

  #owners(): number {
    return this.ctx.storage.sql
      .exec<{ n: number }>("SELECT count(*) AS n FROM members WHERE role = 'owner'")
      .one().n;
  }

  #bump(): number {
    return this.ctx.storage.sql
      .exec<{ v: number }>(
        "UPDATE org_meta SET acl_version = acl_version + 1 WHERE id = 1 RETURNING acl_version AS v",
      )
      .one().v;
  }

  #audit(actor: ChangeActor | null, action: string, details: Record<string, unknown>): void {
    this.ctx.storage.sql.exec(
      `INSERT INTO pending_audit (at, actor_id, action, target_id, details, request_id)
       VALUES (?, ?, ?, ?, ?, ?)`,
      this.#now(),
      actor?.principalId ?? null,
      action,
      // An account object is addressed by its account's id, so its name stands in for one whose
      // account is not recorded yet (a personal account's first environment, made by a workflow).
      this.#meta()?.account_id ?? (this.ctx.id.name as string),
      JSON.stringify(details),
      actor?.requestId ?? null,
    );
  }

  /** An earlier alarm (a retry already due) is kept, so frequent changes cannot postpone delivery. */
  #scheduleDelivery(change: AclChange): void {
    if (change.ok && change.changed) this.#scheduleAudit();
  }

  #scheduleAudit(): void {
    void this.#armBy(this.#now() + AUDIT_RETRY_MS);
  }
}

const RANK = `CASE tr.role ${REPO_ROLES.map((r, i) => `WHEN '${r}' THEN ${i}`).join(" ")} END`;

class TooMany extends Error {}

type MemberRecord = { id: string; role: OrgRole; at: number };

function changedMembers(rows: readonly AuditRow[]): string[] {
  const changed = new Set<string>();
  for (const row of rows) {
    if (!MEMBERSHIP_ACTIONS.has(row.action)) continue;
    const details = JSON.parse(row.details) as { user?: string; principals?: string[] };
    for (const id of details.principals ?? [details.user as string]) changed.add(id);
  }
  return [...changed];
}

const MEMBERSHIP_ACTIONS: ReadonlySet<string> = new Set([
  "org.member.set",
  "org.member.remove",
  "org.owner_handoff",
  "principal.retire",
]);

type AuditRow = {
  seq: number;
  at: number;
  actor_id: string | null;
  action: string;
  target_id: string;
  details: string;
  request_id: string | null;
};

const NOT_AN_ORG = {
  ok: false,
  code: "not_an_org",
  error: "The account is not an organization.",
} as const;

const FORBIDDEN = {
  ok: false,
  code: "forbidden",
  error: "Only an owner of the organization may change its members.",
} as const;

const NOT_RECORDED = {
  ok: false,
  code: "not_recorded",
  error: "The account has no access records yet.",
} as const;

const TOO_MANY = {
  ok: false,
  code: "too_many",
  error: `A repository of the account would have more than ${MAX_SNAPSHOT_ENTRIES} principals with access.`,
} as const;

const REPO_GONE = { ok: false, code: "repo_gone", error: "The repository was deleted." } as const;

const teamNotFound = (slug: string): AclChange => ({
  ok: false,
  code: "team_not_found",
  error: `No team ${slug} was found.`,
});

const PRINCIPAL_GONE = {
  ok: false,
  code: "principal_gone",
  error: "The user is being deleted.",
} as const;

const LAST_OWNER = {
  ok: false,
  code: "last_owner",
  error: "An organization keeps at least one owner.",
} as const;
