import type { listBranches, listTags, Output } from "@fyrden/api-contract";
import type { RouterContextProvider } from "react-router";
import { apiCallBounded, apiGet, bodyOf } from "./api.server.js";
import { type PageLinks, pageLinks, pageQuery } from "./pages.js";
import { repoApiPath } from "./pulls.js";
import type { Repo } from "./types.js";

export const REFS_PER_PAGE = 30;

export type RefRow = { readonly name: string; readonly sha: string; readonly protected: boolean };

export interface RefsPage {
  readonly repo: Pick<Repo, "owner" | "name" | "visibility" | "default_branch">;
  readonly refs: readonly RefRow[];
  readonly pages: PageLinks;
}

type Listed = Output<typeof listBranches> | Output<typeof listTags>;

/** A page of the repository's branches or tags, by name; the repository read decides a 404. */
export async function readRefsPage(
  context: Readonly<RouterContextProvider>,
  request: Request,
  params: { owner: string; repo: string },
  kind: "branches" | "tags",
): Promise<RefsPage> {
  const url = new URL(request.url);
  const base = repoApiPath(params.owner, params.repo);
  const [repo, page] = await Promise.all([
    apiGet<Repo>(context, request, base),
    apiCallBounded<Listed>(
      context,
      request,
      `${base}/${kind}?${pageQuery(url, "cursor", REFS_PER_PAGE)}`,
    ),
  ]);
  const listed = bodyOf(page, request);
  const refs =
    "branches" in listed
      ? listed.branches.map((b) => ({ name: b.name, sha: b.commit.sha, protected: b.protected }))
      : listed.tags.map((t) => ({ name: t.name, sha: t.commit.sha, protected: false }));
  return {
    repo: {
      owner: repo.owner,
      name: repo.name,
      visibility: repo.visibility,
      default_branch: repo.default_branch,
    },
    refs,
    pages: pageLinks(url, "cursor", listed.next_cursor),
  };
}
