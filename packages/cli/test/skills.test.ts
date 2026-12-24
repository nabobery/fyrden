import { spawnSync } from "node:child_process";
import {
  type FileHandle,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rename,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import * as skillsCommand from "../src/commands/skills.ts";
import { runGroup } from "../src/user/command.ts";
import { USER_GROUPS } from "../src/user/node.ts";
import { fakeIo } from "./user-fakes.ts";

const BUNDLED = new URL("../skills/fyrden/SKILL.md", import.meta.url);

let home: string;
beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "fyrden-cli-skills-"));
});
afterEach(async () => {
  await rm(home, { recursive: true, force: true });
});

async function skills(argv: readonly string[]) {
  const io = fakeIo({ env: { HOME: home } });
  const group = USER_GROUPS.get("skills");
  expect(group, "fyrden skills is a command group").toBeDefined();
  const code = await runGroup(group as never, argv, io);
  return { code, stdout: io.stdout.join(""), stderr: io.stderr.join("") };
}

function frontmatterVersion(text: string): string | undefined {
  const head = /^---\n([\s\S]*?)\n---\n/.exec(text)?.[1];
  return head
    ? /^metadata:\n(?:[ ]{2}.*\n)*?[ ]{2}version: "?([^"\n]+)"?$/m.exec(head)?.[1]
    : undefined;
}

describe("SKILL.md", () => {
  it("reads the version with LF or CRLF line endings", () => {
    const lf = "---\nname: fyrden\nmetadata:\n  version: 1.2.3\n---\nbody\n";
    expect(skillsCommand.skillVersion(lf)).toBe("1.2.3");
    expect(skillsCommand.skillVersion(lf.replaceAll("\n", "\r\n"))).toBe("1.2.3");
  });

  it("names the skill fyrden and carries a version in its frontmatter", async () => {
    const text = await readFile(BUNDLED, "utf8");
    expect(text).toMatch(/^---\nname: fyrden\n/);
    expect(frontmatterVersion(text)).toMatch(/^\d+\.\d+\.\d+$/);
  });

  it("names only CLI commands and flags that exist", async () => {
    const text = await readFile(BUNDLED, "utf8");
    const uses = [...text.matchAll(/`fyrden ([a-z]+) ([a-z]+)([^`]*)`/g)];
    expect(uses.length).toBeGreaterThan(0);
    for (const [use, group, sub, rest] of uses) {
      const subcommand = USER_GROUPS.get(group as string)?.subcommands[sub as string];
      expect(subcommand, use).toBeDefined();
      for (const [flag] of (rest as string).matchAll(/--[a-z-]+/g))
        if (flag !== "--json" && flag !== "--repo" && flag !== "--url")
          expect(Object.keys(subcommand?.flags ?? {}), `${use}: ${flag}`).toContain(flag);
    }
  });
});

describe("fyrden skills install", () => {
  it("writes the bundled SKILL.md to ~/.claude/skills/fyrden by default, and says its version", async () => {
    const run = await skills(["install"]);
    expect(run.code, run.stderr).toBe(0);
    const bundled = await readFile(BUNDLED, "utf8");
    const target = join(home, ".claude", "skills", "fyrden", "SKILL.md");
    expect(await readFile(target, "utf8")).toBe(bundled);
    expect(run.stdout).toContain(`version ${frontmatterVersion(bundled)}`);
    expect(run.stdout).toContain(target);
  });

  it("writes to --dir instead", async () => {
    const dir = join(home, "elsewhere", "fyrden");
    const run = await skills(["install", "--dir", dir, "--json"]);
    expect(run.code, run.stderr).toBe(0);
    const bundled = await readFile(BUNDLED, "utf8");
    expect(await readFile(join(dir, "SKILL.md"), "utf8")).toBe(bundled);
    expect(JSON.parse(run.stdout).data).toEqual({
      path: join(dir, "SKILL.md"),
      version: frontmatterVersion(bundled),
      written: true,
    });
  });

  it("changes nothing when the same file is there already", async () => {
    const dir = join(home, "skill");
    expect((await skills(["install", "--dir", dir])).code).toBe(0);
    const again = await skills(["install", "--dir", dir, "--json"]);
    expect(again.code, again.stderr).toBe(0);
    expect(JSON.parse(again.stdout).data.written).toBe(false);
    expect(await readFile(join(dir, "SKILL.md"), "utf8")).toBe(await readFile(BUNDLED, "utf8"));
  });

  it("refuses to replace a different file without --force, and replaces it with --force", async () => {
    const dir = join(home, "skill");
    await mkdir(dir, { recursive: true });
    const theirs = "---\nname: fyrden\nmetadata:\n  version: 0.0.1\n---\nmine\n";
    await writeFile(join(dir, "SKILL.md"), theirs);
    const refused = await skills(["install", "--dir", dir]);
    expect(refused.code).toBe(1);
    expect(refused.stderr).toContain("skill_exists");
    expect(refused.stderr).toContain("--force");
    expect(await readFile(join(dir, "SKILL.md"), "utf8")).toBe(theirs);

    const forced = await skills(["install", "--dir", dir, "--force"]);
    expect(forced.code, forced.stderr).toBe(0);
    expect(await readFile(join(dir, "SKILL.md"), "utf8")).toBe(await readFile(BUNDLED, "utf8"));
  });

  it("never writes through a symbolic link at SKILL.md", async () => {
    const dir = join(home, "skill");
    await mkdir(dir, { recursive: true });
    const victim = join(home, "victim");
    await writeFile(victim, "keep me");
    await symlink(victim, join(dir, "SKILL.md"));
    for (const argv of [
      ["install", "--dir", dir],
      ["install", "--dir", dir, "--force"],
    ]) {
      const refused = await skills(argv);
      expect(refused.code).toBe(1);
      expect(refused.stderr).toContain("skill_symlink");
    }
    expect(await readFile(victim, "utf8")).toBe("keep me");
    expect((await lstat(join(dir, "SKILL.md"))).isSymbolicLink()).toBe(true);
  });

  it("creates its staging file exclusively: a link planted at the staging name is never followed", async () => {
    const dir = join(home, "skill");
    await mkdir(dir, { recursive: true });
    const victim = join(home, "victim");
    await writeFile(victim, "keep me");
    await symlink(victim, join(dir, "stage"));
    for (const force of [false, true])
      await expect(
        skillsCommand.placeSkill(dir, join(dir, "SKILL.md"), "ours", force, {
          stagingName: () => "stage",
        }),
      ).rejects.toMatchObject({ code: "EEXIST" });
    expect(await readFile(victim, "utf8")).toBe("keep me");
  });

  it("leaves no staging file when writing it fails", async () => {
    const dir = join(home, "skill");
    await mkdir(dir, { recursive: true });
    await expect(
      skillsCommand.placeSkill(dir, join(dir, "SKILL.md"), "ours", false, {
        write: async () => {
          throw Object.assign(new Error("disk full"), { code: "ENOSPC" });
        },
      }),
    ).rejects.toMatchObject({ code: "ENOSPC" });
    expect(await readdir(dir)).toEqual([]);
  });

  it("reports a file that appeared meanwhile without reading it, a FIFO or a link included", async () => {
    const dir = join(home, "skill");
    await mkdir(dir, { recursive: true });
    const victim = join(home, "victim");
    await writeFile(victim, "---\nname: fyrden\nmetadata:\n  version: 9.9.9\n---\n");
    const fifo = join(dir, "SKILL.md");
    expect(spawnSync("mkfifo", [fifo]).status).toBe(0);
    await expect(skillsCommand.placeSkill(dir, fifo, "ours", false)).rejects.toMatchObject({
      code: "skill_exists",
    });
    await rm(fifo);
    await symlink(victim, fifo);
    const refused = skillsCommand.placeSkill(dir, fifo, "ours", false);
    await expect(refused).rejects.toMatchObject({ code: "skill_exists" });
    await expect(refused).rejects.not.toThrow("9.9.9");
    expect(await readdir(dir)).toEqual(["SKILL.md"]);
  });

  it("refuses a SKILL.md that is no regular file before reading it", async () => {
    const dir = join(home, "skill");
    await mkdir(dir, { recursive: true });
    expect(spawnSync("mkfifo", [join(dir, "SKILL.md")]).status).toBe(0);
    const refused = await skills(["install", "--dir", dir]);
    expect(refused.code).toBe(1);
    expect(refused.stderr).toContain("skill_not_file");
  });

  it("installs where link() is unsupported, still never replacing a file without --force", async () => {
    for (const code of ["EPERM", "ENOTSUP", "EXDEV", "EOPNOTSUPP", "ENOSYS"]) {
      const dir = join(home, `skill-${code}`);
      await mkdir(dir, { recursive: true });
      const path = join(dir, "SKILL.md");
      const link = async () => {
        throw Object.assign(new Error(code), { code });
      };
      await skillsCommand.placeSkill(dir, path, "ours", false, { link });
      expect([code, await readFile(path, "utf8")]).toEqual([code, "ours"]);
      await expect(
        skillsCommand.placeSkill(dir, path, "theirs", false, { link }),
      ).rejects.toMatchObject({ code: "skill_exists" });
      expect([code, await readFile(path, "utf8"), await readdir(dir)]).toEqual([
        code,
        "ours",
        ["SKILL.md"],
      ]);
    }
  });

  it("never follows a link or opens a FIFO swapped in at SKILL.md after it was inspected", async () => {
    const dir = join(home, "skill");
    await mkdir(dir, { recursive: true });
    const path = join(dir, "SKILL.md");
    const secret = join(home, "secret");
    await writeFile(secret, "do not read");
    for (const [swap, code] of [
      [() => symlink(secret, path), "skill_symlink"],
      [async () => expect(spawnSync("mkfifo", [path]).status).toBe(0), "skill_not_file"],
    ] as const) {
      await writeFile(path, "a regular file");
      const read = skillsCommand.installedSkill(path, async () => {
        await rm(path);
        await swap();
      });
      await expect(read).rejects.toMatchObject({ code });
      await expect(read).rejects.not.toThrow("do not read");
      await rm(path);
    }
  });

  it("never removes SKILL.md when its own fallback write fails, a concurrent install's included", async () => {
    const dir = join(home, "skill");
    await mkdir(dir, { recursive: true });
    const path = join(dir, "SKILL.md");
    const link = async () => {
      throw Object.assign(new Error("EPERM"), { code: "EPERM" });
    };
    let writes = 0;
    const write = async (handle: FileHandle, text: string) => {
      writes++;
      if (writes === 1) return handle.writeFile(text);
      // A concurrent --force install replaces SKILL.md before this write fails.
      const theirs = join(dir, "forced.tmp");
      await writeFile(theirs, "forced");
      await rename(theirs, path);
      throw Object.assign(new Error("disk full"), { code: "ENOSPC" });
    };
    await expect(
      skillsCommand.placeSkill(dir, path, "ours", false, { link, write }),
    ).rejects.toMatchObject({ code: "ENOSPC" });
    expect([await readFile(path, "utf8"), await readdir(dir)]).toEqual(["forced", ["SKILL.md"]]);
  });

  it("keeps a file that appears after the check unless forced, and leaves no staging file", async () => {
    const dir = join(home, "skill");
    await mkdir(dir, { recursive: true });
    const path = join(dir, "SKILL.md");
    await writeFile(path, "arrived late");
    await expect(skillsCommand.placeSkill(dir, path, "ours", false)).rejects.toMatchObject({
      code: "skill_exists",
    });
    expect(await readFile(path, "utf8")).toBe("arrived late");
    await skillsCommand.placeSkill(dir, path, "ours", true);
    expect(await readFile(path, "utf8")).toBe("ours");
    expect(await readdir(dir)).toEqual(["SKILL.md"]);
  });
});
