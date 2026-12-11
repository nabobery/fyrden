import type { Metrics } from "@fyrden/adapters-cloudflare/obs";
import {
  type BeginExportAnswer,
  EXPORT_HOLD_POLICY,
  type ExportHold,
  type ReleaseExportAnswer,
  type RenewExportAnswer,
  type SealExportAnswer,
  validExportId,
  validExportMs,
} from "../do/repo/export-holds.js";
import { clock } from "../services.js";
import { NOT_TRANSFERRING, notExporting } from "./directory.js";

/*
 * An export's hold on a repository spans the directory and the repository
 * object. The directory's marker (`repos.export_id`, `export_token`,
 * `export_fenced_until`) holds the settings the directory owns; the
 * object's fence holds the rest. Only the directory decides whether the
 * marker has lapsed: a rename or settings change lands only while no marker
 * stands, and one that lands past a lapsed marker clears it in its batch.
 * The object keeps the token of the marker its fence rose under, and a
 * renewal or seal holds only while that marker is still the directory's,
 * so no export is sealed or renewed after a directory change took its lapse,
 * whatever the two clocks say. A seal pins the marker first, so no change
 * lands between the pin and the object's seal. The marker is written before
 * the fence rises or is extended and cleared after the fence ends. Every
 * begin, renewal, seal and release goes through here.
 */

/** The settings the directory owns, as they were when the export's marker was set. */
export interface DirectorySettings {
  readonly name: string;
  readonly nameGen: number;
  readonly isTemplate: boolean;
  readonly expiresAt: number | null;
}

export type BeginRepoExportAnswer =
  | { ok: true; hold: ExportHold; directory: DirectorySettings }
  | Exclude<BeginExportAnswer, { ok: true }>
  | { ok: false; code: "repo_not_found" };

/** Hooks into a seal, after its pin. For tests. */
export const exportHooks: { afterPin?: () => Promise<void> } = {};

/**
 * How long a seal's pin holds the marker past the export's begin: past any
 * fence the export can have (`fenceLifetimeMs`), by as much again, so a
 * seal that stopped after its pin lets the directory go at that bound.
 */
const pinnedUntil = (hold: ExportHold) => hold.createdAt + 2 * EXPORT_HOLD_POLICY.fenceLifetimeMs;

/**
 * Begins export `exportId` of repository `repoId`: sets the directory's
 * marker (refused while another export's stands, a transfer moves the
 * repository or it is not active), then raises the object's fence to the
 * marker's bound under the marker's token, the object recording the
 * directory's name first. The marker is cleared again when the object
 * refuses: an export it already knows answers its state, and one it
 * refuses now it keeps cancelled, so no later begin of it raises a fence.
 */
export async function beginRepoExport(
  env: Env,
  repoId: string,
  input: { readonly exportId: string; readonly fenceMs: number; readonly assetHoldMs: number },
  metrics?: Metrics,
): Promise<BeginRepoExportAnswer> {
  if (
    !validExportId(input.exportId) ||
    !validExportMs(input.fenceMs) ||
    !validExportMs(input.assetHoldMs)
  )
    return { ok: false, code: "invalid_request" };
  const db = env.DIRECTORY;
  const now = clock();
  const fencedUntil = now + Math.min(input.fenceMs, EXPORT_HOLD_POLICY.fenceMaxMs);
  metrics?.count("d1.query", { db: "directory", op: "repo_export_begin" }, 2);
  const [state, marked] = await db.batch<{
    active: number;
    transferring: number;
    export_id: string | null;
    export_token: string;
    export_fenced_until: number;
    name: string;
    name_gen: number;
    is_template: number;
    expires_at: number | null;
  }>([
    db
      .prepare(
        `SELECT state = 'active' AS active, NOT ${NOT_TRANSFERRING} AS transferring,
           export_id, export_fenced_until
         FROM repos WHERE id = ?1`,
      )
      .bind(repoId),
    // The same export's standing marker is kept as it is: its fence may already stand under it.
    db
      .prepare(
        `UPDATE repos SET
           export_token = CASE WHEN export_id = ?2 AND export_fenced_until > ?3
             THEN export_token ELSE ?5 END,
           export_fenced_until = CASE WHEN export_id = ?2 AND export_fenced_until > ?3
             THEN export_fenced_until ELSE ?4 END,
           export_id = ?2
         WHERE id = ?1 AND state = 'active' AND ${NOT_TRANSFERRING}
           AND (export_id = ?2 OR ${notExporting(3)})
         RETURNING name, name_gen, is_template, expires_at, export_token, export_fenced_until`,
      )
      .bind(repoId, input.exportId, now, fencedUntil, crypto.randomUUID()),
  ]);
  const row = marked?.results[0];
  if (!row) {
    const found = state?.results[0];
    if (!found?.active) return { ok: false, code: "repo_not_found" };
    if (found.transferring) return { ok: false, code: "repo_transferring" };
    return {
      ok: false,
      code: "export_conflict",
      holder: found.export_id ?? "",
      fencedUntil: found.export_fenced_until ?? now,
    };
  }
  metrics?.count("do.request", { class: "RepoDO", method: "beginExport" });
  const begun = await env.REPO.getByName(repoId).beginExport({
    exportId: input.exportId,
    fencedUntil: row.export_fenced_until,
    assetHoldMs: input.assetHoldMs,
    directoryToken: row.export_token,
    name: { value: row.name, gen: row.name_gen },
  });
  if (!begun.ok) {
    await clearMarker(env, repoId, input.exportId, row.export_token, metrics);
    return begun;
  }
  return {
    ...begun,
    directory: {
      name: row.name,
      nameGen: row.name_gen,
      isTemplate: row.is_template === 1,
      expiresAt: row.expires_at,
    },
  };
}

/**
 * Renews export `exportId`: a fence by `fenceMs`, extending the export's
 * own marker first (refused, extending nothing, once a directory change
 * took its lapse), an asset hold by `assetHoldMs`. The marker is cleared
 * once the export no longer fences.
 */
export async function renewRepoExport(
  env: Env,
  repoId: string,
  input: { readonly exportId: string; readonly fenceMs?: number; readonly assetHoldMs?: number },
  metrics?: Metrics,
): Promise<RenewExportAnswer> {
  if (
    !validExportId(input.exportId) ||
    (input.fenceMs !== undefined && !validExportMs(input.fenceMs)) ||
    (input.assetHoldMs !== undefined && !validExportMs(input.assetHoldMs))
  )
    return { ok: false, code: "invalid_request" };
  const stub = env.REPO.getByName(repoId);
  let fencedUntil: number | undefined;
  if (input.fenceMs !== undefined) {
    metrics?.count("do.request", { class: "RepoDO", method: "exportHold" });
    const hold = await stub.exportHold({ exportId: input.exportId });
    if (!hold) return { ok: false, code: "not_found" };
    fencedUntil = Math.max(
      hold.fencedUntil,
      Math.min(
        clock() + Math.min(input.fenceMs, EXPORT_HOLD_POLICY.fenceMaxMs),
        hold.createdAt + EXPORT_HOLD_POLICY.fenceLifetimeMs,
      ),
    );
    metrics?.count("d1.query", { db: "directory", op: "repo_export_renew" });
    const extended = await env.DIRECTORY.prepare(
      `UPDATE repos SET export_fenced_until = max(export_fenced_until, ?4)
       WHERE id = ?1 AND export_id = ?2 AND export_token = ?3 RETURNING 1 AS extended`,
    )
      .bind(repoId, input.exportId, hold.directoryToken, fencedUntil)
      .first<{ extended: number }>();
    if (!extended) {
      await settled(env, repoId, hold, metrics);
      return { ok: false, code: notFencing(hold), hold };
    }
  }
  metrics?.count("do.request", { class: "RepoDO", method: "renewExport" });
  const renewed = await stub.renewExport({
    exportId: input.exportId,
    ...(fencedUntil !== undefined && { fencedUntil }),
    ...(input.assetHoldMs !== undefined && { assetHoldMs: input.assetHoldMs }),
  });
  if ("hold" in renewed) await settled(env, repoId, renewed.hold, metrics);
  return renewed;
}

/**
 * Seals export `exportId`: pins its marker in the directory, so no change
 * lands until the object's seal, then seals the object (see
 * `RepoDO.sealExport`), then clears the marker. Refused as `lapsed`, with
 * nothing sealed, once a directory change took the marker's lapse.
 */
export async function sealRepoExport(
  env: Env,
  repoId: string,
  exportId: string,
  metrics?: Metrics,
): Promise<SealExportAnswer> {
  const stub = env.REPO.getByName(repoId);
  metrics?.count("do.request", { class: "RepoDO", method: "exportHold" });
  const hold = await stub.exportHold({ exportId });
  if (!hold) return { ok: false, code: "not_found" };
  if (hold.state === "fenced") {
    metrics?.count("d1.query", { db: "directory", op: "repo_export_pin" });
    const pinned = await env.DIRECTORY.prepare(
      `UPDATE repos SET export_fenced_until = max(export_fenced_until, ?4)
       WHERE id = ?1 AND export_id = ?2 AND export_token = ?3 RETURNING 1 AS pinned`,
    )
      .bind(repoId, exportId, hold.directoryToken, pinnedUntil(hold))
      .first<{ pinned: number }>();
    if (!pinned) return { ok: false, code: "lapsed", hold };
    await exportHooks.afterPin?.();
  }
  metrics?.count("do.request", { class: "RepoDO", method: "sealExport" });
  const sealed = await stub.sealExport({ exportId });
  if ("hold" in sealed) await settled(env, repoId, sealed.hold, metrics);
  return sealed;
}

/** Releases export `exportId` (see `RepoDO.releaseExport`), then clears its marker. */
export async function releaseRepoExport(
  env: Env,
  repoId: string,
  exportId: string,
  metrics?: Metrics,
): Promise<ReleaseExportAnswer> {
  metrics?.count("do.request", { class: "RepoDO", method: "releaseExport" });
  const released = await env.REPO.getByName(repoId).releaseExport({ exportId });
  if (released.ok) await settled(env, repoId, released.hold, metrics);
  return released;
}

/** After a deletion's start cancelled every export of the repository: clears any marker. */
export async function clearExportMarkers(
  env: Env,
  repoId: string,
  metrics?: Metrics,
): Promise<void> {
  metrics?.count("d1.query", { db: "directory", op: "repo_export_clear" });
  await env.DIRECTORY.prepare(
    `UPDATE repos SET export_id = NULL, export_token = NULL, export_fenced_until = NULL
     WHERE id = ?1 AND export_id IS NOT NULL`,
  )
    .bind(repoId)
    .run();
}

/**
 * Clears the export's marker once its `hold` no longer fences: sealed,
 * released, cancelled and lapsed are final, so no later call raises its
 * fence again.
 */
async function settled(
  env: Env,
  repoId: string,
  hold: ExportHold,
  metrics?: Metrics,
): Promise<void> {
  if (hold.state !== "fenced" && hold.directoryToken !== null)
    await clearMarker(env, repoId, hold.exportId, hold.directoryToken, metrics);
}

async function clearMarker(
  env: Env,
  repoId: string,
  exportId: string,
  token: string,
  metrics?: Metrics,
): Promise<void> {
  metrics?.count("d1.query", { db: "directory", op: "repo_export_clear" });
  await env.DIRECTORY.prepare(
    `UPDATE repos SET export_id = NULL, export_token = NULL, export_fenced_until = NULL
     WHERE id = ?1 AND export_id = ?2 AND export_token = ?3`,
  )
    .bind(repoId, exportId, token)
    .run();
}

/** A renewal's refusal of a fence its marker no longer holds, in `RepoExportHolds.renew`'s order. */
const notFencing = (hold: ExportHold): "sealed" | "released" | "cancelled" | "lapsed" =>
  hold.cancelledAt !== null
    ? "cancelled"
    : hold.releasedAt !== null
      ? "released"
      : hold.state === "sealed"
        ? "sealed"
        : "lapsed";
