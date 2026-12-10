import { OidTable } from "../../src/graph/oid-table.js";
import { createSha1Hasher } from "../../src/hash/sha1.js";
import { concatBytes } from "../../src/object/bytes.js";
import { oidFromHex } from "../../src/object/oid.js";
import { PackIdx } from "../../src/pack/idx-read.js";
import { writeIdx } from "../../src/pack/idx-write.js";
import {
  type CompactionSource,
  type CompactionStartOptions,
  compactPacks,
} from "../../src/pack-write/compact.js";
import type { PackSink } from "../../src/pack-write/pack-builder.js";
import type { HasherFactory } from "../../src/ports/hasher.js";
import type { MemoryBudget, MemoryReservation } from "../../src/ports/memory-budget.js";
import type { Zlib } from "../../src/ports/zlib.js";
import { ObjectReader } from "../../src/reader/object-reader.js";
import { createReadStats, type ReadStats } from "../../src/reader/stats.js";
import type { ViewPack } from "../../src/reader/view.js";
import { type RegeneratedPack, writeRegeneratedPack } from "../../src/upload-pack/regenerate.js";
import { createMemoryBudget } from "../../testing/fakes/memory-budget.js";
import { createMemoryRepoStore } from "../../testing/fakes/memory-repo-store.js";
import { hex, MiB } from "../../testing/git-oracle.js";
import { createNodeZlib } from "../../testing/node-zlib.js";
import { buildPack, gitOid, makeDelta, type PackEntrySpec, text } from "../pack/pack-builder.js";
import { parseBytes } from "../pack/parse-helpers.js";

export const zlib = createNodeZlib();
export const budget = () => createMemoryBudget(512 * MiB);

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

/** Text that deflates poorly, so a whole copy is far larger than a delta of a near version. */
export function noise(seed: number, bytes: number): string {
  let x = seed * 2654435761;
  let out = "";
  for (let i = 0; i < bytes; i++) {
    x = (x * 1103515245 + 12345) >>> 0;
    out += String.fromCharCode(97 + (x % 26));
  }
  return out;
}

/**
 * Stores packs in a memory store with an `.idx` from the engine's parser
 * (thin packs included). `resolveObject` serves `objects` and counts the
 * objects it was asked for in `resolved`.
 */
export async function storePacks(packs: readonly Uint8Array[], objects: Lookup) {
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
  const resolved: string[] = [];
  return {
    repo,
    sources,
    resolved,
    read: repo.packStore.openRange.bind(repo.packStore),
    resolveObject: async (oid: Uint8Array) => {
      resolved.push(hex(oid));
      return objects.get(hex(oid));
    },
  };
}

export async function compactStored(
  stored: Awaited<ReturnType<typeof storePacks>>,
  options: Partial<CompactionStartOptions> & { sources?: readonly CompactionSource[] } = {},
) {
  const { sources = stored.sources, ...rest } = options;
  const sink = memorySink();
  const done = await compactPacks(sources, {
    read: stored.read,
    sink,
    zlib,
    memory: budget(),
    resolveObject: stored.resolveObject,
    ...rest,
  });
  return { bytes: sink.bytes(), idx: done.idx.bytes };
}

/**
 * Reads every object of a self-contained pack through the engine's object
 * reader with its default limits (chains of at most 50 deltas) and checks
 * each against `expected`. Returns how many were read.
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
    for (let p = 0; p < idx.count; p++) {
      const oid = idx.oidAt(p);
      const found = await reader.readObject(oid);
      const want = expected.get(hex(oid));
      if (!found || !want || found.type !== want.type || hex(found.bytes) !== hex(want.data)) {
        throw new Error(`object ${hex(oid)} reads back wrong`);
      }
      n++;
    }
  } finally {
    reader.release();
  }
  return n;
}

export interface RegenerateRun {
  readonly bytes: Uint8Array;
  readonly result: RegeneratedPack;
  readonly stats: ReadStats;
}

/**
 * Regenerates a fetch pack of `send` (hex oids) from stored packs given
 * newest first (view order), thin against `held` when given. The view's
 * reader rebuilds objects with its default limits, as the repository's does.
 */
export async function regenerate(
  packs: readonly Uint8Array[],
  objects: Lookup,
  send: readonly string[],
  options: {
    held?: readonly string[];
    ofsDelta?: boolean;
    rangeBytes?: number;
    /** Each pack's unit, in the order of `packs`. */
    units?: readonly (string | undefined)[];
    /** The zlib the writer inflates stored entries with. */
    zlib?: Zlib;
    /** Gets the view position of every pack whose index the writer reads. */
    idxRead?: Set<number>;
    onIndexLookup?: (pack: number, oid: Uint8Array) => void;
    onRangeRead?: (pack: number, offset: number) => void;
    /** The writer's memory (default: plenty). */
    memory?: MemoryBudget;
    /**
     * Reserves this much of `memory` for each pack's index when the writer
     * first reads it, held until the write ends, as a fetch's view loads
     * indexes.
     */
    idxBytes?: number | ((pack: number) => number);
    tryLoadIdx?: boolean;
    shareReaderMemory?: boolean;
    createHasher?: HasherFactory;
  } = {},
): Promise<RegenerateRun> {
  const stored = await storePacks(packs, objects);
  const viewPacks: ViewPack[] = stored.sources.map((s, i) => {
    const unitId = options.units?.[i];
    return {
      packId: s.packId,
      bytes: s.packLength,
      idx: s.idx,
      ...(unitId === undefined ? {} : { unitId }),
    };
  });
  const view = { scope: "regenerate", packs: viewPacks };
  const memory = options.memory ?? budget();
  const idxRead = options.idxRead ?? new Set<number>();
  const idxHeld: MemoryReservation[] = [];
  const indexBytes = (i: number) =>
    typeof options.idxBytes === "function" ? options.idxBytes(i) : (options.idxBytes ?? 0);
  const read = async (i: number) => {
    if (idxRead.has(i)) return;
    const bytes = indexBytes(i);
    if (bytes) idxHeld.push(await memory.reserve(bytes));
    idxRead.add(i);
  };
  const tryLoad = (i: number) => {
    if (idxRead.has(i)) return true;
    const bytes = indexBytes(i);
    if (bytes) {
      const reservation = memory.tryReserve(bytes);
      if (!reservation) return false;
      idxHeld.push(reservation);
    }
    idxRead.add(i);
    return true;
  };
  const writerView =
    options.idxRead || options.idxBytes || options.onIndexLookup
      ? {
          scope: view.scope,
          packs: viewPacks.map((pack, i) => ({
            ...pack,
            idx: {
              count: stored.sources[i]?.idx.count,
              ...(options.tryLoadIdx ? { tryLoad: () => tryLoad(i) } : {}),
              lookup: async (oid: Uint8Array) => {
                await read(i);
                options.onIndexLookup?.(i, oid);
                return stored.sources[i]?.idx.lookup(oid);
              },
              crc32At: async (position: number) => {
                await read(i);
                return stored.sources[i]?.idx.crc32At(position) as number;
              },
            },
          })),
        }
      : view;
  const reader = await ObjectReader.open({
    view: options.shareReaderMemory ? writerView : view,
    packStore: stored.repo.packStore,
    zlib,
    memory: options.shareReaderMemory ? memory : budget(),
  });
  const table = new OidTable();
  for (const oid of send) table.add(oidFromHex(oid));
  let externalBases: OidTable | undefined;
  if (options.held) {
    externalBases = new OidTable();
    for (const oid of options.held) externalBases.add(oidFromHex(oid));
  }
  const sink = memorySink();
  const stats = createReadStats();
  try {
    const result = await writeRegeneratedPack(table, {
      view: writerView,
      packStore: {
        openRange(packId, offset, length) {
          options.onRangeRead?.(
            viewPacks.findIndex((pack) => pack.packId === packId),
            offset,
          );
          return stored.read(packId, offset, length);
        },
      },
      zlib: options.zlib ?? zlib,
      memory,
      reader,
      stats,
      ofsDelta: options.ofsDelta ?? true,
      ...(externalBases ? { externalBases } : {}),
      rangeBytes: options.rangeBytes ?? 4096,
      sink,
      ...(options.createHasher ? { createHasher: options.createHasher } : {}),
    });
    return { bytes: sink.bytes(), result, stats };
  } finally {
    reader.release();
    for (const r of idxHeld) r.release();
  }
}

/**
 * A tree of deltas as a repository stores it. O holds R whole, A1..A29 a
 * chain from R, X (A30), and two branches from X, B1..B20 and C1..C20
 * (each 50 deep at its end); the thin pack T continues C with C21..C25 and
 * holds D, a delta of B20. Until a copy below them changes, C21 is 51
 * deep. Names are listed in that order.
 */
export function branchingTree() {
  const prefix = noise(13, 2000);
  const named = new Map<string, Uint8Array>();
  const packs: PackEntrySpec[][] = [[], []];
  const at = new Map<string, [number, number]>();
  const add = (name: string, pack: number, parent?: string) => {
    const data = text(`${prefix}\n${name}\n`);
    named.set(name, data);
    const entries = packs[pack] as PackEntrySpec[];
    at.set(name, [pack, entries.length]);
    if (parent === undefined) {
      entries.push({ kind: "blob", data });
      return;
    }
    const from = named.get(parent) as Uint8Array;
    const delta = makeDelta(from, data);
    const [p, k] = at.get(parent) as [number, number];
    entries.push(
      p === pack
        ? { kind: "ofs", base: k, delta }
        : { kind: "ref", baseOid: gitOid("blob", from), delta },
    );
  };
  add("R", 0);
  for (let k = 1; k <= 30; k++) add(k === 30 ? "X" : `A${k}`, 0, k === 1 ? "R" : `A${k - 1}`);
  for (let k = 1; k <= 20; k++) add(`B${k}`, 0, k === 1 ? "X" : `B${k - 1}`);
  for (let k = 1; k <= 25; k++) add(`C${k}`, k <= 20 ? 0 : 1, k === 1 ? "X" : `C${k - 1}`);
  add("D", 1, "B20");
  const data = (name: string) => named.get(name) as Uint8Array;
  const objects: Lookup = new Map(
    [...named.values()].map((d) => [gitOid("blob", d), { type: "blob" as const, data: d }]),
  );
  return {
    O: buildPack(packs[0] as PackEntrySpec[]).bytes,
    T: buildPack(packs[1] as PackEntrySpec[]).bytes,
    names: [...named.keys()],
    data,
    oid: (name: string) => gitOid("blob", data(name)),
    objects,
    wholes: (names: readonly string[]) =>
      buildPack(names.map((n) => ({ kind: "blob" as const, data: data(n) }))).bytes,
  };
}
