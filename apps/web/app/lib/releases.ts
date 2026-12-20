import type { getRelease, getRetainedAssets, listReleases, Output } from "@fyrden/api-contract";
import type { StatusTone } from "../components/status-badge.js";
import { encodePath } from "./types.js";

export type Release = Output<typeof getRelease>;
export type ReleasesPage = Output<typeof listReleases>;
export type Retained = Output<typeof getRetainedAssets>;

/**
 * Bytes of a release form read at most: notes of 65,536 characters
 * URL-encoded at up to 9 bytes a character, a title, a tag, and the rest.
 */
export const RELEASE_FORM_MAX_BYTES = 9 * 65_536 + 32 * 1024;

/** A release's page, whatever its tag's slashes. */
export const releasePage = (owner: string, repo: string, tag: string) =>
  `/${owner}/${repo}/releases/tag/${encodePath(tag)}`;

export const releaseEditor = (owner: string, repo: string, tag: string) =>
  `/${owner}/${repo}/releases/edit/${encodePath(tag)}`;

export const releaseByTagApi = (base: string, tag: string) =>
  `${base}/releases/tags/${encodePath(tag)}`;

/**
 * Where an asset downloads from on this site, by its release's tag and its name: the web
 * route, which a link can follow with the session. Never the API's `download_url`, which a
 * navigation can't reach (it needs the session header no link can send).
 */
export const assetDownload = (owner: string, repo: string, tag: string, name: string) =>
  `/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/releases/download/${encodePath(tag)}/${encodeURIComponent(name)}`;

/** A size for people: bytes up to 1 KiB, then KiB, MiB and GiB to one decimal. */
export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} ${bytes === 1 ? "byte" : "bytes"}`;
  const units = ["KiB", "MiB", "GiB", "TiB"];
  let value = bytes / 1024;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit++;
  }
  return `${value.toFixed(1)} ${units[unit]}`;
}

/** The source archive of what a release recorded, whatever became of its tag. */
export const sourceArchive = (owner: string, repo: string, format: "tar.gz" | "zip", sha: string) =>
  `/${owner}/${repo}/archive/${format}?ref=${sha}`;

export function releaseBadge(release: Pick<Release, "draft" | "prerelease">): {
  label: string;
  tone: StatusTone;
} {
  if (release.draft) return { label: "Draft", tone: "draft" };
  return release.prerelease
    ? { label: "Prerelease", tone: "prerelease" }
    : { label: "Published", tone: "active" };
}

export type LatestRelease = { id: number; version: number };

export function latestRelease(answer: { status: number; body: unknown }): LatestRelease | null {
  if (answer.status !== 200) return null;
  const body = answer.body as { id?: unknown; version?: unknown } | null;
  return typeof body?.id === "number" && typeof body.version === "number"
    ? { id: body.id, version: body.version }
    : null;
}

export function isLatestRelease(
  release: Pick<Release, "id" | "version" | "draft" | "prerelease">,
  latest: LatestRelease | null,
): boolean {
  return (
    latest !== null &&
    !release.draft &&
    !release.prerelease &&
    release.id === latest.id &&
    release.version === latest.version
  );
}

/** What became of the tag since publication, when that's worth saying. */
export function tagNotice(release: Pick<Release, "tag_state" | "commit_sha">): string | null {
  const commit = release.commit_sha?.slice(0, 7);
  switch (release.tag_state) {
    case "moved":
      return `The tag has moved since this was published. The source archives stay at ${commit}.`;
    case "deleted":
      return `The tag has been deleted since this was published. The source archives stay at ${commit}.`;
    default:
      return null;
  }
}
