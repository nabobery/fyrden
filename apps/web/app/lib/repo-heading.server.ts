import type { RouterContextProvider } from "react-router";
import type { RepoHeading } from "../components/repo-header.js";
import { apiCall } from "./api.server.js";
import type { Repo } from "./types.js";

const VISIBILITIES: readonly string[] = [
  "public",
  "internal",
  "private",
] satisfies Repo["visibility"][];

/**
 * The repository as its header names it, and its default branch (null when not read). Never
 * fails the page: the page's own reads decide whether it can be shown, so a header read that
 * fails names the repository as the URL does.
 */
export async function readRepoHeading(
  context: Readonly<RouterContextProvider>,
  request: Request,
  owner: string,
  name: string,
): Promise<RepoHeading & { defaultBranch: string | null }> {
  const named = { owner, name, visibility: null, defaultBranch: null };
  try {
    const answer = await apiCall<Partial<Repo> | null>(
      context,
      request,
      "GET",
      `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}`,
    );
    const repo = answer.body;
    if (
      answer.status !== 200 ||
      typeof repo?.owner !== "string" ||
      typeof repo.name !== "string" ||
      !VISIBILITIES.includes(String(repo.visibility))
    )
      return named;
    return {
      owner: repo.owner,
      name: repo.name,
      visibility: repo.visibility as Repo["visibility"],
      ...((repo.owner_type === "Organization" || repo.owner_type === "User") && {
        owner_type: repo.owner_type,
      }),
      defaultBranch: typeof repo.default_branch === "string" ? repo.default_branch : null,
    };
  } catch {
    return named;
  }
}
