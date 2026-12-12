import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  type BundleHeader,
  missingPrerequisites,
  readBundle,
  writeBundle,
} from "../../src/bundle/bundle.js";
import { checkCommitTips } from "../../src/bundle/commit-tips.js";
import { isObjectType } from "../../src/object/object.js";
import { type Oid, oidFromHex, oidToHex } from "../../src/object/oid.js";
import { PackBuilder } from "../../src/pack-write/pack-builder.js";
import { createGitSandbox, type GitSandbox } from "../../testing/git-cli.js";
import { parseBytes } from "../pack/parse-helpers.js";
import { buildRepo } from "../pack/repo-fixture.js";
import { budget, memorySink, zlib } from "../pack-write/support.js";
import { bytes, text } from "./helpers.js";

/*
 * git is the oracle both ways: bundles `git bundle create` writes read back
 * to the refs and prerequisites git reports, and re-encode to the same bytes;
 * bundles written here, with packs from PackBuilder, pass `git bundle verify`
 * and fetch into a repository that `git fsck` accepts.
 */

let repo: GitSandbox;
let counter = 0;
const sandboxes: GitSandbox[] = [];

beforeAll(async () => {
  repo = await createGitSandbox();
  sandboxes.push(repo);
  await buildRepo(repo, { seed: 7, commits: 5, files: 3 });
});
afterAll(() => Promise.all(sandboxes.map((s) => s.dispose())));

async function newSandbox(): Promise<GitSandbox> {
  const s = await createGitSandbox();
  sandboxes.push(s);
  await s.git(["init", "-q", "--bare", "."]);
  return s;
}

async function gitBundle(flags: string[], revs: string[]): Promise<Uint8Array> {
  const path = join(repo.dir, `.git/b-${counter++}.bundle`);
  await repo.git(["bundle", "create", "-q", ...flags, path, ...revs]);
  return new Uint8Array(await readFile(path));
}

const revParse = async (rev: string) => (await repo.git(["rev-parse", rev])).stdout.trim();

async function packOf(revs: string[]): Promise<Uint8Array> {
  const listed = (await repo.git(["rev-list", "--objects", ...revs])).stdout
    .split("\n")
    .map((line) => line.slice(0, 40))
    .filter((oid) => oid.length === 40);
  const batch = await repo.gitBytes(["cat-file", "--batch"], { input: `${listed.join("\n")}\n` });
  const sink = memorySink();
  const builder = await PackBuilder.start(listed.length, { sink, zlib, memory: budget() });
  let at = 0;
  for (const oid of listed) {
    const eol = batch.indexOf(0x0a, at);
    const [got, type, size] = text(batch.subarray(at, eol)).split(" ");
    if (got !== oid || type === undefined || !isObjectType(type)) {
      throw new Error(`unexpected cat-file line for ${oid}`);
    }
    const data = batch.subarray(eol + 1, eol + 1 + Number(size));
    await builder.addObject(type, data, oidFromHex(oid));
    at = eol + 1 + Number(size) + 1;
  }
  await builder.finish();
  return sink.bytes();
}

async function writeToDisk(sandbox: GitSandbox, bundle: Uint8Array): Promise<string> {
  const path = join(sandbox.dir, `../fyrden-${counter++}.bundle`);
  await writeFile(path, bundle);
  return path;
}

describe("reading bundles git writes", () => {
  it.each([
    ["v2", []],
    ["v3", ["--version=3"]],
  ])("reads a full %s bundle and re-encodes it byte for byte", async (version, flags) => {
    const written = await gitBundle(flags, ["main", "v1"]);
    const bundle = readBundle(written);
    expect(bundle.version).toBe(version === "v2" ? 2 : 3);
    expect(bundle.prerequisites).toEqual([]);
    expect(bundle.references.map((r) => [r.name, oidToHex(r.oid)])).toEqual([
      ["refs/heads/main", await revParse("refs/heads/main")],
      ["refs/tags/v1", await revParse("refs/tags/v1")],
    ]);
    expect(text(bundle.pack.subarray(0, 4))).toBe("PACK");
    expect(writeBundle(bundle, bundle.pack)).toEqual(written);
  });

  it("reads an incremental bundle's prerequisite with git's comment", async () => {
    for (const flags of [[], ["--version=3"]]) {
      const written = await gitBundle(flags, ["main", "^main~2"]);
      const bundle = readBundle(written);
      expect(
        bundle.prerequisites.map((p) => [oidToHex(p.oid), p.comment && text(p.comment)]),
      ).toEqual([
        [
          await revParse("main~2"),
          (await repo.git(["log", "-1", "--format=%s", "main~2"])).stdout.trim(),
        ],
      ]);
      expect(bundle.references.map((r) => r.name)).toEqual(["refs/heads/main"]);
      expect(writeBundle(bundle, bundle.pack)).toEqual(written);
    }
  });

  it("refuses, like git, a bundle with no references", async () => {
    await expect(gitBundle([], ["main", "^main"])).rejects.toThrow(/empty bundle/);
    const header: BundleHeader = { version: 2, prerequisites: [], references: [] };
    expect(() => writeBundle(header, bytes("PACK"))).toThrow(
      expect.objectContaining({ code: "no-references" }),
    );
  });
});

describe("bundles written here, judged by git", () => {
  it.each([2, 3] as const)(
    "git verifies, fetches and clones a full v%i bundle",
    async (version) => {
      const references = [
        { oid: oidFromHex(await revParse("refs/heads/main")), name: "refs/heads/main" },
        { oid: oidFromHex(await revParse("refs/tags/v1")), name: "refs/tags/v1" },
      ];
      const bundle = writeBundle(
        { version, prerequisites: [], references },
        await packOf(["refs/heads/main", "refs/tags/v1"]),
      );
      const target = await newSandbox();
      const path = await writeToDisk(target, bundle);
      await target.git(["bundle", "verify", "-q", path]);
      await target.git(["fetch", "-q", path, "refs/*:refs/*"]);
      await target.git(["fsck", "--strict", "--no-dangling"]);
      expect((await target.git(["rev-parse", "refs/heads/main", "refs/tags/v1"])).stdout).toBe(
        `${references.map((r) => oidToHex(r.oid)).join("\n")}\n`,
      );

      const clone = await target.tempDir("clone-");
      await target.git(["clone", "-q", "--bare", path, clone]);
      await target.git(["fsck", "--strict", "--no-dangling"], { cwd: clone });
      expect(
        (await target.git(["for-each-ref", "--format=%(objectname) %(refname)"], { cwd: clone }))
          .stdout,
      ).toBe(references.map((r) => `${oidToHex(r.oid)} ${r.name}\n`).join(""));
    },
  );

  it("git verifies an incremental bundle only where its prerequisite exists", async () => {
    const base = await revParse("main~2");
    const bundle = writeBundle(
      {
        version: 2,
        prerequisites: [{ oid: oidFromHex(base), comment: bytes("commit 2") }],
        references: [{ oid: oidFromHex(await revParse("main")), name: "refs/heads/main" }],
      },
      await packOf(["main", "^main~2"]),
    );

    const empty = await newSandbox();
    const emptyPath = await writeToDisk(empty, bundle);
    await expect(empty.git(["bundle", "verify", emptyPath])).rejects.toThrow(base);

    const target = await newSandbox();
    await repo.git(["branch", "-f", "base", base]);
    await target.git(["fetch", "-q", repo.dir, "refs/heads/base:refs/heads/base"]);
    const path = await writeToDisk(target, bundle);
    await target.git(["bundle", "verify", "-q", path]);
    await target.git(["fetch", "-q", path, "refs/heads/main:refs/heads/main"]);
    await target.git(["fsck", "--strict", "--no-dangling"]);

    const has = (sandbox: GitSandbox) => async (oid: Parameters<typeof oidToHex>[0]) =>
      sandbox.git(["cat-file", "-e", oidToHex(oid)]).then(
        () => true,
        () => false,
      );
    const { prerequisites } = readBundle(bundle);
    expect((await missingPrerequisites(prerequisites, has(empty))).map(oidToHex)).toEqual([base]);
    expect(await missingPrerequisites(prerequisites, has(target))).toEqual([]);
  });
});

describe("commit tips of a bundle git writes", () => {
  it("refuses, as the types git reports, an annotated tag, a tree, a blob and an absent object", async () => {
    const { pack: bundled } = readBundle(await gitBundle([], ["main", "v1"]));
    const { pack, objects } = await parseBytes(bundled);
    pack.release();
    const typeOf = (oid: Oid) => {
      const type = objects.get(oidToHex(oid))?.type;
      return type !== undefined && isObjectType(type) ? type : undefined;
    };
    const blob = (await repo.git(["ls-tree", "-r", "main"])).stdout.match(
      / blob ([0-9a-f]{40})\t/,
    )?.[1];
    if (blob === undefined) throw new Error("no blob in main");
    const absent = "f".repeat(40);
    const tips = [
      ...(await Promise.all(["main", "v1", "main^{tree}"].map(revParse))),
      blob,
      absent,
    ];
    const gitTypes = await Promise.all(
      tips.map((oid) =>
        oid === absent ? "missing" : repo.git(["cat-file", "-t", oid]).then((r) => r.stdout.trim()),
      ),
    );
    expect(gitTypes).toEqual(["commit", "tag", "tree", "blob", "missing"]);
    const findings = await checkCommitTips(tips.map(oidFromHex), typeOf);
    expect(
      findings.map((f) => `${f.code === "missing" ? "missing" : f.type} ${oidToHex(f.oid)}`),
    ).toEqual(tips.slice(1).map((oid, i) => `${gitTypes[i + 1]} ${oid}`));
  });
});
