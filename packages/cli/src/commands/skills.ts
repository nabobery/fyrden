import { randomBytes } from "node:crypto";
import { constants } from "node:fs";
import { type FileHandle, link, lstat, mkdir, open, readFile, rename, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { booleanFlag, stringFlag } from "../user/args.ts";
import type { Group } from "../user/command.ts";
import { CliError } from "../user/errors.ts";

const BUNDLED_SKILL = new URL("../../skills/fyrden/SKILL.md", import.meta.url);

export function skillVersion(text: string): string | undefined {
  const head = /^---\n([\s\S]*?)\n---\n/.exec(text.replaceAll("\r\n", "\n"))?.[1];
  return head?.match(/^metadata:\n(?: {2}.*\n)*? {2}version: "?([^"\n]+)"?$/m)?.[1];
}

const symlinked = (path: string) =>
  new CliError("skill_symlink", `${path} is a symbolic link: remove it or pick another --dir`);
const notFile = (path: string) =>
  new CliError("skill_not_file", `${path} is not a regular file: remove it or pick another --dir`);

/** Where `fs.constants` has them: open no link, and never wait on a FIFO. */
const READ_FLAGS = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);

/**
 * The SKILL.md at `path`, read through the handle it opened, which must be a regular file: a link
 * or FIFO swapped in after `lstat` (`inspected` runs between them) is refused, never followed.
 */
export async function installedSkill(
  path: string,
  inspected: () => Promise<void> = async () => {},
): Promise<string | undefined> {
  const found = await lstat(path).catch((error: { code?: string }) => {
    if (error.code === "ENOENT") return undefined;
    throw error;
  });
  if (!found) return undefined;
  if (found.isSymbolicLink()) throw symlinked(path);
  if (!found.isFile()) throw notFile(path);
  await inspected();
  const handle = await open(path, READ_FLAGS).catch((error: { code?: string }) => {
    throw error.code === "ELOOP" ? symlinked(path) : error;
  });
  try {
    if (!(await handle.stat()).isFile()) throw notFile(path);
    return await handle.readFile("utf8");
  } finally {
    await handle.close();
  }
}

function refusal(path: string, theirs: string | undefined, ours: string): CliError {
  const there = theirs === undefined ? "" : `version ${skillVersion(theirs) ?? "none"} there, `;
  return new CliError(
    "skill_exists",
    `${path} differs from this CLI's SKILL.md (${there}${skillVersion(ours)} here): pass --force to replace it`,
  );
}

export interface PlaceSeams {
  readonly stagingName: () => string;
  readonly link: (existing: string, created: string) => Promise<void>;
  readonly write: (handle: FileHandle, text: string) => Promise<void>;
}

const NODE_SEAMS: PlaceSeams = {
  stagingName: () => `.SKILL.md.${randomBytes(12).toString("hex")}.tmp`,
  link,
  write: (handle, text) => handle.writeFile(text),
};

/** Codes for a filesystem that makes no hard links. */
const NO_LINKS = new Set(["EPERM", "ENOTSUP", "EOPNOTSUPP", "EXDEV", "ENOSYS", "EMLINK"]);

const code = (error: unknown) => (error as { code?: string }).code;

/** Creates `path` exclusively with `text`; on failure it is removed only when `removeOnFailure`. */
async function writeNew(
  path: string,
  text: string,
  seams: PlaceSeams,
  removeOnFailure: boolean,
): Promise<void> {
  const handle = await open(path, "wx", 0o644);
  try {
    try {
      await seams.write(handle, text);
    } finally {
      await handle.close();
    }
  } catch (error) {
    if (removeOnFailure) await rm(path, { force: true });
    throw error;
  }
}

/**
 * Writes `text` to `path` through a new, exclusively created file in `dir`. Without `force` it
 * never replaces a file at `path`, even one that appeared after the caller looked, and never
 * reads one: where hard links are not made, it creates `path` itself, exclusively, and leaves
 * it, written or not, should that fail.
 */
export async function placeSkill(
  dir: string,
  path: string,
  text: string,
  force: boolean,
  overrides: Partial<PlaceSeams> = {},
): Promise<void> {
  const seams = { ...NODE_SEAMS, ...overrides };
  const staging = join(dir, seams.stagingName());
  await writeNew(staging, text, seams, true);
  try {
    if (force) {
      await rename(staging, path);
      return;
    }
    try {
      await seams.link(staging, path);
    } catch (error) {
      if (code(error) === "EEXIST") throw refusal(path, undefined, text);
      if (!NO_LINKS.has(code(error) ?? "")) throw error;
      // Left as it is on failure: a concurrent install may have replaced it meanwhile.
      await writeNew(path, text, seams, false).catch((created: unknown) => {
        throw code(created) === "EEXIST" ? refusal(path, undefined, text) : created;
      });
    }
  } finally {
    await rm(staging, { force: true });
  }
}

export const skillsGroup: Group = {
  name: "skills",
  summary: "The agent skill for Fyrden: install it where an agent loads skills from.",
  subcommands: {
    install: {
      summary:
        "write the bundled SKILL.md to ~/.claude/skills/fyrden (or --dir); a different file there is kept unless --force",
      synopsis: "[--dir DIR] [--force]",
      flags: { "--dir": "string", "--force": "boolean" },
      async run(ctx) {
        const dir = resolve(
          stringFlag(ctx.args, "--dir") ??
            join(ctx.io.env.HOME || homedir(), ".claude", "skills", "fyrden"),
        );
        const path = join(dir, "SKILL.md");
        const bundled = await readFile(BUNDLED_SKILL, "utf8");
        const version = skillVersion(bundled);
        const found = await installedSkill(path);
        if (found !== undefined && found !== bundled && !booleanFlag(ctx.args, "--force"))
          throw refusal(path, found, bundled);
        const written = found !== bundled;
        if (written) {
          await mkdir(dir, { recursive: true });
          await placeSkill(dir, path, bundled, booleanFlag(ctx.args, "--force"));
        }
        return {
          data: { path, version, written },
          markdown: written
            ? `Installed the fyrden skill, version ${version}, at ${path}.`
            : `The fyrden skill, version ${version}, is already at ${path}.`,
        };
      },
    },
  },
};
