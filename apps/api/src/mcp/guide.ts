import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";

export function serverInstructions({ listen }: { listen: boolean }): string {
  return [
    "Fyrden is a git forge. Each tool is one operation of its REST API, with the same inputs, outputs and authorization.",
    "tools/list shows the tools this credential may call; /mcp?toolset=code,pulls (account, activity, admin, ci, code, issues, orgs, pulls, releases, repos) narrows it. Every call is still checked when it runs.",
    "Read repository files as resources: fyrden://repos/{owner}/{repo}/files/{path}, or .../refs/{ref}/files/{path} at a branch, tag or commit.",
    listen
      ? "Follow your activity with subscriptions/listen on fyrden://feed/{your principal id}, or by polling: start from sync_feed's head_cursor, then call get_feed with since set to the last next_cursor, waiting poll_after_ms between calls; on cursor_expired, call sync_feed again."
      : "Follow your activity by polling: start from sync_feed's head_cursor, then call get_feed with since set to the last next_cursor, waiting poll_after_ms between calls; on cursor_expired, call sync_feed again.",
    "Pass the same idempotency_key to retry a write safely. An operation that refuses a call answers a problem document (status, code, detail), with retry_after in seconds when waiting will help, as for a rate limit's 429; arguments that do not match a tool's input schema answer a tool error (isError) whose text says what is wrong, and an unknown tool is a JSON-RPC error.",
  ].join("\n");
}

const text = (body: string) => ({
  messages: [{ role: "user" as const, content: { type: "text" as const, text: body } }],
});

const Repo = { owner: z.string().describe("The repository's owner"), repo: z.string() };

export function registerPrompts(server: McpServer): void {
  server.registerPrompt(
    "review_pull_request",
    {
      title: "Review a pull request",
      description:
        "Check a pull request's readiness, read its change and discussion, and review it.",
      argsSchema: z.object({
        ...Repo,
        pull_number: z.string().describe("The pull request's number"),
      }),
    },
    ({ owner, repo, pull_number }) =>
      text(
        `Review pull request #${pull_number} in ${owner}/${repo}. Call get_pull_request_status for its merge readiness and head commit, get_pull_request and list_pull_request_files for the change, list_review_threads for where discussion is open, and list_review_comments for what was said. Comment on lines with comment_on_diff, then submit_review for the head commit you read: APPROVE, REQUEST_CHANGES or COMMENT.`,
      ),
  );
  server.registerPrompt(
    "triage_issue",
    {
      title: "Triage an issue",
      description: "Read an issue and its comments, label it, and answer it.",
      argsSchema: z.object({ ...Repo, issue_number: z.string().describe("The issue's number") }),
    },
    ({ owner, repo, issue_number }) =>
      text(
        `Triage issue #${issue_number} in ${owner}/${repo}. Read it with get_issue and its discussion with list_comments. Pick labels from list_labels and add them with add_issue_labels, then reply with add_issue_comment: what is needed next, or why it is a duplicate or out of scope.`,
      ),
  );
  server.registerPrompt(
    "catch_up_on_activity",
    {
      title: "Catch up on activity",
      description: "Read what changed in your activity feed since you last looked.",
    },
    () =>
      text(
        "Catch up on my activity. Call get_feed (with since set to the last next_cursor, if you have one; sync_feed when it answers cursor_expired), summarize what needs me first, and call ack_feed_item for each item handled. Wait poll_after_ms before asking again.",
      ),
  );
}
