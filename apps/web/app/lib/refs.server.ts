import type { listBranches, listTags, Output } from "@fyrden/api-contract";
import type { RouterContextProvider } from "react-router";
import type { RefChoices } from "../components/ref-switcher.js";
import { apiCall } from "./api.server.js";

/** Branches and tags a switcher lists at most, each: one page of the API's. */
export const REF_CHOICES = 100;

/**
 * A repository's branches and tags for its ref switcher, the first page of each. Never fails
 * the page: when either can't be read, null, and the page names its ref without a switcher.
 */
export async function readRefChoices(
  context: Readonly<RouterContextProvider>,
  request: Request,
  owner: string,
  repo: string,
): Promise<RefChoices | null> {
  const base = `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`;
  try {
    const [branches, tags] = await Promise.all([
      apiCall<Output<typeof listBranches>>(
        context,
        request,
        "GET",
        `${base}/branches?per_page=${REF_CHOICES}`,
      ),
      apiCall<Output<typeof listTags>>(
        context,
        request,
        "GET",
        `${base}/tags?per_page=${REF_CHOICES}`,
      ),
    ]);
    if (branches.status !== 200 || tags.status !== 200) return null;
    return {
      branches: branches.body.branches.map((b) => b.name),
      tags: tags.body.tags.map((t) => t.name),
      moreBranches: branches.body.next_cursor !== null,
      moreTags: tags.body.next_cursor !== null,
    };
  } catch {
    return null;
  }
}
