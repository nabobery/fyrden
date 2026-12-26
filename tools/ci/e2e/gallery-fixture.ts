import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { createDpopKey, exchangeToken, type InputOf } from "@fyrden/sdk";
import { eventually, mcpClient } from "./forge.js";
import type { WebStack } from "./web-stack.js";

export const OWNER = "ada";
export const REPO = "atlas";
export const SEARCH_TERM = "cache";
export const BLOB_PATH = "src/server.ts";
export const OPEN_PULL_TITLE = "Add a disk cache";
export const ISSUE_TITLE = "Tiles at zoom 18 render blank, the cache keeps them";

export interface Atlas {
  readonly pulls: { readonly open: number; readonly merged: number; readonly closed: number };
  readonly issue: number;
}

const FIRST_COMMIT_AT = 1_767_225_600;
const DAY = 86_400;

const README = `# Atlas

Atlas is a small **map-tile service** for demos. It renders tiles, caches them and
serves them over HTTP. See [the guide](docs/guide.md) for the long version.

## Quick start

\`\`\`ts
import { createServer } from "./src/server.js";

const server = createServer({ port: 8080, cache: "memory" });
await server.listen();
\`\`\`

## Configuration

| Option | Type | Default | Description |
|---|---|---|---|
| \`port\` | number | 8080 | The port to listen on |
| \`cache\` | "memory" \\| "disk" | "memory" | Where rendered tiles are kept |
| \`maxZoom\` | number | 18 | The deepest zoom level served |

> Tiles are rendered lazily: the first request for a tile is the slowest.
`;

const SERVER_TS = `import { Cache } from "./lib/cache.js";
import { render } from "./lib/render.js";

export interface ServerOptions {
  port: number;
  cache: "memory" | "disk";
  maxZoom?: number;
}

export function createServer(options: ServerOptions) {
  const cache = new Cache(options.cache);
  const maxZoom = options.maxZoom ?? 18;
  return {
    async listen() {
      console.log("listening on", options.port);
    },
    async tile(z: number, x: number, y: number) {
      if (z > maxZoom) throw new Error("zoom too deep");
      const key = \`\${z}/\${x}/\${y}\`;
      const hit = cache.get(key);
      if (hit) return hit;
      const tile = await render(z, x, y);
      cache.set(key, tile);
      return tile;
    },
  };
}
`;

const CACHE_TS = `export class Cache {
  readonly #entries = new Map<string, Uint8Array>();
  constructor(readonly kind: "memory" | "disk") {}
  get(key: string): Uint8Array | undefined {
    return this.#entries.get(key);
  }
  set(key: string, value: Uint8Array): void {
    this.#entries.set(key, value);
  }
}
`;

const RENDER_TS = `export async function render(z: number, x: number, y: number): Promise<Uint8Array> {
  const bytes = new Uint8Array(256 * 256);
  for (let i = 0; i < bytes.length; i++) bytes[i] = (z * 31 + x * 17 + y * 13 + i) % 256;
  return bytes;
}
`;

const DISK_CACHE_TS = CACHE_TS.replace(
  "    this.#entries.set(key, value);",
  '    if (this.kind === "disk") flush(key, value);\n    this.#entries.set(key, value);',
).replace("export class Cache {", 'import { flush } from "./disk.js";\n\nexport class Cache {');

export interface PushedAtlas {
  readonly open: { readonly number: number; readonly head: { readonly sha: string } };
  /** A branch off `from` (main unless given) with one commit, pushed. */
  branch(
    name: string,
    files: Record<string, string>,
    message: string,
    from?: string,
  ): Promise<void>;
}

export const REPO_DESCRIPTION = "A small map-tile service for demos";

/**
 * Creates and pushes `ada/atlas`, the same commits on every run, and opens a pull request.
 */
export async function pushAtlas(stack: WebStack): Promise<PushedAtlas> {
  await stack.rest("POST", "/user/repos", {
    name: REPO,
    description: REPO_DESCRIPTION,
  } satisfies InputOf<"repos.create">);
  const { token: gitToken } = await stack.rest<{ token: string }>("POST", "/user/git-tokens", {});
  const remote = `http://x-access-token:${gitToken}@127.0.0.1:${stack.port}/${OWNER}/${REPO}.git`;
  const work = join(stack.scratch, "atlas");
  await mkdir(join(stack.scratch, "home"), { recursive: true });
  await mkdir(work, { recursive: true });
  let commits = 0;
  const git = (args: readonly string[]) => {
    const date = `${FIRST_COMMIT_AT + commits * DAY} +0000`;
    return stack.git(args, work, undefined, {
      GIT_AUTHOR_NAME: "Ada Lovelace",
      GIT_AUTHOR_EMAIL: "ada@fyrden.invalid",
      GIT_COMMITTER_NAME: "Ada Lovelace",
      GIT_COMMITTER_EMAIL: "ada@fyrden.invalid",
      GIT_AUTHOR_DATE: date,
      GIT_COMMITTER_DATE: date,
    });
  };
  const commit = async (files: Record<string, string>, message: string) => {
    for (const [path, content] of Object.entries(files)) {
      await mkdir(dirname(join(work, path)), { recursive: true });
      await writeFile(join(work, path), content);
    }
    await git(["add", "-A"]);
    await git(["commit", "-q", "-m", message]);
    commits += 1;
  };
  const branch = async (
    name: string,
    files: Record<string, string>,
    message: string,
    from = "main",
  ) => {
    await git(["checkout", "-q", "-b", name, from]);
    await commit(files, message);
    await git(["push", "-q", remote, name]);
    await git(["checkout", "-q", "main"]);
  };

  await git(["init", "-q", "-b", "main", "."]);
  await commit({ "README.md": README }, "Add the README");
  await commit({ "src/server.ts": SERVER_TS }, "Add the server");
  await commit({ "src/lib/cache.ts": CACHE_TS }, "Add the tile cache");
  await commit({ "src/lib/render.ts": RENDER_TS }, "Add the renderer");
  await commit(
    {
      "docs/guide.md":
        "# Guide\n\nTiles are addressed as `z/x/y`.\n\n## Caching\n\nTwo caches are offered: memory and disk.\n",
    },
    "Write the guide",
  );
  await commit({ LICENSE: "Apache License 2.0\n" }, "Add a licence");
  await git(["tag", "-a", "v0.3.0", "-m", "Version 0.3.0"]);
  await git(["push", "-q", remote, "main", "refs/tags/v0.3.0"]);
  await branch(
    "feature/disk-cache",
    {
      "src/lib/cache.ts": DISK_CACHE_TS,
      "src/lib/disk.ts":
        'export function flush(key: string, value: Uint8Array): void {\n  console.log("flush", key, value.length);\n}\n',
    },
    "Add a disk cache",
  );
  const open = await stack.rest<PushedAtlas["open"]>("POST", `/repos/${OWNER}/${REPO}/pulls`, {
    title: OPEN_PULL_TITLE,
    head: "feature/disk-cache",
    base: "main",
    body: "Adds a **disk-backed** cache.\n\n- new `src/lib/disk.ts`\n- wired into `Cache.set`",
  });
  return { open, branch };
}

/**
 * `pushAtlas`, then the same reviews, pull requests, issues, release and agent on every run,
 * returning once bo's mention of ada has reached ada's inbox.
 */
export async function seedAtlas(stack: WebStack): Promise<Atlas> {
  const repo = `/repos/${OWNER}/${REPO}`;
  const { open, branch } = await pushAtlas(stack);
  await branch(
    "fix/readme-wording",
    { "README.md": README.replace("lazily", "on demand") },
    "Reword the README",
  );
  await branch(
    "feature/old-idea",
    { "src/ui/old.ts": "export const old = true;\n" },
    "Try an idea",
  );

  const merged = await stack.rest<{ number: number }>("POST", `${repo}/pulls`, {
    title: "Reword the README",
    head: "fix/readme-wording",
    base: "main",
    body: "Small wording fix.",
  });
  const closed = await stack.rest<{ number: number }>("POST", `${repo}/pulls`, {
    title: "Try an idea",
    head: "feature/old-idea",
    base: "main",
  });
  await stack.rest("PUT", `${repo}/pulls/${merged.number}/merge`, { merge_method: "squash" });
  await stack.rest("PATCH", `${repo}/pulls/${closed.number}`, { state: "closed" });

  const bo = await stack.rest<{ id: string }>("POST", "/admin/users", { handle: "bo" });
  const { token: boToken } = await stack.rest<{ token: string }>(
    "POST",
    `/admin/users/${bo.id}/tokens`,
    { type: "pat", scopes: [], expires_in_days: 1 },
  );
  await stack.rest("PUT", `${repo}/collaborators/bo`, { permission: "push" });
  await stack.rest(
    "POST",
    `${repo}/pulls/${open.number}/comments`,
    {
      body: 'Should `flush` be awaited? A failed write would be lost.\n\n```suggestion\n    if (this.kind === "disk") await flush(key, value);\n```',
      commit_id: open.head.sha,
      path: "src/lib/cache.ts",
      line: 10,
      side: "RIGHT",
    },
    boToken,
  );
  await stack.rest(
    "POST",
    `${repo}/pulls/${open.number}/reviews`,
    {
      commit_id: open.head.sha,
      event: "REQUEST_CHANGES",
      body: "Close, but look at the error path.",
    },
    boToken,
  );
  await stack.rest("POST", `${repo}/issues/${open.number}/comments`, {
    body: "Thanks @bo, I will rework the error path.",
  });

  await stack.rest("POST", `${repo}/labels`, {
    name: "cache",
    color: "0e8a16",
    description: "The tile cache",
  });
  const milestone = await stack.rest<{ number: number }>("POST", `${repo}/milestones`, {
    title: "v0.4",
    description: "The next minor release.",
  });
  const issue = await stack.rest<{ number: number }>("POST", `${repo}/issues`, {
    title: ISSUE_TITLE,
    body: "Steps:\n\n1. Request `/18/0/0`\n2. See a **blank** tile\n\nExpected: a rendered tile.",
    labels: ["bug", "cache"],
    milestone: milestone.number,
  });
  await stack.rest("POST", `${repo}/issues`, {
    title: "Document the cache options",
    body: "The README table lacks the disk cache's path.",
    labels: ["documentation", "good first issue"],
  });
  await stack.rest("POST", `${repo}/issues/${issue.number}/comments`, {
    body: 'I can reproduce this on `main`.\n\n```ts\nif (z > maxZoom) throw new Error("zoom too deep");\n```',
  });

  await stack.rest("POST", `${repo}/releases`, {
    tag_name: "v0.3.0",
    name: "Atlas 0.3.0",
    body: "## What's new\n\n- Tile cache\n- Zoom limits\n- A guide",
  });
  await stack.rest("POST", "/agents", { handle: "atlas-bot", display_name: "Atlas bot" });
  const agentToken = await stack.rest<{ token: string }>("POST", "/agents/atlas-bot/tokens", {
    type: "pat",
    expires_in_days: 30,
  });
  const grant = await stack.rest<{ id: string }>("POST", "/grants", {
    agent: "atlas-bot",
    scopes: ["metadata:read", "pull_requests:write"],
    repositories: [`${OWNER}/${REPO}`],
  });
  const key = await createDpopKey();
  const delegated = await exchangeToken(
    stack.origin,
    { subjectToken: agentToken.token, grantId: grant.id, resource: `${stack.origin}/mcp` },
    { dpop: key, signal: AbortSignal.timeout(30_000) },
  );
  const agent = mcpClient(stack.origin, delegated.access_token, key);
  await agent.tool("add_issue_comment", {
    owner: OWNER,
    repo: REPO,
    issue_number: open.number,
    body: "I ran the tile tests against this branch: all 42 pass, and a disk cache of 1,000 tiles flushes in order.\n\nOne gap: `flush` has no test for a full disk.",
  });
  await agent.tool("comment_on_diff", {
    owner: OWNER,
    repo: REPO,
    pull_number: open.number,
    commit_id: open.head.sha,
    path: "src/lib/disk.ts",
    line: 2,
    side: "RIGHT",
    body: "This logs the tile's size on every write. A debug flag would keep the server's log quiet.",
  });

  // A layer stacked on the open pull request, so that its page shows the stack.
  await branch(
    "feature/disk-cache-tests",
    {
      "src/lib/disk.test.ts":
        'import { flush } from "./disk.js";\n\nflush("k", new Uint8Array(1));\n',
    },
    "Test the disk cache",
    "feature/disk-cache",
  );
  await stack.rest("POST", `${repo}/pulls`, {
    title: "Test the disk cache",
    head: "feature/disk-cache-tests",
    base: "feature/disk-cache",
  });

  await stack.rest(
    "POST",
    `${repo}/issues/${issue.number}/comments`,
    { body: `@${OWNER} this looks like the cache, not the renderer.` },
    boToken,
  );
  await eventually(
    "bo's mention in ada's inbox",
    async () => {
      const { notifications } = await stack.rest<{
        notifications: { reason: string; subject: { type: string; url: string } }[];
      }>("GET", "/notifications");
      return notifications.find(
        ({ reason, subject }) =>
          reason === "mention" &&
          subject.type === "Issue" &&
          subject.url.endsWith(`${repo}/issues/${issue.number}`),
      );
    },
    { timeoutMs: 90_000 },
  );

  return {
    pulls: { open: open.number, merged: merged.number, closed: closed.number },
    issue: issue.number,
  };
}
