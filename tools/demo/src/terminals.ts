import { access, chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { FJORD } from "../../../apps/web/app/lib/fjord.js";
import { OWNER, REPO } from "../../ci/e2e/gallery-fixture.js";
import type { WebStack } from "../../ci/e2e/web-stack.js";
import { run } from "./media.js";
import { redacted, shellWord, vhsString } from "./vhs.js";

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

interface Tape {
  readonly output: string;
  readonly env: Record<string, string>;
  /** Values in `env` kept out of any error: VHS prints the tape's `Env` lines as it runs. */
  readonly secrets: readonly string[];
  readonly setup: readonly string[];
  readonly script: readonly string[];
}

function tapeText({ output, env, setup, script }: Tape, failures: string): string {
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
    ...Object.entries({ ...env, FAILED: failures }).map(([k, v]) => `Env ${k} ${vhsString(v)}`),
    "Hide",
    ...[`trap 'echo "$BASH_COMMAND" >> "$FAILED"' ERR`, ...setup].flatMap((line) => [
      `Type ${vhsString(line)}`,
      "Enter",
    ]),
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

/** Records `tape`, refusing the recording if any command in it failed. */
async function record(work: string, name: string, tape: Tape): Promise<void> {
  const file = join(work, `${name}.tape`);
  const failures = join(work, `${name}.failed`);
  await writeFile(file, tapeText(tape, failures));
  await run("vhs", [file], { cwd: work }).catch((error: unknown) => {
    throw new Error(redacted(error instanceof Error ? error.message : String(error), tape.secrets));
  });
  const failed = await readFile(failures, "utf8").catch(() => "");
  if (failed.trim()) throw new Error(`${name}: these commands failed:\n${failed}`);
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
  const done = join(dir, "session.json");
  await record(dir, "terminal-mcp", {
    output,
    env: {
      FYRDEN_URL: stack.origin,
      AGENT_TOKEN: token,
      GRANT_ID: grant.id,
      ALL_TOOLS: String(allTools),
      HEAD: head,
      DONE: done,
    },
    secrets: [token],
    setup: [`cd ${shellWord(join(ROOT, "tools/demo/terminal"))}`],
    script: typed(`node ${SESSION.slice(join(ROOT, "tools/demo/terminal/").length)}`, "3s"),
  });
  const { pull } = JSON.parse(await readFile(done, "utf8")) as { pull: number };
  const { comments } = await stack.rest<{ comments: unknown[] }>(
    "GET",
    `/repos/${OWNER}/${REPO}/issues/${pull}/comments`,
  );
  if (comments.length !== 1)
    throw new Error(`#${pull} has ${comments.length} comments, not the session's one`);
}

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
  await mkdir(bin, { recursive: true });
  await writeFile(
    join(bin, "fyrden"),
    `#!/bin/sh\nexec ${shellWord(process.execPath)} ${shellWord(CLI)} "$@"\n`,
  );
  await chmod(join(bin, "fyrden"), 0o755);
  const { token: gitToken } = await stack.rest<{ token: string }>("POST", "/user/git-tokens", {});
  const basic = Buffer.from(`x-access-token:${gitToken}`).toString("base64");
  // A short home of its own: the CLI prints paths under it, and leaves the real home alone.
  const home = await mkdtemp("/tmp/fyrden-");
  try {
    const clone = join(home, REPO);
    await stack.git(
      [
        "-c",
        `http.extraHeader=Authorization: Basic ${basic}`,
        "clone",
        "-q",
        `${stack.origin}/${OWNER}/${REPO}.git`,
        clone,
      ],
      home,
    );
    const { pull_requests: pulls } = await stack.rest<{ pull_requests: { number: number }[] }>(
      "GET",
      `/repos/${OWNER}/${REPO}/pulls?state=all&per_page=100`,
    );
    const { issues } = await stack.rest<{ issues: { number: number }[] }>(
      "GET",
      `/repos/${OWNER}/${REPO}/issues?state=all&per_page=100`,
    );
    const next = Math.max(0, ...pulls.map((p) => p.number), ...issues.map((i) => i.number)) + 1;
    const title = "Document the cache options";
    await record(dir, "terminal-cli", {
      output,
      env: {
        FYRDEN_URL: stack.origin,
        FYRDEN_TOKEN: stack.token,
        HOME: home,
        XDG_CONFIG_HOME: join(home, ".config"),
        PATH: `${bin}:${process.env.PATH ?? ""}`,
      },
      secrets: [stack.token],
      setup: [`cd ${shellWord(clone)}`],
      script: [
        ...typed("fyrden auth login --url $FYRDEN_URL"),
        ...typed("unset FYRDEN_TOKEN && fyrden auth status", "2.4s"),
        ...clear(),
        ...typed("fyrden repo view", "2.4s"),
        ...clear(),
        ...typed(`fyrden pr create --title "${title}" --head ${head}`),
        ...typed(`fyrden pr view ${next}`, "2.8s"),
        ...clear(),
        ...typed("fyrden skills install", "3s"),
      ],
    });
    const opened = await stack.rest<{ title: string; head: { ref: string } }>(
      "GET",
      `/repos/${OWNER}/${REPO}/pulls/${next}`,
    );
    if (opened.title !== title || opened.head.ref !== head)
      throw new Error(`#${next} is not the pull request the recording opened`);
    await access(join(home, ".config/fyrden/config.json"));
    await access(join(home, ".claude/skills/fyrden/SKILL.md"));
  } finally {
    await rm(home, { recursive: true, force: true });
  }
}
