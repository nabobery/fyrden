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
import { formKey } from "./keyed-call.server.js";
import { type PageLinks, pageLinks, pageQuery } from "./pages.js";
import { problemCode, problemDetail, rawField, repoApiPath } from "./pulls.js";
import { pageUrl } from "./target.js";
import type { Repo } from "./types.js";

export const REFS_PER_PAGE = 30;

export type RefKind = "branches" | "tags";

export type RefRow = {
  readonly name: string;
  readonly sha: string;
  readonly protected: boolean;
  /** The `Idempotency-Key` its delete form sends: made with the page, for a viewer who may delete. */
  readonly deleteKey?: string;
};

export interface RefsPage {
  readonly repo: Pick<Repo, "owner" | "name" | "visibility" | "default_branch">;
  readonly refs: readonly RefRow[];
  readonly pages: PageLinks;
  /** The viewer, when they may delete refs (they can push): the forms are made for them. */
  readonly deleter: string | null;
  /** What the deletion that redirected here removed (`?deleted=`). */
  readonly outcome: { readonly deleted: string } | null;
}

export type RefDeletion =
  | { readonly deleted: string }
  | { readonly deleting: string }
  | { readonly name: string; readonly error: string };

const DELETED = "deleted";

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
  const deleter = viewer && repo.permissions?.push === true ? viewer.id : null;
  const rows =
    "branches" in listed
      ? listed.branches.map((b) => ({ name: b.name, sha: b.commit.sha, protected: b.protected }))
      : listed.tags.map((t) => ({ name: t.name, sha: t.commit.sha, protected: false }));
  const refs =
    deleter === null ? rows : rows.map((row) => ({ ...row, deleteKey: crypto.randomUUID() }));
  const deleted = url.searchParams.get(DELETED);
  const unflagged = new URL(url);
  unflagged.searchParams.delete(DELETED);
  return {
    repo: {
      owner: repo.owner,
      name: repo.name,
      visibility: repo.visibility,
      default_branch: repo.default_branch,
    },
    refs,
    pages: pageLinks(unflagged, "cursor", listed.next_cursor),
    deleter,
    outcome:
      deleted && deleter !== null && !rows.some((row) => row.name === deleted) ? { deleted } : null,
  };
}

/**
 * Deletes the branch or tag the form names; which of the two is the route's, never the form's.
 * The form's key goes with it, so the same form sent again replays the first answer rather than
 * deleting a ref of that name pushed since; a deletion redirects to the page, saying what went.
 */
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
  const ref = `${kind === "branches" ? "heads" : "tags"}/${encodeURIComponent(name)}`;
  const answer = await apiCall(
    context,
    request,
    "DELETE",
    `${repoApiPath(params.owner, params.repo)}/git/refs/${ref}`,
    undefined,
    formKey(form),
  ).catch(() => null);
  if (answer === null)
    return { name, error: "Fyrden could not be reached: reload to see whether it is gone." };
  if (answer.status === 401) throw redirect(signInUrl(request));
  if (answer.status === 204) {
    const page = pageUrl(new URL(request.url));
    page.searchParams.set(DELETED, name);
    throw redirect(`${page.pathname}${page.search}`);
  }
  if (problemCode(answer.body) === "idempotency_key_in_use") return { deleting: name };
  return { name, error: problemDetail(answer.body, `The API answered ${answer.status}.`) };
}
