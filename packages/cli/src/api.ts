/*
 * Calling a deployment's API as an instance administrator: its origin from
 * `--url` (https, or http on localhost), the token from `FYRDEN_TOKEN`
 * only, never repeated by an error.
 */

import { fetchWithoutRedirect, RedirectRefused } from "./no-redirect.ts";

/** Where the API is and the token it is called with. */
export interface ApiTarget {
  /** The API's origin (its workers.dev URL or custom domain). */
  readonly url: string;
  /** An instance administrator's token (`FYRDEN_TOKEN`). */
  readonly token: string;
}

const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

/** What a bearer token may hold. */
export const TOKEN_SHAPE = /^[\x21-\x7e]{1,4096}$/;

/** `url` parsed if it is https, or http on localhost; undefined otherwise. */
export function secureUrl(url: string | undefined): URL | undefined {
  let parsed: URL | undefined;
  try {
    parsed = url === undefined ? undefined : new URL(url);
  } catch {}
  const secure =
    parsed?.protocol === "https:" ||
    (parsed?.protocol === "http:" && LOCAL_HOSTS.has(parsed.hostname));
  return secure ? parsed : undefined;
}

const BARE_ORIGIN = /^https?:\/\/[^/?#@\\\s]+\/?$/i;

/** `text`'s origin if it is only an origin (https, or http on localhost): no path, query or credentials. */
export function bareOrigin(text: string | undefined): string | undefined {
  // Checked as typed, before URL normalizes away a path such as `/a/..` or an empty `@`.
  const parsed = text !== undefined && BARE_ORIGIN.test(text) ? secureUrl(text) : undefined;
  return parsed && parsed.href === `${parsed.origin}/` ? parsed.origin : undefined;
}

/** The API's origin from `url` and the token from the environment, or why not. */
export function apiTarget(
  url: string | undefined,
  env: Record<string, string | undefined>,
  usage: string,
): ApiTarget | { error: string } {
  const origin = secureUrl(url);
  if (!origin)
    return { error: `--url must be the API's https URL (http only on localhost)\nusage: ${usage}` };
  const token = env.FYRDEN_TOKEN;
  if (!token) return { error: "set FYRDEN_TOKEN to an instance administrator's token" };
  // Checked here, so no header error ever repeats it.
  if (!TOKEN_SHAPE.test(token))
    return { error: "FYRDEN_TOKEN is not a token (printable characters, no spaces)" };
  return { url: origin.origin, token };
}

export class ApiError extends Error {
  // Fields, not parameter properties: the CLI runs under Node's type stripping, which has none.
  readonly status: number;
  readonly code: string | undefined;

  constructor(status: number, code: string | undefined, detail: string | undefined) {
    super(`the API answered ${status}${code ? ` ${code}` : ""}${detail ? `: ${detail}` : ""}`);
    this.name = "ApiError";
    this.status = status;
    this.code = code;
  }
}

/**
 * Calls `path` (under `/api`) with `body` as JSON (none for a GET); its
 * JSON answer, or an `ApiError`. A failure to reach it names the origin and
 * what went wrong, never the token; a redirect is refused (`RedirectRefused`).
 */
export async function callApi<T>(
  fetcher: typeof fetch,
  target: ApiTarget,
  method: "GET" | "POST",
  path: string,
  body?: unknown,
): Promise<T> {
  const origin = new URL(target.url).origin;
  let response: Response;
  try {
    response = await fetchWithoutRedirect(
      fetcher,
      `${origin}/api${path}`,
      {
        method,
        headers: {
          Authorization: `Bearer ${target.token}`,
          ...(method !== "GET" && { "Content-Type": "application/json" }),
        },
        ...(method !== "GET" && { body: JSON.stringify(body ?? {}) }),
        signal: AbortSignal.timeout(60_000),
      },
      [target.token],
    );
  } catch (error) {
    if (error instanceof RedirectRefused) throw error;
    throw new Error(
      `could not reach ${origin} (${String(error).replaceAll(target.token, "<token>")})`,
    );
  }
  if (!response.ok) {
    const problem = (await response.json().catch(() => ({}))) as {
      code?: string;
      detail?: string;
    };
    throw new ApiError(response.status, problem.code, problem.detail);
  }
  return (await response.json()) as T;
}
