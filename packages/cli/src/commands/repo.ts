import type { OutputOf } from "@fyrden/sdk";
import { pageInput, stringFlag } from "../user/args.ts";
import { type Context, type Group, PAGE_FLAGS, PAGE_SYNOPSIS } from "../user/command.ts";
import { blocks, fields, iso, nextPage, table } from "../user/markdown.ts";
import { parseRepoRef, type RepoRef } from "../user/remote.ts";

type Repo = OutputOf<"repos.get">;

function repoMarkdown(repo: Repo): string {
  return blocks(
    `# ${repo.full_name}`,
    repo.description ?? undefined,
    fields([
      ["Id", repo.id],
      ["Visibility", repo.visibility],
      ["Default branch", repo.default_branch],
      ["Fork", repo.fork ? "yes" : "no"],
      ["Template", repo.is_template ? "yes" : "no"],
      ["Stars", repo.stargazers_count],
      ["Created", iso(repo.created_at)],
      ["Expires", repo.expires_at === null ? undefined : iso(repo.expires_at)],
    ]),
  );
}

function namedOrCurrent(ctx: Context): Promise<RepoRef> {
  const [named] = ctx.positionals;
  return named === undefined ? ctx.repo() : Promise.resolve(parseRepoRef(named));
}

export const repoGroup: Group = {
  name: "repo",
  summary: "Repositories: list, view, create and fork them; list branches, tags and commits.",
  subcommands: {
    list: {
      summary: "your repositories (repos.list)",
      synopsis: PAGE_SYNOPSIS,
      flags: PAGE_FLAGS,
      async run(ctx) {
        const { client } = await ctx.session();
        const page = await client.call("repos.list", pageInput(ctx.args));
        return {
          data: page,
          markdown: blocks(
            table(
              ["Repository", "Visibility", "Default branch", "Description"],
              page.repos.map((r) => [r.full_name, r.visibility, r.default_branch, r.description]),
            ),
            nextPage(page.next_cursor),
          ),
        };
      },
    },
    view: {
      summary: "a repository (repos.get)",
      positionals: ["owner/name?"],
      async run(ctx) {
        const [{ client }, ref] = await Promise.all([ctx.session(), namedOrCurrent(ctx)]);
        const repo = await client.call("repos.get", ref);
        return { data: repo, markdown: repoMarkdown(repo) };
      },
    },
    create: {
      summary: "a repository you own (repos.create)",
      positionals: ["name"],
      synopsis: "[--description TEXT]",
      flags: { "--description": "string" },
      async run(ctx) {
        const { client } = await ctx.session();
        const description = stringFlag(ctx.args, "--description");
        const repo = await client.call("repos.create", {
          name: ctx.positionals[0] as string,
          ...(description !== undefined && { description }),
        });
        return { data: repo, markdown: `Created ${repo.full_name}.` };
      },
    },
    fork: {
      summary: "fork a repository into your namespace (repos.fork)",
      positionals: ["owner/name?"],
      synopsis: "[--name NAME]",
      flags: { "--name": "string" },
      async run(ctx) {
        const [{ client }, ref] = await Promise.all([ctx.session(), namedOrCurrent(ctx)]);
        const name = stringFlag(ctx.args, "--name");
        const fork = await client.call("repos.fork", {
          ...ref,
          ...(name !== undefined && { name }),
        });
        return { data: fork, markdown: `Forked ${ref.owner}/${ref.repo} to ${fork.full_name}.` };
      },
    },
    branches: {
      summary: "the repository's branches (repos.branches.list)",
      synopsis: PAGE_SYNOPSIS,
      flags: PAGE_FLAGS,
      async run(ctx) {
        const [{ client }, ref] = await Promise.all([ctx.session(), ctx.repo()]);
        const page = await client.call("repos.branches.list", { ...ref, ...pageInput(ctx.args) });
        return {
          data: page,
          markdown: blocks(
            table(
              ["Branch", "Commit", "Protected"],
              page.branches.map((b) => [b.name, b.commit.sha, b.protected ? "yes" : "no"]),
            ),
            nextPage(page.next_cursor),
          ),
        };
      },
    },
    tags: {
      summary: "the repository's tags (repos.tags.list)",
      synopsis: PAGE_SYNOPSIS,
      flags: PAGE_FLAGS,
      async run(ctx) {
        const [{ client }, ref] = await Promise.all([ctx.session(), ctx.repo()]);
        const page = await client.call("repos.tags.list", { ...ref, ...pageInput(ctx.args) });
        return {
          data: page,
          markdown: blocks(
            table(
              ["Tag", "Commit"],
              page.tags.map((t) => [t.name, t.commit.sha]),
            ),
            nextPage(page.next_cursor),
          ),
        };
      },
    },
    commits: {
      summary: "commits reachable from a ref, newest first (repos.commits.list)",
      synopsis: `[--ref REF] [--path PATH] ${PAGE_SYNOPSIS}`,
      flags: { "--ref": "string", "--path": "string", ...PAGE_FLAGS },
      async run(ctx) {
        const [{ client }, ref] = await Promise.all([ctx.session(), ctx.repo()]);
        const sha = stringFlag(ctx.args, "--ref");
        const path = stringFlag(ctx.args, "--path");
        const page = await client.call("repos.commits.list", {
          ...ref,
          ...(sha !== undefined && { sha }),
          ...(path !== undefined && { path }),
          ...pageInput(ctx.args),
        });
        return {
          data: page,
          markdown: blocks(
            table(
              ["Commit", "Author", "Date", "Subject"],
              page.commits.map((c) => [
                c.sha,
                c.commit.author.name,
                c.commit.author.date,
                c.commit.message.split("\n", 1)[0],
              ]),
            ),
            nextPage(page.next_cursor),
          ),
        };
      },
    },
  },
};
