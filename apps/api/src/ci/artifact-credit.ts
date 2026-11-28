import { ARTIFACT_READ_DAILY, ARTIFACT_UPLOAD_DAILY, CI_DAY_MS, CI_TODAY } from "./budget.js";

export type ArtifactPool = "upload" | "read";

/** Units of one pool a run takes from the directory's day at a time; a grant is all of them or none. Proposed. */
export const ARTIFACT_GRANT_UNITS = 64;

const POOL_COLUMN: Readonly<Record<ArtifactPool, string>> = { upload: "upload", read: "reads" };
const POOL_DAILY: Readonly<Record<ArtifactPool, number>> = {
  upload: ARTIFACT_UPLOAD_DAILY,
  read: ARTIFACT_READ_DAILY,
};

export type ArtifactGrant =
  | { readonly status: "granted"; readonly day: number }
  | { readonly status: "spent"; readonly day: number; readonly retryAt: number };

/**
 * Charges one grant of {@link ARTIFACT_GRANT_UNITS} units of `pool` to today
 * by D1's clock, only while the day stays within the pool's daily units. A
 * grant is never refunded, and one whose answer is lost was charged. Free only.
 */
export async function grantArtifactCredit(
  db: D1Database,
  pool: ArtifactPool,
): Promise<ArtifactGrant> {
  const column = POOL_COLUMN[pool];
  const [charged, clock] = await db.batch([
    db
      .prepare(
        `INSERT INTO ci_artifact_days (day, ${column})
         SELECT ${CI_TODAY}, CAST(?1 AS INTEGER) WHERE ?1 <= ?2
         ON CONFLICT (day) DO UPDATE SET ${column} = ${column} + excluded.${column}
           WHERE ${column} + excluded.${column} <= ?2
         RETURNING day`,
      )
      .bind(ARTIFACT_GRANT_UNITS, POOL_DAILY[pool]),
    db.prepare(`SELECT ${CI_TODAY} AS day, (${CI_TODAY} + 1) * ${CI_DAY_MS} AS midnight`),
  ]);
  const granted = charged?.results[0] as { day: number } | undefined;
  if (granted) return { status: "granted", day: granted.day };
  const times = clock?.results[0] as { day: number; midnight: number } | undefined;
  if (!times) throw new Error("the directory answered no time");
  return { status: "spent", day: times.day, retryAt: times.midnight };
}

/** The deployment's acknowledged artifact bytes (`ci_artifact_storage_total`). */
export async function artifactStorageTotal(db: D1Database): Promise<number> {
  const row = await db
    .prepare("SELECT bytes FROM ci_artifact_storage_total WHERE id = 1")
    .first<{ bytes: number }>();
  return row?.bytes ?? 0;
}

export interface StorageSync {
  readonly runId: string;
  readonly bytes: number;
  readonly rev: number;
  readonly erased: boolean;
  readonly at: number;
}

/**
 * Sends a run's storage count: applied only over a lower `rev` of a row not
 * erased. True when the directory holds this `rev` or a later one, or the
 * run's row is erased: the send is acknowledged.
 */
export async function sendArtifactStorage(db: D1Database, sync: StorageSync): Promise<boolean> {
  const [, read] = await db.batch([
    db
      .prepare(
        `INSERT INTO ci_artifact_storage (run_id, bytes, rev, erased, updated_at) VALUES (?1, ?2, ?3, ?4, ?5)
         ON CONFLICT (run_id) DO UPDATE SET bytes = excluded.bytes, rev = excluded.rev,
           erased = excluded.erased, updated_at = excluded.updated_at
         WHERE excluded.rev > ci_artifact_storage.rev AND ci_artifact_storage.erased = 0`,
      )
      .bind(sync.runId, sync.bytes, sync.rev, sync.erased ? 1 : 0, sync.at),
    db.prepare("SELECT rev, erased FROM ci_artifact_storage WHERE run_id = ?1").bind(sync.runId),
  ]);
  const stored = read?.results[0] as { rev: number; erased: number } | undefined;
  return stored !== undefined && (stored.rev >= sync.rev || stored.erased === 1);
}
