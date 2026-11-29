/**
 * Who outside a repository may use its actions and reusable workflows, as
 * GitHub's `access_level` (verified:
 * https://docs.github.com/en/rest/actions/permissions#set-the-level-of-access-for-workflows-outside-of-the-repository).
 * GitHub's `enterprise` exists only for enterprise-owned organizations; Fyrden has none.
 */
export const ACTIONS_ACCESS_LEVELS = ["none", "user", "organization"] as const;

export type ActionsAccessLevel = (typeof ACTIONS_ACCESS_LEVELS)[number];

/** `user` shares with the owning user's repositories, `organization` with the organization's. */
export function actionsAccessFits(level: ActionsAccessLevel, ownerType: "user" | "org"): boolean {
  if (level === "user") return ownerType === "user";
  if (level === "organization") return ownerType === "org";
  return true;
}
