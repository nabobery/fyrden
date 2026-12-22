import { HANDLE_SHAPE, MAX_HANDLE_LENGTH } from "@fyrden/domain";
import { z } from "zod";
import { defineOperation } from "../src/op.js";
import { ActorSummary, PerformedViaAgentActors } from "./actors.js";
import { REPO_NAME_PATTERN } from "./repos.js";

export const AuditEntry = z.object({
  id: z.number().int().describe("Its sequence number in the repository's log: newer is greater."),
  at: z.number().int().describe("Unix time in milliseconds."),
  action: z.string().describe("What was done, such as `pull_request.merge` or `refs.update`."),
  actor: ActorSummary.nullable().describe(
    "Who did it (the user, when agents acted for one); null for the system.",
  ),
  performed_via_agents: z
    .array(z.string())
    .describe("The agents that did it for `actor`, the acting one first; empty if none."),
  performed_via_agent_actors: PerformedViaAgentActors,
  details: z
    .object({
      number: z.number().int().optional().describe("The issue or pull request."),
      comment: z.number().int().optional(),
      thread: z.number().int().optional(),
      milestone: z.number().int().optional(),
      label: z.string().optional(),
      release: z.number().int().optional(),
      tag: z.string().optional(),
      sha: z.string().optional(),
      method: z.string().optional().describe("How a pull request was merged."),
      reason: z.string().optional(),
      base: z.string().optional(),
      head: z.string().optional(),
      refs: z.number().int().optional().describe("How many refs a push changed."),
      via: z.string().optional().describe("How refs changed: `push`, `merge`, `api`, `import`."),
    })
    .describe("What it was done to, where the action names one; any other detail is left out."),
});

export const listRepoAudit = defineOperation({
  id: "repos.audit.list",
  method: "GET",
  path: "/repos/{owner}/{repo}/audit",
  summary: "List a repository's recent audit log",
  description:
    "The repository's own recent audit log, newest first: pushes, repository updates, rulesets, pull requests, issues, comments, labels, milestones and releases, with who did it and through which agents. Directory events (creation, transfer, deletion, Actions access and bindings) are not in it. Rows move to the archive and leave this list some days after they are written: `archived_before` says after when it is complete. One page examines at most 1,000 entries, so a filtered page may hold fewer than `per_page`, or none, with `next_cursor` to go on. 409 `cursor_stale` for a cursor made before the repository was restored. Repository administrators only.",
  input: z.object({
    owner: z
      .string()
      .min(1)
      .max(MAX_HANDLE_LENGTH)
      .regex(HANDLE_SHAPE)
      .describe("The owner's handle."),
    repo: z.string().regex(REPO_NAME_PATTERN).describe("The repository's name."),
    action: z
      .string()
      .min(1)
      .max(100)
      .regex(/^[a-z_]+(?:\.[a-z_]+)*$/)
      .optional()
      .describe("Only entries of this action."),
    actor_id: z.string().min(1).max(64).optional().describe("Only entries by this principal id."),
    per_page: z.coerce.number().int().min(1).max(100).default(30).describe("Page size, 1-100."),
    cursor: z.string().max(200).optional().describe("From a previous page's `next_cursor`."),
  }),
  output: z.object({
    entries: z.array(AuditEntry),
    archived_before: z
      .number()
      .int()
      .nullable()
      .describe(
        "Unix time in milliseconds: the list is complete only for entries after this time; entries at or before it may have been moved to the archive and not be listed. Null when none have been.",
      ),
    next_cursor: z
      .string()
      .nullable()
      .describe("Pass as `cursor` for the next page; null on the last page."),
  }),
  permission: "administration:read",
  principals: ["user", "agent"],
  rateLimit: "read",
  idempotency: "none",
  mcp: {
    tool: "list_repository_audit_log",
    title: "List a repository's audit log",
    description:
      "List what was done in a repository recently (pushes, merges, settings, issues), newest first, with who did it and through which agents.",
    readOnly: true,
  },
});
