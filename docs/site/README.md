# Fyrden documentation

Public documentation for Fyrden, an open-source code forge you deploy into your own Cloudflare account.

These pages describe what is built on `main`. Fyrden is in early development and has no 1.0 release, so expect breaking changes.

## Pages

Read them in this order. The list also sets the order of the site's navigation.

1. [Overview](overview.md): what Fyrden is, what is built and what is not.
2. [Quickstart](quickstart.md): deploy, create the first admin and user, push a repository.
3. [Git access](git-access.md): cloning and pushing over HTTPS, tokens for git, large pushes, commit signing.
4. [Repositories](repositories.md): creating, forking, collaborators, rulesets, browsing and writing files.
5. [Public repositories](public-repositories.md): visibility, opt-in anonymous reads and clones, rate limits, `llms.txt` and Markdown twins.
6. [Pull requests and reviews](pull-requests.md): opening, reviewing, merging and resolving conflicts.
7. [Stacked pull requests](stacked-pull-requests.md): stacked PR chains, readiness states and the durable land executor.
8. [Agents and MCP](agents-and-mcp.md): agents as principals, delegation grants, scopes and the MCP server.
9. [Agent recipes](agent-recipes.md): worked MCP and REST flows for least-privilege access, stacked PRs, safe issue claiming and landing stacks.
10. [CLI and SDK](cli-and-sdk.md): the `fyrden` command line and the `@fyrden/sdk` TypeScript client.
11. [Self-hosting and upgrades](self-hosting.md): deploying, upgrading, backups, monitoring and removal.
12. [Run a public demo instance](public-demo.md): anonymous reads, a custom domain, the demo seed and the landing link on Workers Free.
13. [Limits](limits.md): where the limits are documented and the ones you meet first.
14. [Security](security.md): reporting vulnerabilities, credentials, and the threat model.
15. [Architecture decisions](decisions/README.md): selected decision records.
