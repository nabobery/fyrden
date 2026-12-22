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

const CURSOR = /^(0|[1-9][0-9]{0,15})\.([1-9][0-9]{0,15})$/;

function cursorOf(cursor: string | undefined): { epoch: number; seq: number } | null {
  const raw = decodeCursor(cursor, (n) => {
    const m = CURSOR.exec(n);
    return m !== null && Number.isSafeInteger(Number(m[1])) && Number.isSafeInteger(Number(m[2]));
  });
  if (raw === "") return null;
  const [epoch = "", seq = ""] = raw.split(".");
  return { epoch: Number(epoch), seq: Number(seq) };
}

export async function listRepoAuditOperation(
  ctx: OpContext,
  input: Input<typeof listRepoAudit>,
): Promise<Output<typeof listRepoAudit>> {
  const before = cursorOf(input.cursor);
  const entry = await repoFor(ctx, input.owner, input.repo, "administration:read");
  ctx.metrics.count("do.request", { class: "RepoDO", method: "auditLog" });
  const page = await ctx.env.REPO.getByName(entry.id).auditLog({
    before,
    limit: input.per_page,
    action: input.action ?? null,
    actorId: input.actor_id ?? null,
  });
  if (page === null)
    throw new OperationError(
      404,
      "repo_not_found",
      `No repository ${entry.ownerHandle}/${entry.name} was found.`,
    );
  if ("stale" in page)
    throw new OperationError(
      409,
      "cursor_stale",
      "The repository was restored since this cursor was made: start again without it.",
    );
  return withActors<Output<typeof listRepoAudit>>(ctx, {
    entries: page.entries.map(entryOutput),
    archived_before: page.archivedBefore,
    next_cursor: page.next === null ? null : encodeCursor(`${page.epoch}.${page.next}`),
  });
}
