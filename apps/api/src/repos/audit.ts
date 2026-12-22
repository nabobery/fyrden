import type { Input, listRepoAudit, Output } from "@fyrden/api-contract";
import type { AuditLogEntry } from "../do/repo/audit-log.js";
import { repoFor } from "../git/chunked/operations.js";
import { decodeCursor, encodeCursor } from "../ops/cursor.js";
import { type OpContext, OperationError } from "../ops/execute.js";
import { type Unresolved, withActors } from "./actors.js";

type Entry = Output<typeof listRepoAudit>["entries"][number];

const INTEGER_DETAILS = ["number", "comment", "thread", "milestone", "release", "refs"] as const;
const STRING_DETAILS = ["label", "tag", "sha", "method", "reason", "base", "head", "via"] as const;

/**
 * The details an entry shows: the listed keys alone, each only with a value
 * of its type. Anything else a row records (refusals, rule sets, names
 * before a rename, asset uploaders' grants) is never shown.
 */
export function auditDetails(raw: unknown): Entry["details"] {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return {};
  const record = raw as Record<string, unknown>;
  const shown: Record<string, number | string> = {};
  for (const key of INTEGER_DETAILS) {
    const value = record[key];
    if (typeof value === "number" && Number.isSafeInteger(value)) shown[key] = value;
  }
  for (const key of STRING_DETAILS) {
    const value = record[key];
    if (typeof value === "string" && value.length <= 256) shown[key] = value;
  }
  return shown;
}

const entryOutput = (entry: AuditLogEntry): Unresolved<Entry> => ({
  id: entry.seq,
  at: entry.at,
  action: entry.action,
  actor: entry.actorId === null ? null : { id: entry.actorId },
  performed_via_agents: [...entry.actChain],
  details: auditDetails(entry.details === null ? null : JSON.parse(entry.details)),
});

export async function listRepoAuditOperation(
  ctx: OpContext,
  input: Input<typeof listRepoAudit>,
): Promise<Output<typeof listRepoAudit>> {
  const cursor = decodeCursor(input.cursor, (n) => /^[1-9][0-9]{0,15}$/.test(n));
  const entry = await repoFor(ctx, input.owner, input.repo, "administration:read");
  ctx.metrics.count("do.request", { class: "RepoDO", method: "auditLog" });
  const page = await ctx.env.REPO.getByName(entry.id).auditLog({
    before: cursor === "" ? null : Number(cursor),
    limit: input.per_page + 1,
    action: input.action ?? null,
    actorId: input.actor_id ?? null,
  });
  if (page === null)
    throw new OperationError(
      404,
      "repo_not_found",
      `No repository ${entry.ownerHandle}/${entry.name} was found.`,
    );
  const shown = page.entries.slice(0, input.per_page);
  const last = shown.at(-1);
  return withActors<Output<typeof listRepoAudit>>(ctx, {
    entries: shown.map(entryOutput),
    archived_before: page.archivedBefore,
    next_cursor:
      page.entries.length > input.per_page && last ? encodeCursor(String(last.seq)) : null,
  });
}
