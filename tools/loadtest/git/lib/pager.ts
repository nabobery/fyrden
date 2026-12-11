/**
 * Every page of a cursor-paged listing, from the first on, following each
 * page's `next_cursor` until it is null or empty. Undefined when a page could
 * not be read (`page` returns undefined). Throws when a page's `next_cursor`
 * is not a string or null, and when a cursor comes back, so a listing that
 * loops ends instead of being read forever.
 */
export async function allPages<P extends { readonly next_cursor: string | null }>(
  page: (cursor: string | undefined) => Promise<P | undefined>,
): Promise<P[] | undefined> {
  const pages: P[] = [];
  const cursors = new Set<string>();
  let cursor: string | undefined;
  for (;;) {
    const got = await page(cursor);
    if (!got) return undefined;
    pages.push(got);
    const next: unknown = got.next_cursor;
    if (next !== null && typeof next !== "string")
      throw new Error(`page ${pages.length} of the listing has no next_cursor string or null`);
    if (!got.next_cursor) return pages;
    if (cursors.has(got.next_cursor))
      throw new Error(`the listing gave a cursor it gave before, after ${pages.length} pages`);
    cursors.add(got.next_cursor);
    cursor = got.next_cursor;
  }
}
