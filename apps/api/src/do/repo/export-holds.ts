import type { RepoGitStorage } from "@fyrden/adapters-cloudflare/git";
import type { Logger } from "@fyrden/adapters-cloudflare/obs";

/*
 * A repository's export holds. While an export captures the repository, its
 * fence refuses every change to what the export captures; the fence stands
 * until its bound, checked at each write, or until the export is sealed,
 * released or cancelled. Its asset hold keeps release assets' objects in R2
 * until the export has copied them. A seal is the export's cutoff: the
 * export may be published as captured, whatever happens to the repository
 * after it but a deletion, which cancels it.
 */

/** Proposed values. */
export const EXPORT_HOLD_POLICY = {
  /** The most a begin or a renewal fences writes for. */
  fenceMaxMs: 10 * 60 * 1000,
  /** The most an export fences writes for from its begin, renewals included. */
  fenceLifetimeMs: 60 * 60 * 1000,
  /** The most a begin or a renewal holds release assets for. */
  assetHoldMaxMs: 60 * 60 * 1000,
  /** The most an export holds release assets for from its begin, renewals included. */
  assetLifetimeMs: 24 * 60 * 60 * 1000,
  /** How long an export's row answers for it; a later begin deletes older rows. */
  keepMs: 7 * 24 * 60 * 60 * 1000,
  maxExportIdLength: 128,
  /** The most a settings change in flight holds a begin off for. */
  settingsLeaseMs: 60 * 1000,
};

export const REPO_EXPORTING = "the repository is being exported; try again in a moment";

/**
 * `fenced`: writes are refused until `fencedUntil`. `lapsed`: the fence
 * passed its bound before a seal, so writes may have changed what was
 * captured. `sealed` stays sealed once released (`releasedAt`).
 */
export type ExportHoldState = "fenced" | "lapsed" | "sealed" | "released" | "cancelled";

export interface ExportHold {
  readonly exportId: string;
  readonly state: ExportHoldState;
  readonly fencedUntil: number;
  readonly assetsUntil: number;
  /** Whether no release asset's object is deleted now for this export. */
  readonly assetsHeld: boolean;
  readonly createdAt: number;
  readonly sealedAt: number | null;
  readonly releasedAt: number | null;
  readonly cancelledAt: number | null;
}

export type BeginExportAnswer =
  | { ok: true; hold: ExportHold }
  | { ok: false; code: "invalid_request" | "repo_deleted" | "repo_transferring" | "repo_not_ready" }
  | { ok: false; code: "export_conflict"; holder: string; fencedUntil: number }
  /** A settings change is in flight: try again once it ends, `until` at the latest. */
  | { ok: false; code: "settings_changing"; until: number };

export type SettingsChangeAnswer = { ok: true } | { ok: false; code: "repo_exporting" };

export type RenewExportAnswer =
  | { ok: true; hold: ExportHold }
  | { ok: false; code: "invalid_request" | "not_found" }
  /** `sealed`: a fence asked of a sealed export. `assets_lapsed`: its asset hold's bound passed. */
  | {
      ok: false;
      code: "sealed" | "released" | "cancelled" | "lapsed" | "assets_lapsed";
      hold: ExportHold;
    };

export type SealExportAnswer =
  | { ok: true; hold: ExportHold }
  | { ok: false; code: "not_found" }
  | { ok: false; code: "released" | "cancelled" | "lapsed"; hold: ExportHold };

export type ReleaseExportAnswer = { ok: true; hold: ExportHold } | { ok: false; code: "not_found" };

type HoldRow = {
  export_id: string;
  fenced_until: number;
  assets_until: number;
  sealed_at: number | null;
  released_at: number | null;
  cancelled_at: number | null;
  created_at: number;
};

const STANDING = "sealed_at IS NULL AND released_at IS NULL AND cancelled_at IS NULL";

const validId = (id: unknown): id is string =>
  typeof id === "string" && id.length > 0 && id.length <= EXPORT_HOLD_POLICY.maxExportIdLength;

const validMs = (ms: unknown): ms is number => Number.isSafeInteger(ms) && (ms as number) > 0;

export class RepoExportHolds {
  constructor(
    private readonly deps: {
      readonly git: RepoGitStorage;
      readonly log: () => Logger;
    },
  ) {}

  /** The export whose fence refuses writes now, if any. */
  fencing(): { exportId: string; fencedUntil: number } | undefined {
    const [row] = this.#exec<{ export_id: string; fenced_until: number }>(
      `SELECT export_id, fenced_until FROM export_holds WHERE ${STANDING} AND fenced_until > ?
       ORDER BY fenced_until DESC LIMIT 1`,
      this.#now(),
    );
    return row && { exportId: row.export_id, fencedUntil: row.fenced_until };
  }

  /** Until when no release asset's object may be deleted; null when no export holds them. */
  assetsHeldUntil(): number | null {
    const [row] = this.#exec<{ until: number | null }>(
      `SELECT max(assets_until) AS until FROM export_holds
       WHERE released_at IS NULL AND cancelled_at IS NULL AND assets_until > ?`,
      this.#now(),
    );
    return row?.until ?? null;
  }

  get(exportId: string): ExportHold | null {
    const row = this.#row(exportId);
    return row ? this.#hold(row) : null;
  }

  /**
   * Starts export `exportId`'s fence and asset hold; the same export again
   * answers its hold as it stands. `refusal` says why the repository takes
   * no export now, read in the same transaction.
   */
  begin(
    input: { readonly exportId: string; readonly fenceMs: number; readonly assetHoldMs: number },
    refusal: () => "repo_deleted" | "repo_transferring" | "repo_not_ready" | undefined,
  ): BeginExportAnswer {
    if (!validId(input.exportId) || !validMs(input.fenceMs) || !validMs(input.assetHoldMs))
      return { ok: false, code: "invalid_request" };
    return this.#storage().transactionSync((): BeginExportAnswer => {
      const existing = this.#row(input.exportId);
      if (existing) return { ok: true, hold: this.#hold(existing) };
      const refused = refusal();
      if (refused) return { ok: false, code: refused };
      const holder = this.fencing();
      if (holder)
        return {
          ok: false,
          code: "export_conflict",
          holder: holder.exportId,
          fencedUntil: holder.fencedUntil,
        };
      const now = this.#now();
      this.#exec("DELETE FROM export_settings_leases WHERE until <= ?", now);
      const [changing] = this.#exec<{ until: number | null }>(
        "SELECT max(until) AS until FROM export_settings_leases",
      );
      if (changing?.until) return { ok: false, code: "settings_changing", until: changing.until };
      this.#exec("DELETE FROM export_holds WHERE created_at < ?", now - EXPORT_HOLD_POLICY.keepMs);
      this.#exec(
        `INSERT INTO export_holds (export_id, fenced_until, assets_until, created_at)
         VALUES (?, ?, ?, ?)`,
        input.exportId,
        now + Math.min(input.fenceMs, EXPORT_HOLD_POLICY.fenceMaxMs),
        now + Math.min(input.assetHoldMs, EXPORT_HOLD_POLICY.assetHoldMaxMs),
        now,
      );
      return { ok: true, hold: this.#hold(this.#row(input.exportId) as HoldRow) };
    });
  }

  /**
   * Admits settings change `leaseId` unless a fence stands, and holds every
   * begin off until it ends or its bound passes: the change writes the
   * directory before the repository, so a fence must not start between.
   */
  beginSettingsChange(leaseId: string): SettingsChangeAnswer {
    return this.#storage().transactionSync((): SettingsChangeAnswer => {
      if (this.fencing()) return { ok: false, code: "repo_exporting" };
      this.#exec(
        `INSERT INTO export_settings_leases (lease_id, until) VALUES (?, ?)
         ON CONFLICT (lease_id) DO UPDATE SET until = excluded.until`,
        leaseId,
        this.#now() + EXPORT_HOLD_POLICY.settingsLeaseMs,
      );
      return { ok: true };
    });
  }

  endSettingsChange(leaseId: string): void {
    this.#exec("DELETE FROM export_settings_leases WHERE lease_id = ?", leaseId);
  }

  /**
   * Extends a standing fence and asset hold (each bound left out is kept),
   * never shortening either, nor past the export's lifetime. A sealed
   * export's asset hold renews, its fence does not; neither revives once
   * its bound has passed.
   */
  renew(input: {
    readonly exportId: string;
    readonly fenceMs?: number;
    readonly assetHoldMs?: number;
  }): RenewExportAnswer {
    if (
      !validId(input.exportId) ||
      (input.fenceMs !== undefined && !validMs(input.fenceMs)) ||
      (input.assetHoldMs !== undefined && !validMs(input.assetHoldMs))
    )
      return { ok: false, code: "invalid_request" };
    return this.#storage().transactionSync((): RenewExportAnswer => {
      const row = this.#row(input.exportId);
      if (!row) return { ok: false, code: "not_found" };
      const hold = this.#hold(row);
      if (row.cancelled_at !== null) return { ok: false, code: "cancelled", hold };
      if (row.released_at !== null) return { ok: false, code: "released", hold };
      if (hold.state === "lapsed") return { ok: false, code: "lapsed", hold };
      if (input.fenceMs !== undefined && hold.state === "sealed")
        return { ok: false, code: "sealed", hold };
      if (input.assetHoldMs !== undefined && !hold.assetsHeld)
        return { ok: false, code: "assets_lapsed", hold };
      const now = this.#now();
      const bound = (current: number, ms: number | undefined, max: number, lifetime: number) =>
        ms === undefined
          ? current
          : Math.max(current, Math.min(now + Math.min(ms, max), row.created_at + lifetime));
      this.#exec(
        "UPDATE export_holds SET fenced_until = ?, assets_until = ? WHERE export_id = ?",
        bound(
          row.fenced_until,
          input.fenceMs,
          EXPORT_HOLD_POLICY.fenceMaxMs,
          EXPORT_HOLD_POLICY.fenceLifetimeMs,
        ),
        bound(
          row.assets_until,
          input.assetHoldMs,
          EXPORT_HOLD_POLICY.assetHoldMaxMs,
          EXPORT_HOLD_POLICY.assetLifetimeMs,
        ),
        input.exportId,
      );
      return { ok: true, hold: this.#hold(this.#row(input.exportId) as HoldRow) };
    });
  }

  /**
   * Seals the export while its fence stands: its capture is the
   * repository's as of now, published whatever happens after but a
   * deletion (which cancels it); the fence ends and the asset hold stays.
   * A sealed export answers sealed again.
   */
  seal(exportId: string): SealExportAnswer {
    if (!validId(exportId)) return { ok: false, code: "not_found" };
    return this.#storage().transactionSync((): SealExportAnswer => {
      const row = this.#row(exportId);
      if (!row) return { ok: false, code: "not_found" };
      const hold = this.#hold(row);
      if (hold.state === "sealed") return { ok: true, hold };
      if (hold.state !== "fenced") return { ok: false, code: hold.state, hold };
      this.#exec(
        "UPDATE export_holds SET sealed_at = ? WHERE export_id = ?",
        this.#now(),
        exportId,
      );
      return { ok: true, hold: this.#hold(this.#row(exportId) as HoldRow) };
    });
  }

  /** Ends the export's fence and asset hold, whatever state it is in. */
  release(exportId: string): ReleaseExportAnswer {
    if (!validId(exportId)) return { ok: false, code: "not_found" };
    return this.#storage().transactionSync((): ReleaseExportAnswer => {
      const row = this.#row(exportId);
      if (!row) return { ok: false, code: "not_found" };
      if (row.released_at === null)
        this.#exec(
          "UPDATE export_holds SET released_at = ? WHERE export_id = ?",
          this.#now(),
          exportId,
        );
      return { ok: true, hold: this.#hold(this.#row(exportId) as HoldRow) };
    });
  }

  /**
   * In the transaction of a deletion's start: every export not released is
   * cancelled, a sealed one too, its fence and asset hold ended, so nothing
   * waits on it and none is published.
   */
  cancelForDeletion(): void {
    this.#cancel("released_at IS NULL", "deleted");
  }

  /**
   * In the transaction of a new restore generation: every export not
   * sealed is cancelled, its fence and asset hold ended, so nothing waits
   * on it.
   */
  cancelUnsealed(): void {
    this.#cancel("sealed_at IS NULL", "restored");
  }

  #cancel(which: string, reason: "deleted" | "restored"): void {
    const cancelled = this.#exec<{ export_id: string }>(
      `UPDATE export_holds SET cancelled_at = ? WHERE ${which} AND cancelled_at IS NULL
       RETURNING export_id`,
      this.#now(),
    );
    for (const { export_id: exportId } of cancelled)
      this.deps.log().info("export cancelled", { exportId, reason });
  }

  #hold(row: HoldRow): ExportHold {
    const now = this.#now();
    const state: ExportHoldState =
      row.cancelled_at !== null
        ? "cancelled"
        : row.sealed_at !== null
          ? "sealed"
          : row.released_at !== null
            ? "released"
            : row.fenced_until > now
              ? "fenced"
              : "lapsed";
    return {
      exportId: row.export_id,
      state,
      fencedUntil: row.fenced_until,
      assetsUntil: row.assets_until,
      assetsHeld: row.cancelled_at === null && row.released_at === null && row.assets_until > now,
      createdAt: row.created_at,
      sealedAt: row.sealed_at,
      releasedAt: row.released_at,
      cancelledAt: row.cancelled_at,
    };
  }

  #row(exportId: string): HoldRow | undefined {
    return this.#exec<HoldRow>("SELECT * FROM export_holds WHERE export_id = ?", exportId)[0];
  }

  #storage() {
    return this.deps.git.context.storage;
  }

  #now() {
    return this.deps.git.context.now();
  }

  #exec<T extends Record<string, SqlStorageValue>>(query: string, ...bindings: unknown[]): T[] {
    const cursor = this.#storage().sql.exec<T>(query, ...bindings);
    const rows = cursor.toArray();
    if (cursor.rowsWritten > 0)
      this.deps.git.context.metrics.count(
        "do.rows_written",
        { class: this.deps.git.context.doClass, op: "export_holds.write" },
        cursor.rowsWritten,
      );
    return rows;
  }
}
