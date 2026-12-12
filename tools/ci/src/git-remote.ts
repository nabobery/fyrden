export function gitHttpRemote(value: string): string {
  if (!(value.startsWith("http://") || value.startsWith("https://")) || !URL.canParse(value))
    throw new Error("Invalid Git HTTP remote");
  const url = new URL(value);
  if (url.protocol !== "http:" && url.protocol !== "https:")
    throw new Error("Invalid Git HTTP remote");
  return url.href;
}

export function loadRepoUrl(origin: string, repo: string): string {
  const base = new URL(gitHttpRemote(origin));
  if (base.username || base.password || base.pathname !== "/" || base.search || base.hash)
    throw new Error("Expected a Git HTTP origin without credentials or a path");
  const parts = repo.split("/");
  if (
    parts.length !== 2 ||
    parts.some((part) => !/^[\w.-]+$/.test(part) || part === "." || part === "..")
  )
    throw new Error("Expected an owner/repository name");
  return gitHttpRemote(`${base.origin}/${repo}.git`);
}
