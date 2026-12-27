import { SESSION_COOKIE } from "@fyrden/api-contract/session";
import { data, type RouterContextProvider, redirectDocument } from "react-router";
import { cloudflareContext } from "./cloudflare.server.js";
import { pageUrl } from "./target.js";

/**
 * fyrden-api's REST API as the web UI's server calls it: through the
 * service binding, as the signed-in user (the browser's session cookie,
 * with the header that marks a session credential; no cross-site page can
 * send that header), or, for a browser without the session cookie, with no
 * credential (an anonymous read, where the deployment serves them).
 */

export interface ApiResult<T> {
  readonly status: number;
  readonly body: T;
}

export interface Problem {
  readonly status: number;
  readonly code?: string;
  readonly detail?: string;
  /** Seconds to wait before asking again, with a 429 or a 503 (also sent as `Retry-After`). */
  readonly retry_after?: number;
}

function binding(context: Readonly<RouterContextProvider>): Fetcher {
  return context.get(cloudflareContext).env.API as unknown as Fetcher;
}

/** The headers every call carries: the session when there is one, and the client's address (for rate limits). */
function forwarded(request: Request): Headers {
  const headers = new Headers({ Accept: "application/json" });
  const cookie = request.headers.get("Cookie");
  if (cookie) headers.set("Cookie", cookie);
  if (sessionCookieHeader(request) !== null) headers.set("X-Fyrden-Session", "1");
  const client = request.headers.get("CF-Connecting-IP");
  if (client) headers.set("CF-Connecting-IP", client);
  return headers;
}

/** For a download that resumes, is revalidated and answers HEAD: a request's own conditions. */
export const ASSET_DOWNLOAD = {
  forward: [
    "Range",
    "If-Range",
    "If-Match",
    "If-None-Match",
    "If-Modified-Since",
    "If-Unmodified-Since",
  ],
  expose: [
    "Content-Range",
    "Accept-Ranges",
    "Last-Modified",
    "X-Frame-Options",
    "Cross-Origin-Resource-Policy",
  ],
} as const;

/**
 * A download from the API (raw file bytes, an archive) as the browser gets
 * it: the API's own headers (its type, `nosniff`, a sandboxing CSP, the
 * attachment name) and status, streamed. `resumable` passes on what a
 * resumable download needs; without it nothing of that goes either way, since
 * forwarding `If-None-Match` would turn a raw file's 200 into a 304.
 */
export async function apiDownload(
  context: Readonly<RouterContextProvider>,
  request: Request,
  path: string,
  resumable?: typeof ASSET_DOWNLOAD,
): Promise<Response> {
  const sent = forwarded(request);
  for (const name of resumable?.forward ?? []) {
    const value = request.headers.get(name);
    if (value !== null) sent.set(name, value);
  }
  const res = await binding(context).fetch(
    new Request(`${new URL(request.url).origin}/api${path}`, {
      method: resumable ? request.method : "GET",
      headers: sent,
    }),
  );
  const headers = new Headers();
  for (const name of [
    "Content-Type",
    "Content-Length",
    "Content-Disposition",
    "X-Content-Type-Options",
    "Content-Security-Policy",
    "ETag",
    "Retry-After",
    ...(resumable?.expose ?? []),
  ]) {
    const value = res.headers.get(name);
    if (value !== null) headers.set(name, value);
  }
  headers.set("Cache-Control", "private, no-store");
  return new Response(res.ok ? res.body : null, { status: res.status, headers });
}

/**
 * The largest JSON request body fyrden-api reads (its `MAX_JSON_BODY_BYTES`,
 * apps/api/src/http/body.ts; a test checks the two agree): a larger one is
 * refused before it is parsed, so a page measures what it sends first.
 */
export const API_MAX_JSON_BODY_BYTES = 8 * 1024 * 1024;

/**
 * Sends `method path` (under `/api`) with an optional JSON body, already
 * serialized: the API's response, its body unread (for a caller that tells
 * a failure to send from an answer it cannot read). A write goes with a new
 * `Idempotency-Key`, or with `key`, the one its caller keeps to retry that
 * same request (the API answers a retry with the first answer).
 */
export async function apiFetch(
  context: Readonly<RouterContextProvider>,
  request: Request,
  method: string,
  path: string,
  json?: string,
  key?: string,
): Promise<Response> {
  const headers = forwarded(request);
  if (method !== "GET") {
    headers.set("Content-Type", "application/json");
    headers.set("Idempotency-Key", key ?? crypto.randomUUID());
    getCache.get(request)?.get(context)?.clear();
  }
  try {
    return await binding(context).fetch(
      new Request(`${new URL(request.url).origin}/api${path}`, {
        method,
        headers,
        ...(json !== undefined && { body: json }),
      }),
    );
  } finally {
    if (method !== "GET") getCache.get(request)?.get(context)?.clear();
  }
}

export async function apiCall<T>(
  context: Readonly<RouterContextProvider>,
  request: Request,
  method: string,
  path: string,
  body?: unknown,
  key?: string,
): Promise<ApiResult<T>> {
  return apiCallJson<T>(
    context,
    request,
    method,
    path,
    body === undefined ? undefined : JSON.stringify(body),
    key,
  );
}

const getCache = new WeakMap<
  Request,
  WeakMap<Readonly<RouterContextProvider>, Map<string, Promise<ApiResult<unknown>>>>
>();

function requestGetCache(
  request: Request,
  context: Readonly<RouterContextProvider>,
): Map<string, Promise<ApiResult<unknown>>> {
  let byContext = getCache.get(request);
  if (!byContext) {
    byContext = new WeakMap();
    getCache.set(request, byContext);
  }
  let byPath = byContext.get(context);
  if (!byPath) {
    byPath = new Map();
    byContext.set(context, byPath);
  }
  return byPath;
}

/** `apiCall` with its body already serialized (to measure it before sending). */
export function apiCallJson<T>(
  context: Readonly<RouterContextProvider>,
  request: Request,
  method: string,
  path: string,
  json?: string,
  key?: string,
): Promise<ApiResult<T>> {
  const send = async (): Promise<ApiResult<T>> => {
    const res = await apiFetch(context, request, method, path, json, key);
    const text = await res.text();
    return { status: res.status, body: (text ? JSON.parse(text) : null) as T };
  };
  if (method !== "GET" || json !== undefined) return send();
  const cache = requestGetCache(request, context);
  const cached = cache.get(path);
  if (cached) return cached as Promise<ApiResult<T>>;
  const pending = send();
  cache.set(path, pending);
  pending.catch(() => {
    if (cache.get(path) === pending) cache.delete(path);
  });
  return pending;
}

/**
 * Bytes of a list's answer the server reads at most: the API ends its
 * lists of large items at 1 MiB of JSON, so twice that bounds what a page
 * parses (Free's 10 ms of CPU a request), whatever an item holds.
 */
export const LIST_MAX_BYTES = 2 * 1024 * 1024;

/**
 * `GET path` read only up to `maxBytes` (counted as the bytes arrive);
 * a longer answer is refused (502) rather than parsed.
 */
export async function apiCallBounded<T>(
  context: Readonly<RouterContextProvider>,
  request: Request,
  path: string,
  maxBytes = LIST_MAX_BYTES,
): Promise<ApiResult<T>> {
  const read = await apiReadBounded<T>(context, request, path, maxBytes);
  if (read === "too-large")
    throw data("The API's answer is larger than this page reads.", { status: 502 });
  return read;
}

/** `apiCallBounded`, answering `"too-large"` instead of refusing a longer answer. */
export async function apiReadBounded<T>(
  context: Readonly<RouterContextProvider>,
  request: Request,
  path: string,
  maxBytes = LIST_MAX_BYTES,
): Promise<ApiResult<T> | "too-large"> {
  const res = await apiFetch(context, request, "GET", path);
  if (Number(res.headers.get("Content-Length")) > maxBytes) {
    await res.body?.cancel();
    return "too-large";
  }
  const chunks: Uint8Array[] = [];
  let size = 0;
  const reader = res.body?.getReader();
  for (;;) {
    const next = await reader?.read();
    if (!next || next.done) break;
    size += next.value.length;
    if (size > maxBytes) {
      await reader?.cancel();
      return "too-large";
    }
    chunks.push(next.value);
  }
  const body = new Uint8Array(size);
  let at = 0;
  for (const chunk of chunks) {
    body.set(chunk, at);
    at += chunk.length;
  }
  const text = new TextDecoder().decode(body);
  return { status: res.status, body: (text ? JSON.parse(text) : null) as T };
}

/** Start both reads together, but a redirect or refusal from the primary always wins. */
export async function withSecondary<T, U>(
  primary: Promise<T>,
  secondary: Promise<U>,
): Promise<[T, U]> {
  void secondary.catch(() => undefined);
  return [await primary, await secondary];
}

/**
 * A GET that must succeed: its body; signed out, a redirect to sign in;
 * else the page answers its status (404 for missing or hidden).
 */
export async function apiGet<T>(
  context: Readonly<RouterContextProvider>,
  request: Request,
  path: string,
): Promise<T> {
  return bodyOf(await apiCall<T>(context, request, "GET", path), request);
}

/** A call's body when it succeeded; signed out, a redirect to sign in; else its status. */
export function bodyOf<T>(result: ApiResult<T>, request: Request): T {
  if (asksToSignIn(result, request)) throw signInRedirect(request);
  if (result.status >= 400) {
    const problem = result.body as unknown as Problem | null;
    throw data(problem?.detail ?? "Not found", { status: result.status });
  }
  return result.body;
}

/**
 * Whether `result` sends the visitor to sign in: a 401, or, for a browser
 * without the session cookie, the API's 404 for a repository it does not
 * show (a private one and a missing one alike), as it was before anonymous
 * reads showed signed-out visitors public repositories.
 */
export function asksToSignIn(result: ApiResult<unknown>, request: Request): boolean {
  if (result.status === 401) return true;
  return (
    result.status === 404 &&
    sessionCookieHeader(request) === null &&
    (result.body as Problem | null)?.code === "repo_not_found"
  );
}

export interface SessionUser {
  readonly id: string;
  readonly handle: string;
}

/** Whether the browser sends the session cookie: without it, the API is read with no credential. */
export const hasSessionCookie = (request: Request): boolean =>
  sessionCookieHeader(request) !== null;

/** The `Cookie` header, if it carries the session: other cookies alone never cost a session call. */
function sessionCookieHeader(request: Request): string | null {
  const cookie = request.headers.get("Cookie");
  if (!cookie) return null;
  const names = cookie.split(";").map((pair) => pair.split("=", 1)[0]?.trim());
  return names.includes(SESSION_COOKIE) ? cookie : null;
}

interface ParsedSession {
  readonly status: number;
  readonly ok: boolean;
  readonly body: unknown;
}

const sessions = new WeakMap<
  Request,
  WeakMap<Readonly<RouterContextProvider>, Promise<ParsedSession | null>>
>();

function fetchSession(
  context: Readonly<RouterContextProvider>,
  request: Request,
): Promise<ParsedSession | null> {
  let byContext = sessions.get(request);
  if (!byContext) {
    byContext = new WeakMap();
    sessions.set(request, byContext);
  }
  const cached = byContext.get(context);
  if (cached) return cached;
  const lookup = (async () => {
    const cookie = sessionCookieHeader(request);
    if (!cookie) return null;
    const res = await binding(context).fetch(
      new Request(`${new URL(request.url).origin}/auth/session`, { headers: { Cookie: cookie } }),
    );
    return { status: res.status, ok: res.ok, body: res.ok ? await res.json() : null };
  })();
  byContext.set(context, lookup);
  return lookup;
}

export async function signedInUser(
  context: Readonly<RouterContextProvider>,
  request: Request,
): Promise<SessionUser | null> {
  const res = await fetchSession(context, request);
  if (!res?.ok) return null;
  return (res.body as { user: SessionUser }).user;
}

/** Who the session is: a user, no one (as the API says), or not known (the check failed). */
export type SessionCheck =
  { state: "signed-in"; user: SessionUser } | { state: "signed-out" } | { state: "unknown" };

/**
 * The session, never throwing: for an action that answers on its page when
 * the check fails, and sends to sign in only a browser known to be signed out.
 */
export async function checkSession(
  context: Readonly<RouterContextProvider>,
  request: Request,
  onError?: (error: unknown) => void,
): Promise<SessionCheck> {
  let res: ParsedSession | null;
  try {
    res = await fetchSession(context, request);
  } catch (error) {
    onError?.(error);
    return { state: "unknown" };
  }
  if (res === null || res.status === 401) return { state: "signed-out" };
  const body = res.body;
  const user = typeof body === "object" && body !== null && "user" in body ? body.user : null;
  return typeof user === "object" &&
    user !== null &&
    "id" in user &&
    typeof user.id === "string" &&
    "handle" in user &&
    typeof user.handle === "string"
    ? { state: "signed-in", user: { id: user.id, handle: user.handle } }
    : { state: "unknown" };
}

/**
 * Refuses a form post that did not come from this origin's own pages: the
 * session cookie rides along on a cross-site form (SameSite=Lax lets a
 * top-level POST through on some browsers), the server then adds the
 * session header itself.
 */
export function assertSameOrigin(request: Request): void {
  if (request.headers.get("Origin") !== new URL(request.url).origin)
    throw data("This form did not come from Fyrden's own page.", { status: 403 });
}

export const FORM_MAX_BYTES = 64 * 1024;

/**
 * A request's body, read up to `maxBytes` (counted as the bytes arrive: a
 * body may say any Content-Length, or none); a longer one answers 413.
 */
async function readBody(request: Request, maxBytes: number): Promise<Uint8Array<ArrayBuffer>> {
  const tooLarge = () => data("This form is too large.", { status: 413 });
  if (Number(request.headers.get("Content-Length")) > maxBytes) throw tooLarge();
  const chunks: Uint8Array[] = [];
  let size = 0;
  const reader = request.body?.getReader();
  for (;;) {
    const next = await reader?.read();
    if (!next || next.done) break;
    size += next.value.length;
    if (size > maxBytes) {
      await reader?.cancel();
      throw tooLarge();
    }
    chunks.push(next.value);
  }
  const body = new Uint8Array(size);
  let at = 0;
  for (const chunk of chunks) {
    body.set(chunk, at);
    at += chunk.length;
  }
  return body;
}

/** A form post's fields, read up to `maxBytes`; a longer one answers 413. */
export async function readForm(request: Request, maxBytes = FORM_MAX_BYTES): Promise<FormData> {
  const body = await readBody(request, maxBytes);
  const type = request.headers.get("Content-Type") ?? "application/x-www-form-urlencoded";
  return new Response(body, { headers: { "Content-Type": type } }).formData();
}

/** A JSON body, read up to `maxBytes`: a longer one answers 413, one that isn't JSON 400. */
export async function readJson(request: Request, maxBytes: number): Promise<unknown> {
  const body = await readBody(request, maxBytes);
  try {
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(body));
  } catch {
    throw data("Send JSON.", { status: 400 });
  }
}

/** Where to sign in and come back to `request`'s page (the page's, for a navigation's data request). */
export function signInUrl(request: Request): string {
  const url = pageUrl(new URL(request.url));
  return `/auth/sign-in?return_to=${encodeURIComponent(url.pathname + url.search)}`;
}

export function signInRedirect(request: Request, init?: number | ResponseInit): Response {
  return redirectDocument(signInUrl(request), init);
}
