type Storage = Pick<DurableObjectStorage, "sql">;

export const AUDIT_SCAN_ROWS = 1_000;

export interface AuditLogQuery {
  /** Only rows below this sequence number of this epoch; null from the newest. */
  readonly before: { readonly epoch: number; readonly seq: number } | null;
  readonly limit: number;
  readonly action: string | null;
  readonly actorId: string | null;
}

export interface AuditLogEntry {
  readonly seq: number;
  readonly at: number;
  readonly actorId: string | null;
  readonly actChain: readonly string[];
  readonly action: string;
  /** As recorded (JSON): the API shows an allowlist of it. */
  readonly details: string | null;
}

export type AuditLogPage =
  | {
      readonly epoch: number;
      readonly entries: AuditLogEntry[];
      /**
       * The next read's `before.seq`: the last entry returned when another
       * match follows it, else the last row examined when the scan stopped
       * at its bound; null when no row is left.
       */
      readonly next: number | null;
      /**
       * Rows of this storage's history written at or before this time may
       * have been pruned after archiving; null when none were.
       */
      readonly archivedBefore: number | null;
    }
  | { readonly stale: true };

type Row = {
  seq: number;
  at: number;
  actor_id: string | null;
  act_chain: string | null;
  action: string;
  details: string | null;
};

// AUTOINCREMENT numbers are not reused within one storage history (a
// restore starts another epoch), and the archiver prunes only archived
// rows, oldest first: a gap below the lowest held number means pruning.
function archivedBefore(storage: Storage, now: number): number | null {
  const oldest = storage.sql
    .exec<{ seq: number; at: number }>("SELECT seq, at FROM audit_log ORDER BY seq LIMIT 1")
    .toArray()[0];
  if (oldest) return oldest.seq > 1 ? oldest.at : null;
  const written =
    storage.sql
      .exec<{ seq: number }>("SELECT seq FROM sqlite_sequence WHERE name = 'audit_log'")
      .toArray()[0]?.seq ?? 0;
  return written > 0 ? now : null;
}

export function readAuditLog(
  storage: Storage,
  epoch: number,
  query: AuditLogQuery,
  now: number,
): AuditLogPage {
  if (query.before !== null && query.before.epoch !== epoch) return { stale: true };
  const rows = storage.sql.exec<Row>(
    `SELECT seq, at, actor_id, act_chain, action, details FROM audit_log
     WHERE seq < ? ORDER BY seq DESC LIMIT ?`,
    query.before?.seq ?? Number.MAX_SAFE_INTEGER,
    AUDIT_SCAN_ROWS,
  );
  const entries: AuditLogEntry[] = [];
  let next: number | null = null;
  let examined = 0;
  let lastExamined: number | null = null;
  for (const row of rows) {
    examined++;
    lastExamined = row.seq;
    if (query.action !== null && row.action !== query.action) continue;
    if (query.actorId !== null && row.actor_id !== query.actorId) continue;
    if (entries.length === query.limit) {
      next = entries.at(-1)?.seq ?? null;
      break;
    }
    entries.push({
      seq: row.seq,
      at: row.at,
      actorId: row.actor_id,
      actChain: row.act_chain === null ? [] : (JSON.parse(row.act_chain) as string[]),
      action: row.action,
      details: row.details,
    });
  }
  if (next === null && examined === AUDIT_SCAN_ROWS) next = lastExamined;
  return { epoch, entries, next, archivedBefore: archivedBefore(storage, now) };
}
