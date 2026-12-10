import { DurableObject } from "cloudflare:workers";
import {
  countedD1,
  createLogger,
  createMetrics,
  measureInvocation,
} from "@fyrden/adapters-cloudflare/obs";
import { checkBudgets } from "../costs/budgets.js";
import { DEPLOYMENT } from "../costs/payer.js";
import type { UsageSql } from "../costs/usage.js";
import { runMaintenance } from "../cron/maintenance.js";
import { recheckSuppressions } from "../email/suppressions.js";
import { DEFAULT_ORG_SHARD } from "../events/read-model.js";
import { runLiveMaintenance } from "../live/maintenance.js";
import { readModelMaintenance } from "../read-model/maintenance.js";
import { type RecoveryState, type RestoreReceipt, recoveryStep } from "../read-model/recovery.js";
import { runSearchPurges } from "../search/recovery.js";
import { REPAIR_POLICY, runSearchRepairs } from "../search/repairs.js";

/**
 * Runs the five-minute maintenance (`runMaintenance`) and the hourly budget
 * check for the cron triggers, which on Workers Free get 10 ms of CPU where a
 * Durable Object's request gets 30 s. One object (`MAINTENANCE_OBJECT`),
 * holding each budget scope's last cost alert. A maintenance run asked for
 * while one is under way joins it; budget checks run one after another.
 */
export class MaintenanceDO extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    // Every D1 statement counted against the invocation's tally.
    super(ctx, { ...env, DIRECTORY: countedD1(env.DIRECTORY), ORG_READ: countedD1(env.ORG_READ) });
  }

  #running: Promise<void> | null = null;
  #repairing: Promise<void> | null = null;
  #rechecking: Promise<void> | null = null;
  #sweeping: Promise<void> | null = null;
  #budgetChecks: Promise<unknown> = Promise.resolve();
  usageSql: UsageSql = this.env.ANALYTICS_SQL;
  /** The read model recovery's steps, one after another. */
  #recovering: Promise<unknown> = Promise.resolve();

  /**
   * One step of the read model's recovery `recoveryId` (`recoveryStep`), in a
   * request of its own: a page's digest or comparison takes more than a
   * Worker's request may on Workers Free. Steps asked at once are taken one
   * after another.
   */
  recoverReadModel(recoveryId: string, restore?: RestoreReceipt): Promise<RecoveryState> {
    const step = this.#recovering.then(() =>
      recoveryStep(this.env, DEFAULT_ORG_SHARD, recoveryId, restore),
    );
    this.#recovering = step.catch(() => {});
    return step;
  }

  /**
   * Reconciles the search projections that need it (`runSearchRepairs`), in
   * a request of its own: its D1 calls have an invocation of their own.
   */
  repairSearch(): Promise<void> {
    if (this.#repairing) return this.#repairing;
    if (readModelMaintenance(this.env)) return Promise.resolve();
    const metrics = createMetrics(this.env.METRICS, { payer: () => DEPLOYMENT });
    this.#repairing = measureInvocation(
      metrics,
      { where: "do", op: "repairSearch", doClass: "MaintenanceDO" },
      async () => {
        // A recovery's purges first (whether search indexes or not), then the repairs, with the
        // calls the purges left.
        const purged = await runSearchPurges(this.env, DEFAULT_ORG_SHARD, metrics);
        await runSearchRepairs(this.env, {
          metrics,
          calls: REPAIR_POLICY.callsPerRun - purged,
        });
      },
    ).finally(() => {
      this.#repairing = null;
    });
    return this.#repairing;
  }

  /**
   * Rechecks the email provider's suppressions that are due
   * (`recheckSuppressions`), in a request of its own: its lookups are
   * external subrequests of an invocation of their own.
   */
  recheckSuppressions(): Promise<void> {
    if (this.#rechecking) return this.#rechecking;
    const metrics = createMetrics(this.env.METRICS, { payer: () => DEPLOYMENT });
    this.#rechecking = measureInvocation(
      metrics,
      { where: "do", op: "recheckSuppressions", doClass: "MaintenanceDO" },
      () => recheckSuppressions(this.env, { now: Date.now(), metrics }),
    ).finally(() => {
      this.#rechecking = null;
    });
    return this.#rechecking;
  }

  /**
   * Live maintenance, funded (`runLiveMaintenance`): expired receipts and
   * days, debt, recoveries, leases reaped and revocations told, in a request
   * of its own: its calls to feed objects are an invocation's own.
   */
  liveMaintenance(): Promise<void> {
    if (this.#sweeping) return this.#sweeping;
    const metrics = createMetrics(this.env.METRICS, { payer: () => DEPLOYMENT });
    this.#sweeping = measureInvocation(
      metrics,
      { where: "do", op: "liveMaintenance", doClass: "MaintenanceDO" },
      async () => {
        await runLiveMaintenance(this.env, metrics);
      },
    ).finally(() => {
      this.#sweeping = null;
    });
    return this.#sweeping;
  }

  /**
   * Checks the month's estimated cost against the deployment's budgets
   * (`checkBudgets`) as of `now`, the cron trigger's scheduled time.
   */
  checkBudgets(now: number): Promise<void> {
    const check = this.#budgetChecks.then(() => {
      const metrics = createMetrics(this.env.METRICS, { payer: () => DEPLOYMENT });
      return measureInvocation(
        metrics,
        { where: "do", op: "checkBudgets", doClass: "MaintenanceDO" },
        () =>
          checkBudgets({
            sql: this.usageSql,
            storage: this.ctx.storage,
            env: this.env,
            log: createLogger({ do: "MaintenanceDO" }),
            metrics,
            now,
          }),
      );
    });
    this.#budgetChecks = check.catch(() => {});
    return check;
  }

  run(): Promise<void> {
    if (this.#running) return this.#running;
    const metrics = createMetrics(this.env.METRICS, { payer: () => DEPLOYMENT });
    this.#running = measureInvocation(
      metrics,
      { where: "do", op: "run", doClass: "MaintenanceDO" },
      () => runMaintenance(this.env, metrics),
    ).finally(() => {
      this.#running = null;
    });
    return this.#running;
  }
}
