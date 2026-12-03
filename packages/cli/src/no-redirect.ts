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
 * `RedirectRefused`, naming the status and only the origin of its `Location`, or not even
 * that when the origin repeats `credential`.
 */
export async function fetchWithoutRedirect(
  fetcher: typeof fetch,
  url: string | URL,
  init: RequestInit = {},
  credential?: string,
): Promise<Response> {
  const response = await fetcher(url, { ...init, redirect: "manual" });
  if (!REDIRECT_STATUSES.has(response.status) && response.type !== "opaqueredirect")
    return response;
  // Unread and unneeded; an already failed body must not turn the refusal into a network error.
  response.body?.cancel().catch(() => {});
  throw new RedirectRefused(
    `${new URL(url).origin} answered ${response.status} redirecting to ${redirectTarget(response, url, credential)}; redirects are not followed, so use the origin that answers directly`,
  );
}

function redirectTarget(response: Response, url: string | URL, credential?: string): string {
  const location = response.headers.get("Location");
  if (location === null) return "no Location";
  let origin: string;
  try {
    origin = new URL(location, url).origin;
  } catch {
    return "an unreadable Location";
  }
  if (origin === "null") return "a Location without an origin";
  if (credential && origin.toLowerCase().includes(credential.toLowerCase()))
    return "a Location that repeats the credential";
  return origin;
}
