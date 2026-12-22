type Storage = Pick<DurableObjectStorage, "sql">;

export interface AuditLogQuery {
  /** Only rows with a lower sequence number; null from the newest. */
  readonly before: number | null;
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
  /** As recorded (JSON), for the API to choose from. */
  readonly details: string | null;
}

export interface AuditLogPage {
  readonly entries: AuditLogEntry[];
  /**
   * Rows written before this time were pruned after archiving and are not
   * read here; null when none were.
   */
  readonly archivedBefore: number | null;
}

type Row = {
  seq: number;
  at: number;
  actor_id: string | null;
  act_chain: string | null;
  action: string;
  details: string | null;
};

const parsed = (json: string | null): unknown => (json === null ? null : JSON.parse(json));

/**
 * When the oldest rows still held were written, if older ones were pruned.
 * Sequence numbers are AUTOINCREMENT, never reused, and the archiver prunes
 * only the oldest archived rows: a lowest held number above 1, or none held
 * though some were written, means rows were pruned.
 */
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

/** A page of the repository's audit log, newest first, by sequence number. */
export function readAuditLog(storage: Storage, query: AuditLogQuery, now: number): AuditLogPage {
  const rows = storage.sql
    .exec<Row>(
      `SELECT seq, at, actor_id, act_chain, action, details FROM audit_log
       WHERE seq < ?1 AND (?2 IS NULL OR action = ?2) AND (?3 IS NULL OR actor_id = ?3)
       ORDER BY seq DESC LIMIT ?4`,
      query.before ?? Number.MAX_SAFE_INTEGER,
      query.action,
      query.actorId,
      query.limit,
    )
    .toArray();
  return {
    entries: rows.map((row) => ({
      seq: row.seq,
      at: row.at,
      actorId: row.actor_id,
      actChain: (parsed(row.act_chain) as string[] | null) ?? [],
      action: row.action,
      details: row.details,
    })),
    archivedBefore: archivedBefore(storage, now),
  };
}
