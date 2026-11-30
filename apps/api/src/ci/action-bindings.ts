import type { Metrics } from "@fyrden/adapters-cloudflare/obs";
import type { ActionsAccessLevel } from "@fyrden/domain";
import {
  type ActionBinding,
  type ActionOutcome,
  type ActionPair,
  bindingCandidates,
  decideAction,
  pairPriced,
  type ResolutionRun,
  storedAction,
  type TaskActions,
} from "@fyrden/domain/ci";
import { NOT_TRANSFERRING } from "../repos/directory.js";
import { dedicatedTo } from "../runner/access.js";
import { clock } from "../services.js";

export const MAX_ACTION_BINDINGS_PER_REPO = 256;

export interface BindingsRead {
  /** Each pair's binding, keyed `owner/name` as `actionPairs` gives them. */
  readonly bindings: ReadonlyMap<string, ActionBinding>;
  /** The runner is limited to the run's repository alone. */
  readonly runnerDedicated: boolean;
}

export const pairKey = (pair: Pick<ActionPair, "owner" | "name">) => `${pair.owner}/${pair.name}`;

const pairOwner = (alias: string) => `json_extract(${alias}.value, '$[0]')`;
const pairName = (alias: string) => `json_extract(${alias}.value, '$[1]')`;

// A pair binds by the repository's current handle and name, never through a redirect.
const READABLE_REPOSITORY = `(SELECT repos.id FROM repos JOIN principals o ON o.id = repos.owner_id
  WHERE repos.owner_id = ?2 AND o.handle = ${pairOwner("p")} COLLATE NOCASE
    AND repos.name = ${pairName("p")} COLLATE NOCASE
    AND repos.state <> 'deleted' AND repos.state = 'active' AND ${NOT_TRANSFERRING}
    AND (repos.id = ?1 OR (repos.actions_access = 'user' AND o.type = 'user')
      OR (repos.actions_access = 'organization' AND o.type = 'org')))`;

// Security: no binding while a repository of the account at the pair is being deleted or moved,
// as a transfer may yet fail: binding github.com then would pin the consumer to whoever holds the
// name there, while the repository stays here.
const NO_REPOSITORY_CHANGING = `NOT EXISTS (SELECT 1 FROM repos JOIN principals o ON o.id = repos.owner_id
  WHERE repos.owner_id = ?2 AND o.handle = ${pairOwner("p")} COLLATE NOCASE
    AND repos.name = ${pairName("p")} COLLATE NOCASE AND repos.state <> 'deleted'
    AND (repos.state = 'deleting' OR NOT ${NOT_TRANSFERRING}))`;

// Data integrity: a binding is written only while the consumer ?1 is live, owned by the account
// ?2 and has the last transfer ?5 the offer read, so an offer that checked ownership before a
// transfer or deletion writes nothing after it.
const CONSUMER_AS_READ = `EXISTS (SELECT 1 FROM repos WHERE repos.id = ?1 AND repos.state = 'active'
    AND repos.owner_id = ?2 AND ${NOT_TRANSFERRING}
    AND (SELECT t.transfer_id FROM repo_transfers t WHERE t.repo_id = repos.id) IS ?5)`;

// All or nothing: the consumer's rows for other pairs plus every candidate of this job fit the limit.
const WITHIN_LIMIT = `(SELECT count(*) FROM ci_action_bindings b WHERE b.consumer_repo_id = ?1
    AND NOT EXISTS (SELECT 1 FROM json_each(?3) q
      WHERE b.owner = ${pairOwner("q")} AND b.name = ${pairName("q")}))
  + json_array_length(?3) <= ${MAX_ACTION_BINDINGS_PER_REPO}`;

// A CASE, not an AND: SQLite may hoist an uncorrelated AND term (the limit) above the loop, and a
// job whose pairs are all bound must read only their primary keys.
const NOT_BOUND_YET = `NOT EXISTS (SELECT 1 FROM ci_action_bindings b WHERE b.consumer_repo_id = ?1
    AND b.owner = ${pairOwner("p")} AND b.name = ${pairName("p")})`;

type BindingRow = {
  pair_owner: string;
  pair_name: string;
  bound: number;
  repo_id: string | null;
  found: number;
  state: "active" | "deleting" | "deleted" | null;
  owner_id: string | null;
  owner_handle: string | null;
  owner_type: "user" | "org" | null;
  repo_name: string | null;
  actions_access: ActionsAccessLevel | null;
  transfer_id: string | null;
  transfer_step: string | null;
  repository_changing: number;
};

function bindingOf(row: BindingRow | undefined): ActionBinding {
  if (!row?.bound) return { kind: "none", repositoryChanging: row?.repository_changing === 1 };
  if (row.repo_id === null) return { kind: "github" };
  if (!row.found) return { kind: "repo", repoId: row.repo_id };
  return {
    kind: "repo",
    repoId: row.repo_id,
    repository: {
      state: row.state ?? "deleted",
      ownerId: row.owner_id ?? "",
      ownerHandle: row.owner_handle ?? "",
      ownerType: row.owner_type ?? "user",
      name: row.repo_name ?? "",
      actionsAccess: row.actions_access ?? "none",
      transferring:
        row.transfer_step !== null &&
        row.transfer_step !== "done" &&
        row.transfer_step !== "failed",
      lastTransfer: row.transfer_id,
    },
  };
}

/**
 * Binds this job's candidate pairs that the consumer has not bound yet, then reads every pair's
 * binding with its bound repository as the directory has it now, and the runner's scope, in one
 * batch (one transaction): concurrent first resolutions write once and read the same rows.
 * A fork run, a run of a former owner and a run with new bindings off write nothing.
 */
export async function bindAndRead(
  env: Env,
  input: {
    run: ResolutionRun;
    /** The consumer's last transfer id as the offer read it; null when it was never transferred. */
    consumerLastTransfer: string | null;
    runnerId: number;
    metrics?: Metrics;
  },
  pairs: readonly ActionPair[],
): Promise<BindingsRead> {
  const { run } = input;
  const db = env.DIRECTORY.withSession("first-primary");
  const all = JSON.stringify(pairs.map((p) => [p.owner, p.name]));
  const candidates = bindingCandidates(pairs, run);
  const statements: D1PreparedStatement[] = [];
  if (candidates.length > 0) {
    statements.push(
      db
        .prepare(
          `INSERT INTO ci_action_bindings (consumer_repo_id, owner, name, repo_id, bound_at)
           SELECT ?1, ${pairOwner("p")}, ${pairName("p")}, ${READABLE_REPOSITORY}, ?4
           FROM json_each(?3) p
           WHERE CASE WHEN ${NOT_BOUND_YET} THEN ${CONSUMER_AS_READ} AND ${WITHIN_LIMIT}
             AND ${NO_REPOSITORY_CHANGING} ELSE 0 END
           ON CONFLICT DO NOTHING`,
        )
        .bind(
          run.runRepoId,
          run.accountId,
          JSON.stringify(candidates.map((p) => [p.owner, p.name])),
          clock(),
          input.consumerLastTransfer,
        ),
    );
  }
  statements.push(
    db
      .prepare(
        `SELECT ${pairOwner("p")} AS pair_owner, ${pairName("p")} AS pair_name,
           b.consumer_repo_id IS NOT NULL AS bound, b.repo_id, r.id IS NOT NULL AS found,
           r.state, r.owner_id, o.handle AS owner_handle, o.type AS owner_type,
           r.name AS repo_name, r.actions_access, t.transfer_id, t.step AS transfer_step,
           CASE WHEN b.consumer_repo_id IS NULL THEN NOT ${NO_REPOSITORY_CHANGING} ELSE 0 END
             AS repository_changing
         FROM json_each(?3) p
         LEFT JOIN ci_action_bindings b ON b.consumer_repo_id = ?1
           AND b.owner = ${pairOwner("p")} AND b.name = ${pairName("p")}
         LEFT JOIN repos r ON r.id = b.repo_id
         LEFT JOIN principals o ON o.id = r.owner_id
         LEFT JOIN repo_transfers t ON t.repo_id = r.id`,
      )
      .bind(run.runRepoId, run.accountId, all),
    db
      .prepare(
        `SELECT EXISTS (SELECT 1 FROM ci_runners r
           WHERE r.id = ?1 AND r.account_id = ?2 AND ${dedicatedTo("r", "?3")}) AS dedicated`,
      )
      .bind(input.runnerId, run.accountId, run.runRepoId),
  );
  input.metrics?.count(
    "d1.query",
    { db: "directory", op: "ci_action_bindings" },
    statements.length,
  );
  const results = await db.batch(statements);
  const rows = new Map(
    ((results.at(-2)?.results ?? []) as BindingRow[]).map((row) => [
      pairKey({ owner: row.pair_owner, name: row.pair_name }),
      row,
    ]),
  );
  const scope = results.at(-1)?.results[0] as { dedicated: number } | undefined;
  return {
    bindings: new Map(pairs.map((p) => [pairKey(p), bindingOf(rows.get(pairKey(p)))])),
    runnerDedicated: scope?.dedicated === 1,
  };
}

/**
 * The deployment's forge action settings: `FYRDEN_CI_FORGE_ACTIONS` makes new bindings unset,
 * empty or `on`, and any other value stops them (unbound pairs go to github.com unbound);
 * `FYRDEN_CI_FORGE_ACTIONS_DELIVERY`
 * `off` stops every forge action from being delivered and its grant minted, bindings kept (on
 * by default).
 */
export function forgeActionsSettings(env: object): { bind: boolean; deliver: boolean } {
  const vars = env as {
    FYRDEN_CI_FORGE_ACTIONS?: unknown;
    FYRDEN_CI_FORGE_ACTIONS_DELIVERY?: unknown;
  };
  return {
    bind:
      vars.FYRDEN_CI_FORGE_ACTIONS === undefined ||
      vars.FYRDEN_CI_FORGE_ACTIONS === "" ||
      vars.FYRDEN_CI_FORGE_ACTIONS === "on",
    deliver: vars.FYRDEN_CI_FORGE_ACTIONS_DELIVERY !== "off",
  };
}

/**
 * Where a job's short-form pairs resolve for this offer: `wait` when one may be delivered only
 * by a runner limited to the run's repository alone and this runner is not. Without the
 * runner's `origin` no forge URL can be written: nothing is bound, a pair bound to a repository
 * here is `no_origin`, and an unbound pair goes to github.com unbound, as with new bindings off.
 */
export async function resolveActions(
  env: Env,
  input: {
    settings: { readonly bind: boolean; readonly deliver: boolean };
    run: Omit<ResolutionRun, "forgeActions">;
    consumerLastTransfer: string | null;
    runnerId: number;
    origin: string | undefined;
    /** The `owner/name@ref` entries the job's reservation priced. */
    priced: ReadonlySet<string>;
    metrics?: Metrics;
  },
  pairs: readonly ActionPair[],
): Promise<TaskActions | "wait"> {
  const origin = input.origin ?? "";
  if (pairs.length === 0) return { origin, steps: {} };
  const { settings } = input;
  const run: ResolutionRun = {
    ...input.run,
    forgeActions: settings.bind && input.origin !== undefined,
  };
  const read = await bindAndRead(
    env,
    {
      run,
      consumerLastTransfer: input.consumerLastTransfer,
      runnerId: input.runnerId,
      ...(input.metrics && { metrics: input.metrics }),
    },
    pairs,
  );
  const outcomes = pairs.map((pair): [string, ActionOutcome] => {
    const outcome = decideAction(pair, read.bindings.get(pairKey(pair)) ?? { kind: "none" }, {
      ...run,
      deliveryStopped: !settings.deliver,
      runnerDedicated: read.runnerDedicated,
      originUnknown: input.origin === undefined,
    });
    // An unpriced forge pair fails before any hold, so it is never waited for.
    const unpriced =
      (outcome.kind === "local" || outcome.kind === "wait") && !pairPriced(pair, input.priced);
    return [pairKey(pair), unpriced ? { kind: "unavailable", reason: "not_priced" } : outcome];
  });
  const failing = outcomes.some(([, outcome]) => outcome.kind === "unavailable");
  if (!failing && outcomes.some(([, outcome]) => outcome.kind === "wait")) return "wait";
  // A job that fails on one pair fails on any runner: a pair that would need a runner limited to
  // the repository is left out, so its failure is the other pair's.
  return {
    origin,
    steps: Object.fromEntries(
      outcomes.flatMap(([pair, outcome]) =>
        outcome.kind === "wait" ? [] : [[pair, storedAction(outcome)]],
      ),
    ),
  };
}
