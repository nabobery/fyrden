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
 * object. The directory's marker (`repos.export_id`, `export_fenced_until`)
 * holds the settings the directory owns: a rename or settings change lands
 * only while no marker stands. The object's fence holds the rest. The marker
 * is written before the fence rises or is extended, to the bound the fence
 * then takes, and cleared after the fence ends, so it never ends before the
 * fence. Every begin, renewal, seal and release goes through here.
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

/**
 * Begins export `exportId` of repository `repoId`: sets the directory's
 * marker (refused while another export's stands, a transfer moves the
 * repository or it is not active), then raises the object's fence to the
 * marker's bound, the object recording the directory's name first. The
 * marker is cleared again when the object refuses (it keeps the export
 * cancelled, so no later begin of it raises a fence) or answers a hold that
 * no longer fences (the same export, sealed or released before).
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
    export_fenced_until: number | null;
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
    // The same export again keeps its standing bound: its fence may already have taken it.
    db
      .prepare(
        `UPDATE repos SET export_id = ?2,
           export_fenced_until = CASE WHEN export_id = ?2 AND export_fenced_until > ?3
             THEN export_fenced_until ELSE ?4 END
         WHERE id = ?1 AND state = 'active' AND ${NOT_TRANSFERRING}
           AND (export_id = ?2 OR ${notExporting(3)})
         RETURNING name, name_gen, is_template, expires_at, export_fenced_until`,
      )
      .bind(repoId, input.exportId, now, fencedUntil),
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
  const directory: DirectorySettings = {
    name: row.name,
    nameGen: row.name_gen,
    isTemplate: row.is_template === 1,
    expiresAt: row.expires_at,
  };
  metrics?.count("do.request", { class: "RepoDO", method: "beginExport" });
  const begun = await env.REPO.getByName(repoId).beginExport({
    exportId: input.exportId,
    fencedUntil: row.export_fenced_until ?? fencedUntil,
    assetHoldMs: input.assetHoldMs,
    name: { value: row.name, gen: row.name_gen },
  });
  if (!begun.ok) await clearMarker(env, repoId, input.exportId, metrics);
  else await settled(env, repoId, input.exportId, begun.hold, metrics);
  return begun.ok ? { ...begun, directory } : begun;
}

/**
 * Renews export `exportId`: a fence by `fenceMs` (to the same bound on the
 * marker first, which must still stand), an asset hold by `assetHoldMs`.
 * The marker is cleared once the export no longer fences.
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
    const now = clock();
    fencedUntil = Math.max(
      hold.fencedUntil,
      Math.min(
        now + Math.min(input.fenceMs, EXPORT_HOLD_POLICY.fenceMaxMs),
        hold.createdAt + EXPORT_HOLD_POLICY.fenceLifetimeMs,
      ),
    );
    metrics?.count("d1.query", { db: "directory", op: "repo_export_renew" });
    const extended = await env.DIRECTORY.prepare(
      `UPDATE repos SET export_fenced_until = max(export_fenced_until, ?3)
       WHERE id = ?1 AND export_id = ?2 AND NOT ${notExporting(4)} RETURNING 1 AS extended`,
    )
      .bind(repoId, input.exportId, fencedUntil, now)
      .first<{ extended: number }>();
    if (!extended) {
      // The marker lapsed with the fence, or the export no longer fences.
      await clearMarker(env, repoId, input.exportId, metrics);
      return { ok: false, code: notFencing(hold), hold };
    }
  }
  metrics?.count("do.request", { class: "RepoDO", method: "renewExport" });
  const renewed = await stub.renewExport({
    exportId: input.exportId,
    ...(fencedUntil !== undefined && { fencedUntil }),
    ...(input.assetHoldMs !== undefined && { assetHoldMs: input.assetHoldMs }),
  });
  await settled(env, repoId, input.exportId, "hold" in renewed ? renewed.hold : undefined, metrics);
  return renewed;
}

/** Seals export `exportId` (see `RepoDO.sealExport`), then clears its marker. */
export async function sealRepoExport(
  env: Env,
  repoId: string,
  exportId: string,
  metrics?: Metrics,
): Promise<SealExportAnswer> {
  metrics?.count("do.request", { class: "RepoDO", method: "sealExport" });
  const sealed = await env.REPO.getByName(repoId).sealExport({ exportId });
  await settled(env, repoId, exportId, "hold" in sealed ? sealed.hold : undefined, metrics);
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
  await settled(env, repoId, exportId, "hold" in released ? released.hold : undefined, metrics);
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
    `UPDATE repos SET export_id = NULL, export_fenced_until = NULL
     WHERE id = ?1 AND export_id IS NOT NULL`,
  )
    .bind(repoId)
    .run();
}

/**
 * Clears the export's marker once its `hold` no longer fences: sealed,
 * released, cancelled and lapsed are final, so no later call raises its
 * fence again. An answer with no hold (no such export) leaves the marker:
 * a begin of the export may be on its way to the repository object.
 */
async function settled(
  env: Env,
  repoId: string,
  exportId: string,
  hold: ExportHold | undefined,
  metrics?: Metrics,
): Promise<void> {
  if (hold && hold.state !== "fenced") await clearMarker(env, repoId, exportId, metrics);
}

async function clearMarker(
  env: Env,
  repoId: string,
  exportId: string,
  metrics?: Metrics,
): Promise<void> {
  metrics?.count("d1.query", { db: "directory", op: "repo_export_clear" });
  await env.DIRECTORY.prepare(
    `UPDATE repos SET export_id = NULL, export_fenced_until = NULL
     WHERE id = ?1 AND export_id = ?2`,
  )
    .bind(repoId, exportId)
    .run();
}

/** A renewal's refusal of a fence the marker no longer holds, in `RepoExportHolds.renew`'s order. */
const notFencing = (hold: ExportHold): "sealed" | "released" | "cancelled" | "lapsed" =>
  hold.cancelledAt !== null
    ? "cancelled"
    : hold.releasedAt !== null
      ? "released"
      : hold.state === "sealed"
        ? "sealed"
        : "lapsed";
