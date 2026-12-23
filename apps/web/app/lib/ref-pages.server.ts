import type { listBranches, listTags, Output } from "@fyrden/api-contract";
import { type RouterContextProvider, redirect } from "react-router";
import {
  apiCall,
  apiCallBounded,
  apiGet,
  assertSameOrigin,
  bodyOf,
  readForm,
  signedInUser,
  signInUrl,
} from "./api.server.js";
import { viewerRefusal } from "./edits.server.js";
import { type PageLinks, pageLinks, pageQuery } from "./pages.js";
import { problemDetail, rawField, repoApiPath } from "./pulls.js";
import { encodePath, type Repo } from "./types.js";

export const REFS_PER_PAGE = 30;

export type RefKind = "branches" | "tags";

export type RefRow = { readonly name: string; readonly sha: string; readonly protected: boolean };

export interface RefsPage {
  readonly repo: Pick<Repo, "owner" | "name" | "visibility" | "default_branch" | "owner_type">;
  readonly refs: readonly RefRow[];
  readonly pages: PageLinks;
  /** The viewer, when they may delete refs (they can push): the forms are made for them. */
  readonly deleter: string | null;
}

export type RefDeletion =
  { readonly deleted: string } | { readonly name: string; readonly error: string };

type Listed = Output<typeof listBranches> | Output<typeof listTags>;

export async function readRefsPage(
  context: Readonly<RouterContextProvider>,
  request: Request,
  params: { owner: string; repo: string },
  kind: RefKind,
): Promise<RefsPage> {
  const url = new URL(request.url);
  const base = repoApiPath(params.owner, params.repo);
  const [repo, page, viewer] = await Promise.all([
    apiGet<Repo>(context, request, base),
    apiCallBounded<Listed>(
      context,
      request,
      `${base}/${kind}?${pageQuery(url, "cursor", REFS_PER_PAGE)}`,
    ),
    signedInUser(context, request).catch(() => null),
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
      ...(repo.owner_type && { owner_type: repo.owner_type }),
    },
    refs,
    pages: pageLinks(url, "cursor", listed.next_cursor),
    deleter: viewer && repo.permissions?.push === true ? viewer.id : null,
  };
}

/** Deletes the branch or tag the form names; which of the two is the route's, never the form's. */
export async function deleteRef(
  context: Readonly<RouterContextProvider>,
  request: Request,
  params: { owner: string; repo: string },
  kind: RefKind,
): Promise<RefDeletion> {
  assertSameOrigin(request);
  const form = await readForm(request);
  const name = rawField(form, "name");
  const refused = await viewerRefusal(context, request, form);
  if (refused) return { name, error: refused };
  if (!name) return { name, error: "No such ref." };
  const ref = `${kind === "branches" ? "heads" : "tags"}/${encodePath(name)}`;
  const answer = await apiCall(
    context,
    request,
    "DELETE",
    `${repoApiPath(params.owner, params.repo)}/git/refs/${ref}`,
  ).catch(() => null);
  if (answer === null)
    return { name, error: "Fyrden could not be reached: reload to see whether it is gone." };
  if (answer.status === 401) throw redirect(signInUrl(request));
  if (answer.status === 204) return { deleted: name };
  return { name, error: problemDetail(answer.body, `The API answered ${answer.status}.`) };
}
