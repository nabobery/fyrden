import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { gitAuth } from "../src/commands/push.ts";
import { nodeGit, nodePackFiles } from "../src/commands/push-node.ts";

// The real git behind `fyrden push`: the pack it writes is what git index-pack accepts.

const root = mkdtempSync(join(tmpdir(), "fyrden-cli-push-"));
const repo = join(root, "repo");
const env = {
  ...process.env,
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: join(root, "gitconfig"),
  GIT_AUTHOR_NAME: "T",
  GIT_AUTHOR_EMAIL: "t@fyrden.invalid",
  GIT_COMMITTER_NAME: "T",
  GIT_COMMITTER_EMAIL: "t@fyrden.invalid",
};
const git = (args: string[], cwd = repo) =>
  execFileSync("git", args, { cwd, env }).toString("utf8").trim();

afterAll(() => rmSync(root, { recursive: true, force: true }));

describe("node git runner", () => {
  it("resolves the push destination and source and sends the named branch", () => {
    const work = join(root, "sender");
    const bare = join(root, "destination.git");
    git(["init", "-q", "-b", "main", work], root);
    git(["init", "-q", "--bare", bare], root);
    git(["commit", "-q", "--allow-empty", "-m", "first"], work);
    git(["remote", "add", "--", "origin", bare], work);
    expect(git(["remote", "get-url", "--push", "--all", "--", "origin"], work)).toBe(bare);
    const head = git(["rev-parse", "--verify", "--quiet", "main"], work);
    expect(git(["rev-parse", "--verify", "--quiet", "--symbolic-full-name", "main"], work)).toBe(
      "refs/heads/main",
    );
    const remote = "https://fyrden.invalid/owner/repo.git";
    git(["config", `url.${bare}.insteadOf`, remote], work);
    execFileSync(
      process.execPath,
      [join(import.meta.dirname, "../src/index.ts"), "push", remote, "main"],
      {
        cwd: work,
        env: {
          ...env,
          FYRDEN_TOKEN: "",
          FYRDEN_PUSH_BODY_LIMIT: "",
          GIT_ALLOW_PROTOCOL: "file",
          GIT_TERMINAL_PROMPT: "0",
        },
        stdio: "pipe",
      },
    );
    expect(git(["ls-remote", "--", bare, "refs/heads/main"], work)).toBe(
      `${head}\trefs/heads/main`,
    );
  });

  it("writes the pack git pack-objects makes to a temporary file and reads it by range", async () => {
    execFileSync("git", ["init", "-q", "-b", "main", repo], { env });
    writeFileSync(join(repo, "a.txt"), "hello\n");
    git(["add", "a.txt"]);
    git(["commit", "-q", "-m", "one"]);
    const head = git(["rev-parse", "HEAD"]);

    const path = await nodePackFiles.tempPath();
    const cwd = process.cwd();
    process.chdir(repo);
    let size: number;
    try {
      size = await nodeGit.packObjects(["--stdout", "--revs", "-q"], `${head}\n`, path);
      expect(
        (await nodeGit.tryRun(["rev-parse", "--verify", "--quiet", "main"])).stdout.trim(),
      ).toBe(head);
    } finally {
      process.chdir(cwd);
    }
    const pack = await nodePackFiles.read(path, 0, size);
    expect(new TextDecoder().decode(pack.subarray(0, 4))).toBe("PACK");
    expect(await nodePackFiles.read(path, 4, 4)).toEqual(pack.subarray(4, 8));

    const bare = join(root, "check.git");
    execFileSync("git", ["init", "-q", "--bare", bare], { env });
    execFileSync("git", ["index-pack", "--stdin", "--strict"], { cwd: bare, env, input: pack });
    expect(git(["cat-file", "-t", head], bare)).toBe("commit");

    await nodePackFiles.remove(path);
    await expect(nodePackFiles.read(path, 0, 1)).rejects.toThrow();
  });

  it("answers git's credential requests for the push URL's origin only, ahead of configured helpers", async () => {
    writeFileSync(
      join(root, "gitconfig"),
      '[credential]\n\thelper = "!f() { echo username=other; echo password=WRONG; }; f"\n',
    );
    const saved = { ...process.env };
    Object.assign(process.env, {
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: join(root, "gitconfig"),
      GIT_TERMINAL_PROMPT: "0",
    });
    try {
      const token = "t$k 'n\\x";
      const auth = gitAuth(new URL("https://fyrden.example:8443/alice/proj.git"), token);
      const fill = (host: string) =>
        nodeGit.tryRun(
          [...auth.config, "credential", "fill"],
          `protocol=https\nhost=${host}\npath=alice/proj.git\n\n`,
          auth.env,
        );
      const ours = await fill("fyrden.example:8443");
      expect(ours.ok).toBe(true);
      expect(ours.stdout).toContain("username=fyrden\n");
      expect(ours.stdout).toContain(`password=${token}\n`);
      expect((await fill("elsewhere.example")).ok).toBe(false);
    } finally {
      for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
      Object.assign(process.env, saved);
    }
  });
});
