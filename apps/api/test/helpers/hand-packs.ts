// Packs built by hand for maintenance tests (gitformat-pack), stored in a
// repository object with their pack unit and made live.
import { createHash } from "node:crypto";
import { deflateSync } from "node:zlib";
import { createWorkersZlib } from "@fyrden/adapters-cloudflare";
import { packObjectKey, type RepoGitStorage } from "@fyrden/adapters-cloudflare/git";
import { createSha1Hasher, type PackId, parsePack, writeIdx } from "@fyrden/git-core";

export const encoder = new TextEncoder();
export const hex = (bytes: Uint8Array) => Buffer.from(bytes).toString("hex");
export const blobOid = (data: Uint8Array) =>
  createHash("sha1").update(`blob ${data.length}\0`).update(data).digest("hex");

/** Text that deflates poorly. */
export function noise(seed: number, bytes: number): string {
  let x = seed * 2654435761;
  let out = "";
  for (let i = 0; i < bytes; i++) {
    x = (x * 1103515245 + 12345) >>> 0;
    out += String.fromCharCode(97 + (x % 26));
  }
  return out;
}

const varint = (value: number): number[] => {
  const out: number[] = [];
  do {
    let byte = value % 128;
    value = Math.floor(value / 128);
    if (value > 0) byte |= 0x80;
    out.push(byte);
  } while (value > 0);
  return out;
};

/** A git delta (patch-delta.c) from `base` to `target`: copy the common prefix, insert the rest. */
export function makeDelta(base: Uint8Array, target: Uint8Array): Uint8Array {
  let common = 0;
  while (common < base.length && common < target.length && base[common] === target[common])
    common++;
  const out = [...varint(base.length), ...varint(target.length)];
  if (common > 0) out.push(0x80 | 0x10 | 0x20, common & 0xff, (common >> 8) & 0xff);
  for (let i = common; i < target.length; i += 127) {
    const piece = target.subarray(i, Math.min(i + 127, target.length));
    out.push(piece.length, ...piece);
  }
  return new Uint8Array(out);
}

export type Entry =
  | { kind: "blob"; data: Uint8Array }
  | { kind: "ofs"; base: number; delta: Uint8Array }
  | { kind: "ref"; baseOid: string; delta: Uint8Array };

/** A version 2 pack (gitformat-pack) of `entries`. */
export function buildPack(entries: Entry[]): Uint8Array {
  const header = new Uint8Array(12);
  header.set(encoder.encode("PACK"));
  new DataView(header.buffer).setUint32(4, 2);
  new DataView(header.buffer).setUint32(8, entries.length);
  const parts: Uint8Array[] = [header];
  const offsets: number[] = [];
  let offset = 12;
  for (const entry of entries) {
    offsets.push(offset);
    const body = entry.kind === "blob" ? entry.data : entry.delta;
    const type = entry.kind === "blob" ? 3 : entry.kind === "ofs" ? 6 : 7;
    const head: number[] = [];
    let c = (type << 4) | (body.length % 16);
    let rest = Math.floor(body.length / 16);
    while (rest > 0) {
      head.push(c | 0x80);
      c = rest % 128;
      rest = Math.floor(rest / 128);
    }
    head.push(c);
    if (entry.kind === "ofs") {
      const distance = offset - (offsets[entry.base] as number);
      const bytes = [distance & 0x7f];
      for (let r = Math.floor(distance / 128); r > 0; r = Math.floor(r / 128)) {
        r -= 1;
        bytes.unshift(0x80 | (r & 0x7f));
      }
      head.push(...bytes);
    }
    if (entry.kind === "ref") head.push(...Buffer.from(entry.baseOid, "hex"));
    const raw = Buffer.concat([new Uint8Array(head), deflateSync(body)]);
    parts.push(raw);
    offset += raw.length;
  }
  const body = Buffer.concat(parts);
  return new Uint8Array(Buffer.concat([body, createHash("sha1").update(body).digest()]));
}

/** Stores a pack in pack unit `unitId`; a thin pack resolves its bases from `objects`. */
export async function storePack(
  git: RepoGitStorage,
  bytes: Uint8Array,
  unitId: string,
  objects: Map<string, Uint8Array>,
): Promise<PackId> {
  const parsed = await parsePack(
    (async function* () {
      yield bytes;
    })(),
    {
      zlib: createWorkersZlib(),
      memory: git.memory,
      readRange: async (offset, length) => bytes.subarray(offset, offset + length),
      externalBase: async (oid) => {
        const data = objects.get(hex(oid));
        return data && { type: "blob" as const, data };
      },
    },
  );
  const idx = await writeIdx(parsed.entries, parsed.checksum, {
    createHasher: () => createSha1Hasher({ detectCollisions: false }),
  });
  const count = parsed.entries.count;
  parsed.release();
  const writer = git.packStore.beginPack();
  await writer.write(bytes);
  await writer.finish();
  await git.bucket.put(packObjectKey(git.networkId(), writer.packId, "idx"), idx.bytes);
  idx.release();
  git.context.storage.sql.exec(
    "UPDATE packs SET object_count = ?, unit_id = ? WHERE pack_id = ?",
    count,
    unitId,
    writer.packId,
  );
  return writer.packId;
}

/** Makes `packIds` live, all in one ref store commit (a pack unit goes live whole). */
export function commitLive(git: RepoGitStorage, packIds: PackId[]): void {
  const result = git.refStore.commitSync({
    addPacks: packIds,
    removePacks: [],
    refUpdates: [],
    expectedVersion: git.refStore.readRefsSync().version,
  });
  if (!result.ok) throw new Error(`commit failed: ${JSON.stringify(result)}`);
}
