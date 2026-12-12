import type { Metrics } from "@fyrden/adapters-cloudflare/obs";

/**
 * Allocates a source's next restore generation (1 for a new source) from
 * the directory. The counter lives in D1 because D1 is never restored
 * together with a Durable Object: a restored object always gets a higher
 * generation than any it had before, so consumers can tell its events from
 * the history it replaced.
 */
export async function allocateEpoch(
  db: D1Database,
  sourceId: string,
  metrics?: Metrics,
): Promise<number> {
  metrics?.count("d1.query", { db: "directory", op: "epoch_allocate" });
  const row = await db
    .prepare(
      `INSERT INTO source_epochs (source_id, epoch_gen) VALUES (?, 1)
       ON CONFLICT (source_id) DO UPDATE SET epoch_gen = epoch_gen + 1
       RETURNING epoch_gen`,
    )
    .bind(sourceId)
    .first<{ epoch_gen: number }>();
  if (!row) throw new Error(`allocating an epoch for ${sourceId} returned nothing`);
  return row.epoch_gen;
}

export interface EpochAudit {
  readonly action: string;
  readonly at: number;
  readonly actorId: string;
  /** The act chain as stored (`actChain`), or null. */
  readonly actChain: string | null;
  readonly requestId: string | null;
}

export type AdvancedEpoch =
  | { readonly ok: true; readonly epochGen: number }
  /** The generation is not `expected` (`current`), or the source has none (`current` null). */
  | { readonly ok: false; readonly current: number | null };

/**
 * Raises a source's restore generation from `expected` by one (after a
 * point-in-time restore of its object), and writes `audit`'s row with it,
 * both or neither. Never creates one: a source without a generation is
 * answered `current: null`.
 */
export async function advanceEpoch(
  db: Pick<D1Database, "prepare" | "batch">,
  sourceId: string,
  expected: number,
  audit: EpochAudit,
  metrics?: Metrics,
): Promise<AdvancedEpoch> {
  metrics?.count("d1.query", { db: "directory", op: "epoch_advance" }, 2);
  const [, advanced] = await db.batch<{ epoch_gen: number }>([
    db
      .prepare(
        `INSERT INTO audit_log (at, actor_id, act_chain, action, target_id, details, request_id)
         SELECT ?3, ?4, ?5, ?7, ?1, json_object('from', ?2, 'to', ?2 + 1), ?6
         WHERE EXISTS (SELECT 1 FROM source_epochs WHERE source_id = ?1 AND epoch_gen = ?2)`,
      )
      .bind(
        sourceId,
        expected,
        audit.at,
        audit.actorId,
        audit.actChain,
        audit.requestId,
        audit.action,
      ),
    db
      .prepare(
        `UPDATE source_epochs SET epoch_gen = epoch_gen + 1
         WHERE source_id = ? AND epoch_gen = ? RETURNING epoch_gen`,
      )
      .bind(sourceId, expected),
  ]);
  const epochGen = advanced?.results[0]?.epoch_gen;
  if (epochGen !== undefined) return { ok: true, epochGen };
  metrics?.count("d1.query", { db: "directory", op: "epoch_read" });
  const current = await db
    .prepare("SELECT epoch_gen FROM source_epochs WHERE source_id = ?")
    .bind(sourceId)
    .first<{ epoch_gen: number }>();
  return { ok: false, current: current?.epoch_gen ?? null };
}
