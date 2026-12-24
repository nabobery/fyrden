import type { MiddlewareHandler } from "hono";
import { Hono } from "hono";
import { anonymousGit } from "../anonymous/access.js";
import { NO_STORE } from "../http/cache.js";
import { type AuthVariables, SESSION_HEADER } from "../middleware/auth.js";
import { uploadPart } from "./chunked/parts-route.js";
import { gitText } from "./http.js";
import { infoRefs } from "./info-refs.js";
import { receivePack } from "./receive-pack.js";
import { uploadPack } from "./upload-pack.js";

/**
 * Where the deployment serves anonymous git, a fetch with no credential is
 * never stored: success, refusal or failure, whatever its handler set.
 */
const anonymousGitNoStore: MiddlewareHandler<{ Bindings: Env; Variables: AuthVariables }> = async (
  c,
  next,
) => {
  await next();
  if (
    anonymousGit(c.env) &&
    c.req.header("Authorization") === undefined &&
    c.req.header(SESSION_HEADER) === undefined
  ) {
    c.res = new Response(c.res.body, c.res);
    for (const [name, value] of Object.entries(NO_STORE)) c.res.headers.set(name, value);
  }
};

/**
 * git's smart HTTP protocol (gitprotocol-http) at `/<owner>/<repo>.git/...`;
 * the `.git` suffix is optional, as on GitHub.
 */
export const gitRouter = new Hono<{ Bindings: Env; Variables: AuthVariables }>()
  // The runner tries an action's archive before cloning it (gitea/runner `fetch_action.go`
  // downloadArchive, v6.0.0 and v5.4.1): none is served, and a 404 sends it to git at once,
  // where a 408, 429 or 5xx would be retried. Answered before any authentication or rate limit.
  .get("/:owner/:repo/archive/*", (c) => gitText(c, 404, "Not found."))
  .get("/:owner/:repo/info/refs", anonymousGitNoStore, infoRefs)
  .post("/:owner/:repo/git-upload-pack", anonymousGitNoStore, uploadPack)
  .post("/:owner/:repo/git-receive-pack", receivePack)
  // A chunked upload's parts (the session is the `uploads.*` operations).
  .put("/:owner/:repo/uploads/:upload_id/parts/:part", uploadPart);
