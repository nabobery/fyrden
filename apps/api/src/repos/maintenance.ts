import type { clearMaintenanceStop, getMaintenance, Input, Output } from "@fyrden/api-contract";
import { repoFor } from "../git/chunked/operations.js";
import { type OpContext, OperationError } from "../ops/execute.js";
import type { RepoEntry } from "./directory.js";
import { actorOf, failure } from "./pulls.js";
import { sortingFailure } from "./sorting.js";

const repo = (ctx: OpContext, entry: RepoEntry, method: string) => {
  ctx.metrics.count("do.request", { class: "RepoDO", method });
  return ctx.env.REPO.getByName(entry.id);
};

/** The `repos.maintenance.get` operation (an admin). */
export async function getMaintenanceOperation(
  ctx: OpContext,
  input: Input<typeof getMaintenance>,
): Promise<Output<typeof getMaintenance>> {
  const entry = await repoFor(ctx, input.owner, input.repo, "administration:read");
  const stops = await repo(ctx, entry, "maintenanceStops").maintenanceStops();
  if (stops === null) throw failure(entry, "repo_not_found");
  return {
    stops: stops.map((s) => ({
      job: s.job,
      stop: s.stop,
      error: s.error,
      stopped_at: s.stoppedAt,
    })),
  };
}

/** The `repos.maintenance.clear_stop` operation (an admin). */
export async function clearMaintenanceStopOperation(
  ctx: OpContext,
  input: Input<typeof clearMaintenanceStop>,
): Promise<Output<typeof clearMaintenanceStop>> {
  const entry = await repoFor(ctx, input.owner, input.repo, "administration:write");
  const answer = await repo(ctx, entry, "clearMaintenanceStop").clearMaintenanceStop(
    input.job,
    input.stop,
    actorOf(ctx),
  );
  if (answer.ok) return { cleared: true, job: input.job, stop: input.stop };
  switch (answer.code) {
    case "repo_not_found":
    case "access_lost":
      throw failure(entry, "repo_not_found");
    case "forbidden":
      throw new OperationError(403, "forbidden", "Clearing a maintenance stop takes admin access.");
    case "not_stopped":
      throw new OperationError(
        409,
        "maintenance_not_stopped",
        `The repository's ${input.job} job is not stopped on damaged storage.`,
      );
    case "stop_changed":
      throw new OperationError(
        409,
        "stop_changed",
        `The ${input.job} job's stop is not stop ${input.stop}; read the stops again.`,
      );
    default:
      throw sortingFailure(answer.code) ?? failure(entry, answer.code);
  }
}
