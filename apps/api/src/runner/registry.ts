// Self-hosted runners in the D1 directory: registration tokens, runners and
// their credentials (each stored as its SHA-256 only).

import type { Metrics } from "@fyrden/adapters-cloudflare/obs";
import { CI_TODAY, servingRunners } from "../ci/budget.js";
import {
  accessFields,
  accessJson,
  clearAccess,
  dedicatedTo,
  listedRepos,
  mayTake,
  ownsAll,
  type RunnerAccess,
  type RunnerActor,
  serves,
  storedRepos,
  tookItsTask,
} from "./access.js";

export interface AuthenticatedRunner {
  readonly id: number;
  readonly uuid: string;
  readonly accountId: string;
  readonly name: string;
  readonly version: string;
  readonly labels: readonly string[];
  readonly ephemeral: boolean;
  /** An ephemeral runner whose task ended: it may only report on that task until its end. */
  readonly spent: boolean;
  /** An ephemeral runner that was assigned its one task. */
  readonly tookTask: boolean;
}

export interface ListedRunner {
  readonly id: number;
  readonly name: string;
  readonly labels: string[];
  readonly version: string;
  readonly ephemeral: boolean;
  readonly createdAt: number;
  readonly declaredAt: number | null;
  readonly revokedAt: number | null;
  readonly revokedReason: RevokedReason | null;
  readonly access: RunnerAccess;
  readonly selectedCount: number;
  readonly taskAssignedAt: number | null;
}

/** Why a runner was revoked: deleted by an owner, polling past its budget, past the fleet's cap, or spent. */
export type RevokedReason = "deleted" | "poll_rate" | "fleet_cap" | "spent";

/**
 * A deployment's limit on runners: at most `cap` may serve, each polling at
 * most `pollBudget` times a UTC day (D1's).
 */
export interface FleetLimit {
  readonly cap: number;
  readonly pollBudget: number;
}

interface AccessRow {
  repository_access: "all" | "selected";
  allows_public: number;
  allows_forks: number;
  task_assigned_at: number | null;
  selected_count: number;
}

interface RunnerRow {
  id: number;
  uuid: string;
  account_id: string;
  token_hash: string;
  name: string;
  version: string;
  labels: string;
  ephemeral: number;
  created_at: number;
  declared_at: number | null;
  revoked_at: number | null;
  revoked_reason: RevokedReason | null;
  expires_at: number | null;
}

const count = (metrics: Metrics | undefined, op: string) =>
  metrics?.count("d1.query", { db: "directory", op });

/**
 * Records a registration token (by its hash) that registers one runner for
 * `accountId` until `expiresAt`, with `access`, and audits it. False when
 * the account does not own one of the selected repositories.
 */
export async function createRegistration(
  db: D1Database,
  registration: {
    tokenHash: string;
    accountId: string;
    createdBy: string;
    now: number;
    expiresAt: number;
    access: RunnerAccess;
    selectedRepos: readonly string[];
    requestId: string;
  },
  metrics?: Metrics,
): Promise<boolean> {
  count(metrics, "runner_registration_create");
  const { access } = registration;
  const selected = JSON.stringify(registration.selectedRepos);
  const [made] = await db.batch([
    db
      .prepare(
        `INSERT INTO ci_runner_registrations (token_hash, account_id, created_by, created_at,
           expires_at, repository_access, selected_repos, allows_public, allows_forks)
         SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9 WHERE ${ownsAll("?2", "?7")}`,
      )
      .bind(
        registration.tokenHash,
        registration.accountId,
        registration.createdBy,
        registration.now,
        registration.expiresAt,
        access.repositoryAccess,
        selected,
        access.allowsPublic ? 1 : 0,
        access.allowsForks ? 1 : 0,
      ),
    // changes() is the insert's, run just before on the same connection.
    db
      .prepare(
        `INSERT INTO audit_log (at, actor_id, act_chain, action, target_id, details, request_id)
         SELECT ?1, ?2, NULL, 'ci.runner.registration.create', ?3, ?4, ?5 WHERE changes() > 0`,
      )
      .bind(
        registration.now,
        registration.createdBy,
        registration.accountId,
        JSON.stringify({
          ...accessJson(access),
          selected_repository_ids: registration.selectedRepos,
          expires_at: registration.expiresAt,
        }),
        registration.requestId,
      ),
  ]);
  return (made?.meta.changes ?? 0) > 0;
}

/**
 * Cancels the account's unused registration tokens still good at `now`, and
 * audits how many (none: no row). Consumed with no nonce, a token registers
 * nothing, whatever another isolate's clock says, and nothing gives it back.
 */
export async function cancelRegistrations(
  db: D1Database,
  cancel: { accountId: string; now: number; actor: RunnerActor },
  metrics?: Metrics,
): Promise<number> {
  count(metrics, "runner_registration_cancel");
  const unused = "account_id = ?1 AND consumed_at IS NULL AND expires_at > ?2";
  const [, cancelled] = await db.batch([
    db
      .prepare(
        `INSERT INTO audit_log (at, actor_id, act_chain, action, target_id, details, request_id)
         SELECT ?2, ?3, NULL, 'ci.runner.registration.cancel', ?1,
           json_object('cancelled', count(*)), ?4
         FROM ci_runner_registrations WHERE ${unused} HAVING count(*) > 0`,
      )
      .bind(cancel.accountId, cancel.now, cancel.actor.principalId, cancel.actor.requestId),
    db
      .prepare(`UPDATE ci_runner_registrations SET consumed_at = ?2 WHERE ${unused}`)
      .bind(cancel.accountId, cancel.now),
  ]);
  return cancelled?.meta.changes ?? 0;
}

/**
 * SQL summing today's polls (D1's day) of runners that no longer serve:
 * revoked ones, through their poll-day index, and ephemeral ones past
 * their end at `now` that the cron has not stamped yet, a range of the
 * live-runner index.
 */
function spentPolls(now: string): string {
  return `((SELECT coalesce(sum(poll_used), 0) FROM ci_runners INDEXED BY ci_runners_polls
      WHERE revoked_at IS NOT NULL AND poll_day = ${CI_TODAY})
    + (SELECT coalesce(sum(poll_used), 0) FROM ci_runners INDEXED BY ci_runners_live
      WHERE revoked_at IS NULL AND expires_at <= ${now} AND poll_day = ${CI_TODAY}))`;
}

/**
 * SQL true while one more runner fits the fleet (`f`, its state; `cap`
 * and `budget` SQL): fewer than `cap` may serve, and today's polls of
 * runners that no longer serve fit the slots left besides the new one,
 * each slot holding a day's budget. Every runner that serves is held to
 * its budget, so the day's polls stay within `cap × budget` however
 * runners are deleted and replaced.
 */
function fleetHasRoom(cap: string, budget: string): string {
  return `(f.serving < ${cap} AND f.spent <= (${cap} - f.serving - 1) * ${budget})`;
}

const fleetState = (now: string, cap: string) =>
  `(SELECT ${servingRunners(now, cap)} AS serving, ${spentPolls(now)} AS spent)`;

/** Registration's insert under a fleet limit: `?1`-`?9` the runner and token, `?10` cap, `?11` budget. */
export const REGISTER_RUNNER_SQL = registerRunnerSql(true);

function registerRunnerSql(capped: boolean): string {
  return `INSERT INTO ci_runners (uuid, account_id, token_hash, name, version, labels, ephemeral, created_at,
           repository_access, allows_public, allows_forks)
         SELECT ?1, account_id, ?2, ?3, ?4, ?5, ?6, ?7, repository_access, allows_public, allows_forks
         FROM ci_runner_registrations
         ${capped ? `, ${fleetState("?7", "?10")} f` : ""}
         WHERE token_hash = ?8 AND consume_nonce = ?9
         ${capped ? `AND ${fleetHasRoom("?10", "?11")}` : ""}
         RETURNING id, account_id, allows_public = 1 OR allows_forks = 1 AS opted_in`;
}

export type FleetRoom = "room" | "fleet_full" | "polls_spent";

const FLEET_ROOM_SQL = `SELECT f.serving, f.spent FROM ${fleetState("?1", "?2")} f`;

function roomOf(fleet: FleetLimit, row: { serving: number; spent: number }): FleetRoom {
  if (row.serving >= fleet.cap) return "fleet_full";
  return row.spent <= (fleet.cap - row.serving - 1) * fleet.pollBudget ? "room" : "polls_spent";
}

/**
 * Whether another runner fits `fleet` at `now`, as registration decides it:
 * advisory, since registration's own batch decides.
 */
export async function fleetRoom(
  db: D1Database,
  fleet: FleetLimit,
  now: number,
  metrics?: Metrics,
): Promise<FleetRoom> {
  count(metrics, "runner_fleet_room");
  const row = await db
    .prepare(FLEET_ROOM_SQL)
    .bind(now, fleet.cap)
    .first<{ serving: number; spent: number }>();
  if (!row) throw new Error("fleet room: no answer");
  return roomOf(fleet, row);
}

export type Registration =
  | {
      readonly status: "registered";
      readonly id: number;
      readonly accountId: string;
      /** Whether the runner opted in to public or fork jobs. */
      readonly optedIn: boolean;
    }
  /** The token was unknown, spent or expired. */
  | { readonly status: "refused" }
  /** The token allows fork jobs and the runner is not ephemeral: it may be used again. */
  | { readonly status: "needs_ephemeral" }
  /** The token was good but the fleet had no room: it may be used again. */
  | { readonly status: "fleet_full" | "polls_spent" };

interface Inserted {
  id: number;
  account_id: string;
  opted_in: number;
}

const registered = (row: Inserted): Registration => ({
  status: "registered",
  id: row.id,
  accountId: row.account_id,
  optedIn: row.opted_in === 1,
});

/**
 * Consumes the registration token whose hash is `registrationHash`, if it is
 * unused and unexpired at `now`, and registers the runner for its account,
 * in one batch: the consumption stamps the registration with `nonce`, and the
 * runner is inserted only from the row bearing it, so a batch that lost a race
 * for the token inserts nothing. Under a `fleet` limit, the runner is
 * inserted only while the fleet has room, read in the same statement; when
 * it has none, the same batch gives the token back. The runner starts with
 * the token's access (of its selected repositories, those the account still
 * owns), and the same batch audits it as the token's creator's. A token that
 * allows fork jobs is consumed only for an ephemeral runner.
 */
export async function registerRunner(
  db: D1Database,
  runner: {
    registrationHash: string;
    nonce: string;
    now: number;
    uuid: string;
    tokenHash: string;
    name: string;
    version: string;
    labels: readonly string[];
    ephemeral: boolean;
    requestId: string;
    fleet: FleetLimit | null;
  },
  metrics?: Metrics,
): Promise<Registration> {
  count(metrics, "runner_register");
  const { fleet } = runner;
  const insert = db
    .prepare(registerRunnerSql(fleet !== null))
    .bind(
      runner.uuid,
      runner.tokenHash,
      runner.name,
      runner.version,
      JSON.stringify(runner.labels),
      runner.ephemeral ? 1 : 0,
      runner.now,
      runner.registrationHash,
      runner.nonce,
      ...(fleet ? [fleet.cap, fleet.pollBudget] : []),
    );
  const consume = db
    .prepare(
      `UPDATE ci_runner_registrations SET consumed_at = ?1, consume_nonce = ?2
       WHERE token_hash = ?3 AND consumed_at IS NULL AND expires_at > ?1
         AND (allows_forks = 0 OR ?4 = 1)`,
    )
    .bind(runner.now, runner.nonce, runner.registrationHash, runner.ephemeral ? 1 : 0);
  // After the insert, from its row and the token it consumed: nothing when none was inserted.
  const followed = [
    db
      .prepare(
        `INSERT INTO ci_runner_repos (runner_id, repo_id)
         SELECT r.id, e.id FROM ci_runners r, ci_runner_registrations t, json_each(t.selected_repos) v
           JOIN repos e ON e.id = v.value AND e.owner_id = t.account_id AND e.state = 'active'
         WHERE r.uuid = ?1 AND t.token_hash = ?2 AND t.consume_nonce = ?3
           AND t.repository_access = 'selected'`,
      )
      .bind(runner.uuid, runner.registrationHash, runner.nonce),
    db
      .prepare(
        `INSERT INTO audit_log (at, actor_id, act_chain, action, target_id, details, request_id)
         SELECT ?4, t.created_by, NULL, 'ci.runner.register', CAST(r.id AS TEXT),
           json_object('account_id', r.account_id, 'name', r.name,
             'ephemeral', json(iif(r.ephemeral = 1, 'true', 'false')), ${accessFields("r")},
             'selected_repository_ids', json(${storedRepos("r")})), ?5
         FROM ci_runners r JOIN ci_runner_registrations t ON t.token_hash = ?2 AND t.consume_nonce = ?3
         WHERE r.uuid = ?1`,
      )
      .bind(runner.uuid, runner.registrationHash, runner.nonce, runner.now, runner.requestId),
    // Whether the token is good, for an ephemeral runner alone.
    db
      .prepare(
        `SELECT 1 FROM ci_runner_registrations WHERE token_hash = ?1 AND consumed_at IS NULL
           AND expires_at > ?2 AND allows_forks = 1 AND ?3 = 0`,
      )
      .bind(runner.registrationHash, runner.now, runner.ephemeral ? 1 : 0),
  ];
  if (!fleet) {
    const [, inserted, , , needs] = await db.batch([consume, insert, ...followed]);
    const row = inserted?.results[0] as Inserted | undefined;
    if (row) return registered(row);
    return { status: (needs?.results.length ?? 0) > 0 ? "needs_ephemeral" : "refused" };
  }
  const [, inserted, , , needs, givenBack, room] = await db.batch([
    consume,
    insert,
    ...followed,
    db
      .prepare(
        `UPDATE ci_runner_registrations SET consumed_at = NULL, consume_nonce = NULL
         WHERE token_hash = ?1 AND consume_nonce = ?2
           AND NOT EXISTS (SELECT 1 FROM ci_runners WHERE uuid = ?3)
         RETURNING token_hash`,
      )
      .bind(runner.registrationHash, runner.nonce, runner.uuid),
    db.prepare(FLEET_ROOM_SQL).bind(runner.now, fleet.cap),
  ]);
  const row = inserted?.results[0] as Inserted | undefined;
  if (row) return registered(row);
  if ((givenBack?.results.length ?? 0) === 0)
    return { status: (needs?.results.length ?? 0) > 0 ? "needs_ephemeral" : "refused" };
  const state = room?.results[0] as { serving: number; spent: number } | undefined;
  // Given back for want of room; when the room read shows some, a slot freed in between.
  return { status: state && roomOf(fleet, state) === "polls_spent" ? "polls_spent" : "fleet_full" };
}

/**
 * Leases `?4` polls for runner `?1` at `?2` (the isolate's clock, for
 * expiry), in one statement: today's count (D1's day; a new day starts
 * from 0) grows by the block while the runner may serve, ranks below the
 * cap `?3` among runners that may serve (oldest first), and stays within
 * the budget `?5`; otherwise the same statement revokes it, past the cap
 * first. No row: the runner no longer serves.
 */
export const LEASE_POLLS_SQL = `UPDATE ci_runners SET
    poll_day = c.today,
    poll_used = CASE WHEN c.past_cap OR c.over THEN c.used ELSE c.used + ?4 END,
    revoked_at = CASE WHEN c.past_cap OR c.over THEN ?2 END,
    revoked_reason = CASE WHEN c.past_cap THEN 'fleet_cap' WHEN c.over THEN 'poll_rate' END
  FROM (SELECT id, today, used, used + ?4 > ?5 AS over, past_cap
        FROM (SELECT r.id, d.today,
                CASE WHEN r.poll_day = d.today THEN r.poll_used ELSE 0 END AS used,
                ${servingRunners("?2", "?3", "r.id")} >= ?3 AS past_cap
              FROM ci_runners r, (SELECT ${CI_TODAY} AS today) d
              WHERE r.id = ?1 AND r.revoked_at IS NULL
                AND (r.expires_at IS NULL OR r.expires_at > ?2))) c
  WHERE ci_runners.id = c.id
  RETURNING revoked_reason`;

export type Lease =
  | { readonly status: "leased" }
  | { readonly status: "revoked"; readonly reason: "poll_rate" | "fleet_cap" }
  | { readonly status: "gone" };

export async function leasePolls(
  db: D1Database,
  lease: { id: number; now: number; block: number; fleet: FleetLimit },
  metrics?: Metrics,
): Promise<Lease> {
  count(metrics, "runner_poll_lease");
  const row = await db
    .prepare(LEASE_POLLS_SQL)
    .bind(lease.id, lease.now, lease.fleet.cap, lease.block, lease.fleet.pollBudget)
    .first<{ revoked_reason: "poll_rate" | "fleet_cap" | null }>();
  if (!row) return { status: "gone" };
  return row.revoked_reason === null
    ? { status: "leased" }
    : { status: "revoked", reason: row.revoked_reason };
}

/** Ephemeral runners past their end the cron stamps at once at most. */
export const SPENT_RUNNER_PAGE = 256;

/**
 * Stamps up to `limit` ephemeral runners past their end at `now` revoked
 * (`spent`, at their end), oldest end first, and clears their access.
 * Authentication refuses them at their end already; stamped, they leave the
 * live-runner index.
 */
export async function stampSpentRunners(
  db: D1Database,
  now: number,
  limit = SPENT_RUNNER_PAGE,
  metrics?: Metrics,
): Promise<number> {
  count(metrics, "runner_spent_stamp");
  // Every statement reads one page: the last one's update takes its rows out of the index.
  const page = `SELECT id FROM ci_runners INDEXED BY ci_runners_live
    WHERE revoked_at IS NULL AND expires_at <= ?1 ORDER BY expires_at, id LIMIT ?2`;
  const results = await db.batch([
    ...clearAccess(db, page, [now, limit]),
    db
      .prepare(
        `UPDATE ci_runners SET revoked_at = expires_at, revoked_reason = 'spent' WHERE id IN (${page})`,
      )
      .bind(now, limit),
  ]);
  return results.at(-1)?.meta.changes ?? 0;
}

/**
 * A live offer of task row `o` at `now` (a SQL parameter): not yet reported
 * on (an ephemeral runner's confirmed task is `ci_runners.task_confirmed_at`),
 * not superseded or ended, and either assigned or within its claim's lease (a
 * claim whose Worker died stops counting when the lease lapses). Its first
 * three terms are `ci_tasks_runner_open`'s condition, so a lookup by runner
 * reads only the runner's open rows, never its history.
 */
function liveOffer(now: string): string {
  return `o.confirmed_at IS NULL AND o.superseded_at IS NULL AND o.ended_at IS NULL
    AND (o.task IS NOT NULL OR o.created_at > ${now} - ${CLAIM_LEASE_MS})`;
}

/**
 * The runner authentication read, by what the call needs: the runner alone
 * (`?1` uuid), with the task it names (`?2` task id), or FetchTask's view
 * (`?2` now, `?3` the request's version).
 */
export function runnerAuthQuery(kind: "runner" | "task" | "fetch"): string {
  const dispatch =
    kind === "fetch"
      ? `, COALESCE(d.tasks_version, 0) AS tasks_version,
       EXISTS (SELECT 1 FROM ci_pending_jobs p WHERE p.account_id = r.account_id
               AND p.claim_until IS NOT NULL AND p.claim_until < ?2) AS expired_claims,
       COALESCE(d.hold_until <= ?2, 0) AS holds_due,
       (SELECT count(*) FROM ci_tasks o WHERE o.runner_id = r.id AND ${liveOffer("?2")}) AS live_offers,
       CASE WHEN t.id IS NULL THEN 0 WHEN ${mayTake("r", "t.repo_id", "t.fork")} THEN 1 ELSE 0 END AS task_eligible`
      : "";
  const taskJoin =
    kind === "fetch"
      ? `LEFT JOIN ci_dispatch d ON d.account_id = r.account_id
       LEFT JOIN ci_tasks t ON t.id = (SELECT o.id FROM ci_tasks o
         WHERE o.runner_id = r.id AND ${liveOffer("?2")}
           AND o.offered_version = ?3 AND ?3 <> 0 ORDER BY o.id DESC LIMIT 1)`
      : kind === "task"
        ? "LEFT JOIN ci_tasks t ON t.id = ?2"
        : "LEFT JOIN ci_tasks t ON 0";
  return `SELECT r.id, r.uuid, r.account_id, r.token_hash, r.name, r.version, r.labels, r.ephemeral,
              r.revoked_at, r.expires_at, ${tookItsTask("r")} AS took_task,
              t.id AS task_id, t.run_id AS task_run_id, t.job_id AS task_job_id, t.task AS task_task,
              t.runner_id AS task_runner_id, t.offered_version AS task_offered_version,
              t.superseded_at AS task_superseded_at${dispatch}
       FROM ci_runners r ${taskJoin}
       WHERE r.uuid = ?1`;
}

export interface RoutedTask {
  /** The wire task id. */
  readonly id: number;
  readonly runId: string;
  readonly jobId: number;
  readonly runnerId: number;
  readonly offeredVersion: number;
  readonly superseded: boolean;
  /** The run assigned it (its task number is recorded). */
  readonly assigned: boolean;
}

export interface DispatchView {
  /** The account's version (0 when nothing was ever published). */
  readonly tasksVersion: number;
  /** Whether a pending job of the account holds a lapsed claim. */
  readonly expiredClaims: boolean;
  /** Whether the account's earliest dedicated-runner hold has passed. */
  readonly holdsDue: boolean;
  /** The runner's live offers: unconfirmed, and assigned or within their claim's lease. */
  readonly liveOffers: number;
  /**
   * The runner's live offer made at the request's version, when it is not
   * 0, and whether its job may still be given to this runner (read with it).
   */
  readonly reoffer: (RoutedTask & { readonly eligible: boolean }) | undefined;
}

export type RunnerAuthentication = {
  readonly runner: AuthenticatedRunner;
  /** The task the call names (`taskId`), or undefined when it has no row. */
  readonly task?: RoutedTask | undefined;
  /** FetchTask's view (`fetch`). */
  readonly dispatch?: DispatchView;
};

/**
 * The runner `uuid` whose credential hashes to `tokenHash`, if it is neither
 * revoked nor past its end at `now`: one read of the primary, so a deletion
 * takes effect on the runner's next call. The same read brings the task a
 * call names (`taskId`) or, for FetchTask (`fetchVersion`, the request's
 * version), the account's dispatch state and the runner's open task.
 */
export async function authenticateRunner(
  db: D1Database,
  credentials: {
    uuid: string;
    tokenHash: string;
    now: number;
    taskId?: number;
    fetchVersion?: number;
  },
  metrics?: Metrics,
): Promise<RunnerAuthentication | undefined> {
  count(metrics, "runner_authenticate");
  const fetching = credentials.fetchVersion !== undefined;
  const named = credentials.taskId !== undefined;
  const binds: (string | number)[] = [credentials.uuid];
  if (fetching) binds.push(credentials.now, credentials.fetchVersion as number);
  else if (named) binds.push(credentials.taskId as number);
  const row = await db
    .withSession("first-primary")
    .prepare(runnerAuthQuery(fetching ? "fetch" : named ? "task" : "runner"))
    .bind(...binds)
    .first<
      RunnerRow & {
        took_task: number;
        task_id: number | null;
        task_run_id: string | null;
        task_job_id: number | null;
        task_task: number | null;
        task_runner_id: number | null;
        task_offered_version: number | null;
        task_superseded_at: number | null;
        tasks_version?: number;
        expired_claims?: number;
        holds_due?: number;
        live_offers?: number;
        task_eligible?: number;
      }
    >();
  if (!row || !sameHash(row.token_hash, credentials.tokenHash)) return undefined;
  if (row.revoked_at !== null) return undefined;
  if (row.expires_at !== null && row.expires_at <= credentials.now) return undefined;
  const task: RoutedTask | undefined =
    row.task_id === null
      ? undefined
      : {
          id: row.task_id,
          runId: row.task_run_id as string,
          jobId: row.task_job_id as number,
          runnerId: row.task_runner_id as number,
          offeredVersion: row.task_offered_version as number,
          superseded: row.task_superseded_at !== null,
          assigned: row.task_task !== null,
        };
  return {
    runner: {
      id: row.id,
      uuid: row.uuid,
      accountId: row.account_id,
      name: row.name,
      version: row.version,
      labels: runnerLabels(row.labels),
      ephemeral: row.ephemeral === 1,
      spent: row.expires_at !== null,
      tookTask: row.took_task === 1,
    },
    ...(named && { task }),
    ...(fetching && {
      dispatch: {
        tasksVersion: row.tasks_version ?? 0,
        expiredClaims: row.expired_claims === 1,
        holdsDue: row.holds_due === 1,
        liveOffers: row.live_offers ?? 0,
        reoffer: task && { ...task, eligible: row.task_eligible === 1 },
      },
    }),
  };
}

/** Compares two hex hashes in time that does not depend on where they differ. */
function sameHash(stored: string, presented: string): boolean {
  const encoder = new TextEncoder();
  const a = encoder.encode(stored);
  const b = encoder.encode(presented);
  return a.byteLength === b.byteLength && crypto.subtle.timingSafeEqual(a, b);
}

export async function declareRunner(
  db: D1Database,
  declared: { id: number; version: string; labels: readonly string[]; now: number },
  metrics?: Metrics,
): Promise<void> {
  count(metrics, "runner_declare");
  await db
    .prepare("UPDATE ci_runners SET version = ?, labels = ?, declared_at = ? WHERE id = ?")
    .bind(declared.version, JSON.stringify(declared.labels), declared.now, declared.id)
    .run();
}

export type RunnerStatus = "all" | "serving" | "revoked";

const LISTED = `r.id, r.name, r.labels, r.version, r.ephemeral, r.created_at, r.declared_at,
  r.revoked_at, r.revoked_reason, r.repository_access, r.allows_public, r.allows_forks,
  r.task_assigned_at,
  CASE WHEN r.repository_access = 'selected' THEN ${listedRepos("r")} ELSE 0 END AS selected_count`;

type ListedRow = Omit<RunnerRow, "uuid" | "account_id" | "token_hash" | "expires_at"> & AccessRow;

function listed(row: ListedRow): ListedRunner {
  return {
    id: row.id,
    name: row.name,
    labels: runnerLabels(row.labels),
    version: row.version,
    ephemeral: row.ephemeral === 1,
    createdAt: row.created_at,
    declaredAt: row.declared_at,
    revokedAt: row.revoked_at,
    revokedReason: row.revoked_reason,
    access: {
      repositoryAccess: row.repository_access,
      allowsPublic: row.allows_public === 1,
      allowsForks: row.allows_forks === 1,
    },
    selectedCount: row.selected_count,
    taskAssignedAt: row.task_assigned_at,
  };
}

/**
 * Up to `limit` of an account's runners of `status` at `now` after the
 * runner `afterId`, oldest first. Serving ones are found among the runners
 * that may serve, never through revoked history.
 */
export async function listRunners(
  db: D1Database,
  page: {
    accountId: string;
    afterId: number;
    limit: number;
    status: RunnerStatus;
    now: number;
  },
  metrics?: Metrics,
): Promise<ListedRunner[]> {
  count(metrics, "runners_list");
  const from =
    page.status === "serving"
      ? `ci_runners r INDEXED BY ci_runners_live WHERE r.account_id = ?1 AND r.id > ?2 AND ${serves("r", "?4")}`
      : `ci_runners r WHERE r.account_id = ?1 AND r.id > ?2
         AND ${page.status === "revoked" ? `NOT (${serves("r", "?4")})` : "?4 = ?4"}`;
  const { results } = await db
    .withSession("first-primary")
    .prepare(`SELECT ${LISTED} FROM ${from} ORDER BY r.id LIMIT ?3`)
    .bind(page.accountId, page.afterId, page.limit, page.now)
    .all<ListedRow>();
  return results.map(listed);
}

export interface ListedRepo {
  readonly id: string;
  readonly name: string;
  readonly visibility: "public" | "internal" | "private";
}

/** One of the account's runners, with the repositories it lists, by name. */
export async function readRunner(
  db: D1Database,
  runner: { accountId: string; id: number },
  metrics?: Metrics,
): Promise<(ListedRunner & { readonly repositories: readonly ListedRepo[] }) | undefined> {
  count(metrics, "runner_read");
  const [found, repos] = await db.withSession("first-primary").batch([
    db
      .prepare(`SELECT ${LISTED} FROM ci_runners r WHERE r.id = ?1 AND r.account_id = ?2`)
      .bind(runner.id, runner.accountId),
    db
      .prepare(
        `SELECT e.id, e.name, e.visibility FROM ci_runner_repos s
           JOIN ci_runners r ON r.id = s.runner_id AND r.account_id = ?2
             AND r.repository_access = 'selected'
           JOIN repos e ON e.id = s.repo_id AND e.owner_id = ?2 AND e.state = 'active'
         WHERE s.runner_id = ?1 ORDER BY e.name COLLATE NOCASE`,
      )
      .bind(runner.id, runner.accountId),
  ]);
  const row = found?.results[0] as ListedRow | undefined;
  return row && { ...listed(row), repositories: (repos?.results ?? []) as unknown as ListedRepo[] };
}

/**
 * Revokes the account's runner `id` at `now`, as deleted (a runner revoked
 * already keeps its first time and reason), audits it, and clears its
 * access. False when the account has no such runner.
 */
export async function revokeRunner(
  db: D1Database,
  revoked: { accountId: string; id: number; now: number; actor: RunnerActor },
  metrics?: Metrics,
): Promise<boolean> {
  count(metrics, "runner_revoke");
  const own = "SELECT id FROM ci_runners WHERE id = ?1 AND account_id = ?2";
  const [, updated] = await db.batch([
    db
      .prepare(
        `INSERT INTO audit_log (at, actor_id, act_chain, action, target_id, details, request_id)
         SELECT ?3, ?4, NULL, 'ci.runner.delete', CAST(id AS TEXT),
           json_object('account_id', account_id, 'name', name), ?5
         FROM ci_runners WHERE id = ?1 AND account_id = ?2 AND revoked_at IS NULL`,
      )
      .bind(
        revoked.id,
        revoked.accountId,
        revoked.now,
        revoked.actor.principalId,
        revoked.actor.requestId,
      ),
    db
      .prepare(
        `UPDATE ci_runners SET revoked_at = COALESCE(revoked_at, ?1),
           revoked_reason = CASE WHEN revoked_at IS NULL THEN 'deleted' ELSE revoked_reason END
         WHERE id = ?2 AND account_id = ?3`,
      )
      .bind(revoked.now, revoked.id, revoked.accountId),
    ...clearAccess(db, own, [revoked.id, revoked.accountId]),
  ]);
  return (updated?.meta.changes ?? 0) > 0;
}

export function runnerLabels(json: string): string[] {
  const labels: unknown = JSON.parse(json);
  return Array.isArray(labels) ? labels.filter((l): l is string => typeof l === "string") : [];
}

/** A spent ephemeral runner may still report for this long after its task completed. Proposed. */
export const EPHEMERAL_REPORT_MS = 10 * 60_000;

/** How long a claim on a pending job holds before another poll may take the job. Proposed. */
export const CLAIM_LEASE_MS = 30_000;

/** Every column of `ci_pending_jobs` but its id: a released row written again keeps them. */
export const PENDING_COLUMNS = [
  "account_id",
  "run_id",
  "job_id",
  "attempt",
  "labels",
  "queued_at",
  "claimed_by",
  "claim_until",
  "claim_nonce",
  "repo_id",
  "fork",
  "dedicated_until",
] as const;

/**
 * How long a job refused for a runner not limited to its repository is held for one that is:
 * after it, any runner may claim it again and its run resolves it again (marking it again if it
 * still needs one). Bounds what a mark gone stale costs. The account's earliest hold is kept in
 * `ci_dispatch.hold_until`, which every poll reads: once it passes, the poll clears the holds
 * due (`clearLapsedClaims`) and makes every runner search again. Proposed.
 */
export const DEDICATED_RUNNER_HOLD_MS = 10 * 60_000;

/** Lowers the account's earliest hold (?1 the account) to ?2 when the statement before it marked a job. */
const HOLD_UNTIL_SQL = `UPDATE ci_dispatch SET hold_until = min(coalesce(hold_until, ?2), ?2)
  WHERE account_id = ?1 AND changes() > 0`;

/**
 * Supersedes the offers of an account's lapsed claims that were never
 * assigned (?1 the account, ?2 now).
 */
export const LAPSED_OFFERS_SQL = `UPDATE ci_tasks SET superseded_at = ?2
         WHERE task IS NULL AND superseded_at IS NULL AND ended_at IS NULL
           AND id IN (SELECT o.id FROM ci_pending_jobs p JOIN ci_tasks o
                        ON o.run_id = p.run_id AND o.job_id = p.job_id AND o.runner_id = p.claimed_by
                      WHERE p.account_id = ?1 AND p.claim_until IS NOT NULL AND p.claim_until < ?2
                        -- The open-task index's predicates, so the join never scans task history.
                        AND o.confirmed_at IS NULL AND o.superseded_at IS NULL AND o.ended_at IS NULL
                        AND o.task IS NULL)`;

/**
 * Releases the account's lapsed claims and expired dedicated-runner holds
 * and, when there were any, bumps its version, so every runner searches
 * again: one batch. Their offers never assigned are superseded first, so
 * none is offered again.
 */
export async function clearLapsedClaims(
  db: D1Database,
  accountId: string,
  now: number,
  metrics?: Metrics,
  /** The account's earliest dedicated-runner hold has passed (`DispatchView.holdsDue`). */
  holdsDue = false,
): Promise<void> {
  count(metrics, "runner_claims_clear");
  const holds = holdsDue
    ? [
        db
          .prepare(
            `UPDATE ci_pending_jobs INDEXED BY ci_pending_dedicated SET dedicated_until = NULL
             WHERE account_id = ? AND dedicated_until IS NOT NULL AND dedicated_until <= ?`,
          )
          .bind(accountId, now),
        db
          .prepare(
            "UPDATE ci_dispatch SET tasks_version = tasks_version + 1 WHERE account_id = ? AND changes() > 0",
          )
          .bind(accountId),
        db
          .prepare(
            `UPDATE ci_dispatch SET hold_until = (SELECT min(dedicated_until)
               FROM ci_pending_jobs INDEXED BY ci_pending_dedicated
               WHERE account_id = ?1 AND dedicated_until IS NOT NULL)
             WHERE account_id = ?1`,
          )
          .bind(accountId),
      ]
    : [];
  await db.batch([
    db.prepare(LAPSED_OFFERS_SQL).bind(accountId, now),
    db
      .prepare(
        `UPDATE ci_pending_jobs SET claimed_by = NULL, claim_until = NULL, claim_nonce = NULL
         WHERE account_id = ? AND claim_until IS NOT NULL AND claim_until < ?`,
      )
      .bind(accountId, now),
    // changes() is the update's, run just before on the same connection.
    db
      .prepare(
        "UPDATE ci_dispatch SET tasks_version = tasks_version + 1 WHERE account_id = ? AND changes() > 0",
      )
      .bind(accountId),
    ...holds,
  ]);
}

/** A pending job claimed for a runner, with the task row offered for it. */
export interface Claimed {
  /** The wire task id. */
  readonly taskId: number;
  readonly pendingId: number;
  /** Stamped on the pending row by this claim. */
  readonly nonce: string;
  readonly runId: string;
  readonly jobId: number;
}

/**
 * Claims the account's oldest pending job that may be given to this runner
 * (`mayTake`, read in this statement, as is whether it still serves) and
 * whose labels are all among the runner's (case-insensitive, ASCII),
 * unclaimed or with a lapsed claim, for `CLAIM_LEASE_MS`, and inserts the task row offered with `version`: one
 * batch, the insert reading only the row stamped with this claim's nonce, so
 * a batch that claimed nothing inserts nothing. Undefined when no job is
 * eligible. The pending row stays until its run withdraws it.
 */
export async function claimPending(
  db: D1Database,
  claim: {
    accountId: string;
    runnerId: number;
    labels: readonly string[];
    /** An ephemeral runner claims only while it holds no task and was assigned none. */
    ephemeral: boolean;
    version: number;
    now: number;
    /** Assigned jobs this poll cannot re-offer; their existing tokens remain valid. */
    skipJobs?: readonly { runId: string; jobId: number }[];
  },
  metrics?: Metrics,
): Promise<Claimed | undefined> {
  count(metrics, "runner_claim");
  const nonce = crypto.randomUUID();
  const skip = claim.skipJobs && claim.skipJobs.length > 0;
  const [claimed, inserted] = await db.batch([
    db
      .prepare(
        `UPDATE ci_pending_jobs SET claimed_by = ?1, claim_until = ?2, claim_nonce = ?3
         WHERE id = (
           SELECT p.id FROM ci_runners r JOIN ci_pending_jobs p ON p.account_id = ?4
           WHERE r.id = ?1 AND ${serves("r", "?5")} AND (p.claim_until IS NULL OR p.claim_until < ?5)
             AND (p.dedicated_until IS NULL OR p.dedicated_until <= ?5
               OR ${dedicatedTo("r", "p.repo_id")})
             ${
               skip
                 ? `AND NOT EXISTS (SELECT 1 FROM json_each(?8) e
               WHERE json_extract(e.value, '$.runId') = p.run_id
                 AND json_extract(e.value, '$.jobId') = p.job_id)`
                 : ""
             }
             -- An ephemeral runner holds one task: decided here, so overlapping polls serialise.
             AND (?7 = 0 OR (
               NOT EXISTS (SELECT 1 FROM ci_tasks o WHERE o.runner_id = ?1 AND ${liveOffer("?5")})
               AND NOT ${tookItsTask("r")}))
             AND ${mayTake("r", "p.repo_id", "p.fork")}
             AND json_array_length(p.labels) > 0
             AND NOT EXISTS (SELECT 1 FROM json_each(p.labels) l
                             WHERE lower(l.value) NOT IN (SELECT lower(h.value) FROM json_each(?6) h))
           ORDER BY p.id LIMIT 1)
         RETURNING id, run_id, job_id`,
      )
      .bind(
        claim.runnerId,
        claim.now + CLAIM_LEASE_MS,
        nonce,
        claim.accountId,
        claim.now,
        JSON.stringify(claim.labels),
        claim.ephemeral ? 1 : 0,
        ...(skip ? [JSON.stringify(claim.skipJobs)] : []),
      ),
    db
      .prepare(
        `INSERT INTO ci_tasks (run_id, job_id, runner_id, offered_version, created_at, repo_id, fork)
         SELECT run_id, job_id, claimed_by, ?1, ?2, repo_id, fork FROM ci_pending_jobs
         WHERE claim_nonce = ?3
         RETURNING id`,
      )
      .bind(claim.version, claim.now, nonce),
  ]);
  const pending = claimed?.results[0] as { id: number; run_id: string; job_id: number } | undefined;
  const task = inserted?.results[0] as { id: number } | undefined;
  if (!pending || !task) return undefined;
  return {
    taskId: task.id,
    pendingId: pending.id,
    nonce,
    runId: pending.run_id,
    jobId: pending.job_id,
  };
}

/**
 * Records that the run refused task `taskId`: ended when its task had
 * finished, unless the offer was given up unrecorded (a later call of it
 * queues its job again, so it must not be failed), superseded otherwise; for
 * an erased run, its pending row goes too (the run will never withdraw it),
 * and an offer already assigned is left as it is, so its runner's reports
 * still reach the run and are answered cancelled until the run's prune.
 * An ephemeral runner assigned a task that is over ends here: an erased run,
 * which also answers so, never ends it.
 */
export async function refuseTask(
  db: D1Database,
  refused: { taskId: number; code: string; runId: string; jobId: number; now: number },
  metrics?: Metrics,
): Promise<void> {
  count(metrics, "runner_task_refused");
  const ends = refused.code === "task_finished";
  const column = ends ? "ended_at" : "superseded_at";
  const statements = [
    db
      .prepare(
        `UPDATE ci_tasks SET ${column} = COALESCE(${column}, ?) WHERE id = ?${
          ends
            ? " AND (superseded_at IS NULL OR task IS NOT NULL)"
            : refused.code === "run_not_found"
              ? " AND task IS NULL"
              : ""
        }`,
      )
      .bind(refused.now, refused.taskId),
  ];
  if (refused.code === "run_not_found")
    statements.push(
      db
        .prepare("DELETE FROM ci_pending_jobs WHERE run_id = ? AND job_id = ?")
        .bind(refused.runId, refused.jobId),
    );
  if (refused.code === "run_not_found" || refused.code === "task_finished")
    statements.push(
      db
        .prepare(
          `UPDATE ci_runners SET expires_at = COALESCE(expires_at, ?1) WHERE ephemeral = 1
             AND id = (SELECT runner_id FROM ci_tasks WHERE id = ?2 AND task IS NOT NULL)`,
        )
        .bind(refused.now + EPHEMERAL_REPORT_MS, refused.taskId),
    );
  await db.batch(statements);
}

/**
 * Gives up a claim before its assignment was asked for, unless another poll
 * of the runner had it assigned meanwhile (a re-offer): its still unassigned
 * task row is superseded, so no assignment of it can follow (the run's
 * assignment records the task only on a row not superseded), and the pending
 * row, while it bears this claim, is released and the account's version
 * bumped, so the job is free at once and runners that searched meanwhile
 * search again. One batch. With `notBefore`, the released row is not
 * claimed again before then (`claim_until` without a holder: no claim takes
 * a row before it, and once it passes the row reads as a lapsed claim,
 * whose cleanup bumps the version again so runners search for it), and it
 * is written again under a new id: claims take the oldest id first, so it
 * goes behind every job queued before the release, and jobs held back in
 * turn never keep a later one from its turn.
 */
export async function releaseClaim(
  db: D1Database,
  claim: {
    taskId: number;
    pendingId: number;
    nonce: string;
    now: number;
    accountId: string;
    notBefore?: number;
    /**
     * Its run refused it for a runner not limited to its repository alone: until then (the run's
     * deadline), only one that is may claim it.
     */
    dedicatedUntil?: number;
  },
  metrics?: Metrics,
): Promise<void> {
  count(metrics, "runner_claim_release");
  // ?1 the pending row, ?2 this claim's nonce, ?3 the task row, ?4 when it may be claimed again.
  const held = `id = ?1 AND claim_nonce = ?2
    AND EXISTS (SELECT 1 FROM ci_tasks WHERE id = ?3 AND task IS NULL AND superseded_at IS NOT NULL)`;
  const hold =
    claim.dedicatedUntil === undefined
      ? "dedicated_until"
      : `CASE WHEN ${STILL_UNSHARED} THEN ${Math.trunc(claim.dedicatedUntil)} ELSE dedicated_until END`;
  const kept = PENDING_COLUMNS.map((c) =>
    c === "claim_until"
      ? "?4"
      : c === "claimed_by" || c === "claim_nonce"
        ? "NULL"
        : c === "dedicated_until"
          ? hold
          : c,
  );
  await db.batch([
    db
      .prepare(
        "UPDATE ci_tasks SET superseded_at = ? WHERE id = ? AND task IS NULL AND superseded_at IS NULL",
      )
      .bind(claim.now, claim.taskId),
    claim.notBefore === undefined
      ? db
          .prepare(
            `UPDATE ci_pending_jobs SET claimed_by = NULL, claim_until = NULL, claim_nonce = NULL,
               dedicated_until = ${hold}
             WHERE ${held}`,
          )
          .bind(claim.pendingId, claim.nonce, claim.taskId)
      : // The row it replaces (the same run and job) is deleted; every column but the id and the
        // claim is kept.
        db
          .prepare(
            `INSERT OR REPLACE INTO ci_pending_jobs (${PENDING_COLUMNS.join(", ")})
             SELECT ${kept.join(", ")} FROM ci_pending_jobs WHERE ${held}`,
          )
          .bind(claim.pendingId, claim.nonce, claim.taskId, claim.notBefore),
    // changes() is the release's, run just before on the same connection (a replacing insert
    // counts its row once: the row it deletes is not counted).
    db
      .prepare(
        "UPDATE ci_dispatch SET tasks_version = tasks_version + 1 WHERE account_id = ? AND changes() > 0",
      )
      .bind(claim.accountId),
    ...(claim.dedicatedUntil !== undefined
      ? [
          db
            .prepare(
              `UPDATE ci_dispatch SET hold_until = min(coalesce(hold_until, ?2), ?2)
               WHERE account_id = ?1 AND EXISTS (SELECT 1 FROM ci_pending_jobs
                 WHERE id = ?3 AND dedicated_until = ?2)`,
            )
            .bind(claim.accountId, claim.dedicatedUntil, claim.pendingId),
        ]
      : []),
  ]);
}

/**
 * In a statement on `ci_pending_jobs`: its repository still shares its actions with nobody, as
 * when its run refused the job, and is active under the job's account. A job marked after the
 * repository was shared would outlive the update that unmarks its jobs on sharing.
 */
const STILL_UNSHARED = `EXISTS (SELECT 1 FROM repos sr WHERE sr.id = ci_pending_jobs.repo_id
  AND sr.state = 'active' AND sr.owner_id = ci_pending_jobs.account_id
  AND sr.actions_access = 'none')`;

/**
 * A re-offer its run refused for a runner not limited to the job's repository
 * alone: the offer is superseded while it is unrecorded (one recorded by another
 * poll meanwhile is that poll's answer), and the job held for such a runner only
 * by the refusal that superseded it, so a repeated refusal changes no hold. No claim is released: the offer's lapses on its own, so a
 * claim another runner made since is never touched. One batch.
 */
export async function refuseForRunnerScope(
  db: D1Database,
  offer: {
    taskId: number;
    runId: string;
    jobId: number;
    accountId: string;
    now: number;
    /** The run's deadline for the hold. */
    heldUntil: number;
  },
  metrics?: Metrics,
): Promise<void> {
  count(metrics, "runner_dedicated_mark");
  await db.batch([
    db
      .prepare(
        `UPDATE ci_tasks SET superseded_at = ?1
         WHERE id = ?2 AND task IS NULL AND superseded_at IS NULL AND ended_at IS NULL`,
      )
      .bind(offer.now, offer.taskId),
    db
      .prepare(
        `UPDATE ci_pending_jobs SET dedicated_until = ?4
         WHERE changes() > 0 AND run_id = ?1 AND job_id = ?2 AND account_id = ?5
           AND ${STILL_UNSHARED}`,
      )
      .bind(offer.runId, offer.jobId, offer.taskId, offer.heldUntil, offer.accountId),
    db.prepare(HOLD_UNTIL_SQL).bind(offer.accountId, offer.heldUntil),
  ]);
}

/**
 * Supersedes offer `taskId` while it was never assigned, so no assignment
 * of it can follow (the run records a task only on an offer not
 * superseded); false when it was assigned or ended meanwhile. Its pending
 * row keeps its claim until the lease lapses.
 */
export async function supersedeOffer(
  db: D1Database,
  offer: { taskId: number; now: number },
  metrics?: Metrics,
): Promise<boolean> {
  count(metrics, "runner_offer_supersede");
  const result = await db
    .prepare(
      "UPDATE ci_tasks SET superseded_at = ? WHERE id = ? AND task IS NULL AND superseded_at IS NULL",
    )
    .bind(offer.now, offer.taskId)
    .run();
  return result.meta.changes > 0;
}

/**
 * The statement that makes every runner of `accountId` search again: an
 * idle runner skips the claim query while its version is the account's.
 * Whatever widens which pending jobs may be claimed without publishing one
 * (a repository made private) runs it in the same batch as that change.
 */
export function bumpTasksVersion(db: D1Database, accountId: string): D1PreparedStatement {
  return db
    .prepare(
      `INSERT INTO ci_dispatch (account_id, tasks_version) VALUES (?, 1)
       ON CONFLICT (account_id) DO UPDATE SET tasks_version = tasks_version + 1`,
    )
    .bind(accountId);
}
