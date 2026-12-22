import { CliError } from "./errors.ts";

export interface RepoRef {
  readonly owner: string;
  readonly repo: string;
}

const SEGMENT = /^[^/\s\\?#]+$/;

export function parseRepoRef(text: string): RepoRef {
  const [owner, repo, ...rest] = text.split("/");
  if (rest.length > 0 || !owner || !repo || !SEGMENT.test(owner) || !SEGMENT.test(repo))
    throw new CliError("usage", "--repo must be owner/name");
  return { owner, repo };
}

/**
 * The repository a git remote URL names: `https://host/owner/name(.git)`, `ssh://host/owner/name`
 * or scp-like `user@host:owner/name`. Undefined for anything else.
 */
export function repoFromRemoteUrl(url: string): RepoRef | undefined {
  let path: string;
  if (url.includes("://")) {
    try {
      path = new URL(url).pathname;
    } catch {
      return undefined;
    }
    path = decodeSafely(path);
  } else {
    const scp = /^(?:[^@/:]+@)?[^/:]+:(.+)$/.exec(url);
    if (!scp) return undefined;
    path = scp[1] as string;
  }
  const segments = path
    .replace(/\/+$/, "")
    .replace(/\.git$/, "")
    .split("/")
    .filter((segment) => segment !== "");
  if (segments.length !== 2) return undefined;
  const [owner, repo] = segments as [string, string];
  return SEGMENT.test(owner) && SEGMENT.test(repo) ? { owner, repo } : undefined;
}

function decodeSafely(path: string): string {
  try {
    return decodeURIComponent(path);
  } catch {
    return path;
  }
}

/**
 * The repository the current checkout's remotes point at: `origin`'s, else the only remote's.
 * Errors name remotes, never their URLs (one may hold a credential).
 */
export function repoFromRemotes(remotes: ReadonlyMap<string, string>): RepoRef {
  const name = remotes.has("origin")
    ? "origin"
    : remotes.size === 1
      ? ([...remotes.keys()][0] as string)
      : undefined;
  if (name === undefined) {
    if (remotes.size === 0)
      throw new CliError(
        "repo_unknown",
        "no repository: pass -R owner/name, or run inside a git checkout with an origin remote",
      );
    throw new CliError(
      "repo_ambiguous",
      `no origin remote and several others (${[...remotes.keys()].sort().join(", ")}): pass -R owner/name`,
    );
  }
  const ref = repoFromRemoteUrl(remotes.get(name) as string);
  if (!ref)
    throw new CliError(
      "repo_unknown",
      `remote ${name}'s URL does not name owner/name: pass -R owner/name`,
    );
  return ref;
}

export function parseRemoteConfig(output: string): Map<string, string> {
  const remotes = new Map<string, string>();
  for (const line of output.split("\n")) {
    const space = line.indexOf(" ");
    if (space === -1) continue;
    const key = line.slice(0, space);
    if (!key.startsWith("remote.") || !key.endsWith(".url")) continue;
    const name = key.slice("remote.".length, -".url".length);
    if (name && !remotes.has(name)) remotes.set(name, line.slice(space + 1).trim());
  }
  return remotes;
}
