import { HANDLE_SHAPE, MAX_HANDLE_LENGTH } from "@fyrden/domain";
import { z } from "zod";
import { defineOperation } from "../src/op.js";
import { REPO_NAME_PATTERN } from "./repos.js";

const RepoInput = {
  owner: z
    .string()
    .min(1)
    .max(MAX_HANDLE_LENGTH)
    .regex(HANDLE_SHAPE)
    .describe("The owner's handle."),
  repo: z.string().regex(REPO_NAME_PATTERN).describe("The repository's name."),
};

const MaintenanceJob = z
  .enum(["repack", "gc", "reachability"])
  .describe("The job that stopped: the repack, the collection or the reachability check.");

const Stop = z.object({
  job: MaintenanceJob,
  stop: z
    .number()
    .int()
    .describe("The stop's generation: a later stop of the same job has another. Pass it to clear."),
  epoch: z
    .number()
    .int()
    .describe(
      "The repository's restore generation: a restore to an earlier point takes a new one. Pass it to clear.",
    ),
  error: z
    .string()
    .describe(
      "What the job found, beginning `storage damaged:`: the phase, up to eight packs read, the error.",
    ),
  stopped_at: z.number().int().describe("When the job stopped; Unix ms."),
});

export const getMaintenance = defineOperation({
  id: "repos.maintenance.get",
  method: "GET",
  path: "/repos/{owner}/{repo}/maintenance",
  summary: "Get a repository's maintenance stops",
  description:
    "Fyrden: the stops of the repository's storage maintenance. A repack, collection or reachability check that found damaged stored data (a delta base no live pack holds, an entry whose bytes fail their check, a reachable object missing) ends failed, and all three stop for the repository until the stop is cleared (`repos.maintenance.clear_stop`); retiring packs and pruning the reflog go on. `stops` is empty while maintenance runs. Takes the `administration:read` permission; users only.",
  input: z.object(RepoInput),
  output: z.object({ stops: z.array(Stop) }),
  permission: "administration:read",
  principals: ["user"],
  rateLimit: "read",
  idempotency: "none",
  mcp: false,
});

export const clearMaintenanceStop = defineOperation({
  id: "repos.maintenance.clear_stop",
  method: "POST",
  path: "/repos/{owner}/{repo}/maintenance/clear-stop",
  summary: "Clear a repository's maintenance stop",
  description:
    "Fyrden: clears the stop `stop` of `job` (as `repos.maintenance.get` gives them): the job is queued again, first giving up what is left of the run that stopped, then starting a new run with no failed restarts counted; with no stop left, the repack and the reachability check are queued too. Damage that is still there stops the job again when a run reads it. Refused (409 `maintenance_not_stopped`) when the job did not stop on damage, and (409 `stop_changed`) when the stop or the restore generation is another (cleared already and stopped again since, or the repository restored since): read the stops again. A retry with the request's `Idempotency-Key` answers the clear again. Audited. Takes the `administration:write` permission; users only.",
  input: z.object({
    ...RepoInput,
    job: MaintenanceJob,
    stop: z.number().int().min(0).describe("The generation of the stop to clear."),
    epoch: z
      .number()
      .int()
      .min(0)
      .describe("The repository's restore generation the stop was listed in."),
  }),
  output: z.object({
    cleared: z.literal(true),
    job: MaintenanceJob,
    stop: z.number().int(),
  }),
  permission: "administration:write",
  principals: ["user"],
  rateLimit: "write",
  idempotency: "key",
  mcp: false,
});
