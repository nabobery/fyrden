const SHORT_FORM = /^([^\s/@:]+)\/([^\s/@]+)(\/[^\s@]+)?@([^\s@]+)$/;

/**
 * The owner, repository, sub-path (with its leading slash, or empty) and ref
 * of a short form `owner/repo[/path]@ref`, for a reference the parser
 * accepted; undefined for `./path` and `docker://`.
 */
export function remoteAction(
  reference: string,
): { owner: string; repo: string; path: string; ref: string } | undefined {
  if (reference.startsWith("./") || reference.startsWith("docker://")) return undefined;
  const [, owner, repo, path, ref] = SHORT_FORM.exec(reference) ?? [];
  return owner && repo && ref ? { owner, repo, path: path ?? "", ref } : undefined;
}
