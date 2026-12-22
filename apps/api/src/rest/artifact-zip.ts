import { getWorkflowRunArtifact, makeProblem } from "@fyrden/api-contract";
import type { Context, Hono, MiddlewareHandler } from "hono";
import {
  type AdmittedDownload,
  artifactDownloadHeaders,
  artifactServing,
  readArtifact,
} from "../ci/artifacts/blob.js";
import type { ArtifactDownloadAnswer } from "../do/run/artifacts.js";
import { repoFor } from "../git/chunked/operations.js";
import { problem, problemResponse } from "../http/problem.js";
import { type AuthVariables, requireAuth } from "../middleware/auth.js";
import {
  hasPermission,
  OperationError,
  RATE_LIMIT_RETRY_AFTER_S,
  rateLimiter,
  rateLimitKey,
} from "../ops/execute.js";
import {
  artifactNotFound,
  artifactRunStub,
  artifactUnavailable,
  runNotFound,
} from "../repos/run-artifacts.js";
import { API_PREFIX, API_V3_PREFIX, opContext } from "./mount.js";

type AppContext = Context<{ Bindings: Env; Variables: AuthVariables }>;

const PATH = "/repos/:owner/:repo/actions/runs/:run_id/artifacts/:artifact_id/zip";

/** Before authentication, so its refusals are not cached either. */
const noStore: MiddlewareHandler = async (c, next) => {
  await next();
  c.res.headers.set("Cache-Control", "private, no-store");
};

function refused(c: AppContext, error: OperationError): Response {
  return problemResponse(
    c,
    makeProblem({
      status: error.status,
      code: error.code,
      detail: error.message,
      requestId: c.get("requestId"),
      ...(error.retryAfter !== undefined && { retryAfter: error.retryAfter }),
      ...(error.retryAt !== undefined && { retryAt: error.retryAt }),
    }),
  );
}

function downloadRefusal(answer: Extract<ArtifactDownloadAnswer, { ok: false }>): OperationError {
  switch (answer.code) {
    case "run_not_found":
      return runNotFound();
    case "not_found":
      return artifactNotFound();
    case "expired":
      return new OperationError(410, "artifact_expired", "The artifact has expired.");
    case "quota_spent":
      return new OperationError(
        429,
        "artifact_downloads_spent",
        "This deployment's artifact download allowance is spent for today. It resets at 00:00 UTC.",
        undefined,
        undefined,
        undefined,
        answer.retryAt,
      );
    case "unavailable":
      return artifactUnavailable();
    default: {
      const unmapped: never = answer;
      throw new Error(`unmapped artifact download refusal ${JSON.stringify(unmapped)}`);
    }
  }
}

function served(download: AdmittedDownload) {
  const serving = artifactServing(download.name, download.mimeType);
  return serving.contentType === "application/zip"
    ? serving
    : { contentType: "application/octet-stream", fileName: serving.fileName };
}

/**
 * `GET /api/repos/{owner}/{repo}/actions/runs/{run_id}/artifacts/{artifact_id}/zip`
 * (and under `/api/v3`): an artifact's bytes, the `archive_download_url` of
 * `actions.runs.artifacts.get`, with its permission, principals, rate class
 * and refusals; an archive as `application/zip`, a raw file as
 * `application/octet-stream`, each an attachment. No ranges.
 */
export function mountArtifactZip(app: Hono<{ Bindings: Env; Variables: AuthVariables }>): void {
  const op = getWorkflowRunArtifact;
  app.on(
    "GET",
    [API_PREFIX + PATH, API_V3_PREFIX + PATH],
    noStore,
    requireAuth("by-method"),
    async (c) => {
      const ctx = opContext(c);
      if (!(await rateLimiter(c.env, op.rateLimit).limit({ key: rateLimitKey(ctx.auth) })).success)
        return problem(c, 429, "rate_limited", "Too many requests for this token.", {
          "Retry-After": String(RATE_LIMIT_RETRY_AFTER_S),
        });
      if (!op.principals.includes(ctx.auth.principalType))
        return problem(
          c,
          403,
          "principal_type_not_allowed",
          `${ctx.auth.principalType} principals cannot download artifacts.`,
        );
      if (!hasPermission(op.permission, ctx.auth))
        return problem(c, 403, "missing_permission", `download artifacts needs ${op.permission}.`);
      const input = op.input.safeParse(c.req.param());
      if (!input.success)
        return problem(
          c,
          422,
          "invalid_input",
          input.error.issues.map((i) => `${i.path.join(".") || "input"}: ${i.message}`).join("; "),
        );
      const { owner, repo, run_id: runId, artifact_id: id } = input.data;
      try {
        const entry = await repoFor(ctx, owner, repo, "actions:read");
        let answer: ArtifactDownloadAnswer;
        try {
          answer = (await artifactRunStub(
            ctx,
            runId,
            "artifactDownloadBegin",
          ).artifactDownloadBegin({ id, repoId: entry.id })) as ArtifactDownloadAnswer;
        } catch (error) {
          ctx.log.warn("an artifact download's run object call failed", {
            run: runId,
            artifact: id,
            error: error instanceof Error ? error.message : String(error),
          });
          throw artifactUnavailable();
        }
        if (!answer.ok) throw downloadRefusal(answer);
        const headers = artifactDownloadHeaders(answer, served(answer), "private, no-store");
        let read: Awaited<ReturnType<typeof readArtifact>>;
        try {
          read = await readArtifact(c, answer);
        } catch (error) {
          ctx.log.warn("an artifact was not read", {
            run: runId,
            artifact: id,
            error: error instanceof Error ? error.message : String(error),
          });
          throw artifactUnavailable();
        }
        if (!read) {
          ctx.log.error("artifact object missing", { run: runId, artifact: id });
          throw new OperationError(404, "artifact_missing", "The artifact's file is gone.");
        }
        return new Response(read.body, { status: 200, headers });
      } catch (error) {
        if (error instanceof OperationError) return refused(c, error);
        throw error;
      }
    },
  );
}
