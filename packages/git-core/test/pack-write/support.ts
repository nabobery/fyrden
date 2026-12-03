import { readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { OidTable } from "../../src/graph/oid-table.js";
import { createSha1Hasher } from "../../src/hash/sha1.js";
import { concatBytes } from "../../src/object/bytes.js";
import { oidFromHex } from "../../src/object/oid.js";
import { PackIdx } from "../../src/pack/idx-read.js";
import { writeIdx } from "../../src/pack/idx-write.js";
import { type CompactionSource, compactPacks } from "../../src/pack-write/compact.js";
import type { PackSink } from "../../src/pack-write/pack-builder.js";
import type { Zlib } from "../../src/ports/zlib.js";
import { ObjectReader } from "../../src/reader/object-reader.js";
import { createReadStats } from "../../src/reader/stats.js";
import type { ViewPack } from "../../src/reader/view.js";
import { writeRegeneratedPack } from "../../src/upload-pack/regenerate.js";
import { createMemoryBudget } from "../../testing/fakes/memory-budget.js";
import { createMemoryRepoStore } from "../../testing/fakes/memory-repo-store.js";
import type { GitSandbox } from "../../testing/git-cli.js";
import { createNodeZlib } from "../../testing/node-zlib.js";
import { MiB, parseBytes } from "../pack/parse-helpers.js";

export const zlib = createNodeZlib();
export const budget = () => createMemoryBudget(512 * MiB);
export const hex = (bytes: Uint8Array) => Buffer.from(bytes).toString("hex");

/** A sink that keeps every chunk it is given (copied, as a real writer must). */
export function memorySink(): PackSink & { bytes(): Uint8Array; chunks: Uint8Array[] } {
  const chunks: Uint8Array[] = [];
  return {
    chunks,
    async write(chunk) {
      chunks.push(new Uint8Array(chunk));
    },
    bytes: () => concatBytes(chunks),
  };
}

export async function collect(stream: AsyncIterable<Uint8Array>): Promise<Uint8Array> {
  const parts: Uint8Array[] = [];
  for await (const chunk of stream) parts.push(new Uint8Array(chunk));
  return concatBytes(parts);
}

let counter = 0;

/**
 * Runs `git index-pack --strict` on the pack in the sandbox repo (which may
 * be empty: `--strict` also checks that every link resolves). Returns the
 * `.idx` git wrote, or throws with git's message.
 */
export async function gitIndexStrict(sandbox: GitSandbox, pack: Uint8Array): Promise<Uint8Array> {
  const name = join(sandbox.dir, `.git/pw-${process.pid}-${counter++}`);
  await writeFile(`${name}.pack`, pack);
  try {
    await sandbox.git(["index-pack", "--strict", "-o", `${name}.idx`, `${name}.pack`]);
    return new Uint8Array(await readFile(`${name}.idx`));
  } finally {
    await rm(`${name}.pack`, { force: true });
    await rm(`${name}.idx`, { force: true });
  }
}

/** The object set of a pack as `git verify-pack -v` reports it: hex oid → type. */
export async function gitObjectSet(
  sandbox: GitSandbox,
  pack: Uint8Array,
): Promise<Map<string, string>> {
  const name = join(sandbox.dir, `.git/pw-set-${process.pid}-${counter++}`);
  await writeFile(`${name}.pack`, pack);
  try {
    await sandbox.git(["index-pack", "-o", `${name}.idx`, `${name}.pack`]);
    const { stdout } = await sandbox.git(["verify-pack", "-v", `${name}.idx`]);
    const set = new Map<string, string>();
    for (const line of stdout.split("\n")) {
      const [oid, type] = line.trim().split(/\s+/);
      if (oid && /^[0-9a-f]{40}$/.test(oid)) set.set(oid, type as string);
    }
    return set;
  } finally {
    await rm(`${name}.pack`, { force: true });
    await rm(`${name}.idx`, { force: true });
  }
}

export interface ParsedObjects {
  /** In pack order. */
  readonly objects: {
    oid: Uint8Array;
    type: "commit" | "tree" | "blob" | "tag";
    data: Uint8Array;
  }[];
  readonly byOid: Map<string, { type: "commit" | "tree" | "blob" | "tag"; data: Uint8Array }>;
}

/** Every object of a pack, through the engine's parser; a thin pack's bases come from `bases`. */
export async function objectsOf(
  pack: Uint8Array,
  bases?: ParsedObjects["byOid"],
): Promise<ParsedObjects> {
  const { pack: parsed, objects } = await parseBytes(
    pack,
    bases ? { externalBase: async (oid) => bases.get(hex(oid)) } : {},
  );
  const list: ParsedObjects["objects"] = [];
  for (let i = 0; i < parsed.entries.count; i++) {
    const oid = parsed.entries.oid(i);
    const found = objects.get(hex(oid)) as { type: string; data: Uint8Array };
    list.push({ oid, type: found.type as "blob", data: found.data });
  }
  parsed.release();
  const byOid = new Map(list.map((o) => [hex(o.oid), { type: o.type, data: o.data }]));
  return { objects: list, byOid };
}

export type Lookup = ParsedObjects["byOid"];

/** Stores packs in a memory store with an `.idx` from the engine's parser (thin packs included). */
export async function storePacks(packs: Uint8Array[], objects: Lookup) {
  const repo = createMemoryRepoStore();
  const sources: CompactionSource[] = [];
  for (const bytes of packs) {
    const { pack } = await parseBytes(bytes, {
      externalBase: async (oid) => objects.get(hex(oid)),
    });
    const idx = await writeIdx(pack.entries, pack.checksum, {
      createHasher: () => createSha1Hasher({ detectCollisions: false }),
    });
    pack.release();
    const writer = repo.packStore.beginPack();
    await writer.write(bytes);
    const info = await writer.finish();
    sources.push({ packId: info.packId, packLength: bytes.length, idx: PackIdx.parse(idx.bytes) });
  }
  const read = repo.packStore.openRange.bind(repo.packStore);
  const resolveObject = async (oid: Uint8Array) => objects.get(hex(oid));
  return { sources, read, resolveObject };
}

export async function compact(
  stored: Awaited<ReturnType<typeof storePacks>>,
  options: { resolve?: boolean; readBytes?: number } = {},
) {
  const sink = memorySink();
  const done = await compactPacks(stored.sources, {
    read: stored.read,
    sink,
    zlib,
    memory: budget(),
    ...(options.resolve === false ? {} : { resolveObject: stored.resolveObject }),
    ...(options.readBytes ? { readBytes: options.readBytes } : {}),
  });
  return { bytes: sink.bytes(), done };
}

/**
 * Reads every object of a self-contained pack through the engine's object
 * reader (default limits: chains of at most 50 deltas) and checks each
 * against `expected`. Returns how many were read.
 */
export async function readerWalk(
  pack: Uint8Array,
  idxBytes: Uint8Array,
  expected: Lookup,
): Promise<number> {
  const repo = createMemoryRepoStore();
  const writer = repo.packStore.beginPack();
  await writer.write(pack);
  const info = await writer.finish();
  const idx = PackIdx.parse(idxBytes);
  const reader = await ObjectReader.open({
    view: { scope: "walk", packs: [{ packId: info.packId, bytes: pack.length, idx }] },
    packStore: repo.packStore,
    zlib,
    memory: budget(),
  });
  let n = 0;
  try {
    for (const entry of idx.entries()) {
      const found = await reader.readObject(entry.oid);
      const want = expected.get(hex(entry.oid));
      if (!found || !want || found.type !== want.type || hex(found.bytes) !== hex(want.data)) {
        throw new Error(`object ${hex(entry.oid)} reads back wrong`);
      }
      n++;
    }
  } finally {
    reader.release();
  }
  return n;
}

/**
 * Regenerates a fetch pack of `send` (hex oids) from stored packs given
 * newest first (view order); thin against `held` when given. `units[i]`
 * names pack `i`'s pack unit (a thin pack and its completion pack share
 * one), as the live view does. Returns the pack, its counters and its
 * entries' oids and kinds in pack order. `writerZlib` is the pack
 * writer's zlib (the reader's is the default).
 */
export async function regenerate(
  packs: Uint8Array[],
  objects: Lookup,
  send: string[],
  held?: string[],
  units?: (string | undefined)[],
  writerZlib: Zlib = zlib,
) {
  const repo = createMemoryRepoStore();
  const viewPacks: ViewPack[] = [];
  for (const bytes of packs) {
    const { pack } = await parseBytes(bytes, {
      externalBase: async (oid) => objects.get(hex(oid)),
    });
    const idx = await writeIdx(pack.entries, pack.checksum, {
      createHasher: () => createSha1Hasher({ detectCollisions: false }),
    });
    pack.release();
    const writer = repo.packStore.beginPack();
    await writer.write(bytes);
    const info = await writer.finish();
    const unitId = units?.[viewPacks.length];
    viewPacks.push({
      packId: info.packId,
      bytes: bytes.length,
      idx: PackIdx.parse(idx.bytes),
      ...(unitId === undefined ? {} : { unitId }),
    });
  }
  const view = { scope: "regenerate", packs: viewPacks };
  const reader = await ObjectReader.open({
    view,
    packStore: repo.packStore,
    zlib,
    memory: budget(),
  });
  const table = new OidTable();
  for (const oid of send) table.add(oidFromHex(oid));
  let externalBases: OidTable | undefined;
  if (held) {
    externalBases = new OidTable();
    for (const oid of held) externalBases.add(oidFromHex(oid));
  }
  const sink = memorySink();
  try {
    const result = await writeRegeneratedPack(table, {
      view,
      packStore: repo.packStore,
      zlib: writerZlib,
      memory: budget(),
      reader,
      stats: createReadStats(),
      ofsDelta: true,
      ...(externalBases ? { externalBases } : {}),
      rangeBytes: 4096,
      sink,
    });
    const bytes = sink.bytes();
    const parsed = await parseBytes(bytes, {
      externalBase: async (oid) => (held?.includes(hex(oid)) ? objects.get(hex(oid)) : undefined),
    });
    const order: { oid: string; kind: string }[] = [];
    for (let i = 0; i < parsed.pack.entries.count; i++) {
      order.push({ oid: hex(parsed.pack.entries.oid(i)), kind: parsed.pack.entries.kind(i) });
    }
    parsed.pack.release();
    return { bytes, result, order };
  } finally {
    reader.release();
  }
}
