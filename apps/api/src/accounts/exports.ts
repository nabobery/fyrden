import type { getOrgExport, Input, Output, startOrgExport } from "@fyrden/api-contract";
import type { ExportStatus } from "../do/org/export-job.js";
import { publicOrigin } from "../email/notifications.js";
import { type OpContext, OperationError } from "../ops/execute.js";
import { orgFor } from "./account.js";

const exportUrl = (ctx: OpContext, orgHandle: string, exportId: string) =>
  `${ctx.requestOrigin}/api/orgs/${orgHandle}/exports/${exportId}`;

const archiveUrl = (ctx: OpContext, orgHandle: string, exportId: string) =>
  `${exportUrl(ctx, orgHandle, exportId)}/archive/`;

/** The deployment an archive names: its public origin's host name, else the request's, without a port. */
export const exportDeploymentId = (env: object, requestOrigin: string) =>
  new URL(publicOrigin(env) ?? requestOrigin).hostname;

export async function startOrgExportOperation(
  ctx: OpContext,
  input: Input<typeof startOrgExport>,
): Promise<Output<typeof startOrgExport>> {
  const org = await orgFor(ctx, input.org, "organization_exports:write");
  ctx.metrics.count("do.request", { class: "OrgDO", method: "startExport" });
  const started = await ctx.env.ORG.getByName(org.id).startExport({
    deploymentId: exportDeploymentId(ctx.env, ctx.requestOrigin),
    requestedBy: ctx.auth.principalId,
  });
  if (!started.ok) {
    if (started.code === "org_not_found")
      throw new OperationError(404, started.code, `No organization ${input.org} was found.`);
    if (started.code === "forbidden")
      throw new OperationError(
        403,
        started.code,
        `You may not use organization_exports:write in ${org.handle}.`,
      );
    if (started.code === "export_running")
      throw new OperationError(
        409,
        "export_running",
        `Export ${started.exportId} of ${org.handle} is still running; start another once it is published or has failed.`,
      );
    throw new Error(`an organization export's start failed: ${started.code}`);
  }
  return {
    id: started.exportId,
    state: "running",
    url: exportUrl(ctx, org.handle, started.exportId),
  };
}

export async function getOrgExportOperation(
  ctx: OpContext,
  input: Input<typeof getOrgExport>,
): Promise<Output<typeof getOrgExport>> {
  const org = await orgFor(ctx, input.org, "organization_exports:read");
  ctx.metrics.count("do.request", { class: "OrgDO", method: "exportStatus" });
  const status = (await ctx.env.ORG.getByName(org.id).exportStatus(input.export_id, {
    offset: (input.page - 1) * input.per_page,
    limit: input.per_page,
  })) as ExportStatus | null;
  if (!status)
    throw new OperationError(404, "export_not_found", `No export ${input.export_id} was found.`);
  const totals = status.summary?.totals;
  return {
    id: status.exportId,
    state: status.state,
    phase: status.phase,
    requested_by: status.requestedBy,
    created_at: status.createdAt,
    updated_at: status.updatedAt,
    failure_reason: status.state === "failed" ? status.error : null,
    counts: {
      repositories: status.counts.repos,
      kept: status.counts.kept,
      excluded: status.counts.excluded,
      pending: status.counts.pending,
    },
    totals: totals
      ? {
          pack_bytes: totals.packBytes,
          declared_objects: totals.declaredObjects,
          estimated_rows_written: totals.estimatedRowsWritten,
          assets: totals.assets,
          asset_bytes: totals.assetBytes,
        }
      : null,
    eligibility:
      status.summary?.eligibility?.map((p) => ({
        plan: p.plan,
        eligible: p.eligible,
        repositories_with_reasons: p.reposWithReasons,
        rows_written: p.rowsWritten,
      })) ?? null,
    archive_url: status.state === "published" ? archiveUrl(ctx, org.handle, status.exportId) : null,
    total_count: status.counts.repos,
    repositories: status.repos.map((r) => ({
      id: r.repoId,
      phase: r.phase,
      outcome: r.outcome,
      reason: r.reason,
    })),
  };
}
