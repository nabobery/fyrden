/*
 * A repository's deployment environments and their deployment branch and tag
 * policies, kept in its account object beside its Actions secrets and
 * variables (an environment's own are there under its scope, see
 * `environmentScope`). Every change is one transaction with no await, so it
 * reads and writes one state; deleting an environment takes its patterns,
 * secrets and variables with it.
 */
import {
  type BranchPolicy,
  type DeploymentSubject,
  deploymentAllowed,
  environmentName,
  MAX_ENVIRONMENT_BRANCH_POLICIES,
  MAX_REPO_ENVIRONMENTS,
} from "@fyrden/domain";
import type { CiActor, CiFailure, CiHost, CiPage, CiResult } from "./ci-secrets.js";

/**
 * The scope of an environment's secrets and variables. Repository ids hold
 * no `:`, so the repository's environments are the scopes from
 * `environmentScopePrefix(repoId)` up to the next string after it.
 */
export const environmentScope = (repoId: string, key: string) => `env:${repoId}:${key}`;
export const environmentScopePrefix = (repoId: string) => `env:${repoId}:`;

export function parseEnvironmentScope(
  scope: string,
): { readonly repoId: string; readonly key: string } | undefined {
  if (!scope.startsWith("env:")) return undefined;
  const at = scope.indexOf(":", 4);
  if (at <= 4) return undefined;
  return { repoId: scope.slice(4, at), key: scope.slice(at + 1) };
}

export interface EnvironmentItem {
  readonly name: string;
  /** Unique in the account and never reused: GitHub's `id`. */
  readonly generation: number;
  readonly branchPolicy: BranchPolicy;
  readonly createdAt: number;
  readonly updatedAt: number;
}

/** A job's admission to its environment (`AccountEnvironments.admit`). */
export type EnvironmentAdmission =
  /** Its ref may not deploy there: the job fails. */
  | { readonly kind: "denied"; readonly name: string; readonly policy: BranchPolicy }
  /** It would make the repository's environment past `MAX_REPO_ENVIRONMENTS`: the job fails. */
  | { readonly kind: "full" }
  /**
   * It may run: in the environment of `generation`, or in none (null) when
   * the environment does not exist and the run may not make it.
   */
  | {
      readonly kind: "admitted";
      readonly key: string;
      readonly generation: number | null;
      readonly created: boolean;
      /**
       * Admitted only by GitHub's fallback for a protected-branches policy
       * while no branch is protected: the caller reads the protection again.
       */
      readonly byFallback?: true;
    };

export interface BranchPolicyItem {
  readonly id: number;
  readonly pattern: string;
  readonly kind: "branch" | "tag";
}

type PolicyRow = { id: number; pattern: string; kind: "branch" | "tag" };

type EnvironmentRow = {
  name: string;
  name_key: string;
  generation: number;
  branch_policy: BranchPolicy;
  created_at: number;
  updated_at: number;
};

const fail = (status: CiFailure["status"], code: string, error: string): CiFailure => ({
  ok: false,
  status,
  code,
  error,
});
const ok = <T>(value: T): CiResult<T> => ({ ok: true, value });

const REPO_GONE = fail(404, "repo_not_found", "The repository is not this account's any more.");
const INVALID_NAME = fail(
  422,
  "invalid_environment_name",
  "An environment name has 1 to 255 characters, no control characters or unpaired surrogates, no spaces at either end, and is not . or ..",
);
export const environmentNotFound = (name: string) =>
  fail(404, "environment_not_found", `No environment ${name} was found.`);
const policyNotFound = (id: number) =>
  fail(404, "branch_policy_not_found", `No deployment branch policy ${id} was found.`);
const NOT_CUSTOM = fail(
  404,
  "branch_policies_not_custom",
  "The environment's deployment_branch_policy does not have custom_branch_policies set: set it with PUT /repos/{owner}/{repo}/environments/{environment_name} first.",
);
const policyExists = (pattern: string, kind: string) =>
  fail(
    409,
    "branch_policy_exists",
    `The environment has a ${kind} name pattern ${pattern} already.`,
  );

const item = (r: EnvironmentRow): EnvironmentItem => ({
  name: r.name,
  generation: r.generation,
  branchPolicy: r.branch_policy,
  createdAt: r.created_at,
  updatedAt: r.updated_at,
});

/** In the caller's transaction or synchronous read: the environment of `key`, if it exists. */
export function environmentRow(
  sql: SqlStorage,
  repoId: string,
  key: string,
): EnvironmentRow | undefined {
  return sql
    .exec<EnvironmentRow>(
      `SELECT name, name_key, generation, branch_policy, created_at, updated_at
       FROM ci_environments WHERE repo_id = ? AND name_key = ?`,
      repoId,
      key,
    )
    .toArray()[0];
}

/**
 * In a transaction: deletes every environment of repository `repoId`, their
 * patterns, and every secret and variable under their scopes (a range of the
 * tables' primary key, so only those rows are visited).
 */
export function forgetEnvironments(sql: SqlStorage, repoId: string): void {
  const from = environmentScopePrefix(repoId);
  // `;` follows `:`, so [from, to) is every scope that starts with `from`.
  const to = `env:${repoId};`;
  sql.exec("DELETE FROM ci_secrets WHERE scope >= ? AND scope < ?", from, to);
  sql.exec("DELETE FROM ci_variables WHERE scope >= ? AND scope < ?", from, to);
  sql.exec("DELETE FROM ci_environment_refs WHERE repo_id = ?", repoId);
  sql.exec("DELETE FROM ci_environments WHERE repo_id = ?", repoId);
}

export class AccountEnvironments {
  constructor(private readonly host: CiHost) {}

  get #sql() {
    return this.host.storage.sql;
  }

  #refusal(repoId: string): CiFailure | undefined {
    return this.host.notHere(repoId) ? REPO_GONE : undefined;
  }

  list(repoId: string, page: number, perPage: number): CiResult<CiPage<EnvironmentItem>> {
    if (this.host.notHere(repoId)) return REPO_GONE;
    const total = this.#sql
      .exec<{ n: number }>("SELECT count(*) AS n FROM ci_environments WHERE repo_id = ?", repoId)
      .one().n;
    const rows = this.#sql
      .exec<EnvironmentRow>(
        `SELECT name, name_key, generation, branch_policy, created_at, updated_at
         FROM ci_environments WHERE repo_id = ? ORDER BY name_key LIMIT ? OFFSET ?`,
        repoId,
        perPage,
        (page - 1) * perPage,
      )
      .toArray();
    return ok({ total, items: rows.map(item) });
  }

  get(repoId: string, name: string): CiResult<EnvironmentItem> {
    if (this.host.notHere(repoId)) return REPO_GONE;
    const parsed = environmentName(name);
    const row = parsed && environmentRow(this.#sql, repoId, parsed.key);
    return row ? ok(item(row)) : environmentNotFound(name);
  }

  /**
   * Creates the environment (with policy `all` when none is given), or sets
   * its policy (kept when none is given): `created` tells which. Leaving
   * `custom` deletes its patterns, since no other policy reads them.
   */
  put(
    actor: CiActor,
    repoId: string,
    name: string,
    given: BranchPolicy | undefined,
  ): CiResult<{ created: boolean; environment: EnvironmentItem }> {
    const parsed = environmentName(name);
    if (!parsed) return INVALID_NAME;
    const answer = this.host.storage.transactionSync(
      (): CiResult<{ created: boolean; environment: EnvironmentItem }> => {
        const refused = this.#refusal(repoId);
        if (refused) return refused;
        const now = this.host.now();
        const existing = environmentRow(this.#sql, repoId, parsed.key);
        if (existing) {
          const branchPolicy = given ?? existing.branch_policy;
          this.#sql.exec(
            "UPDATE ci_environments SET branch_policy = ?, updated_at = ? WHERE repo_id = ? AND name_key = ?",
            branchPolicy,
            now,
            repoId,
            parsed.key,
          );
          if (branchPolicy !== "custom")
            this.#sql.exec(
              "DELETE FROM ci_environment_refs WHERE repo_id = ? AND name_key = ?",
              repoId,
              parsed.key,
            );
          this.host.audit(actor, "ci.environment.update", {
            repo_id: repoId,
            environment: existing.name,
            branch_policy: branchPolicy,
          });
          return ok({
            created: false,
            environment: item({ ...existing, branch_policy: branchPolicy, updated_at: now }),
          });
        }
        const made = this.#create(repoId, parsed, given ?? "all", now);
        if (!made.ok) return made;
        this.host.audit(actor, "ci.environment.create", {
          repo_id: repoId,
          environment: parsed.name,
          branch_policy: made.value.branchPolicy,
        });
        return ok({ created: true, environment: made.value });
      },
    );
    if (answer.ok) this.host.audited();
    return answer;
  }

  #create(
    repoId: string,
    parsed: { name: string; key: string },
    branchPolicy: BranchPolicy,
    now: number,
  ): CiResult<EnvironmentItem> {
    const count = this.#sql
      .exec<{ n: number }>("SELECT count(*) AS n FROM ci_environments WHERE repo_id = ?", repoId)
      .one().n;
    if (count >= MAX_REPO_ENVIRONMENTS)
      return fail(
        422,
        "too_many_environments",
        `A repository has ${MAX_REPO_ENVIRONMENTS} environments at most.`,
      );
    const generation = this.#sql
      .exec<{ last: number }>(
        `INSERT INTO ci_environment_generations (id, last) VALUES (1, 1)
         ON CONFLICT (id) DO UPDATE SET last = last + 1 RETURNING last`,
      )
      .one().last;
    this.#sql.exec(
      `INSERT INTO ci_environments (repo_id, name, name_key, generation, branch_policy, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      repoId,
      parsed.name,
      parsed.key,
      generation,
      branchPolicy,
      now,
      now,
    );
    return ok({ name: parsed.name, generation, branchPolicy, createdAt: now, updatedAt: now });
  }

  /**
   * Admits a job of `subject` to environment `name`, in one transaction: an
   * environment that does not exist is made first (policy `all`) when
   * `create`, within the quota; its policy is checked against the patterns
   * and the protection facts the caller read now.
   */
  admit(
    repoId: string,
    name: string,
    subject: DeploymentSubject,
    protection: { readonly protectedBranch: boolean; readonly anyProtected: boolean },
    create: boolean,
  ): CiResult<EnvironmentAdmission> {
    const parsed = environmentName(name);
    if (!parsed) return INVALID_NAME;
    const answer = this.host.storage.transactionSync((): CiResult<EnvironmentAdmission> => {
      const refused = this.#refusal(repoId);
      if (refused) return refused;
      const existing = environmentRow(this.#sql, repoId, parsed.key);
      if (!existing) {
        if (!create)
          return ok({ kind: "admitted", key: parsed.key, generation: null, created: false });
        const made = this.#create(repoId, parsed, "all", this.host.now());
        if (!made.ok) return made.code === "too_many_environments" ? ok({ kind: "full" }) : made;
        this.host.audit(null, "ci.environment.create", {
          repo_id: repoId,
          environment: parsed.name,
          branch_policy: "all",
          by: "workflow",
        });
        return ok({
          kind: "admitted",
          key: parsed.key,
          generation: made.value.generation,
          created: true,
        });
      }
      const patterns = this.#sql
        .exec<{ pattern: string; kind: "branch" | "tag" }>(
          "SELECT pattern, kind FROM ci_environment_refs WHERE repo_id = ? AND name_key = ?",
          repoId,
          parsed.key,
        )
        .toArray();
      if (!deploymentAllowed(existing.branch_policy, subject, { patterns, ...protection }))
        return ok({ kind: "denied", name: existing.name, policy: existing.branch_policy });
      const byFallback =
        existing.branch_policy === "protected" &&
        subject.kind === "branch" &&
        !protection.anyProtected;
      return ok({
        kind: "admitted",
        key: parsed.key,
        generation: existing.generation,
        created: false,
        ...(byFallback && { byFallback: true as const }),
      });
    });
    if (answer.ok && answer.value.kind === "admitted" && answer.value.created) this.host.audited();
    return answer;
  }

  /** The generation of environment `name` now, or null when it does not exist. */
  generation(repoId: string, name: string): number | null {
    const parsed = environmentName(name);
    return (parsed && environmentRow(this.#sql, repoId, parsed.key)?.generation) ?? null;
  }

  /** Deletes the environment with its patterns, secrets and variables, in one transaction. */
  remove(actor: CiActor, repoId: string, name: string): CiResult<null> {
    const parsed = environmentName(name);
    if (!parsed) return environmentNotFound(name);
    const answer = this.host.storage.transactionSync((): CiResult<null> => {
      const refused = this.#refusal(repoId);
      if (refused) return refused;
      const existing = environmentRow(this.#sql, repoId, parsed.key);
      if (!existing) return environmentNotFound(name);
      const scope = environmentScope(repoId, parsed.key);
      const secrets = this.#sql.exec("DELETE FROM ci_secrets WHERE scope = ?", scope).rowsWritten;
      const variables = this.#sql.exec(
        "DELETE FROM ci_variables WHERE scope = ?",
        scope,
      ).rowsWritten;
      this.#sql.exec(
        "DELETE FROM ci_environment_refs WHERE repo_id = ? AND name_key = ?",
        repoId,
        parsed.key,
      );
      this.#sql.exec(
        "DELETE FROM ci_environments WHERE repo_id = ? AND name_key = ?",
        repoId,
        parsed.key,
      );
      this.host.audit(actor, "ci.environment.delete", {
        repo_id: repoId,
        environment: existing.name,
        secrets,
        variables,
      });
      return ok(null);
    });
    if (answer.ok) this.host.audited();
    return answer;
  }

  #custom(repoId: string, name: string): CiResult<EnvironmentRow> {
    const refused = this.#refusal(repoId);
    if (refused) return refused;
    const parsed = environmentName(name);
    const row = parsed && environmentRow(this.#sql, repoId, parsed.key);
    if (!row) return environmentNotFound(name);
    return row.branch_policy === "custom" ? ok(row) : NOT_CUSTOM;
  }

  policies(
    repoId: string,
    name: string,
    page: number,
    perPage: number,
  ): CiResult<CiPage<BranchPolicyItem>> {
    const env = this.#custom(repoId, name);
    if (!env.ok) return env;
    const total = this.#sql
      .exec<{ n: number }>(
        "SELECT count(*) AS n FROM ci_environment_refs WHERE repo_id = ? AND name_key = ?",
        repoId,
        env.value.name_key,
      )
      .one().n;
    const items = this.#sql
      .exec<PolicyRow>(
        `SELECT id, pattern, kind FROM ci_environment_refs WHERE repo_id = ? AND name_key = ?
         ORDER BY id LIMIT ? OFFSET ?`,
        repoId,
        env.value.name_key,
        perPage,
        (page - 1) * perPage,
      )
      .toArray();
    return ok({ total, items });
  }

  policy(repoId: string, name: string, id: number): CiResult<BranchPolicyItem> {
    const env = this.#custom(repoId, name);
    if (!env.ok) return env;
    return this.#policyRow(repoId, env.value.name_key, id);
  }

  #policyRow(repoId: string, key: string, id: number): CiResult<BranchPolicyItem> {
    const row = this.#sql
      .exec<PolicyRow>(
        "SELECT id, pattern, kind FROM ci_environment_refs WHERE id = ? AND repo_id = ? AND name_key = ?",
        id,
        repoId,
        key,
      )
      .toArray()[0];
    return row ? ok(row) : policyNotFound(id);
  }

  #taken(repoId: string, key: string, kind: string, pattern: string, except?: number): boolean {
    return (
      this.#sql
        .exec(
          `SELECT 1 FROM ci_environment_refs
           WHERE repo_id = ? AND name_key = ? AND kind = ? AND pattern = ? AND id IS NOT ?`,
          repoId,
          key,
          kind,
          pattern,
          except ?? null,
        )
        .toArray().length > 0
    );
  }

  createPolicy(
    actor: CiActor,
    repoId: string,
    name: string,
    pattern: string,
    kind: "branch" | "tag",
  ): CiResult<BranchPolicyItem> {
    const answer = this.host.storage.transactionSync((): CiResult<BranchPolicyItem> => {
      const env = this.#custom(repoId, name);
      if (!env.ok) return env;
      const key = env.value.name_key;
      if (this.#taken(repoId, key, kind, pattern)) return policyExists(pattern, kind);
      const count = this.#sql
        .exec<{ n: number }>(
          "SELECT count(*) AS n FROM ci_environment_refs WHERE repo_id = ? AND name_key = ?",
          repoId,
          key,
        )
        .one().n;
      if (count >= MAX_ENVIRONMENT_BRANCH_POLICIES)
        return fail(
          422,
          "too_many_branch_policies",
          `An environment has ${MAX_ENVIRONMENT_BRANCH_POLICIES} branch and tag name patterns at most.`,
        );
      const id = this.#sql
        .exec<{ id: number }>(
          `INSERT INTO ci_environment_refs (repo_id, name_key, pattern, kind)
           VALUES (?, ?, ?, ?) RETURNING id`,
          repoId,
          key,
          pattern,
          kind,
        )
        .one().id;
      this.host.audit(actor, "ci.environment.branch_policy.create", {
        repo_id: repoId,
        environment: env.value.name,
        id,
        pattern,
        kind,
      });
      return ok({ id, pattern, kind });
    });
    if (answer.ok) this.host.audited();
    return answer;
  }

  updatePolicy(
    actor: CiActor,
    repoId: string,
    name: string,
    id: number,
    pattern: string,
  ): CiResult<BranchPolicyItem> {
    const answer = this.host.storage.transactionSync((): CiResult<BranchPolicyItem> => {
      const env = this.#custom(repoId, name);
      if (!env.ok) return env;
      const key = env.value.name_key;
      const row = this.#policyRow(repoId, key, id);
      if (!row.ok) return row;
      if (this.#taken(repoId, key, row.value.kind, pattern, id))
        return policyExists(pattern, row.value.kind);
      this.#sql.exec("UPDATE ci_environment_refs SET pattern = ? WHERE id = ?", pattern, id);
      this.host.audit(actor, "ci.environment.branch_policy.update", {
        repo_id: repoId,
        environment: env.value.name,
        id,
        pattern,
      });
      return ok({ ...row.value, pattern });
    });
    if (answer.ok) this.host.audited();
    return answer;
  }

  removePolicy(actor: CiActor, repoId: string, name: string, id: number): CiResult<null> {
    const answer = this.host.storage.transactionSync((): CiResult<null> => {
      const env = this.#custom(repoId, name);
      if (!env.ok) return env;
      const gone = this.#sql.exec(
        "DELETE FROM ci_environment_refs WHERE id = ? AND repo_id = ? AND name_key = ?",
        id,
        repoId,
        env.value.name_key,
      ).rowsWritten;
      if (gone === 0) return policyNotFound(id);
      this.host.audit(actor, "ci.environment.branch_policy.delete", {
        repo_id: repoId,
        environment: env.value.name,
        id,
      });
      return ok(null);
    });
    if (answer.ok) this.host.audited();
    return answer;
  }
}
