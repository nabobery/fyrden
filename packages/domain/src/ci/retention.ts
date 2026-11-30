/*
 * How long a finished CI run is kept, in days. The deployment sets a value
 * (`FYRDEN_CI_RUN_RETENTION_DAYS`), an organization may set one up to it,
 * and a repository one up to its organization's (GitHub's hierarchy:
 * verified, https://docs.github.com/en/organizations/managing-organization-settings/configuring-the-retention-period-for-github-actions-artifacts-and-logs-in-your-organization).
 * A run keeps the value it was created under; the deployment's value is a
 * ceiling for every run, whenever it changes.
 */

/** How long a finished run is kept when the deployment sets nothing: GitHub's default (verified, link above). */
export const DEFAULT_RETENTION_DAYS = 90;
/**
 * The shortest retention: past the longest window a run's CI-minute
 * reservation may still settle in (a job's timeout of up to 7,200 minutes,
 * plus margins), so no run is retired with one open.
 */
export const MIN_RETENTION_DAYS = 7;
/** The longest retention: GitHub's maximum for private repositories (verified, link above). */
export const MAX_RETENTION_DAYS = 400;

/** What each level sets: null where it sets nothing and inherits. */
export interface RetentionLevels {
  readonly deployment: number;
  readonly org: number | null;
  readonly repo: number | null;
}

/** The days a run created now is kept: each level's value, clamped to every level above it. */
export function effectiveRetentionDays(levels: RetentionLevels): number {
  const { deployment, org, repo } = levels;
  return Math.min(deployment, org ?? deployment, repo ?? org ?? deployment);
}

/** The most a level may set: the effective value of the levels above it. */
export function retentionCeiling(level: "org" | "repo", levels: RetentionLevels): number {
  return level === "org" ? levels.deployment : effectiveRetentionDays({ ...levels, repo: null });
}

/**
 * The days a run is kept now: the value it was created under (`snapshot`),
 * never more than the deployment's current value; a run created before
 * runs kept one (null) follows the deployment's value.
 */
export function keptRetentionDays(snapshot: number | null, deployment: number): number {
  return Math.min(snapshot ?? deployment, deployment);
}
