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
 * `export_fenced_until`) holds the name, template flag and expiry. The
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

/** Hooks into begins, renewals and seals at their pause points. For tests. */
export const exportHooks: {
  /** A begin, after the directory's marker is set and before the object's fence rises. */
  afterMark?: () => Promise<void>;
  /** A renewal or seal, after it read the export's hold. */
  afterRead?: () => Promise<void>;
  /** A renewal, after it extended the directory's marker. */
  afterExtend?: () => Promise<void>;
  afterRenew?: () => Promise<void>;
  /** A seal, after its pin. */
  afterPin?: () => Promise<void>;
} = {};

/**
 * How long a seal's pin holds the marker past the export's begin: past any
 * fence the export can have (`fenceLifetimeMs`), by as much again, so a
 * seal that stopped after its pin lets the directory go at that bound.
 */
const pinnedUntil = (hold: ExportHold) => hold.createdAt + 2 * EXPORT_HOLD_POLICY.fenceLifetimeMs;

/**
 * Begins export `exportId` of repository `repoId` for its owner `ownerId`:
 * sets the directory's marker (refused while another export's stands, a
 * transfer moves the repository or it is not active; `repo_moved` when
 * the repository is no longer `ownerId`'s), then raises the object's fence to the
 * marker's bound under the marker's token, the object recording the
 * directory's name first; refused (`repo_moved`) when a transfer or rename
 * landed in between. The marker is cleared again when the object
 * refuses: an export it already knows answers its state, and one it
 * refuses now it keeps cancelled, so no later begin of it raises a fence.
 */
export async function beginRepoExport(
  env: Env,
  repoId: string,
  input: {
    readonly exportId: string;
    readonly ownerId: string;
    readonly fenceMs: number;
    readonly assetHoldMs: number;
    /**
     * Throw to stop before raising the fence if the caller lost ownership.
     * Another attempt may already rely on the same marker, even to seal.
     * The current owner can release it or let it expire.
     */
    readonly beforeFence?: () => void;
  },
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
    owned: number;
    updating: number;
    export_id: string | null;
    export_token: string;
    export_fenced_until: number;
    owner_id: string;
    name: string;
    name_gen: number;
    is_template: number;
    expires_at: number | null;
  }>([
    db
      .prepare(
        `SELECT state = 'active' AS active, NOT ${NOT_TRANSFERRING} AS transferring,
           owner_id = ?2 AS owned, export_id, export_fenced_until,
           EXISTS (SELECT 1 FROM repo_settings_writes WHERE repo_id = ?1 AND expires_at > ?3) AS updating
         FROM repos WHERE id = ?1`,
      )
      .bind(repoId, input.ownerId, now),
    // The same export's standing marker is kept as it is: its fence may already stand under it.
    db
      .prepare(
        `UPDATE repos SET
           export_token = CASE WHEN export_id = ?2 AND export_fenced_until > ?3
             THEN export_token ELSE ?5 END,
           export_fenced_until = CASE WHEN export_id = ?2 AND export_fenced_until > ?3
             THEN export_fenced_until ELSE ?4 END,
           export_id = ?2
         WHERE id = ?1 AND state = 'active' AND ${NOT_TRANSFERRING} AND owner_id = ?6
           AND NOT EXISTS (SELECT 1 FROM repo_settings_writes WHERE repo_id = ?1 AND expires_at > ?3)
           AND (export_id = ?2 OR ${notExporting(3)})
         RETURNING owner_id, name, name_gen, is_template, expires_at, export_token,
           export_fenced_until`,
      )
      .bind(repoId, input.exportId, now, fencedUntil, crypto.randomUUID(), input.ownerId),
  ]);
  const row = marked?.results[0];
  if (!row) {
    const found = state?.results[0];
    if (!found?.active) return { ok: false, code: "repo_not_found" };
    if (found.transferring) return { ok: false, code: "repo_transferring" };
    if (!found.owned) return { ok: false, code: "repo_moved" };
    if (found.updating) return { ok: false, code: "repo_not_ready" };
    return {
      ok: false,
      code: "export_conflict",
      holder: found.export_id ?? "",
      fencedUntil: found.export_fenced_until ?? now,
    };
  }
  await exportHooks.afterMark?.();
  input.beforeFence?.();
  metrics?.count("do.request", { class: "RepoDO", method: "beginExport" });
  const begun = await env.REPO.getByName(repoId).beginExport({
    exportId: input.exportId,
    fencedUntil: row.export_fenced_until,
    assetHoldMs: input.assetHoldMs,
    directoryToken: row.export_token,
    ownerId: row.owner_id,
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
 * Renews export `exportId`: a fence by `fenceMs` and an asset hold by
 * `assetHoldMs`. An export that does not fence answers its state. While it
 * fences unsealed, its own marker must stand (refused as `lapsed`,
 * extending nothing, once a directory change took its lapse); a fence
 * extends the marker first, then the object's fence alone, so any later
 * refusal of it ends the fence and clears the marker; the asset hold comes
 * last. A refused asset hold may so leave the fence extended, alike in the
 * directory and the object. The marker is cleared once the export no
 * longer fences. `beforeMutation`, when given, is called right before
 * each extension: a throw stops the renewal there and is passed on (a
 * caller that no longer owns its work).
 */
export async function renewRepoExport(
  env: Env,
  repoId: string,
  input: {
    readonly exportId: string;
    readonly fenceMs?: number;
    readonly assetHoldMs?: number;
    readonly beforeMutation?: () => void;
  },
  metrics?: Metrics,
): Promise<RenewExportAnswer> {
  if (
    !validExportId(input.exportId) ||
    (input.fenceMs !== undefined && !validExportMs(input.fenceMs)) ||
    (input.assetHoldMs !== undefined && !validExportMs(input.assetHoldMs))
  )
    return { ok: false, code: "invalid_request" };
  const stub = env.REPO.getByName(repoId);
  metrics?.count("do.request", { class: "RepoDO", method: "exportHold" });
  let hold = await stub.exportHold({ exportId: input.exportId });
  if (!hold) return { ok: false, code: "not_found" };
  await exportHooks.afterRead?.();
  let refused = renewalRefusal(hold, input);
  if (!refused && hold.state === "fenced") {
    const fencedUntil =
      input.fenceMs === undefined
        ? undefined
        : Math.max(
            hold.fencedUntil,
            Math.min(
              clock() + Math.min(input.fenceMs, EXPORT_HOLD_POLICY.fenceMaxMs),
              hold.createdAt + EXPORT_HOLD_POLICY.fenceLifetimeMs,
            ),
          );
    input.beforeMutation?.();
    metrics?.count("d1.query", { db: "directory", op: "repo_export_renew" });
    const marked = await env.DIRECTORY.prepare(
      `UPDATE repos SET export_fenced_until = max(export_fenced_until, coalesce(?4, 0))
       WHERE id = ?1 AND export_id = ?2 AND export_token = ?3 RETURNING 1 AS marked`,
    )
      .bind(repoId, input.exportId, hold.directoryToken, fencedUntil ?? null)
      .first<{ marked: number }>();
    if (!marked) {
      // A seal may have taken the marker meanwhile: the export's state then answers.
      metrics?.count("do.request", { class: "RepoDO", method: "exportHold" });
      hold = (await stub.exportHold({ exportId: input.exportId })) ?? hold;
      refused = hold.state === "fenced" ? "lapsed" : renewalRefusal(hold, input);
    } else {
      await exportHooks.afterExtend?.();
    }
    if (marked && fencedUntil !== undefined) {
      input.beforeMutation?.();
      metrics?.count("do.request", { class: "RepoDO", method: "renewExport" });
      const renewed = await stub.renewExport({ exportId: input.exportId, fencedUntil });
      if (!renewed.ok || input.assetHoldMs === undefined) {
        return finishRenewal(renewed);
      }
    }
  }
  if (refused) {
    await settled(env, repoId, hold, metrics);
    return { ok: false, code: refused, hold };
  }
  input.beforeMutation?.();
  metrics?.count("do.request", { class: "RepoDO", method: "renewExport" });
  const renewed = await stub.renewExport({
    exportId: input.exportId,
    ...(input.assetHoldMs !== undefined && { assetHoldMs: input.assetHoldMs }),
  });
  return finishRenewal(renewed);

  async function finishRenewal(answer: RenewExportAnswer): Promise<RenewExportAnswer> {
    if (!answer.ok || answer.hold.state !== "fenced") {
      if ("hold" in answer) await settled(env, repoId, answer.hold, metrics);
      return answer;
    }
    await exportHooks.afterRenew?.();
    metrics?.count("d1.query", { db: "directory", op: "repo_export_marker" });
    const token = answer.hold.directoryToken;
    const current = await env.DIRECTORY.withSession("first-primary")
      .prepare("SELECT 1 FROM repos WHERE id = ? AND export_id = ? AND export_token = ?")
      .bind(repoId, input.exportId, token)
      .first();
    if (current) return answer;
    // A seal may have removed the marker. Only an unsealed export lost its cutoff.
    input.beforeMutation?.();
    metrics?.count("do.request", { class: "RepoDO", method: "releaseExport" });
    const result = await stub.releaseExport({
      exportId: input.exportId,
      directoryToken: token,
      onlyUnsealed: true,
    });
    if (!result.ok) return result;
    if (result.hold.state === "sealed") {
      const code = renewalRefusal(result.hold, input);
      return code ? { ok: false, code, hold: result.hold } : result;
    }
    return { ok: false, code: "lapsed", hold: result.hold };
  }
}

/**
 * Seals export `exportId`: pins its marker in the directory, so no change
 * lands until the object's seal, then seals the object (see
 * `RepoDO.sealExport`), then clears the marker. Refused as `lapsed`, with
 * nothing sealed, once a directory change took the marker's lapse.
 * `options.beforeMutation` is called right before the pin and the seal, as
 * in `renewRepoExport`.
 */
export async function sealRepoExport(
  env: Env,
  repoId: string,
  exportId: string,
  metrics?: Metrics,
  options: { readonly beforeMutation?: () => void } = {},
): Promise<SealExportAnswer> {
  const stub = env.REPO.getByName(repoId);
  metrics?.count("do.request", { class: "RepoDO", method: "exportHold" });
  const hold = await stub.exportHold({ exportId });
  if (!hold) return { ok: false, code: "not_found" };
  await exportHooks.afterRead?.();
  if (hold.state === "fenced") {
    options.beforeMutation?.();
    metrics?.count("d1.query", { db: "directory", op: "repo_export_pin" });
    const pinned = await env.DIRECTORY.prepare(
      `UPDATE repos SET export_fenced_until = max(export_fenced_until, ?4)
       WHERE id = ?1 AND export_id = ?2 AND export_token = ?3 RETURNING 1 AS pinned`,
    )
      .bind(repoId, exportId, hold.directoryToken, pinnedUntil(hold))
      .first<{ pinned: number }>();
    if (!pinned) {
      metrics?.count("do.request", { class: "RepoDO", method: "exportHold" });
      const current = await stub.exportHold({ exportId });
      if (!current) return { ok: false, code: "not_found" };
      if (current.state === "sealed") return { ok: true, hold: current };
      return {
        ok: false,
        code: current.state === "fenced" ? "lapsed" : current.state,
        hold: current,
      };
    }
    await exportHooks.afterPin?.();
  }
  options.beforeMutation?.();
  metrics?.count("do.request", { class: "RepoDO", method: "sealExport" });
  const sealed = await stub.sealExport({ exportId });
  if ("hold" in sealed) await settled(env, repoId, sealed.hold, metrics);
  return sealed;
}

/**
 * Releases export `exportId` (see `RepoDO.releaseExport`), then clears its
 * marker. A begin stopped after its marker is unwound: the object keeps the
 * export cancelled under that marker's token first, so the begin cannot
 * raise its fence after. `options.beforeMutation` is called right before
 * the release, as in `renewRepoExport`.
 */
export async function releaseRepoExport(
  env: Env,
  repoId: string,
  exportId: string,
  metrics?: Metrics,
  options: { readonly beforeMutation?: () => void } = {},
): Promise<ReleaseExportAnswer> {
  if (!validExportId(exportId)) return { ok: false, code: "not_found" };
  metrics?.count("d1.query", { db: "directory", op: "repo_export_marker" });
  const marker = await env.DIRECTORY.prepare(
    "SELECT export_token FROM repos WHERE id = ?1 AND export_id = ?2",
  )
    .bind(repoId, exportId)
    .first<{ export_token: string }>();
  options.beforeMutation?.();
  metrics?.count("do.request", { class: "RepoDO", method: "releaseExport" });
  const released = await env.REPO.getByName(repoId).releaseExport({
    exportId,
    directoryToken: marker?.export_token ?? null,
  });
  if (released.ok) {
    await settled(env, repoId, released.hold, metrics);
    if (marker && marker.export_token !== released.hold.directoryToken)
      await clearMarker(env, repoId, exportId, marker.export_token, metrics);
  }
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

/** Why the object would refuse renewal `input` of `hold`, in `RepoExportHolds.renew`'s order. */
function renewalRefusal(
  hold: ExportHold,
  input: { readonly fenceMs?: number; readonly assetHoldMs?: number },
): "sealed" | "released" | "cancelled" | "lapsed" | "assets_lapsed" | undefined {
  if (hold.cancelledAt !== null) return "cancelled";
  if (hold.releasedAt !== null) return "released";
  if (hold.state === "lapsed") return "lapsed";
  if (input.fenceMs !== undefined && hold.state === "sealed") return "sealed";
  if (input.assetHoldMs !== undefined && !hold.assetsHeld) return "assets_lapsed";
  return undefined;
}
