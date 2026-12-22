import type { RouterContextProvider } from "react-router";
import { type ApiResult, apiReadBounded } from "./api.server.js";
import { FILES_PER_PAGE } from "./commits.js";

/**
 * A page of a commit's or comparison's changed files at `cursor`. The API
 * bounds a page's patch text, not its JSON: escaping can take an answer past
 * what a page reads, so the same cursor is asked again for half as many files,
 * down to one, before the page is refused (`"too-large"`). A files cursor
 * names where its page starts, whatever page size came before it. Null when
 * the API can't be read.
 */
export async function changedFilesPage<T>(
  context: Readonly<RouterContextProvider>,
  request: Request,
  path: string,
  cursor: string | null,
): Promise<ApiResult<T> | "too-large" | null> {
  for (let perPage = FILES_PER_PAGE; ; perPage = Math.ceil(perPage / 2)) {
    const query = new URLSearchParams({ per_page: String(perPage) });
    if (cursor) query.set("cursor", cursor);
    const read = await apiReadBounded<T>(context, request, `${path}?${query.toString()}`).catch(
      () => null,
    );
    if (read !== "too-large" || perPage === 1) return read;
  }
}

export const FILE_TOO_LARGE = "The next changed file is too large to show on a page.";
