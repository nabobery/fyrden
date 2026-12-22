import type { OutputOf } from "@fyrden/sdk";
import {
  itemNumber,
  listFlag,
  oneOf,
  optionalNumber,
  pageInput,
  stringFlag,
} from "../user/args.ts";
import {
  BODY_FLAGS,
  BODY_SYNOPSIS,
  type Context,
  type Group,
  PAGE_FLAGS,
  PAGE_SYNOPSIS,
  type Subcommand,
} from "../user/command.ts";
import { CliError } from "../user/errors.ts";
import { blocks, fields, iso, nextPage, section, table, who } from "../user/markdown.ts";

type Issue = OutputOf<"issues.get">;

async function target(ctx: Context) {
  const [{ client }, ref] = await Promise.all([ctx.session(), ctx.repo()]);
  return { client, ref, issue_number: itemNumber(ctx.positionals[0] as string) };
}

function expectedVersion(ctx: Context) {
  const expected = optionalNumber(ctx.args, "--expected-version", 0, Number.MAX_SAFE_INTEGER);
  return expected === undefined ? {} : { expected_version: expected };
}

function issueState(issue: Pick<Issue, "state" | "state_reason">): string {
  return issue.state === "closed" && issue.state_reason
    ? `closed (${issue.state_reason})`
    : issue.state;
}

function issueMarkdown(issue: Issue): string {
  return blocks(
    `# #${issue.number} ${issue.title}`,
    fields([
      ["State", issueState(issue)],
      ["Author", who(issue.user)],
      ["Version", issue.version],
      ["Labels", issue.labels.map((l) => l.name).join(", ") || undefined],
      ["Assignees", issue.assignees.map(who).join(", ") || undefined],
      ["Milestone", issue.milestone?.title],
      ["Duplicate of", issue.duplicate_of === null ? undefined : `#${issue.duplicate_of}`],
      ["Created", iso(issue.created_at)],
      ["Updated", iso(issue.updated_at)],
      ["Closed", issue.closed_at === null ? undefined : iso(issue.closed_at)],
    ]),
    issue.body ? section("Body", issue.body) : undefined,
  );
}

function stateChange(state: "open" | "closed"): Subcommand {
  return {
    summary:
      state === "closed" ? "close an issue (issues.update)" : "reopen an issue (issues.update)",
    positionals: ["number"],
    synopsis:
      state === "closed"
        ? "[--reason completed|not_planned] [--expected-version N]"
        : "[--expected-version N]",
    flags:
      state === "closed"
        ? { "--reason": "string", "--expected-version": "string" }
        : { "--expected-version": "string" },
    async run(ctx) {
      const reason = oneOf(stringFlag(ctx.args, "--reason"), "--reason", [
        "completed",
        "not_planned",
      ]);
      const { client, ref, issue_number } = await target(ctx);
      const issue = await client.call("issues.update", {
        ...ref,
        issue_number,
        state,
        ...(reason !== undefined && { state_reason: reason }),
        ...expectedVersion(ctx),
      });
      return {
        data: issue,
        markdown: `${state === "closed" ? "Closed" : "Reopened"} #${issue.number} (version ${issue.version}).`,
      };
    },
  };
}

export const issueGroup: Group = {
  name: "issue",
  summary: "Issues: list, view, open, edit, close, reopen and comment on them.",
  subcommands: {
    list: {
      summary: "the repository's issues, without pull requests (issues.list)",
      synopsis: `[--state open|closed|all] [--label NAME,...] [--assignee HANDLE] ${PAGE_SYNOPSIS}`,
      flags: { "--state": "string", "--label": "string", "--assignee": "string", ...PAGE_FLAGS },
      async run(ctx) {
        const [{ client }, ref] = await Promise.all([ctx.session(), ctx.repo()]);
        const state = oneOf(stringFlag(ctx.args, "--state"), "--state", ["open", "closed", "all"]);
        const labels = stringFlag(ctx.args, "--label");
        const assignee = stringFlag(ctx.args, "--assignee");
        const page = await client.call("issues.list", {
          ...ref,
          type: "issues",
          ...(state !== undefined && { state }),
          ...(labels !== undefined && { labels }),
          ...(assignee !== undefined && { assignee }),
          ...pageInput(ctx.args),
        });
        return {
          data: page,
          markdown: blocks(
            table(
              ["#", "Title", "Author", "State", "Labels", "Updated"],
              page.issues.map((i) => [
                i.number,
                i.title,
                who(i.user),
                issueState(i),
                i.labels.map((l) => l.name).join(", "),
                iso(i.updated_at),
              ]),
            ),
            nextPage(page.next_cursor),
          ),
        };
      },
    },
    view: {
      summary: "an issue (issues.get)",
      positionals: ["number"],
      async run(ctx) {
        const { client, ref, issue_number } = await target(ctx);
        const issue = await client.call("issues.get", { ...ref, issue_number });
        return { data: issue, markdown: issueMarkdown(issue) };
      },
    },
    create: {
      summary: "open an issue (issues.create)",
      synopsis: `--title TITLE ${BODY_SYNOPSIS} [--label NAME]... [--assignee HANDLE]...`,
      flags: { "--title": "string", "--label": "list", "--assignee": "list", ...BODY_FLAGS },
      async run(ctx) {
        const title = stringFlag(ctx.args, "--title");
        if (!title) throw new CliError("usage", "--title is required");
        const body = await ctx.body();
        const [{ client }, ref] = await Promise.all([ctx.session(), ctx.repo()]);
        const labels = listFlag(ctx.args, "--label");
        const assignees = listFlag(ctx.args, "--assignee");
        const issue = await client.call("issues.create", {
          ...ref,
          title,
          ...(body !== undefined && { body }),
          ...(labels.length > 0 && { labels: [...labels] }),
          ...(assignees.length > 0 && { assignees: [...assignees] }),
        });
        return { data: issue, markdown: `Opened #${issue.number}: ${issue.title}.` };
      },
    },
    edit: {
      summary:
        "change an issue's title or body (issues.update); --expected-version refuses it if the issue changed",
      positionals: ["number"],
      synopsis: `[--title TITLE] ${BODY_SYNOPSIS} [--expected-version N]`,
      flags: { "--title": "string", "--expected-version": "string", ...BODY_FLAGS },
      async run(ctx) {
        const title = stringFlag(ctx.args, "--title");
        const body = await ctx.body();
        if (title === undefined && body === undefined)
          throw new CliError("usage", "nothing to change: give --title, --body or --body-file");
        const { client, ref, issue_number } = await target(ctx);
        const issue = await client.call("issues.update", {
          ...ref,
          issue_number,
          ...(title !== undefined && { title }),
          ...(body !== undefined && { body }),
          ...expectedVersion(ctx),
        });
        return { data: issue, markdown: `Updated #${issue.number} (version ${issue.version}).` };
      },
    },
    close: stateChange("closed"),
    reopen: stateChange("open"),
    comment: {
      summary: "comment on an issue (issues.comments.create)",
      positionals: ["number"],
      synopsis: BODY_SYNOPSIS,
      flags: BODY_FLAGS,
      async run(ctx) {
        const body = await ctx.body();
        if (!body) throw new CliError("usage", "--body or --body-file is required");
        const { client, ref, issue_number } = await target(ctx);
        const comment = await client.call("issues.comments.create", {
          ...ref,
          issue_number,
          body,
        });
        return {
          data: comment,
          markdown: `Commented on #${issue_number} (comment ${comment.id}).`,
        };
      },
    },
  },
};
