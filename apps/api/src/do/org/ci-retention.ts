/*
 * How long an account's CI runs are kept: the organization's value (scope
 * `org`) and each repository's (scope: its id), each at most the level
 * above it when set. A value is read when a run is created, never after
 * (the run keeps it); one above a ceiling lowered since is clamped where it
 * is used and never rewritten. A repository's value goes with it when it
 * leaves the account (`AccountCi.forgetRepo`).
 */
import {
  effectiveRetentionDays,
  MIN_RETENTION_DAYS,
  type RetentionLevels,
  retentionCeiling,
} from "@fyrden/domain";
import { type CiActor, type CiFailure, type CiResult, ORG_SCOPE } from "./ci-secrets.js";

export interface RetentionHost {
  readonly storage: DurableObjectStorage;
  readonly env: Env;
  now(): number;
  account(): { readonly id: string; readonly kind: "org" | "user" } | undefined;
  notHere(repoId: string): boolean;
  /** The deployment's value now (`FYRDEN_CI_RUN_RETENTION_DAYS`). */
  deploymentDays(): number;
  /**
   * In a change's transaction: moves the ACL version, so repositories pull
   * the snapshot that carries the values again; undefined before the
   * account is recorded.
   */
  bumpAcl(): { readonly epochGen: number; readonly version: number } | undefined;
  audit(actor: CiActor | null, action: string, details: Record<string, unknown>): void;
  audited(): void;
}

export interface RetentionSetting {
  /** The days a run created now is kept: the level's value clamped to the levels above, or theirs. */
  readonly days: number;
  /** The most the level may set. */
  readonly maximum: number;
  /** Whether the level sets nothing and takes the levels' above. */
  readonly inherited: boolean;
  /** The ACL version a change moved to, for its repositories to be told; absent when nothing changed. */
  readonly acl?: { readonly epochGen: number; readonly version: number };
}

export type RetentionLevelsFor = { readonly org: number | null; readonly repo: number | null };

const fail = (status: CiFailure["status"], code: string, error: string): CiFailure => ({
  ok: false,
  status,
  code,
  error,
});
const ok = <T>(value: T): CiResult<T> => ({ ok: true, value });

const NOT_AN_ORG = fail(404, "not_an_org", "The account is not an organization.");
const REPO_GONE = fail(404, "repo_not_found", "The repository is not this account's any more.");
const REPO_CHANGED = fail(
  409,
  "repository_changed",
  "The repository moved or was deleted while the change was being made; send it again.",
);

export class AccountRetention {
  constructor(private readonly host: RetentionHost) {}

  #stored(scope: string): number | null {
    return (
      this.host.storage.sql
        .exec<{ days: number }>("SELECT days FROM ci_retention WHERE scope = ?", scope)
        .toArray()[0]?.days ?? null
    );
  }

  #epoch(repoId: string): number {
    return (
      this.host.storage.sql
        .exec<{ epoch: number }>("SELECT epoch FROM ci_repo_epochs WHERE repo_id = ?", repoId)
        .toArray()[0]?.epoch ?? 0
    );
  }

  /** What each level sets for a run of `repoId` (`org` null for a user's namespace). */
  #levels(repoId: string | null): RetentionLevels {
    const org = this.host.account()?.kind === "org" ? this.#stored(ORG_SCOPE) : null;
    return {
      deployment: this.host.deploymentDays(),
      org,
      repo: repoId === null ? null : this.#stored(repoId),
    };
  }

  /**
   * Why `scope` may not be read or written: the organization's of a user's
   * namespace, or a repository the account does not hold, by its tombstones
   * and the directory (an active repository of the account). The CI epoch
   * read before the lookup goes with the answer, for the write's fence.
   */
  async #refusal(scope: string): Promise<CiFailure | { readonly epoch: number | null }> {
    const account = this.host.account();
    if (scope === ORG_SCOPE) return account?.kind === "org" ? { epoch: null } : NOT_AN_ORG;
    if (!account || this.host.notHere(scope)) return REPO_GONE;
    const epoch = this.#epoch(scope);
    const row = await this.host.env.DIRECTORY.withSession("first-primary")
      .prepare("SELECT 1 AS held FROM repos WHERE id = ? AND owner_id = ? AND state = 'active'")
      .bind(scope, account.id)
      .first<{ held: number }>();
    if (!row || this.host.notHere(scope)) return REPO_GONE;
    return { epoch };
  }

  /** In the write's transaction: why it may not land (the repository moved or went meanwhile). */
  #moved(scope: string, epoch: number | null): CiFailure | undefined {
    if (epoch === null) return undefined;
    if (this.host.notHere(scope)) return REPO_GONE;
    return this.#epoch(scope) === epoch ? undefined : REPO_CHANGED;
  }

  #setting(scope: string): RetentionSetting {
    const repoId = scope === ORG_SCOPE ? null : scope;
    const levels = this.#levels(repoId);
    const level = repoId === null ? "org" : "repo";
    const own = repoId === null ? levels.org : levels.repo;
    return {
      days: effectiveRetentionDays(levels),
      maximum: retentionCeiling(level, levels),
      inherited: own === null,
    };
  }

  /** The retention of `scope` (`org`, or a repository id of the account). */
  async get(scope: string): Promise<CiResult<RetentionSetting>> {
    const refused = await this.#refusal(scope);
    if ("ok" in refused) return refused;
    return ok(this.#setting(scope));
  }

  /**
   * Sets `scope`'s value: a whole number of days from the minimum to its
   * ceiling now (the deployment's value for the organization, the
   * organization's effective value for a repository), else 422
   * `invalid_retention` naming the range.
   */
  async set(actor: CiActor, scope: string, days: number): Promise<CiResult<RetentionSetting>> {
    const refused = await this.#refusal(scope);
    if ("ok" in refused) return refused;
    const answer = this.host.storage.transactionSync((): CiResult<RetentionSetting> => {
      const moved = this.#moved(scope, refused.epoch);
      if (moved) return moved;
      const level = scope === ORG_SCOPE ? "org" : "repo";
      const maximum = retentionCeiling(level, this.#levels(level === "org" ? null : scope));
      if (!Number.isSafeInteger(days) || days < MIN_RETENTION_DAYS || days > maximum)
        return fail(
          422,
          "invalid_retention",
          `The retention must be a whole number of days from ${MIN_RETENTION_DAYS} to ${maximum}: ${
            level === "repo" && this.host.account()?.kind === "org"
              ? "the organization and the deployment allow at most"
              : "the deployment keeps runs at most"
          } ${maximum} days.`,
        );
      this.host.storage.sql.exec(
        `INSERT INTO ci_retention (scope, days, updated_at) VALUES (?, ?, ?)
         ON CONFLICT (scope) DO UPDATE SET days = excluded.days, updated_at = excluded.updated_at`,
        scope,
        days,
        this.host.now(),
      );
      this.host.audit(actor, "ci.retention.set", { scope, days });
      const acl = this.host.bumpAcl();
      return ok({ ...this.#setting(scope), ...(acl && { acl }) });
    });
    if (answer.ok) this.host.audited();
    return answer;
  }

  /** Clears `scope`'s value, so it takes the levels' above again; clearing none changes nothing. */
  async clear(actor: CiActor, scope: string): Promise<CiResult<RetentionSetting>> {
    const refused = await this.#refusal(scope);
    if ("ok" in refused) return refused;
    let changed = false;
    const answer = this.host.storage.transactionSync((): CiResult<RetentionSetting> => {
      const moved = this.#moved(scope, refused.epoch);
      if (moved) return moved;
      changed =
        this.host.storage.sql.exec("DELETE FROM ci_retention WHERE scope = ?", scope).rowsWritten >
        0;
      if (!changed) return ok(this.#setting(scope));
      this.host.audit(actor, "ci.retention.clear", { scope });
      const acl = this.host.bumpAcl();
      return ok({ ...this.#setting(scope), ...(acl && { acl }) });
    });
    if (changed) this.host.audited();
    return answer;
  }

  /** What the organization and repository `repoId` set, read with no check (the ACL snapshot's). */
  levelsFor(repoId: string): RetentionLevelsFor {
    const { org, repo } = this.#levels(repoId);
    return { org, repo };
  }

  /**
   * What the organization and repository `repoId` set, for a run created
   * now: the run computes its own value with the deployment's. Refused for
   * a repository the account does not hold; an account never recorded sets
   * nothing.
   */
  async forRun(repoId: string): Promise<CiResult<RetentionLevelsFor>> {
    if (!this.host.account())
      return this.host.notHere(repoId) ? REPO_GONE : ok({ org: null, repo: null });
    const refused = await this.#refusal(repoId);
    if ("ok" in refused) return refused;
    const { org, repo } = this.#levels(repoId);
    return ok({ org, repo });
  }
}
