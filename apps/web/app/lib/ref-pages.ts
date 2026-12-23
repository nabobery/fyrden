import { routablePath } from "./commits.js";

const repoPage = (owner: string, repo: string) =>
  `/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`;

export const branchesPage = (owner: string, repo: string): string =>
  `${repoPage(owner, repo)}/branches`;

export const tagsPage = (owner: string, repo: string): string => `${repoPage(owner, repo)}/tags`;

export const repoHomePage = (owner: string, repo: string): string =>
  routablePath(repoPage(owner, repo));

export const treePage = (owner: string, repo: string, ref: string): string =>
  routablePath(`${repoPage(owner, repo)}/tree/${encodeURIComponent(ref)}`);
