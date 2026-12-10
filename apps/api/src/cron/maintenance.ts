import { createLogger, type Metrics } from "@fyrden/adapters-cloudflare/obs";
import { reapEmails } from "../accounts/emails.js";
import { reconcileMemberships } from "../accounts/memberships.js";
import { pruneCiBudget } from "../ci/budget.js";
import { reapOAuth } from "../oauth/reaper.js";
import { pruneFailedEvents } from "../queues/events-dlq.js";
import { readModelMaintenance, reapExpiredLeases } from "../read-model/maintenance.js";
import { advanceDeletions } from "../repos/deletion.js";
import { settleStaleGenerations } from "../repos/generate.js";
import { advanceTransfers } from "../repos/transfer.js";
import { reapIdempotencyKeys } from "../rest/idempotency.js";
import { clearStaleAccess } from "../runner/access.js";
import { stampSpentRunners } from "../runner/registry.js";
import { archiveDirectoryAudit } from "./directory-audit-archiver.js";
import { reapExpiredRepos } from "./expiry-reaper.js";

/** The one maintenance object's name (`MaintenanceDO`). */
export const MAINTENANCE_OBJECT = "instance";

/**
 * The five-minute maintenance: archives the directory's audit log, expires
 * repositories and settles abandoned generations (then advances deletions),
 * reaps idempotency keys, OAuth leftovers, expired email records, the read
 * model's expired writer leases and failed envelopes kept their time, prunes CI's ledger, stamps
 * ephemeral runners past their end revoked (so the index of runners that
 * may serve stays small), clears the access of revoked runners, checks the
 * record of organizations' members, and advances transfers;
 * while the read model's maintenance holds ordinary work back, not the
 * tasks that write it (deletions' cleanups, abandoned generations'
 * settling, transfers' fences, pruning failed envelopes). Each
 * task on its own: one failing does not stop the others, and the run then
 * throws. Run by `MaintenanceDO`, where it has a Durable Object's CPU.
 */
export async function runMaintenance(env: Env, metrics: Metrics): Promise<void> {
  const writing = !readModelMaintenance(env);
  const results = await Promise.allSettled([
    archiveDirectoryAudit({
      db: env.DIRECTORY,
      bucket: env.ASSETS,
      now: () => Date.now(),
      metrics,
    }),
    // Expired repositories and abandoned generations first, so their
    // deletions start in the same run; deletions advance even when those fail.
    (async () => {
      const started = await Promise.allSettled([
        reapExpiredRepos(env, { now: Date.now(), metrics }),
        // An abandoned generation's settling advances its deletion (which writes the read model).
        writing && settleStaleGenerations(env, { now: Date.now(), metrics }),
      ]);
      if (writing) await advanceDeletions(env, { metrics });
      const failed = started.find((r) => r.status === "rejected");
      if (failed) throw failed.reason;
    })(),
    reapIdempotencyKeys(env, { now: Date.now(), metrics }),
    writing && advanceTransfers(env, { metrics }),
    reapOAuth(env, { now: Date.now(), metrics }),
    reapEmails(env, { now: Date.now(), metrics }),
    writing && pruneFailedEvents(env, { now: Date.now(), metrics }),
    (async () => {
      metrics.count("d1.query", { db: "directory", op: "read_model_lease_reap" });
      await reapExpiredLeases(env);
    })(),
    (async () => {
      metrics.count("d1.query", { db: "directory", op: "ci_budget_prune" });
      await pruneCiBudget(env.DIRECTORY);
    })(),
    stampSpentRunners(env.DIRECTORY, Date.now(), undefined, metrics),
    clearStaleAccess(env.DIRECTORY, undefined, metrics),
    reconcileMemberships(env, { now: Date.now(), metrics }),
  ]);
  const failed = results.filter((r) => r.status === "rejected");
  for (const failure of failed)
    createLogger({ op: "cron" }).error("a scheduled task failed", { error: failure.reason });
  if (failed.length > 0) throw new Error(`${failed.length} scheduled task(s) failed`);
}
