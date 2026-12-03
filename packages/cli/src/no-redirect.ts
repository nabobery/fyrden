/*
 * The CLI's requests that carry a credential, and deploy's health check, go only to the origin
 * the operator named. fetch follows a redirect by default and keeps the Authorization header
 * on a same-origin hop (the Fetch standard drops it only across origins), so a redirect is
 * refused instead: the request is sent with `redirect: "manual"` and a 3xx answer is an error.
 */

/** The statuses fetch follows (Fetch standard, "redirect status"). */
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

/** A request was answered with a redirect, which was not followed. */
export class RedirectRefused extends Error {
  override name = "RedirectRefused";
}

/**
 * `fetcher(url, init)` without following a redirect: a redirect answer throws
 * `RedirectRefused`, naming the status and only the origin of its `Location`.
 */
export async function fetchWithoutRedirect(
  fetcher: typeof fetch,
  url: string | URL,
  init: RequestInit = {},
): Promise<Response> {
  const response = await fetcher(url, { ...init, redirect: "manual" });
  if (!REDIRECT_STATUSES.has(response.status) && response.type !== "opaqueredirect")
    return response;
  await response.body?.cancel();
  const from = new URL(url).origin;
  const location = response.headers.get("Location");
  let to = "no Location";
  if (location !== null) {
    try {
      to = new URL(location, url).origin;
    } catch {
      to = "an unreadable Location";
    }
  }
  throw new RedirectRefused(
    `${from} answered ${response.status} redirecting to ${to}; redirects are not followed, so use the origin that answers directly`,
  );
}
