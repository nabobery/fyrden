# CLI and SDK

Use Fyrden from the command line with `fyrden`, or from TypeScript with `@fyrden/sdk`.

Neither package is published to npm yet. Both run from a checkout of the Fyrden repository, after `pnpm install`, on Node 24 or later. The CLI runs its TypeScript source directly with Node's type stripping, so there is no build step.

```sh
git clone https://github.com/nabobery/fyrden.git
cd fyrden
pnpm install
alias fyrden="node $PWD/packages/cli/src/index.ts"
```

The examples below assume that alias.

## Signing in

```sh
printf '%s' "$TOKEN" | fyrden auth login --url "$API" --token-stdin
fyrden auth status
```

- `auth login` takes the token from standard input with `--token-stdin`, or from `FYRDEN_TOKEN`. It checks the token with the API, then saves it.
- `auth status` shows the host, the principal, the token's scopes, and any grant and acting agents.
- `auth logout` forgets the saved token for a host. `auth hosts` lists saved hosts without their tokens.

The login is saved in `$XDG_CONFIG_HOME/fyrden/config.json`, or `~/.config/fyrden/config.json`, with mode `0600`.

Which host and token a command uses:

- Host: `--url`, then `FYRDEN_URL`, then the host saved by `auth login`.
- Token: `FYRDEN_TOKEN`, then the token saved for that exact host. A saved token is never sent to another host, and the CLI does not follow redirects.

## Commands

| Group | Subcommands |
|---|---|
| `fyrden repo` | `list`, `view`, `create`, `fork`, `branches`, `tags`, `commits` |
| `fyrden pr` | `list`, `view`, `create`, `edit`, `merge`, `status`, `conflicts`, `comment`, `review` |
| `fyrden issue` | `list`, `view`, `create`, `edit`, `close`, `reopen`, `comment` |
| `fyrden ci` | `list`, `view`, `cancel`, `rerun`, `logs` |
| `fyrden auth` | `login`, `status`, `logout`, `hosts` |
| `fyrden skills` | `install` (writes the bundled `SKILL.md` to `~/.claude/skills/fyrden` or `--dir`) |

`fyrden <group> --help` lists the group's subcommands, and `fyrden <group> <subcommand> --help` shows that subcommand's usage and flags. Every subcommand takes:

- `--url ORIGIN` to pick the deployment;
- `-R, --repo OWNER/NAME` to pick the repository. Without it, the CLI reads the `origin` git remote, or the only remote if there is one;
- `--json` for machine-readable output;
- `-h, --help`.

List commands page with `--limit` (1 to 100, default 30) and `--cursor`.

Some examples:

```sh
fyrden repo create hello
fyrden repo list
fyrden pr create --title "Add greeting" --head greeting --body-file notes.md
fyrden pr list --state open
fyrden pr view 1
fyrden pr review 1 --approve
fyrden pr merge 1 --method squash
fyrden issue create --title "Broken link" --body "The install link is broken."
fyrden issue close 3 --reason completed
fyrden ci list --branch main
fyrden ci logs "$RUN_ID" "$JOB_ID" --tail 200   # ids from ci list and ci view
```

Bodies come from `--body TEXT` or `--body-file PATH`, where `-` reads standard input. Writes that can conflict take `--expected-version`, and `pr merge` takes `--expected-head-sha`.

### Output and exit codes

Output is Markdown by default, readable by people and agents. With `--json`, a command prints one envelope:

```json
{ "schemaVersion": 1, "command": "pr view", "data": { } }
```

Errors with `--json` go to standard error as `{"schemaVersion": 1, "command": "...", "error": {"code", "message", "status", "retryAfter"}}`.

The CLI removes every token it used from its output. Exit codes: `0` on success, `1` when the API or the CLI refuses, `2` for a usage error.

## Operator commands

The same CLI deploys and maintains a deployment. These run against your Cloudflare account through the pinned wrangler:

| Command | What it does |
|---|---|
| `fyrden deploy` | Creates resources, applies migrations, deploys both Workers |
| `fyrden upgrade --url <API origin>` | Deploys the next release over a running one; `--check` only reports |
| `fyrden doctor` | Checks login, resources and D1 schemas without changing anything |
| `fyrden destroy [--yes]` | Lists what `deploy` created; with `--yes`, deletes it all |
| `fyrden push [--chunked]` | Pushes with a size check; `--chunked` uploads a large push in parts |
| `fyrden effects repair` | Counts failed effects and, with `--yes`, reopens them |
| `fyrden read-model export\|handshake\|recover` | Read model maintenance for administrators |

See [Self-hosting and upgrades](self-hosting.md) and [Git access](git-access.md#large-pushes).

## GitHub CLI

Every REST operation in the registry also answers under `/api/v3`, the path stock `gh` uses for a GitHub Enterprise host, and `Authorization: token <token>` is accepted. Point `gh` at a deployment with `GH_HOST` and `GH_ENTERPRISE_TOKEN`; `gh` reaches a host over HTTPS only. `gh api`, `gh secret` and `gh variable` use REST. Commands that read through GraphQL, such as `gh pr`, `gh issue` and `gh auth login`, do not work, because Fyrden has no GraphQL API. Details are in [GitHub CLI](../operations/limits.md#github-cli).

## TypeScript SDK

`@fyrden/sdk` is a typed client generated from the same operation registry as the REST API and the MCP tools. You call an operation by its id, and its input and output are typed. Until the package is published, use it from inside the Fyrden workspace, where it resolves as `@fyrden/sdk`.

```ts
import { FyrdenClient } from "@fyrden/sdk";

const client = new FyrdenClient({
  baseUrl: "https://<host>/api",
  token: process.env.FYRDEN_TOKEN,
});

const repo = await client.call("repos.get", { owner: "alice", repo: "hello" });

for await (const pr of client.paginate("pulls.list", { owner: "alice", repo: "hello" })) {
  console.log(pr.number, pr.title);
}
```

- `new FyrdenClient({ baseUrl, token, dpop, fetch })`: `token` is a string or a function that returns one. `dpop` takes a key from `createDpopKey()` for DPoP-bound tokens.
- `call(operationId, input)` runs one operation. `paginate(operationId, input)` iterates over every item of a list operation.
- Failures throw `FyrdenError`, with `status`, `code`, `detail` and `retryAfter`.
- The package also exports OAuth helpers: `createPkce`, `authorizationUrl`, `exchangeCode`, `refreshToken` and `exchangeToken`.

Operation ids are listed in the OpenAPI document at `$API/api/openapi.json` (`operationId`).
