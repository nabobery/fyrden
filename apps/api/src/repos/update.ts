import type { Input, Output, updateRepo } from "@fyrden/api-contract";
import { repoFor } from "../git/chunked/operations.js";
import { type OpContext, OperationError } from "../ops/execute.js";
import { clock } from "../services.js";
import { checkedExpiry } from "./create.js";
import {
  defaultBranchOf,
  NOT_TRANSFERRING,
  notExporting,
  type RepoEntry,
  renameRepo,
  updateDirectorySettings,
} from "./directory.js";
import { repoOutput, starCounts, visibleParents } from "./output.js";
import { repoExporting } from "./pulls.js";

const branchNotFound = (branch: string) =>
  new OperationError(422, "branch_not_found", `The repository has no branch ${branch}.`);

const partlyApplied = () =>
  new OperationError(
    409,
    "update_partly_applied",
    "Some repository settings changed before the export blocked the rest. Check the repository and send only the remaining changes with a new key.",
  );

const transferring = () =>
  new OperationError(
    409,
    "repo_transferring",
    "The repository is being transferred; its settings change once it lands.",
  );

/** Hooks into an update, before each of its writes. For tests. */
export const updateHooks: {
  beforeWrite?: (write: "rename" | "repository" | "settings") => Promise<void>;
} = {};

/**
 * The `repos.update` operation. A rename goes to the directory first (it
 * owns names and refuses a taken one); then the repository object records
 * the directory's name with the other settings and emits one snapshot;
 * then the directory takes the template flag and expiry. Every update hands
 * the object the directory's current name, so one that missed a rename (a
 * failure in between) catches up on the next update. A mixed update
 * holds off export admission in the directory. Only an export refusal
 * before any change may free the idempotency key.
 */
export async function updateRepoOperation(
  ctx: OpContext,
  input: Input<typeof updateRepo>,
): Promise<Output<typeof updateRepo>> {
  const { env, auth, metrics } = ctx;
  const entry = await repoFor(ctx, input.owner, input.repo, "administration:write");
  // An agent's scratch repositories expire: it may move the date, its user may clear it.
  if (input.expires_at === null && auth.principalType === "agent")
    throw new OperationError(
      403,
      "forbidden",
      "An agent may change when a repository expires, not clear it; its user may.",
    );
  // Checked first, so an invalid expiry changes nothing.
  const expiresAt =
    input.expires_at === undefined || input.expires_at === null
      ? input.expires_at
      : checkedExpiry(input.expires_at);
  const renaming = input.name !== undefined && input.name !== entry.name;
  const directorySettings = input.is_template !== undefined || expiresAt !== undefined;
  const objectSettings = input.description !== undefined || input.default_branch !== undefined;
  if ([renaming, directorySettings, objectSettings].filter(Boolean).length < 2)
    return applyUpdate(ctx, input, entry, expiresAt);

  const now = clock();
  const until = now + 60_000;
  const token = crypto.randomUUID();
  const db = env.DIRECTORY;
  metrics.count("d1.query", { db: "directory", op: "repo_settings" }, 3);
  const [, state, admitted] = await db.batch<{ transferring: number }>([
    db
      .prepare("DELETE FROM repo_settings_writes WHERE repo_id = ? AND expires_at <= ?")
      .bind(entry.id, now),
    db
      .prepare(`SELECT NOT ${NOT_TRANSFERRING} AS transferring FROM repos
      WHERE id = ? AND owner_id = ? AND state = 'active'`)
      .bind(entry.id, entry.ownerId),
    db
      .prepare(`INSERT INTO repo_settings_writes (repo_id, expires_at, token)
      SELECT id, ?3, ?4 FROM repos WHERE id = ?1 AND owner_id = ?2 AND state = 'active'
        AND ${NOT_TRANSFERRING} AND ${notExporting(5)}`)
      .bind(entry.id, entry.ownerId, until, token, now),
  ]);
  if (!state?.results[0])
    throw new OperationError(404, "repo_not_found", "The repository is no longer available.");
  if (state.results[0].transferring) throw transferring();
  if (!admitted?.meta.changes) {
    if (renaming) throw repoExporting();
    return applyUpdate(ctx, input, entry, expiresAt, "export_marked");
  }
  try {
    return await applyUpdate(ctx, input, entry, expiresAt);
  } finally {
    metrics.count("d1.query", { db: "directory", op: "repo_settings" });
    await db
      .prepare(
        "DELETE FROM repo_settings_writes WHERE repo_id = ? AND expires_at = ? AND token = ?",
      )
      .bind(entry.id, until, token)
      .run()
      .catch((error: unknown) => ctx.log.warn("releasing a settings update failed", { error }));
  }
}

async function applyUpdate(
  ctx: OpContext,
  input: Input<typeof updateRepo>,
  entry: RepoEntry,
  expiresAt: number | null | undefined,
  mode: "normal" | "export_marked" = "normal",
): Promise<Output<typeof updateRepo>> {
  const { env, auth, metrics } = ctx;
  const stub = env.REPO.getByName(entry.id);
  let name = { value: entry.name, gen: entry.nameGen };
  const newName = input.name !== entry.name ? input.name : undefined;
  if (newName !== undefined) {
    // Checked first, so a missing branch leaves the name as it was.
    if (input.default_branch !== undefined) {
      metrics.count("do.request", { class: "RepoDO", method: "hasBranch" });
      if (!(await stub.hasBranch(input.default_branch))) throw branchNotFound(input.default_branch);
    }
    await updateHooks.beforeWrite?.("rename");
    const renamed = await renameRepo(env, entry, newName, {
      actorId: auth.principalId,
      act: auth.act,
      requestId: ctx.requestId,
      alias: input.repo,
      metrics,
    });
    if (renamed === "name_taken")
      throw new OperationError(
        409,
        "name_taken",
        `You already have a repository named ${input.name}.`,
      );
    if (renamed === "transferring") throw transferring();
    if (renamed === "exporting") throw repoExporting();
    if (!renamed)
      throw new OperationError(
        404,
        "repo_not_found",
        `No repository ${input.owner}/${input.repo} was found.`,
      );
    name = renamed;
  }
  await updateHooks.beforeWrite?.("repository");
  metrics.count("do.request", { class: "RepoDO", method: "updateSettings" });
  const result = await stub.updateSettings({
    name,
    exportMarked: mode === "export_marked",
    ...(input.description !== undefined && { description: input.description || null }),
    ...(input.default_branch !== undefined && { defaultBranch: input.default_branch }),
    actor: {
      principal: auth.principalId,
      tokenId: auth.id,
      grantId: auth.grantId,
      actChain: auth.act,
      requestId: ctx.requestId ?? null,
      via: "api",
    },
  });
  if (!result.ok && result.code === "repo_transferring") throw transferring();
  if (!result.ok && result.code === "repo_exporting")
    throw newName !== undefined ? partlyApplied() : repoExporting();
  if (!result.ok && (result.code === "repo_deleted" || result.code === "access_lost"))
    throw new OperationError(
      404,
      "repo_not_found",
      `No repository ${input.owner}/${input.repo} was found.`,
    );
  if (!result.ok) throw branchNotFound(input.default_branch ?? "");
  // Last: a refused update (a missing branch, access lost) leaves these as they were.
  let settings: Pick<RepoEntry, "isTemplate" | "expiresAt"> = {
    isTemplate: entry.isTemplate,
    expiresAt: entry.expiresAt,
  };
  if (input.is_template !== undefined || expiresAt !== undefined) {
    await updateHooks.beforeWrite?.("settings");
    const updated = await updateDirectorySettings(
      env,
      { ...entry, name: name.value },
      {
        ...(input.is_template !== undefined && { isTemplate: input.is_template }),
        ...(expiresAt !== undefined && { expiresAt }),
      },
      { actorId: auth.principalId, act: auth.act, requestId: ctx.requestId, metrics },
    );
    if (updated === "transferring") throw transferring();
    if (updated === "exporting")
      throw newName !== undefined || result.changed ? partlyApplied() : repoExporting();
    if (updated === undefined)
      throw new OperationError(
        404,
        "repo_not_found",
        `No repository ${input.owner}/${input.repo} was found.`,
      );
    settings = updated;
  }
  const parents = await visibleParents(env, auth, [entry], metrics);
  const stars = await starCounts(env, [entry.id], metrics);
  return repoOutput(
    { ...entry, name: name.value, nameGen: name.gen, ...settings },
    {
      stars: stars.get(entry.id) ?? 0,
      defaultBranch: defaultBranchOf(result.details.headTarget),
      description: result.details.description,
      parentVisible: parents.has(entry.parentId ?? ""),
    },
  );
}
