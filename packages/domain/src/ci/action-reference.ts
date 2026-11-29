const SHORT_FORM = /^([^\s/@:]+)\/([^\s/@]+)(?:\/[^\s@]+)?@([^\s@]+)$/;

/**
 * The owner, repository and ref of a short form `owner/repo[/path]@ref`, for
 * a reference the parser accepted; undefined for `./path` and `docker://`.
 */
export function remoteAction(
  reference: string,
): { owner: string; repo: string; ref: string } | undefined {
  if (reference.startsWith("./") || reference.startsWith("docker://")) return undefined;
  const [, owner, repo, ref] = SHORT_FORM.exec(reference) ?? [];
  return owner && repo && ref ? { owner, repo, ref } : undefined;
}
