import { createLogger, requestMeta } from "@fyrden/adapters-cloudflare/obs";
import { FYRDEN_RELEASE } from "@fyrden/api-contract";
import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { requestId } from "hono/request-id";
import { authRouter } from "./auth/login.js";
import { mountArtifactBlobs } from "./ci/artifacts/blob.js";
import { mountArtifactTwirp } from "./ci/artifacts/twirp.js";
import { mountEmailEvents } from "./email/events.js";
import { mountUnsubscribe } from "./email/unsubscribe.js";
import { gitRouter } from "./git/router.js";
import { deepHealth } from "./health.js";
import { problem } from "./http/problem.js";
import { mountLive } from "./live/routes.js";
import { mountRunLogs } from "./live/run-logs-route.js";
import { mountMarkdown } from "./markdown/mount.js";
import { mountMcp } from "./mcp/mount.js";
import type { AuthVariables } from "./middleware/auth.js";
import { obs } from "./middleware/obs.js";
import { wellKnownRouter } from "./oauth/metadata.js";
import { oauthRouter } from "./oauth/token.js";
import { READ_MODEL_PROTOCOL } from "./read-model/executor.js";
import { mountArchives } from "./rest/archive.js";
import { mountArtifactZip } from "./rest/artifact-zip.js";
import { mountJobLogs } from "./rest/job-logs.js";
import { mountRest } from "./rest/mount.js";
import { mountOrgExports } from "./rest/org-exports.js";
import { mountRaw } from "./rest/raw.js";
import { mountReleaseAssets } from "./rest/release-assets.js";
import { bootstrap } from "./routes/admin/bootstrap.js";
import { mountRunnerService } from "./runner/service.js";

export type AppEnv = { Bindings: Env; Variables: AuthVariables };

export function createApp() {
  const app = new Hono<AppEnv>();
  app.use(requestId());
  app.use(obs);

  // Unhandled errors go through the redacting logger, never Hono's default
  // console.error (verified: https://github.com/honojs/hono/blob/v4.13.23/src/hono-base.ts),
  // and the client gets a generic problem document.
  app.onError((err, c) => {
    if (err instanceof HTTPException) return err.getResponse();
    const log = c.get("log") ?? createLogger({ requestId: c.get("requestId") });
    log.error("unhandled error", { error: err });
    return problem(c, 500, "internal_error", "An unexpected error occurred.");
  });

  app.get("/healthz", async (c) => {
    const result = await deepHealth(c.env, requestMeta(c.get("log")), c.get("metrics"));
    // `fyrden upgrade` decides from this answer, so no cache may hand it an older one.
    c.header("Cache-Control", "no-store");
    // The versions served need no check: a deploy or upgrade reads them here even when the
    // checks are limited. Not part of the RPC report, so fyrden-web never claims the API's release
    // or Worker version.
    const served = { release: FYRDEN_RELEASE, versionId: c.env.CF_VERSION_METADATA.id };
    if (result.rateLimited)
      return c.json(
        {
          ok: false,
          error: "rate_limited",
          ...served,
          readModel: { protocol: READ_MODEL_PROTOCOL },
        },
        429,
      );
    return c.json(
      { ...result.report, ...served, requestId: c.get("requestId") },
      result.report.ok ? 200 : 503,
    );
  });

  app.route("/v0/admin/bootstrap", bootstrap);
  app.route("/oauth", oauthRouter);
  mountEmailEvents(app);
  app.route("/auth", authRouter);
  app.route("/.well-known", wellKnownRouter);
  // No route before takes a valid owner and repository; any route after could be a twin's path.
  mountMarkdown(app);
  mountLive(app);
  mountRunLogs(app);
  // Under /api/actions/ and /api/ci/artifact-blobs/, which no operation's path takes: before the
  // REST routes.
  mountRunnerService(app);
  mountArtifactBlobs(app);
  mountArtifactTwirp(app);
  mountRest(app);
  mountRaw(app);
  mountJobLogs(app);
  mountArtifactZip(app);
  mountReleaseAssets(app);
  mountArchives(app);
  mountOrgExports(app);
  mountMcp(app);
  mountUnsubscribe(app);
  app.route("/", gitRouter);

  return app;
}
