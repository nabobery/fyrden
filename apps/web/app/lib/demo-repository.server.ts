import { isReservedHandle, isValidHandle, REPO_NAME_PATTERN } from "@fyrden/domain";

export interface DemoRepository {
  readonly owner: string;
  readonly name: string;
}

/**
 * The public repository the signed-out landing links to: the operator's `FYRDEN_DEMO_REPOSITORY`
 * (`owner/name`) on fyrden-web, or null when it is unset or not a valid `owner/name`. Only the
 * form is checked, not that the repository exists or is public.
 */
export function demoRepositoryOf(env: object): DemoRepository | null {
  const value = (env as { FYRDEN_DEMO_REPOSITORY?: unknown }).FYRDEN_DEMO_REPOSITORY;
  if (typeof value !== "string") return null;
  const [owner, name, ...rest] = value.trim().split("/");
  if (owner === undefined || name === undefined || rest.length > 0) return null;
  if (!isValidHandle(owner) || isReservedHandle(owner) || !REPO_NAME_PATTERN.test(name))
    return null;
  return { owner, name };
}
