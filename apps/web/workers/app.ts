import { createRequestHandler, RouterContextProvider, type ServerBuild } from "react-router";
import { cloudflareContext } from "../app/lib/cloudflare.server.js";
import { tail } from "./tail.js";

const requestHandler = createRequestHandler(
  // The virtual module's inferred `basename` is `string | undefined`, which
  // exactOptionalPropertyTypes rejects as a ServerBuild (measured with
  // react-router 8.5.3: tsc fails without the cast).
  () => import("virtual:react-router/server-build") as Promise<ServerBuild>,
  import.meta.env.MODE,
);

/**
 * Paths fyrden-api answers: its REST and MCP surfaces, sign-in and OAuth,
 * discovery, bootstrap. Each is a whole first segment, which no handle may
 * take (see `isReservedHandle`).
 */
export const API_PREFIXES = ["/api/", "/mcp/", "/oauth/", "/auth/", "/.well-known/", "/v0/"];
export const API_PATHS = ["/unsubscribe"];
/**
 * The artifact service the stock upload and download actions call. Only this
 * exact prefix, not `/twirp/`: `twirp` is no reserved handle, so an account of
 * that name keeps every page but those of a repository named
 * `github.actions.results.api.v1.ArtifactService`.
 */
const ARTIFACT_SERVICE_PREFIX = "/twirp/github.actions.results.api.v1.ArtifactService/";
const GIT_PATH = /^\/[^/]+\/[^/]+\/(info\/refs$|git-upload-pack$|git-receive-pack$|uploads\/)/;
/**
 * The archive a CI runner asks for before it clones an action
 * (`<owner>/<repo>/archive/<ref>.tar.gz`, gitea/runner `fetch_action.go`, v6.0.0 and v5.4.1):
 * none is served. The archive page's own path, `archive/tar.gz`, is not one.
 */
const ACTION_ARCHIVE = /^\/[^/]+\/[^/]+\/archive\/.+\.tar\.gz$/;

/** A 404 for an action archive, before React Router: a 5xx there would be retried by the runner. */
export function actionArchiveMiss(request: Request): Response | undefined {
  const path = new URL(request.url).pathname;
  if (request.method !== "GET" || !ACTION_ARCHIVE.test(path)) return undefined;
  return new Response("Not found.\n", {
    status: 404,
    headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" },
  });
}

/**
 * Whether fyrden-api answers `path`: the web Worker serves those on its own
 * origin through the service binding, so browsers, git and MCP clients use
 * one origin (and the session cookie it sets).
 */
export function isApiPath(path: string): boolean {
  return (
    API_PATHS.includes(path) ||
    path.startsWith(ARTIFACT_SERVICE_PREFIX) ||
    API_PREFIXES.some((p) => path === p.replace(/\/$/, "") || path.startsWith(p)) ||
    GIT_PATH.test(path)
  );
}

const RELEASE_DOWNLOAD = /^\/[^/]+\/[^/]+\/releases\/download\/./i;

/** Whether React Router would take `path` for a release's download: it ignores case and decodes. */
function isReleaseDownload(path: string): boolean {
  try {
    // decodeURI leaves an encoded slash encoded, so a segment stays one segment.
    return RELEASE_DOWNLOAD.test(decodeURI(path));
  } catch {
    // A bad escape: React Router then matches the path as it stands.
    return RELEASE_DOWNLOAD.test(path);
  }
}

/**
 * Where a browser opening `url` must go instead: React Router takes any
 * path ending in `.data` for its own data request (it strips the suffix),
 * so a page whose last segment ends so (a file `notes.data`, a repository
 * `demo.data`) is opened with a trailing slash, which the pages ignore.
 * Its own data requests are fetches, never navigations. A release's download
 * is moved whatever asks for it, HEAD too: it is a resource with no page, so
 * no data request targets it, and a client's fetch must not get a data
 * response's 200 in place of the file.
 */
export function dataSuffixRedirect(request: Request): Response | undefined {
  const url = new URL(request.url);
  if (!url.pathname.endsWith(".data")) return undefined;
  const moved = isReleaseDownload(url.pathname)
    ? request.method === "GET" || request.method === "HEAD"
    : request.method === "GET" && request.headers.get("Sec-Fetch-Mode") === "navigate";
  if (!moved) return undefined;
  url.pathname = `${url.pathname}/`;
  return Response.redirect(url.toString(), 308);
}

export default {
  fetch(request, env, ctx) {
    if (isApiPath(new URL(request.url).pathname))
      return (env.API as unknown as Fetcher).fetch(request);
    const archive = actionArchiveMiss(request);
    if (archive) return archive;
    const moved = dataSuffixRedirect(request);
    if (moved) return moved;
    const context = new RouterContextProvider();
    context.set(cloudflareContext, { env, ctx });
    return requestHandler(request, context);
  },
  tail,
} satisfies ExportedHandler<Env>;
