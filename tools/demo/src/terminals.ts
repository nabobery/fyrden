import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { FJORD } from "../../../apps/web/app/lib/fjord.js";
import { OWNER, REPO } from "../../ci/e2e/gallery-fixture.js";
import type { WebStack } from "../../ci/e2e/web-stack.js";
import { run } from "./media.js";
import { shellWord, vhsString } from "./vhs.js";

const ROOT = resolve(import.meta.dirname, "../../..");
const CLI = join(ROOT, "packages/cli/src/index.ts");
const SESSION = join(ROOT, "tools/demo/terminal/mcp-session.ts");

const dark = FJORD.dark;
const [black, red, green, yellow, blue, magenta, cyan, white, ...bright] = dark.ansi;
const THEME = {
  name: "Fjord dark",
  background: dark.chrome.mast,
  foreground: dark.page.fg,
  cursor: dark.chrome.agent,
  selection: dark.chrome.raised,
  black,
  red,
  green,
  yellow,
  blue,
  magenta,
  cyan,
  white,
  brightBlack: bright[0],
  brightRed: bright[1],
  brightGreen: bright[2],
  brightYellow: bright[3],
  brightBlue: bright[4],
  brightMagenta: bright[5],
  brightCyan: bright[6],
  brightWhite: bright[7],
};

function tape(output: string, env: Record<string, string>, setup: string[], script: string[]) {
  return [
    `Output ${vhsString(output)}`,
    `Set Shell "bash"`,
    `Set FontSize 17`,
    `Set Width 1280`,
    `Set Height 720`,
    `Set Padding 28`,
    `Set Framerate 24`,
    `Set TypingSpeed 38ms`,
    `Set WindowBar Colorful`,
    `Set Theme ${JSON.stringify(THEME)}`,
    ...Object.entries(env).map(([k, v]) => `Env ${k} ${vhsString(v)}`),
    "Hide",
    ...setup.flatMap((line) => [`Type ${vhsString(line)}`, "Enter"]),
    `Type ${vhsString("export PS1='> ' && clear")}`,
    "Enter",
    "Sleep 300ms",
    "Show",
    ...script,
    "",
  ].join("\n");
}

const typed = (command: string, after = "1.6s") => [
  `Type ${vhsString(command)}`,
  "Sleep 400ms",
  "Enter",
  "Wait@60s",
  `Sleep ${after}`,
];

const clear = () => ["Hide", `Type "clear"`, "Enter", "Sleep 200ms", "Show"];

async function record(work: string, name: string, text: string): Promise<void> {
  const file = join(work, `${name}.tape`);
  await writeFile(file, text);
  await run("vhs", [file], { cwd: work });
}

async function branchWithCommit(stack: WebStack, branch: string, path: string, content: string) {
  const repo = `/repos/${OWNER}/${REPO}`;
  const main = await stack.rest<{ commit: { sha: string } }>("GET", `${repo}/branches/main`);
  await stack.rest("POST", `${repo}/git/refs`, {
    ref: `refs/heads/${branch}`,
    sha: main.commit.sha,
  });
  await stack.rest("POST", `${repo}/file-commits`, {
    branch,
    message: `Update ${path}`,
    changes: [{ path, content }],
  });
}

/** terminal-mcp.gif: the MCP session of `terminal/mcp-session.ts`, as an agent of ada's. */
export async function recordMcpSession(
  stack: WebStack,
  work: string,
  output: string,
  allTools: number,
): Promise<void> {
  const head = "docs/cache-path";
  await branchWithCommit(
    stack,
    head,
    "docs/guide.md",
    "# Guide\n\nTiles are addressed as `z/x/y`.\n\n## Caching\n\nTwo caches are offered: memory and disk. The disk cache writes under `cache.path`.\n",
  );
  const grant = await stack.rest<{ id: string }>("POST", "/grants", {
    agent: "atlas-bot",
    scopes: ["metadata:read", "pull_requests:write"],
    repositories: [`${OWNER}/${REPO}`],
  });
  const { token } = await stack.rest<{ token: string }>("POST", "/agents/atlas-bot/tokens", {
    type: "pat",
    expires_in_days: 1,
  });
  const dir = join(work, "mcp");
  await mkdir(dir, { recursive: true });
  await record(
    dir,
    "terminal-mcp",
    tape(
      output,
      {
        FYRDEN_URL: stack.origin,
        AGENT_TOKEN: token,
        GRANT_ID: grant.id,
        ALL_TOOLS: String(allTools),
        HEAD: head,
      },
      [`cd ${shellWord(join(ROOT, "tools/demo/terminal"))}`],
      [...typed(`node ${SESSION.slice(join(ROOT, "tools/demo/terminal/").length)}`, "3s")],
    ),
  );
}

/** terminal-cli.gif: logging in, reading the repository, opening and reading a pull request, installing the skill. */
export async function recordCli(stack: WebStack, work: string, output: string): Promise<void> {
  const head = "docs/cache-options";
  await branchWithCommit(
    stack,
    head,
    "README.md",
    "# Atlas\n\nAtlas is a small **map-tile service** for demos.\n\n## Configuration\n\n`port`, `cache`, `cache.path` and `maxZoom`: see the guide.\n",
  );
  const dir = join(work, "cli");
  const bin = join(dir, "bin");
  // A short home of its own: the CLI prints paths under it, and leaves the real home alone.
  const home = await mkdtemp("/tmp/fyrden-");
  const clone = join(home, REPO);
  await mkdir(bin, { recursive: true });
  await writeFile(
    join(bin, "fyrden"),
    `#!/bin/sh\nexec ${shellWord(process.execPath)} ${shellWord(CLI)} "$@"\n`,
  );
  await chmod(join(bin, "fyrden"), 0o755);
  const { token: gitToken } = await stack.rest<{ token: string }>("POST", "/user/git-tokens", {});
  await stack.git(
    [
      "clone",
      "-q",
      `http://x-access-token:${gitToken}@localhost:${stack.port}/${OWNER}/${REPO}.git`,
      clone,
    ],
    home,
  );
  await stack.git(["remote", "set-url", "origin", `${stack.origin}/${OWNER}/${REPO}.git`], clone);
  const { pull_requests: pulls } = await stack.rest<{ pull_requests: { number: number }[] }>(
    "GET",
    `/repos/${OWNER}/${REPO}/pulls?state=all&per_page=100`,
  );
  const { issues } = await stack.rest<{ issues: { number: number }[] }>(
    "GET",
    `/repos/${OWNER}/${REPO}/issues?state=all&per_page=100`,
  );
  const next = Math.max(0, ...pulls.map((p) => p.number), ...issues.map((i) => i.number)) + 1;
  try {
    await record(
      dir,
      "terminal-cli",
      tape(
        output,
        {
          FYRDEN_URL: stack.origin,
          FYRDEN_TOKEN: stack.token,
          HOME: home,
          XDG_CONFIG_HOME: join(home, ".config"),
          PATH: `${bin}:${process.env.PATH ?? ""}`,
        },
        [`cd ${shellWord(clone)}`],
        [
          ...typed("fyrden auth login --url $FYRDEN_URL"),
          ...typed("unset FYRDEN_TOKEN && fyrden auth status", "2.4s"),
          ...clear(),
          ...typed("fyrden repo view", "2.4s"),
          ...clear(),
          ...typed(`fyrden pr create --title "Document the cache options" --head ${head}`),
          ...typed(`fyrden pr view ${next}`, "2.8s"),
          ...clear(),
          ...typed("fyrden skills install", "3s"),
        ],
      ),
    );
  } finally {
    await rm(home, { recursive: true, force: true });
  }
}
