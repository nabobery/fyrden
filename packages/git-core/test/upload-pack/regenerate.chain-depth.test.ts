import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { OidTable } from "../../src/graph/oid-table.js";
import { createSha1Hasher } from "../../src/hash/sha1.js";
import { oidFromHex } from "../../src/object/oid.js";
import { PackIdx } from "../../src/pack/idx-read.js";
import { writeIdx } from "../../src/pack/idx-write.js";
import { DEFAULT_PACK_LIMITS } from "../../src/pack/parse.js";
import { ObjectReader } from "../../src/reader/object-reader.js";
import { createReadStats } from "../../src/reader/stats.js";
import { writeRegeneratedPack } from "../../src/upload-pack/regenerate.js";
import { createMemoryRepoStore } from "../../testing/fakes/memory-repo-store.js";
import { createGitSandbox, type GitSandbox } from "../../testing/git-cli.js";
import { gitIndexPack, gitObjectSet, hex } from "../../testing/git-oracle.js";
import { buildPack, gitOid, makeDelta, type PackEntrySpec, text } from "../pack/pack-builder.js";
import { parseBytes } from "../pack/parse-helpers.js";
import { budget, memorySink, zlib } from "../pack-write/support.js";

/*
 * A regenerated pack copies a stored delta when its base is sent before it,
 * so stored chains can stack: a thin pack's REF_DELTA onto a 50-deep chain
 * of another pack. Only git reads a regenerated pack, so it may hold chains
 * up to git's limit; rebuilding such an object instead would need the
 * repository's reader, which refuses it (51 deep through the view).
 */

const MAX = DEFAULT_PACK_LIMITS.maxDeltaDepth;
const versions = Array.from({ length: MAX + 2 }, (_, i) =>
  text(`${"line of the file\n".repeat(40)}version ${i}\n`),
);
const oids = versions.map((v) => gitOid("blob", v));
const objects = new Map(
  versions.map((data, i) => [oids[i] as string, { type: "blob" as const, data }]),
);
const delta = (from: number, to: number) =>
  makeDelta(versions[from] as Uint8Array, versions[to] as Uint8Array);

const entries: PackEntrySpec[] = [{ kind: "blob", data: versions[0] as Uint8Array }];
for (let i = 1; i <= MAX; i++) entries.push({ kind: "ofs", base: i - 1, delta: delta(i - 1, i) });
const A = buildPack(entries).bytes;
const T = buildPack([
  { kind: "ref", baseOid: oids[MAX] as string, delta: delta(MAX, MAX + 1) },
]).bytes;

async function store(repo: ReturnType<typeof createMemoryRepoStore>, bytes: Uint8Array) {
  const { pack } = await parseBytes(bytes, {
    externalBase: async (oid) => objects.get(hex(oid)),
  });
  const idx = await writeIdx(pack.entries, pack.checksum, {
    createHasher: () => createSha1Hasher({ detectCollisions: false }),
  });
  pack.release();
  const writer = repo.packStore.beginPack();
  await writer.write(bytes);
  const { packId } = await writer.finish();
  return { packId, bytes: bytes.length, idx: PackIdx.parse(idx.bytes) };
}

const sandboxes: GitSandbox[] = [];
afterAll(() => Promise.all(sandboxes.map((s) => s.dispose())));

describe("regenerated packs keep stored delta chains that git reads", () => {
  let empty: GitSandbox;
  beforeAll(async () => {
    empty = await createGitSandbox();
    sandboxes.push(empty);
    await empty.git(["init", "-q"]);
  });

  for (const ofsDelta of [true, false]) {
    it(`copies a thin delta onto a 50-deep chain the view's reader cannot rebuild (ofsDelta ${ofsDelta})`, async () => {
      const repo = createMemoryRepoStore();
      const view = {
        scope: "net-regen-depth",
        packs: [await store(repo, A), await store(repo, T)],
      };
      // The repository's own reader: V51 lies 51 deep through this view.
      const reader = await ObjectReader.open({
        view,
        packStore: repo.packStore,
        zlib,
        memory: budget(),
      });
      const wanted = new OidTable();
      for (const oid of oids) wanted.add(oidFromHex(oid));
      const sink = memorySink();
      try {
        const result = await writeRegeneratedPack(wanted, {
          view,
          packStore: repo.packStore,
          zlib,
          memory: budget(),
          reader,
          stats: createReadStats(),
          ofsDelta,
          rangeBytes: 64 * 1024,
          sink,
        });
        expect(result.rebuilt).toBe(0);
        expect(result.copied).toBe(MAX + 2);
      } finally {
        reader.release();
      }
      const bytes = sink.bytes();
      await gitIndexPack(empty, bytes, ["--strict"]);
      const objectsByGit = await gitObjectSet(empty, bytes);
      expect(new Set(objectsByGit.keys())).toEqual(new Set(oids));
    });
  }
});
