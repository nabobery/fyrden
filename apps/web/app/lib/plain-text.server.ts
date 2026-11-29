export const NO_STORE = "private, no-store";

/** One sentence as a plain-text answer from a resource route: never cached, never sniffed. */
export function plainText(status: number, text: string, retryAfter: string | null): Response {
  const headers = new Headers({
    "Content-Type": "text/plain; charset=utf-8",
    "Cache-Control": NO_STORE,
    "X-Content-Type-Options": "nosniff",
  });
  if (retryAfter !== null) headers.set("Retry-After", retryAfter);
  return new Response(`${text}\n`, { status, headers });
}
