import type {
  deleteWorkflowRunArtifact,
  getWorkflowRunArtifact,
  Input,
  listWorkflowRunArtifacts,
  Output,
} from "@fyrden/api-contract";
import type { RunDO } from "../do/RunDO.js";
import type {
  ArtifactDeleteAnswer,
  ArtifactDetail,
  ArtifactReadAnswer,
} from "../do/run/artifacts.js";
import { repoFor } from "../git/chunked/operations.js";
import { decodeCursor, encodeCursor } from "../ops/cursor.js";
import { type OpContext, OperationError } from "../ops/execute.js";
import type { RepoEntry } from "./directory.js";

/*
 * The Worker side of the `actions.runs.artifacts.*` operations. The handler
 * checks the caller's repository permission and passes the repository's id
 * to the run, which answers `run_not_found` unless the run is that
 * repository's, in the same step as the read or the delete.
 */

export const runNotFound = () =>
  new OperationError(404, "run_not_found", "The repository has no such run.");

export const artifactNotFound = () =>
  new OperationError(404, "artifact_not_found", "The run has no such artifact.");

export const artifactUnavailable = () =>
  new OperationError(
    503,
    "artifact_unavailable",
    "The run or its storage did not answer, or could not account for the call. Try again.",
    undefined,
    undefined,
    1,
  );

export function artifactRunStub(
  ctx: OpContext,
  runId: string,
  method: string,
): DurableObjectStub<RunDO> {
  ctx.metrics.count("do.request", { class: "RunDO", method });
  return ctx.env.RUN.getByName(runId);
}

function artifactOutput(
  ctx: OpContext,
  entry: RepoEntry,
  runId: string,
  headSha: string,
  artifact: ArtifactDetail,
): Output<typeof getWorkflowRunArtifact> {
  const url = `${ctx.requestOrigin}/api/repos/${entry.ownerHandle}/${entry.name}/actions/runs/${runId}/artifacts/${artifact.id}`;
  return {
    id: artifact.id,
    name: artifact.name,
    size_in_bytes: artifact.size,
    url,
    archive_download_url: artifact.expired ? null : `${url}/zip`,
    expired: artifact.expired,
    digest: artifact.digest,
    created_at: artifact.createdAt,
    updated_at: artifact.finalizedAt ?? artifact.createdAt,
    expires_at: artifact.expiresAt,
    workflow_run: { id: runId, repository_id: entry.id, head_sha: headSha },
    run_attempt: artifact.attempt,
    job_id: artifact.jobId,
  };
}

function readRefusal(answer: Extract<ArtifactReadAnswer, { ok: false }>): OperationError {
  switch (answer.code) {
    case "run_not_found":
      return runNotFound();
    case "not_found":
      return artifactNotFound();
    case "invalid_argument":
      return new OperationError(422, "invalid_input", "per_page: 1 to 100.");
    default: {
      const unmapped: never = answer.code;
      throw new Error(`unmapped artifact read refusal ${unmapped}`);
    }
  }
}

/** The cursor is the last artifact id read; ids grow in creation order. */
export async function listWorkflowRunArtifactsOperation(
  ctx: OpContext,
  input: Input<typeof listWorkflowRunArtifacts>,
): Promise<Output<typeof listWorkflowRunArtifacts>> {
  const after = decodeCursor(input.cursor, (text) => /^[1-9][0-9]{0,9}$/.test(text));
  const entry = await repoFor(ctx, input.owner, input.repo, "actions:read");
  const answer = (await artifactRunStub(ctx, input.run_id, "artifactRead").artifactRead(entry.id, {
    ...(input.attempt !== undefined && { attempt: input.attempt }),
    ...(input.name !== undefined && { name: input.name }),
    ...(after !== "" && { after: Number(after) }),
    limit: input.per_page,
  })) as unknown as ArtifactReadAnswer;
  if (!answer.ok) throw readRefusal(answer);
  if (!("artifacts" in answer)) throw new Error("artifactRead answered one artifact to a list");
  return {
    total_count: answer.totalCount,
    artifacts: answer.artifacts.map((artifact) =>
      artifactOutput(ctx, entry, input.run_id, answer.headSha, artifact),
    ),
    next_cursor: answer.next === null ? null : encodeCursor(String(answer.next)),
  };
}

export async function getWorkflowRunArtifactOperation(
  ctx: OpContext,
  input: Input<typeof getWorkflowRunArtifact>,
): Promise<Output<typeof getWorkflowRunArtifact>> {
  const entry = await repoFor(ctx, input.owner, input.repo, "actions:read");
  const answer = (await artifactRunStub(ctx, input.run_id, "artifactRead").artifactRead(entry.id, {
    id: input.artifact_id,
  })) as unknown as ArtifactReadAnswer;
  if (!answer.ok) throw readRefusal(answer);
  if (!("artifact" in answer)) throw new Error("artifactRead answered a list to a get");
  return artifactOutput(ctx, entry, input.run_id, answer.headSha, answer.artifact);
}

export async function deleteWorkflowRunArtifactOperation(
  ctx: OpContext,
  input: Input<typeof deleteWorkflowRunArtifact>,
): Promise<Output<typeof deleteWorkflowRunArtifact>> {
  const entry = await repoFor(ctx, input.owner, input.repo, "actions:write");
  const answer = (await artifactRunStub(ctx, input.run_id, "artifactDelete").artifactDelete({
    repoId: entry.id,
    id: input.artifact_id,
  })) as ArtifactDeleteAnswer;
  if (answer.ok) return null;
  switch (answer.code) {
    case "run_not_found":
      throw runNotFound();
    case "not_found":
      throw artifactNotFound();
    case "quota_spent":
      throw new OperationError(
        429,
        "artifact_quota_spent",
        "This deployment's artifact upload allowance is spent for today. It resets at 00:00 UTC.",
        undefined,
        undefined,
        undefined,
        answer.retryAt,
      );
    case "unavailable":
      throw artifactUnavailable();
    case "unauthenticated":
      throw new Error("a principal's artifact delete answered unauthenticated");
    default: {
      const unmapped: never = answer;
      throw new Error(`unmapped artifact delete refusal ${JSON.stringify(unmapped)}`);
    }
  }
}
