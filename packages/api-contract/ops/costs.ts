import { HANDLE_SHAPE, MAX_HANDLE_LENGTH } from "@fyrden/domain";
import { z } from "zod";
import { defineOperation, INSTANCE_READ } from "../src/op.js";

const Usd = z.string().describe("US dollars, as an exact decimal (`6.25`).");

const CostLine = z.object({
  total_usd: Usd.describe("Current charges, in US dollars as an exact decimal."),
  projected_usd: Usd.describe(
    "Current charges plus prices Cloudflare announced but does not charge yet, in US dollars.",
  ),
  by_resource: z
    .record(z.string(), Usd)
    .describe("Each resource's cost at its listed rate, by resource name, in US dollars."),
  provisional: z
    .boolean()
    .describe("Some of the usage is estimated from a proxy, not counted (see `resources`)."),
});

const AccountCost = CostLine.extend({
  account: z.string().describe("The account's id."),
  agents: z
    .array(
      CostLine.extend({
        agent: z
          .string()
          .nullable()
          .describe("The acting agent's id; null for usage no agent was recorded for."),
      }),
    )
    .describe("The account's cost by the agent that acted, summing to the account's."),
});

const MONTH = z
  .string()
  .regex(/^2[0-9]{3}-(0[1-9]|1[0-2])$/)
  .describe("The UTC month, as `YYYY-MM`; the current month when left out.");

const ReportBasis = {
  month: z.string().describe("The UTC month reported, as `YYYY-MM`."),
  through: z
    .string()
    .describe(
      "The end of the usage read, exclusive (RFC 3339): for the current month, now rounded down to the whole second; else the month's end.",
    ),
  plan: z
    .enum(["free", "paid"])
    .describe(
      "The Workers plan priced. On Workers Free, Workers, Durable Objects, D1 and Queues have daily limits and no price; R2 past its monthly free tier is billed on either plan.",
    ),
  resources: z
    .array(z.string())
    .describe(
      "The resources measured. Others (CPU time, storage, Durable Object rows read, logs, Analytics Engine) are not in this report.",
    ),
  complete: z
    .boolean()
    .describe(
      "False when the usage grouped into more than 10,000 rows (one per metric, payer and agent), so some is left out.",
    ),
};

export const getCostReport = defineOperation({
  id: "admin.costs.get",
  method: "GET",
  path: "/admin/costs",
  summary: "Get the deployment's cost report",
  description:
    "Fyrden: the deployment's estimated Cloudflare cost for a month, from its metrics, split into each account's line (with its agents), fork networks' shared lines, the deployment's own overhead and usage no account was recorded for. Each resource's cost, its included amount applied, is shared among the lines by their usage of it. Estimates from sampled metrics, never what an account is held to. Instance administrators only.",
  input: z.object({ month: MONTH.optional() }),
  output: z.object({
    ...ReportBasis,
    usage: z
      .record(z.string(), z.number().int())
      .describe("Units used of each measured resource this month, across the deployment."),
    total_usd: Usd.describe("The month's current charges, in US dollars."),
    projected_usd: Usd.describe("The month's charges with announced prices, in US dollars."),
    accounts: z.array(AccountCost).describe("Each account's line, the most expensive first."),
    shared: z
      .array(CostLine.extend({ network: z.string().describe("The fork network's id.") }))
      .describe("Packs a fork network shares, the most expensive first."),
    overhead: CostLine.describe(
      "The deployment's own work: crons, maintenance, deletions, health checks and requests without credentials.",
    ),
    unattributed: CostLine.describe("Usage no payer was recorded for."),
  }),
  permission: INSTANCE_READ,
  principals: ["user"],
  rateLimit: "read",
  idempotency: "none",
  mcp: {
    tool: "get_cost_report",
    title: "Get the deployment's cost report",
    description: "Get the deployment's cost report. Instance administrators only.",
    readOnly: true,
  },
});

export const getOrgCosts = defineOperation({
  id: "costs.org.get",
  method: "GET",
  path: "/orgs/{org}/costs",
  summary: "Get an organization's costs",
  description:
    "Fyrden: an organization's share of the deployment's estimated Cloudflare cost for a month, from its metrics, with its agents' parts. Its share of each resource follows its share of the deployment's usage of it. Estimates from sampled metrics, never what the organization is held to. For the organization's owners.",
  input: z.object({
    org: z
      .string()
      .min(1)
      .max(MAX_HANDLE_LENGTH)
      .regex(HANDLE_SHAPE)
      .describe("The organization's handle."),
    month: MONTH.optional(),
  }),
  output: z.object({ ...ReportBasis, cost: AccountCost }),
  permission: "costs:read",
  principals: ["user"],
  rateLimit: "read",
  idempotency: "none",
  mcp: {
    tool: "get_org_costs",
    title: "Get an organization's costs",
    description:
      "Show an organization's estimated Cloudflare cost for a month, by resource and agent.",
    readOnly: true,
  },
});
