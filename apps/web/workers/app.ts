import { markdownTwinOf, routablePath, twinnedPage } from "@fyrden/api-contract/markdown-twins";
import { SESSION_COOKIE } from "@fyrden/api-contract/session";
import { createRequestHandler, RouterContextProvider, type ServerBuild } from "react-router";
import { cloudflareContext } from "../app/lib/cloudflare.server.js";
import { docsAnswer, docsTwinOf } from "../app/lib/docs.server.js";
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

const hasSessionCookie = (cookie: string | null) =>
  cookie?.split(";").some((part) => part.trim().startsWith(`${SESSION_COOKIE}=`)) === true;

/**
 * `request` for fyrden-api, unchanged (its URL too, which a DPoP proof
 * names), with its own credential: a token as sent, or else the session
 * cookie presented as the web UI's server presents it (the session header,
 * never the caller's own), as the page itself would read.
 */
function twinRequest(request: Request): Request {
  const headers = new Headers(request.headers);
  headers.delete("X-Fyrden-Session");
  if (!headers.has("Authorization") && hasSessionCookie(headers.get("Cookie")))
    headers.set("X-Fyrden-Session", "1");
  return new Request(request, { headers });
}

function repositoryTwin(url: URL): string | undefined {
  const page = twinnedPage(url.pathname);
  if (!page) return undefined;
  const base = `${url.origin}/${page.owner}/${page.repo}`;
  return page.kind === "repo"
    ? `${routablePath(base)}?format=markdown`
    : `${base}/${page.kind === "pull" ? "pull" : "issues"}/${page.number}.md`;
}

function docsTwin(url: URL): string | undefined {
  const twin = docsTwinOf(url.pathname);
  return twin && `${url.origin}${twin}`;
}

/** A page's HTML answer naming its Markdown twin (`Link`), which `Accept` selects (`Vary`). */
export function withMarkdownAlternate(request: Request, response: Response): Response {
  const url = new URL(request.url);
  if (!response.headers.get("Content-Type")?.startsWith("text/html")) return response;
  const twin = docsTwin(url) ?? repositoryTwin(url);
  if (twin === undefined) return response;
  const answer = new Response(response.body, response);
  answer.headers.append("Vary", "Accept");
  answer.headers.append("Link", `<${twin}>; rel="alternate"; type="text/markdown"`);
  return answer;
}

export default {
  async fetch(request, env, ctx) {
    if (markdownTwinOf(request)) return (env.API as unknown as Fetcher).fetch(twinRequest(request));
    if (isApiPath(new URL(request.url).pathname))
      return (env.API as unknown as Fetcher).fetch(request);
    const docs = docsAnswer(request);
    if (docs) return docs;
    const archive = actionArchiveMiss(request);
    if (archive) return archive;
    const moved = dataSuffixRedirect(request);
    if (moved) return moved;
    const context = new RouterContextProvider();
    context.set(cloudflareContext, { env, ctx });
    return withMarkdownAlternate(request, await requestHandler(request, context));
  },
  tail,
} satisfies ExportedHandler<Env>;
