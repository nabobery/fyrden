const repoPage = (owner: string, repo: string) =>
  `/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`;

export const branchesPage = (owner: string, repo: string): string =>
  `${repoPage(owner, repo)}/branches`;

export const tagsPage = (owner: string, repo: string): string => `${repoPage(owner, repo)}/tags`;

/** The top of the tree at `ref`, a full ref name or a branch, as the ref switcher writes it. */
export const treePage = (owner: string, repo: string, ref: string): string =>
  `${repoPage(owner, repo)}/tree/${encodeURIComponent(ref)}`;
