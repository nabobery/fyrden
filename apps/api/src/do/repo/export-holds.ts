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
  /** The token of the directory marker its begin set (see `repos/exports.ts`). */
  readonly directoryToken: string | null;
}

export type BeginExportAnswer =
  | { ok: true; hold: ExportHold }
  /** `repo_moved`: a transfer or rename landed since the directory's marker was set. */
  | {
      ok: false;
      code:
        | "invalid_request"
        | "repo_deleted"
        | "repo_transferring"
        | "repo_not_ready"
        | "repo_moved";
    }
  | { ok: false; code: "export_conflict"; holder: string; fencedUntil: number }
  /**
   * The export was begun before: no longer fencing (its state), or fencing
   * under a directory marker that is gone (`marker_lapsed`).
   */
  | {
      ok: false;
      code: "sealed" | "released" | "cancelled" | "lapsed" | "marker_lapsed";
      hold: ExportHold;
    };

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
  directory_token: string | null;
};

const STANDING = "sealed_at IS NULL AND released_at IS NULL AND cancelled_at IS NULL";

export const validExportId = (id: unknown): id is string =>
  typeof id === "string" && id.length > 0 && id.length <= EXPORT_HOLD_POLICY.maxExportIdLength;

export const validExportMs = (ms: unknown): ms is number =>
  Number.isSafeInteger(ms) && (ms as number) > 0;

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
   * Starts export `exportId`'s fence, until `fencedUntil` (at most the
   * policy's maximum from now; an expired begin is refused), and its
   * asset hold, under the directory marker `directoryToken`. The same
   * export again answers its hold while it fences under that marker, and
   * is refused otherwise. `refusal` says why the repository takes no
   * export now, read in the same transaction; `adopt` runs in it before the
   * fence rises. A refused export is kept cancelled, so no later begin of
   * it raises a fence: its directory marker may be cleared once refused.
   */
  begin(
    input: {
      readonly exportId: string;
      readonly fencedUntil: number;
      readonly assetHoldMs: number;
      readonly directoryToken: string;
    },
    refusal: () =>
      | "repo_deleted"
      | "repo_transferring"
      | "repo_not_ready"
      | "repo_moved"
      | undefined,
    adopt: () => void,
  ): BeginExportAnswer {
    if (
      !validExportId(input.exportId) ||
      !Number.isSafeInteger(input.fencedUntil) ||
      !validExportMs(input.assetHoldMs)
    )
      return { ok: false, code: "invalid_request" };
    return this.#storage().transactionSync((): BeginExportAnswer => {
      const existing = this.#row(input.exportId);
      if (existing) {
        const hold = this.#hold(existing);
        if (hold.state !== "fenced") return { ok: false, code: hold.state, hold };
        return existing.directory_token === input.directoryToken
          ? { ok: true, hold }
          : { ok: false, code: "marker_lapsed", hold };
      }
      const now = this.#now();
      this.#exec("DELETE FROM export_holds WHERE created_at < ?", now - EXPORT_HOLD_POLICY.keepMs);
      const refused = refusal();
      const holder = refused ? undefined : this.fencing();
      if (refused || holder) {
        this.#exec(
          `INSERT INTO export_holds (export_id, fenced_until, assets_until, cancelled_at,
             created_at, directory_token)
           VALUES (?, ?, ?, ?, ?, ?)`,
          input.exportId,
          now,
          now,
          now,
          now,
          input.directoryToken,
        );
        return holder
          ? {
              ok: false,
              code: "export_conflict",
              holder: holder.exportId,
              fencedUntil: holder.fencedUntil,
            }
          : { ok: false, code: refused ?? "repo_not_ready" };
      }
      const expired = input.fencedUntil <= now;
      if (!expired) adopt();
      this.#exec(
        `INSERT INTO export_holds (export_id, fenced_until, assets_until, created_at,
           directory_token)
         VALUES (?, ?, ?, ?, ?)`,
        input.exportId,
        Math.min(input.fencedUntil, now + EXPORT_HOLD_POLICY.fenceMaxMs),
        expired ? now : now + Math.min(input.assetHoldMs, EXPORT_HOLD_POLICY.assetHoldMaxMs),
        now,
        input.directoryToken,
      );
      const hold = this.#hold(this.#row(input.exportId) as HoldRow);
      return expired ? { ok: false, code: "lapsed", hold } : { ok: true, hold };
    });
  }

  /**
   * Extends a standing fence to `fencedUntil` and the asset hold by
   * `assetHoldMs` (each left out is kept), never shortening either, nor
   * past the policy's maximum or the export's lifetime. A sealed export's
   * asset hold renews, its fence does not; neither revives once its bound
   * has passed.
   */
  renew(input: {
    readonly exportId: string;
    readonly fencedUntil?: number;
    readonly assetHoldMs?: number;
  }): RenewExportAnswer {
    if (
      !validExportId(input.exportId) ||
      (input.fencedUntil !== undefined && !Number.isSafeInteger(input.fencedUntil)) ||
      (input.assetHoldMs !== undefined && !validExportMs(input.assetHoldMs))
    )
      return { ok: false, code: "invalid_request" };
    return this.#storage().transactionSync((): RenewExportAnswer => {
      const row = this.#row(input.exportId);
      if (!row) return { ok: false, code: "not_found" };
      const hold = this.#hold(row);
      if (row.cancelled_at !== null) return { ok: false, code: "cancelled", hold };
      if (row.released_at !== null) return { ok: false, code: "released", hold };
      if (hold.state === "lapsed") return { ok: false, code: "lapsed", hold };
      if (input.fencedUntil !== undefined && hold.state === "sealed")
        return { ok: false, code: "sealed", hold };
      if (input.assetHoldMs !== undefined && !hold.assetsHeld)
        return { ok: false, code: "assets_lapsed", hold };
      const now = this.#now();
      const bound = (current: number, until: number | undefined, max: number, lifetime: number) =>
        until === undefined
          ? current
          : Math.max(current, Math.min(until, now + max, row.created_at + lifetime));
      this.#exec(
        "UPDATE export_holds SET fenced_until = ?, assets_until = ? WHERE export_id = ?",
        bound(
          row.fenced_until,
          input.fencedUntil,
          EXPORT_HOLD_POLICY.fenceMaxMs,
          EXPORT_HOLD_POLICY.fenceLifetimeMs,
        ),
        bound(
          row.assets_until,
          input.assetHoldMs === undefined ? undefined : now + input.assetHoldMs,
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
    if (!validExportId(exportId)) return { ok: false, code: "not_found" };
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

  /**
   * Ends the export's fence and asset hold, whatever state it is in. An
   * export this repository does not know, whose directory marker
   * `directoryToken` stands (a begin stopped before its fence rose), is
   * kept cancelled under it, so that begin, arriving late, raises no fence.
   */
  release(exportId: string, directoryToken: string | null): ReleaseExportAnswer {
    if (!validExportId(exportId)) return { ok: false, code: "not_found" };
    return this.#storage().transactionSync((): ReleaseExportAnswer => {
      const row = this.#row(exportId);
      if (!row && directoryToken !== null) {
        const now = this.#now();
        this.#exec(
          `INSERT INTO export_holds (export_id, fenced_until, assets_until, cancelled_at,
             created_at, directory_token)
           VALUES (?, ?, ?, ?, ?, ?)`,
          exportId,
          now,
          now,
          now,
          now,
          directoryToken,
        );
        return { ok: true, hold: this.#hold(this.#row(exportId) as HoldRow) };
      }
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
      directoryToken: row.directory_token,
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
