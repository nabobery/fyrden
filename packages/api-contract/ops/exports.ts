import { HANDLE_SHAPE, MAX_HANDLE_LENGTH } from "@fyrden/domain";
import { z } from "zod";
import { defineOperation } from "../src/op.js";

const OrgParam = z
  .string()
  .min(1)
  .max(MAX_HANDLE_LENGTH)
  .regex(HANDLE_SHAPE)
  .describe("The organization's handle.");

const ExportId = z
  .string()
  .regex(/^[0-9A-HJKMNP-TV-Z]{26}$/)
  .describe("The export's id, as its start answered.");

const ExportState = z
  .enum(["running", "published", "failed"])
  .describe(
    "`running` until its archive is published or it fails; only a published export's archive can be downloaded.",
  );

const OWNERS =
  "Owners only. The archive holds every repository of the organization, private ones included, but those it leaves out: one deleted before its cutoff (`repo_deleted`), and one whose owner changed before its export began it (`repo_moved`), each listed with its reason in the export's `repositories`. A repository transferred after its capture was sealed is not left out: the archive keeps that capture. It holds the principals its content names, by id, type and handle. It leaves out the records the platform manages: webhooks and their secrets, CI secrets and variables, tokens, grants, sessions, SSH signing keys, members, collaborators, email addresses, display names, audit logs and internal ids. Repository content is preserved as written: git objects (commit and tag author and committer names and emails among them), issue, pull request, review and comment text, and release assets are exported as they are, so whatever was committed, written or uploaded to a repository is in the archive.";

export const ExportStarted = z.object({
  id: ExportId,
  state: ExportState,
  url: z.string().describe("Its status (`GET /orgs/{org}/exports/{export_id}`)."),
});

export const startOrgExport = defineOperation({
  id: "orgs.exports.create",
  method: "POST",
  path: "/orgs/{org}/exports",
  summary: "Start an organization export",
  description: `Starts an export of every repository of the organization: its git history as a bundle, its issues, pull requests, reviews, comments, labels, milestones and releases with their assets, as the Fyrden export format. It runs in the background; follow \`url\`. One export runs at a time: a start while one runs is refused (409 \`export_running\`, naming it). ${OWNERS}`,
  input: z.object({ org: OrgParam }),
  output: ExportStarted,
  successStatus: 202,
  permission: "organization_exports:write",
  principals: ["user"],
  rateLimit: "expensive",
  idempotency: "key",
  mcp: {
    tool: "start_org_export",
    title: "Start an organization export",
    description:
      "Start exporting every repository of an organization you own; it runs in the background.",
    readOnly: false,
  },
});

const Totals = z.object({
  pack_bytes: z.number().int(),
  declared_objects: z.number().int(),
  estimated_rows_written: z.number().int(),
  assets: z.number().int(),
  asset_bytes: z.number().int(),
});

const PlanEligibility = z.object({
  plan: z.string().describe("A deployment plan the archive was judged for (`free`, `paid`)."),
  eligible: z
    .boolean()
    .describe(
      "The exporter's judgment of whether a deployment of that plan could import the archive, against proposed limits that are not yet any importer's; an importer evaluates the archive again and decides for itself.",
    ),
  repositories_with_reasons: z
    .number()
    .int()
    .describe("Repositories past one of the plan's limits (`repos.jsonl` gives each reason)."),
  rows_written: z.object({
    measured: z.number().int(),
    limit: z.number().int(),
    over: z.boolean(),
  }),
});

export const OrgExport = z.object({
  id: ExportId,
  state: ExportState,
  phase: z.string().describe("The step it is at; informational, its values may change."),
  requested_by: z.string().nullable().describe("The principal that started it."),
  created_at: z.number().int().describe("Unix time in milliseconds."),
  updated_at: z
    .number()
    .int()
    .describe(
      "When the export itself last changed (its state, its step, or its listing of the organization's repositories), as Unix time in milliseconds. A repository's progress or outcome does not change it.",
    ),
  failure_reason: z.string().nullable().describe("Why it failed; null unless `failed`."),
  counts: z.object({
    repositories: z.number().int(),
    kept: z.number().int(),
    excluded: z.number().int(),
    pending: z.number().int(),
  }),
  totals: Totals.nullable().describe("The archive's totals, once published."),
  eligibility: z
    .array(PlanEligibility)
    .nullable()
    .describe("The archive's import eligibility for each plan, once published."),
  archive_url: z
    .string()
    .nullable()
    .describe(
      "Once published: each archive file is at this URL followed by its path (`manifest.json` first, then the paths it and `repos.jsonl` name), read with the same token.",
    ),
  total_count: z.number().int().describe("Repositories in the export."),
  repositories: z.array(
    z.object({
      id: z.string().describe("Repository id (rep_ prefix)."),
      phase: z.string(),
      outcome: z
        .enum(["kept", "excluded"])
        .nullable()
        .describe("`kept` in the archive, `excluded` from it; null until decided."),
      reason: z
        .string()
        .nullable()
        .describe(
          "Why it was left out (`repo_deleted`, `repo_moved`), or why its last attempt ended.",
        ),
    }),
  ),
});

export const getOrgExport = defineOperation({
  id: "orgs.exports.get",
  method: "GET",
  path: "/orgs/{org}/exports/{export_id}",
  summary: "Get an organization export",
  description: `Where an export stands: its state, counts and timestamps, a page of its repositories in id order with each one's outcome, and once published its totals, its import eligibility for each plan and the URL of its archive's files. ${OWNERS}`,
  input: z.object({
    org: OrgParam,
    export_id: ExportId,
    per_page: z.coerce.number().int().min(1).max(100).default(30).describe("Page size, 1-100."),
    page: z.coerce.number().int().min(1).default(1).describe("The page, from 1."),
  }),
  output: OrgExport,
  permission: "organization_exports:read",
  principals: ["user"],
  rateLimit: "read",
  idempotency: "none",
  noStore: true,
  mcp: {
    tool: "get_org_export",
    title: "Get an organization export",
    description:
      "Get an organization export's state, its repositories' outcomes and, once published, its archive URL.",
    readOnly: true,
  },
});
