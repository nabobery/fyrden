import { readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { isObjectType, type ObjectType } from "../src/object/object.js";
import type { GitSandbox } from "./git-cli.js";

export const MiB = 1024 * 1024;

export const hex = (bytes: Uint8Array): string => Buffer.from(bytes).toString("hex");

async function withPackFile<T>(
  sandbox: GitSandbox,
  pack: Uint8Array,
  use: (name: string) => Promise<T>,
): Promise<T> {
  const dir = await sandbox.tempDir("pack-oracle-");
  const name = join(dir, "pack");
  await writeFile(`${name}.pack`, pack);
  try {
    return await use(name);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/**
 * The `.idx` `git index-pack` writes for a pack in the sandbox repository;
 * rejects with git's message when git refuses the pack. With `--strict`, git
 * also checks that every link resolves, against the sandbox's objects.
 */
export function gitIndexPack(
  sandbox: GitSandbox,
  pack: Uint8Array,
  flags: readonly string[] = [],
): Promise<Uint8Array> {
  return withPackFile(sandbox, pack, async (name) => {
    await sandbox.git(["index-pack", ...flags, "-o", `${name}.idx`, `${name}.pack`]);
    return new Uint8Array(await readFile(`${name}.idx`));
  });
}

/** `git verify-pack -v` of a pack with the given `.idx`: its stdout. */
export function gitVerifyPack(
  sandbox: GitSandbox,
  pack: Uint8Array,
  idx: Uint8Array,
): Promise<string> {
  return withPackFile(sandbox, pack, async (name) => {
    await writeFile(`${name}.idx`, idx);
    return (await sandbox.git(["verify-pack", "-v", `${name}.idx`])).stdout;
  });
}

/** The object set of a pack as `git verify-pack -v` reports it: hex oid → type. */
export function gitObjectSet(sandbox: GitSandbox, pack: Uint8Array): Promise<Map<string, string>> {
  return withPackFile(sandbox, pack, async (name) => {
    await sandbox.git(["index-pack", "-o", `${name}.idx`, `${name}.pack`]);
    const { stdout } = await sandbox.git(["verify-pack", "-v", `${name}.idx`]);
    const set = new Map<string, string>();
    for (const line of stdout.split("\n")) {
      const [oid, type] = line.trim().split(/\s+/);
      if (oid && /^[0-9a-f]{40}$/.test(oid)) set.set(oid, type as string);
    }
    return set;
  });
}

export interface GitObject {
  readonly type: ObjectType;
  readonly bytes: Uint8Array;
}

/** `git cat-file --batch` for the given oids (or every object): the oracle's view of each object. */
export async function catFileBatch(
  sandbox: GitSandbox,
  oids?: readonly string[],
): Promise<Map<string, GitObject>> {
  if (oids?.length === 0) return new Map();
  const out = oids
    ? await sandbox.gitBytes(["cat-file", "--batch"], { input: `${oids.join("\n")}\n` })
    : await sandbox.gitBytes(["cat-file", "--batch-all-objects", "--batch"]);
  const objects = new Map<string, GitObject>();
  let at = 0;
  while (at < out.length) {
    const nl = out.indexOf(10, at);
    const [oid, type, size] = Buffer.from(out.subarray(at, nl)).toString("latin1").split(" ");
    if (!oid || !type || !isObjectType(type)) throw new Error(`unexpected batch line at ${at}`);
    const start = nl + 1;
    const end = start + Number(size);
    objects.set(oid, { type, bytes: out.slice(start, end) });
    at = end + 1;
  }
  return objects;
}

/** `git fsck --full --strict --no-dangling` in `cwd`, which must pass: its output. */
export async function fsck(sandbox: GitSandbox, cwd: string): Promise<string> {
  const { stdout, stderr } = await sandbox.git(["fsck", "--full", "--strict", "--no-dangling"], {
    cwd,
  });
  return stdout + stderr;
}
