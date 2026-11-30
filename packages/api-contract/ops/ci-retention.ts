import {
  HANDLE_SHAPE,
  MAX_HANDLE_LENGTH,
  MAX_RETENTION_DAYS,
  MIN_RETENTION_DAYS,
} from "@fyrden/domain";
import { z } from "zod";
import { defineOperation, NoContent } from "../src/op.js";
import { REPO_NAME_PATTERN } from "./repos.js";

/*
 * GitHub's artifact and log retention settings for repositories and
 * organizations (verified: https://docs.github.com/en/rest/actions/permissions).
 * Fyrden's value is how long a CI run is kept after its latest attempt
 * completed, with its logs; artifacts are kept no longer than their run's
 * value. Deviations are named in each description.
 */

const Handle = z.string().min(1).max(MAX_HANDLE_LENGTH).regex(HANDLE_SHAPE);
const RepoInput = {
  owner: Handle.describe("The owner's handle."),
  repo: z.string().regex(REPO_NAME_PATTERN).describe("The repository's name."),
};
const OrgInput = { org: Handle.describe("The organization's handle.") };

const Retention = z.object({
  days: z
    .number()
    .int()
    .describe(
      "The days a run created now is kept after its latest attempt completed: this level's value, clamped to the levels above it, or theirs when it sets none.",
    ),
  maximum_allowed_days: z.number().int().describe("The most this level may set now."),
  inherited: z
    .boolean()
    .describe(
      "Fyrden: true when this level sets no value and `days` is the levels' above (the organization's, then the deployment's).",
    ),
});

const Days = z
  .number()
  .refine(Number.isInteger, "A whole number of days.")
  .meta({ type: "integer" })
  .describe(
    `Whole days, from ${MIN_RETENTION_DAYS} to \`maximum_allowed_days\` (at most ${MAX_RETENTION_DAYS}).`,
  );

const APPLIES =
  "A value applies to runs created after it is set: a run keeps the value it was created under, and the deployment's `FYRDEN_CI_RUN_RETENTION_DAYS` caps every run, whenever it changes. A value above a ceiling lowered since is kept and clamped where it is used.";
const RANGE = `422 \`invalid_retention\`, naming the maximum, below ${MIN_RETENTION_DAYS} or above \`maximum_allowed_days\` (GitHub allows 1 to 90 days for public repositories; Fyrden's range is the same for every repository). A value that is not a whole number is 422 \`invalid_input\`.`;
const ADMIN = "Repository administrators only.";
const OWNER =
  "Organization owners only. A user's namespace has no account-wide value: its handle answers 404 `not_an_org`.";

export const getRepoRetention = defineOperation({
  id: "repos.actions.retention.get",
  method: "GET",
  path: "/repos/{owner}/{repo}/actions/permissions/artifact-and-log-retention",
  summary: "Get artifact and log retention settings for a repository",
  description: `How long the repository's runs are kept. ${ADMIN}`,
  input: z.object(RepoInput),
  output: Retention,
  permission: "administration:read",
  principals: ["user", "agent"],
  rateLimit: "read",
  idempotency: "none",
  mcp: {
    tool: "get_repo_actions_retention",
    title: "Get a repository's run retention",
    description: "Get how long a repository's CI runs, their logs and artifacts are kept.",
    readOnly: true,
  },
});

export const setRepoRetention = defineOperation({
  id: "repos.actions.retention.set",
  method: "PUT",
  path: "/repos/{owner}/{repo}/actions/permissions/artifact-and-log-retention",
  summary: "Set artifact and log retention settings for a repository",
  description: `Sets how long the repository's runs are kept, at most the organization's value (or the deployment's). ${APPLIES} ${RANGE} ${ADMIN}`,
  input: z.object({ ...RepoInput, days: Days }),
  output: NoContent,
  successStatus: 204,
  permission: "administration:write",
  principals: ["user", "agent"],
  rateLimit: "write",
  idempotency: "key",
  mcp: {
    tool: "set_repo_actions_retention",
    title: "Set a repository's run retention",
    description: "Set how long a repository's new CI runs, their logs and artifacts are kept.",
    readOnly: false,
  },
});

export const deleteRepoRetention = defineOperation({
  id: "repos.actions.retention.delete",
  method: "DELETE",
  path: "/repos/{owner}/{repo}/actions/permissions/artifact-and-log-retention",
  summary: "Clear artifact and log retention settings for a repository",
  description: `Fyrden (GitHub has no such endpoint): clears the repository's value, so its new runs take the organization's (or the deployment's) again. Clearing none answers 204 too. ${ADMIN}`,
  input: z.object(RepoInput),
  output: NoContent,
  successStatus: 204,
  permission: "administration:write",
  principals: ["user", "agent"],
  rateLimit: "write",
  idempotency: "key",
  mcp: {
    tool: "delete_repo_actions_retention",
    title: "Clear a repository's run retention",
    description: "Clear a repository's CI run retention so it inherits its organization's.",
    readOnly: false,
  },
});

export const getOrgRetention = defineOperation({
  id: "orgs.actions.retention.get",
  method: "GET",
  path: "/orgs/{org}/actions/permissions/artifact-and-log-retention",
  summary: "Get artifact and log retention settings for an organization",
  description: `How long the organization's runs are kept, where its repositories set none. ${OWNER}`,
  input: z.object(OrgInput),
  output: Retention,
  permission: "organization_administration:read",
  principals: ["user", "agent"],
  rateLimit: "read",
  idempotency: "none",
  mcp: {
    tool: "get_org_actions_retention",
    title: "Get an organization's run retention",
    description: "Get how long an organization's CI runs, their logs and artifacts are kept.",
    readOnly: true,
  },
});

export const setOrgRetention = defineOperation({
  id: "orgs.actions.retention.set",
  method: "PUT",
  path: "/orgs/{org}/actions/permissions/artifact-and-log-retention",
  summary: "Set artifact and log retention settings for an organization",
  description: `Sets how long the organization's runs are kept, at most the deployment's value; it is also the most each of its repositories may set. ${APPLIES} ${RANGE} ${OWNER}`,
  input: z.object({ ...OrgInput, days: Days }),
  output: NoContent,
  successStatus: 204,
  permission: "organization_administration:write",
  principals: ["user", "agent"],
  rateLimit: "write",
  idempotency: "key",
  mcp: {
    tool: "set_org_actions_retention",
    title: "Set an organization's run retention",
    description: "Set how long an organization's new CI runs, their logs and artifacts are kept.",
    readOnly: false,
  },
});

export const deleteOrgRetention = defineOperation({
  id: "orgs.actions.retention.delete",
  method: "DELETE",
  path: "/orgs/{org}/actions/permissions/artifact-and-log-retention",
  summary: "Clear artifact and log retention settings for an organization",
  description: `Fyrden (GitHub has no such endpoint): clears the organization's value, so its new runs take the deployment's again. Clearing none answers 204 too. ${OWNER}`,
  input: z.object(OrgInput),
  output: NoContent,
  successStatus: 204,
  permission: "organization_administration:write",
  principals: ["user", "agent"],
  rateLimit: "write",
  idempotency: "key",
  mcp: {
    tool: "delete_org_actions_retention",
    title: "Clear an organization's run retention",
    description: "Clear an organization's CI run retention so it takes the deployment's.",
    readOnly: false,
  },
});
