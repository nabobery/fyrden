/*
 * The CLI's requests that carry a credential, and deploy's health check, go only to the origin
 * the operator named. fetch follows a redirect by default and keeps the Authorization header
 * on a same-origin hop (the Fetch standard drops it only across origins), so these requests
 * are sent with `redirect: "manual"` and a redirect status, or an opaque redirect, is refused.
 */

/** https://fetch.spec.whatwg.org/#redirect-status */
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

export class RedirectRefused extends Error {
  override name = "RedirectRefused";
}

/**
 * `fetcher(url, init)` without following a redirect: a redirect answer throws
 * `RedirectRefused`, naming the status and the origins it was sent to and pointed at. An
 * origin that contains one of `credentials` (the request's, in each form it is sent), in any
 * letter case, is left out whole.
 */
export async function fetchWithoutRedirect(
  fetcher: typeof fetch,
  url: string | URL,
  init: RequestInit = {},
  credentials: readonly string[] = [],
): Promise<Response> {
  const response = await fetcher(url, { ...init, redirect: "manual" });
  if (!REDIRECT_STATUSES.has(response.status) && response.type !== "opaqueredirect")
    return response;
  // Unread and unneeded; an already failed body must not turn the refusal into a network error.
  response.body?.cancel().catch(() => {});
  // A header value is sent without the HTTP whitespace around it
  // (https://fetch.spec.whatwg.org/#concept-header-value-normalize); trim() removes at least that.
  const forms = credentials.flatMap((c) => [c, c.trim()]);
  const shown = (origin: string, instead: string) =>
    forms.some((c) => c !== "" && origin.toLowerCase().includes(c.toLowerCase()))
      ? instead
      : origin;
  const from = shown(new URL(url).origin, "the origin asked");
  throw new RedirectRefused(
    `${from} answered ${response.status} redirecting to ${redirectTarget(response, url, shown)}; redirects are not followed, so use the origin that answers directly`,
  );
}

function redirectTarget(
  response: Response,
  url: string | URL,
  shown: (origin: string, instead: string) => string,
): string {
  const location = response.headers.get("Location");
  if (location === null) return "no Location";
  let origin: string;
  try {
    origin = new URL(location, url).origin;
  } catch {
    return "an unreadable Location";
  }
  if (origin === "null") return "a Location without an origin";
  return shown(origin, "a Location that repeats the credential");
}
