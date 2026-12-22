import { HANDLE_SHAPE, MAX_HANDLE_LENGTH } from "@fyrden/domain";
import { z } from "zod";
import { defineOperation, INSTANCE_ADMIN, NoContent } from "../src/op.js";
import { NewHandle } from "./admin.js";

const Handle = z
  .string()
  .min(1)
  .max(MAX_HANDLE_LENGTH)
  .regex(HANDLE_SHAPE)
  .describe("1-39 letters, digits and single inner hyphens; unique, ignoring case.");

const OrgParam = Handle.describe("The organization's handle.");
const UserParam = Handle.describe("The user's handle.");

/** GitHub's names for the two organization roles: `admin` is an owner. */
const MembershipRole = z
  .enum(["admin", "member"])
  .describe("`admin`: an owner, who administers every repository of the organization.");

export const Org = z.object({
  id: z.string().describe("Organization id (org_ prefix)."),
  login: z.string(),
  created_at: z.number().int().describe("Unix time in milliseconds."),
});

export const createOrg = defineOperation({
  id: "admin.orgs.create",
  method: "POST",
  path: "/admin/organizations",
  summary: "Create an organization",
  description:
    "Creates an organization with a user as its first owner. Instance administrators only.",
  input: z.object({
    login: NewHandle.describe(
      "The organization's handle; unique across users and organizations; not reserved.",
    ),
    admin: UserParam.describe("The handle of the user who becomes its first owner."),
  }),
  output: Org,
  permission: INSTANCE_ADMIN,
  principals: ["user"],
  rateLimit: "write",
  idempotency: "key",
  successStatus: 201,
  mcp: {
    tool: "create_org",
    title: "Create an organization",
    description: "Create an organization with a first owner. Requires an instance administrator.",
    readOnly: false,
  },
});

export const OrgSettings = z.object({
  login: z.string(),
  require_dpop: z
    .boolean()
    .describe(
      "Whether the organization's agents may use API tokens only DPoP-bound (RFC 9449); git tokens are exempt.",
    ),
});

export const updateOrg = defineOperation({
  id: "orgs.update",
  method: "PATCH",
  path: "/orgs/{org}",
  summary: "Update an organization's settings",
  description:
    "Changes an organization's settings: whether its agents' API tokens must be DPoP-bound (`require_dpop`). Owners only.",
  input: z.object({
    org: OrgParam,
    require_dpop: z.boolean().optional(),
  }),
  output: OrgSettings,
  permission: "members:write",
  principals: ["user"],
  rateLimit: "write",
  idempotency: "key",
  mcp: {
    tool: "update_org",
    title: "Update an organization",
    description: "Change an organization's settings (such as requiring DPoP of its agents).",
    readOnly: false,
  },
});

export const Membership = z.object({
  org: z.string(),
  user: z.string(),
  role: MembershipRole,
  state: z.literal("active"),
});

export const setMembership = defineOperation({
  id: "orgs.memberships.set",
  method: "PUT",
  path: "/orgs/{org}/memberships/{username}",
  summary: "Add a member or change a member's role",
  description:
    "Makes a user a member (or an owner, `admin`) of an organization, at once. The last owner cannot be made a member. Owners only.",
  input: z.object({
    org: OrgParam,
    username: UserParam,
    role: MembershipRole.default("member"),
  }),
  output: Membership,
  permission: "members:write",
  principals: ["user"],
  rateLimit: "write",
  idempotency: "key",
  mcp: {
    tool: "set_org_membership",
    title: "Add an organization member",
    description: "Add a user to an organization, or change the user's role there.",
    readOnly: false,
  },
});

export const addOrgOwner = defineOperation({
  id: "admin.orgs.owners.add",
  method: "PUT",
  path: "/admin/organizations/{org}/owners/{username}",
  summary: "Make a user an organization's owner",
  description:
    "Makes a user an owner of an organization, a member or not, as GitHub Enterprise's `ghe-org-admin-promote` does: for an organization whose owners can no longer act (one being deleted: the deletion waits for another owner, and goes on as soon as one is made, or within the hour). Making an owner an owner changes nothing. Instance administrators only; the user must not be suspended or being deleted.",
  input: z.object({ org: OrgParam, username: UserParam }),
  output: NoContent,
  permission: INSTANCE_ADMIN,
  principals: ["user"],
  rateLimit: "write",
  idempotency: "key",
  successStatus: 204,
  mcp: {
    tool: "add_org_owner",
    title: "Make a user an organization's owner",
    description:
      "Make a user an owner of an organization on this Fyrden instance, whether or not they belong to it. Requires an instance administrator.",
    readOnly: false,
  },
});

export const removeMembership = defineOperation({
  id: "orgs.memberships.remove",
  method: "DELETE",
  path: "/orgs/{org}/memberships/{username}",
  summary: "Remove a member",
  description:
    "Removes a user from an organization and its teams; collaborator roles on its repositories stay. Repositories told of the change stop counting the membership at once; every repository stops within 60 seconds for writes and 5 minutes for reads. The last owner cannot be removed. Owners only.",
  input: z.object({ org: OrgParam, username: UserParam }),
  output: z.object({ org: z.string(), user: z.string(), state: z.literal("removed") }),
  permission: "members:write",
  principals: ["user"],
  rateLimit: "write",
  idempotency: "key",
  duringMaintenance: true,
  mcp: {
    tool: "remove_org_membership",
    title: "Remove an organization member",
    description: "Remove a user from an organization.",
    readOnly: false,
  },
});

const MY_ORGS =
  "A token limited to repositories, and an agent's own token, list none. A delegated token lists its user's with the user's own agent, and with an organization's agent only that organization; with another user's agent it is refused (403 `delegated_listing`). The oldest 200 are listed.";

export const UserOrg = z.object({
  login: z.string(),
  id: z.string().describe("Organization id (org_ prefix)."),
  repos_url: z.string().describe("Its repositories (`GET /orgs/{org}/repos`)."),
  members_url: z.string().describe("Its members (`GET /orgs/{org}/members`)."),
  description: z.null().describe("Always null: an organization has none."),
  role: MembershipRole.describe(
    "Fyrden: the caller's role there (`admin`: an owner), no more than its agents' owners have.",
  ),
});

export const listUserOrgs = defineOperation({
  id: "users.orgs.list",
  method: "GET",
  path: "/user/orgs",
  summary: "List your organizations",
  description: `Lists the organizations the authenticated user belongs to, oldest first. ${MY_ORGS}`,
  input: z.object({
    per_page: z.coerce
      .number()
      .int()
      .min(1)
      .default(30)
      .transform((n) => Math.min(n, 100))
      .describe("Page size, at most 100; a larger one is read as 100."),
    page: z.coerce.number().int().min(1).max(1_000).default(1).describe("The page, from 1."),
  }),
  output: z.array(UserOrg),
  countedList: true,
  permission: "members:read",
  principals: ["user", "agent"],
  rateLimit: "read",
  idempotency: "none",
  mcp: {
    tool: "list_orgs",
    title: "List your organizations",
    description: `List the organizations you belong to, with your role in each. A page shorter than its size (at most 100) is the last. ${MY_ORGS}`,
    readOnly: true,
  },
});

export const listMembers = defineOperation({
  id: "orgs.members.list",
  method: "GET",
  path: "/orgs/{org}/members",
  summary: "List an organization's members",
  description: "Lists an organization's members by handle, ignoring case. Members only.",
  input: z.object({
    org: OrgParam,
    per_page: z.coerce.number().int().min(1).max(100).default(30).describe("Page size, 1-100."),
    cursor: z.string().max(200).optional().describe("From a previous page's `next_cursor`."),
  }),
  output: z.object({
    members: z.array(z.object({ id: z.string(), login: z.string(), role: MembershipRole })),
    next_cursor: z
      .string()
      .nullable()
      .describe("Pass as `cursor` for the next page; null on the last page."),
  }),
  permission: "members:read",
  principals: ["user", "agent"],
  rateLimit: "read",
  idempotency: "none",
  mcp: {
    tool: "list_org_members",
    title: "List organization members",
    description: "List the members of an organization you belong to.",
    readOnly: true,
  },
});
