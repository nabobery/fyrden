import type { OutputOf } from "@fyrden/sdk";
import {
  booleanFlag,
  itemNumber,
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
} from "../user/command.ts";
import { CliError } from "../user/errors.ts";
import { blocks, fields, iso, nextPage, section, table, who } from "../user/markdown.ts";

type Pull = OutputOf<"pulls.get">;
type Status = OutputOf<"pulls.status.get">;

async function target(ctx: Context) {
  const [{ client }, ref] = await Promise.all([ctx.session(), ctx.repo()]);
  return { client, ref, pull_number: itemNumber(ctx.positionals[0] as string) };
}

function pullState(pull: Pick<Pull, "state" | "merged" | "draft">): string {
  if (pull.merged) return "merged";
  return pull.draft && pull.state === "open" ? "open (draft)" : pull.state;
}

function pullMarkdown(pull: Pull): string {
  return blocks(
    `# #${pull.number} ${pull.title}`,
    fields([
      ["State", pullState(pull)],
      ["Author", who(pull.user)],
      ["Head", `${pull.head.ref} (${pull.head.sha})`],
      ["Base", `${pull.base.ref} (${pull.base.sha})`],
      ["Version", pull.version],
      ["Labels", pull.labels.map((l) => l.name).join(", ") || undefined],
      ["Assignees", pull.assignees.map(who).join(", ") || undefined],
      ["Created", iso(pull.created_at)],
      ["Updated", iso(pull.updated_at)],
      ["Merged", pull.merged_at === null ? undefined : iso(pull.merged_at)],
      ["Merge commit", pull.merge_commit_sha ?? undefined],
    ]),
    pull.body ? section("Body", pull.body) : undefined,
  );
}

function statusMarkdown(status: Status): string {
  const checks = status.required_checks;
  const failing = status.failing_jobs;
  return blocks(
    fields([
      [
        "Mergeability",
        `${status.mergeability.status}${status.mergeability.reason ? ` (${status.mergeability.reason})` : ""}${status.mergeability.stale ? ", stale" : ""}`,
      ],
      [
        "Conflicts",
        `${status.conflicts.status}${status.conflicts.count !== null ? ` (${status.conflicts.count})` : ""}`,
      ],
      [
        "Reviews",
        `${status.reviews.status}: ${status.reviews.approvals} of ${status.reviews.required_approvals} approvals, ${status.reviews.changes_requested} requesting changes`,
      ],
      [
        "Unresolved threads",
        `${status.threads.unresolved}${status.threads.require_resolved ? " (must be resolved)" : ""}`,
      ],
      [
        "Up to date with base",
        status.rules.require_up_to_date
          ? status.rules.up_to_date === null
            ? "unknown (required)"
            : `${status.rules.up_to_date ? "yes" : "no"} (required)`
          : "not required",
      ],
      ["Merge methods", status.rules.allowed_methods.join(", ")],
      [
        "Required checks",
        checks.status === "unavailable" ? `unavailable (${checks.reason})` : checks.status,
      ],
    ]),
    checks.checks.length > 0
      ? section(
          "Required checks",
          table(
            ["Check", "State"],
            checks.checks.map((c) => [c.context, c.state]),
          ),
        )
      : undefined,
    failing.status === "unavailable"
      ? `Failing jobs: unavailable (${failing.reason}).`
      : failing.jobs.length > 0
        ? section(
            `Failing jobs${failing.truncated ? " (first 50)" : ""}`,
            table(
              ["Run", "Job", "Name", "Status", "Conclusion"],
              failing.jobs.map((j) => [j.run_id, j.job_id, j.name, j.status, j.conclusion]),
            ),
          )
        : undefined,
  );
}

async function headSha(
  ctx: Context,
  flag: string,
  { client, ref, pull_number }: Awaited<ReturnType<typeof target>>,
): Promise<string> {
  const given = stringFlag(ctx.args, flag);
  if (given !== undefined) return given;
  return (await client.call("pulls.get", { ...ref, pull_number })).head.sha;
}

export const prGroup: Group = {
  name: "pr",
  summary: "Pull requests: list, view, open, edit, merge, review and comment on them.",
  subcommands: {
    list: {
      summary: "the repository's pull requests (pulls.list)",
      synopsis: `[--state open|closed|all] ${PAGE_SYNOPSIS}`,
      flags: { "--state": "string", ...PAGE_FLAGS },
      async run(ctx) {
        const [{ client }, ref] = await Promise.all([ctx.session(), ctx.repo()]);
        const state = oneOf(stringFlag(ctx.args, "--state"), "--state", ["open", "closed", "all"]);
        const page = await client.call("pulls.list", {
          ...ref,
          ...(state !== undefined && { state }),
          ...pageInput(ctx.args),
        });
        return {
          data: page,
          markdown: blocks(
            table(
              ["#", "Title", "Author", "Head", "Base", "State"],
              page.pull_requests.map((p) => [
                p.number,
                p.title,
                who(p.user),
                p.head.ref,
                p.base.ref,
                pullState(p),
              ]),
            ),
            nextPage(page.next_cursor),
          ),
        };
      },
    },
    view: {
      summary: "a pull request and its merge readiness (pulls.get, pulls.status.get)",
      positionals: ["number"],
      async run(ctx) {
        const { client, ref, pull_number } = await target(ctx);
        const [pull, status] = await Promise.all([
          client.call("pulls.get", { ...ref, pull_number }),
          client.call("pulls.status.get", { ...ref, pull_number }),
        ]);
        return {
          data: { pull, status },
          markdown: blocks(pullMarkdown(pull), section("Readiness", statusMarkdown(status))),
        };
      },
    },
    create: {
      summary: "open a pull request (pulls.create); the base is the default branch unless given",
      synopsis: `--title TITLE --head BRANCH [--base BRANCH] [--head-repo NAME] [--draft] ${BODY_SYNOPSIS}`,
      flags: {
        "--title": "string",
        "--head": "string",
        "--base": "string",
        "--head-repo": "string",
        "--draft": "boolean",
        ...BODY_FLAGS,
      },
      async run(ctx) {
        const [{ client }, ref] = await Promise.all([ctx.session(), ctx.repo()]);
        const title = stringFlag(ctx.args, "--title");
        const head = stringFlag(ctx.args, "--head");
        if (!title || !head) throw new CliError("usage", "--title and --head are required");
        const headRepo = stringFlag(ctx.args, "--head-repo");
        if (headRepo?.includes("/"))
          throw new CliError(
            "usage",
            "--head-repo takes the repository's name only; the owner comes from --head owner:branch",
          );
        const body = await ctx.body();
        const base =
          stringFlag(ctx.args, "--base") ?? (await client.call("repos.get", ref)).default_branch;
        const pull = await client.call("pulls.create", {
          ...ref,
          title,
          head,
          base,
          ...(headRepo !== undefined && { head_repo: headRepo }),
          ...(body !== undefined && { body }),
          ...(booleanFlag(ctx.args, "--draft") && { draft: true }),
        });
        return {
          data: pull,
          markdown: `Opened #${pull.number}: ${pull.title} (${head} into ${base}).`,
        };
      },
    },
    edit: {
      summary: "change a pull request's title, body, base or draft state (pulls.update)",
      positionals: ["number"],
      synopsis: `[--title TITLE] ${BODY_SYNOPSIS} [--base BRANCH] [--draft | --ready] [--expected-version N]`,
      flags: {
        "--title": "string",
        "--base": "string",
        "--draft": "boolean",
        "--ready": "boolean",
        "--expected-version": "string",
        ...BODY_FLAGS,
      },
      async run(ctx) {
        const { client, ref, pull_number } = await target(ctx);
        const draft = booleanFlag(ctx.args, "--draft");
        const ready = booleanFlag(ctx.args, "--ready");
        if (draft && ready) throw new CliError("usage", "give --draft or --ready, not both");
        const title = stringFlag(ctx.args, "--title");
        const base = stringFlag(ctx.args, "--base");
        const body = await ctx.body();
        const expected = optionalNumber(ctx.args, "--expected-version", 0, Number.MAX_SAFE_INTEGER);
        const changes = {
          ...(title !== undefined && { title }),
          ...(body !== undefined && { body }),
          ...(base !== undefined && { base }),
          ...((draft || ready) && { draft }),
        };
        if (Object.keys(changes).length === 0)
          throw new CliError(
            "usage",
            "nothing to change: give --title, --body, --base, --draft or --ready",
          );
        const pull = await client.call("pulls.update", {
          ...ref,
          pull_number,
          ...changes,
          ...(expected !== undefined && { expected_version: expected }),
        });
        return { data: pull, markdown: `Updated #${pull.number} (version ${pull.version}).` };
      },
    },
    merge: {
      summary:
        "merge a pull request at the head you expect (pulls.merge); without --expected-head-sha, the head it has now",
      positionals: ["number"],
      synopsis:
        "[--method merge|squash|rebase] [--expected-head-sha SHA] [--subject TEXT] [--message TEXT]",
      flags: {
        "--method": "string",
        "--expected-head-sha": "string",
        "--subject": "string",
        "--message": "string",
      },
      async run(ctx) {
        const method = oneOf(stringFlag(ctx.args, "--method"), "--method", [
          "merge",
          "squash",
          "rebase",
        ]);
        const pr = await target(ctx);
        const { client, ref, pull_number } = pr;
        const sha = await headSha(ctx, "--expected-head-sha", pr);
        const subject = stringFlag(ctx.args, "--subject");
        const message = stringFlag(ctx.args, "--message");
        const merged = await client.call("pulls.merge", {
          ...ref,
          pull_number,
          sha,
          ...(method !== undefined && { merge_method: method }),
          ...(subject !== undefined && { commit_title: subject }),
          ...(message !== undefined && { commit_message: message }),
        });
        return {
          data: merged,
          markdown: `${merged.merged ? "Merged" : "Not merged"} #${pull_number} at head ${sha}: ${merged.message} (${merged.sha}).`,
        };
      },
    },
    status: {
      summary: "a pull request's merge readiness (pulls.status.get)",
      positionals: ["number"],
      async run(ctx) {
        const { client, ref, pull_number } = await target(ctx);
        const status = await client.call("pulls.status.get", { ...ref, pull_number });
        return {
          data: status,
          markdown: blocks(
            `# #${status.number} readiness`,
            fields([
              ["State", pullState(status)],
              ["Head", `${status.head_ref} (${status.head_sha})`],
              ["Base", `${status.base_ref} (${status.base_sha})`],
            ]),
            statusMarkdown(status),
          ),
        };
      },
    },
    conflicts: {
      summary:
        "the files that conflict between a pull request's head and base (pulls.conflicts.get)",
      positionals: ["number"],
      async run(ctx) {
        const { client, ref, pull_number } = await target(ctx);
        const conflicts = await client.call("pulls.conflicts.get", { ...ref, pull_number });
        return {
          data: conflicts,
          markdown: blocks(
            `# #${pull_number} conflicts`,
            fields([
              ["Base", conflicts.base_sha],
              ["Head", conflicts.head_sha],
              ["Snapshot", conflicts.conflict_snapshot],
            ]),
            table(
              ["Path", "Kind", "Conflicts", "Editable"],
              conflicts.files.map((f) => [f.path, f.kind, f.conflicts, f.editable ? "yes" : "no"]),
            ),
          ),
        };
      },
    },
    comment: {
      summary: "comment on a pull request's conversation (issues.comments.create)",
      positionals: ["number"],
      synopsis: BODY_SYNOPSIS,
      flags: BODY_FLAGS,
      async run(ctx) {
        const body = await ctx.body();
        if (!body) throw new CliError("usage", "--body or --body-file is required");
        const { client, ref, pull_number } = await target(ctx);
        const comment = await client.call("issues.comments.create", {
          ...ref,
          issue_number: pull_number,
          body,
        });
        return { data: comment, markdown: `Commented on #${pull_number} (comment ${comment.id}).` };
      },
    },
    review: {
      summary:
        "approve, request changes or comment at a head (pulls.reviews.create); without --commit, the head it has now",
      positionals: ["number"],
      synopsis: `--approve | --request-changes | --comment ${BODY_SYNOPSIS} [--commit SHA]`,
      flags: {
        "--approve": "boolean",
        "--request-changes": "boolean",
        "--comment": "boolean",
        "--commit": "string",
        ...BODY_FLAGS,
      },
      async run(ctx) {
        const events = (
          [
            ["--approve", "APPROVE"],
            ["--request-changes", "REQUEST_CHANGES"],
            ["--comment", "COMMENT"],
          ] as const
        ).filter(([flag]) => booleanFlag(ctx.args, flag));
        if (events.length !== 1)
          throw new CliError("usage", "give one of --approve, --request-changes or --comment");
        const event = (events[0] as (typeof events)[number])[1];
        const body = await ctx.body();
        if (event !== "APPROVE" && !body)
          throw new CliError(
            "usage",
            "requesting changes or commenting needs --body or --body-file",
          );
        const pr = await target(ctx);
        const { client, ref, pull_number } = pr;
        const commit = await headSha(ctx, "--commit", pr);
        const review = await client.call("pulls.reviews.create", {
          ...ref,
          pull_number,
          commit_id: commit,
          event,
          ...(body !== undefined && { body }),
        });
        return {
          data: review,
          markdown: `Reviewed #${pull_number} at ${commit}: ${review.state} (review ${review.id}).`,
        };
      },
    },
  },
};
