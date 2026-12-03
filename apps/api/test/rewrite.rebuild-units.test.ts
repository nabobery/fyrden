// A maintenance rewrite whose sources are thin packs without their
// completion packs: an object the output cannot keep as a delta is written
// whole, read through the other packs of the sources' pack units.
import { createHash } from "node:crypto";
import { deflateSync } from "node:zlib";
import { createWorkersZlib } from "@fyrden/adapters-cloudflare";
import { packObjectKey, type RepoGitStorage } from "@fyrden/adapters-cloudflare/git";
import { createSha1Hasher, type PackId, PackIdx, parsePack, writeIdx } from "@fyrden/git-core";
import { uniqueId } from "@fyrden/testing";
import { describe, expect, it } from "vitest";
import { rewriteSlice } from "../src/git/maintenance/rewrite.js";
import { testPolicy } from "./helpers/maintenance.js";
import { inRepo, newRepo } from "./helpers/repo-git.js";

const encoder = new TextEncoder();
const hex = (bytes: Uint8Array) => Buffer.from(bytes).toString("hex");
const blobOid = (data: Uint8Array) =>
  createHash("sha1").update(`blob ${data.length}\0`).update(data).digest("hex");

/** Text that deflates poorly. */
function noise(seed: number, bytes: number): string {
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
function makeDelta(base: Uint8Array, target: Uint8Array): Uint8Array {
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

type Entry =
  | { kind: "blob"; data: Uint8Array }
  | { kind: "ofs"; base: number; delta: Uint8Array }
  | { kind: "ref"; baseOid: string; delta: Uint8Array };

/** A version 2 pack (gitformat-pack) of `entries`. */
function buildPack(entries: Entry[]): Uint8Array {
  const parts: Uint8Array[] = [
    encoder.encode("PACK"),
    new Uint8Array([0, 0, 0, 2, 0, 0, 0, entries.length]),
  ];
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
async function storePack(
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
function commitLive(git: RepoGitStorage, packIds: PackId[]): void {
  const result = git.refStore.commitSync({
    addPacks: packIds,
    removePacks: [],
    refUpdates: [],
    expectedVersion: git.refStore.readRefsSync().version,
  });
  if (!result.ok) throw new Error(`commit failed: ${JSON.stringify(result)}`);
}

describe("a rewrite of thin packs without their completion packs", () => {
  it("writes an object it cut from a delta cycle whole, read through the sources' pack units", async () => {
    // P0: C as a REF_DELTA of X. P1: B as a REF_DELTA of C, X as an
    // OFS_DELTA of that B. P2: C whole, B as a REF_DELTA of X (smaller
    // than P1's B). Each has a completion pack with its bases whole. The
    // kept copies (whole C, P2's B, P1's X) loop X -> B -> X, so X is
    // written whole; read over P0..P2 alone, P1's B finds C in P0, a
    // delta of X, and the read loops.
    const prefix = noise(11, 3000);
    const X = encoder.encode(`${prefix}\nx\n`);
    const B = encoder.encode(`${prefix}\nb\n`);
    const C = encoder.encode(noise(12, 3000));
    const objects = new Map([X, B, C].map((data) => [blobOid(data), data]));
    const oid = { X: blobOid(X), B: blobOid(B), C: blobOid(C) };
    const { stub } = await newRepo();
    const result = await inRepo(stub, async ({ git }) => {
      const store = (entries: Entry[], unit: string) =>
        storePack(git, buildPack(entries), unit, objects);
      const sources = [
        await store([{ kind: "ref", baseOid: oid.X, delta: makeDelta(X, C) }], "u0"),
        await store(
          [
            { kind: "ref", baseOid: oid.C, delta: makeDelta(C, B) },
            { kind: "ofs", base: 0, delta: makeDelta(B, X) },
          ],
          "u1",
        ),
        await store(
          [
            { kind: "blob", data: C },
            { kind: "ref", baseOid: oid.X, delta: makeDelta(X, B) },
          ],
          "u2",
        ),
      ];
      const completions = [
        await store([{ kind: "blob", data: X }], "u0"),
        await store([{ kind: "blob", data: C }], "u1"),
        await store([{ kind: "blob", data: X }], "u2"),
      ];
      commitLive(git, [...sources, ...completions]);
      const outcome = await rewriteSlice(
        {
          git,
          policy: testPolicy(),
          runId: uniqueId("run"),
          holder: "test",
          counter: { calls: 0 },
          deadline: Number.POSITIVE_INFINITY,
        },
        { kind: "compact", sources },
        undefined,
      );
      if (!outcome.done) throw new Error("the rewrite did not finish in one slice");
      const row = git.registry.get(outcome.packId);
      const bytes = new Uint8Array(
        await ((await git.bucket.get(row?.r2Key as string)) as R2ObjectBody).arrayBuffer(),
      );
      const read = new Map<string, string>();
      const parsed = await parsePack(
        (async function* () {
          yield bytes;
        })(),
        {
          zlib: createWorkersZlib(),
          memory: git.memory,
          readRange: async (offset, length) => bytes.subarray(offset, offset + length),
          onObject: (o) => {
            read.set(hex(o.oid), hex(o.data));
          },
        },
      );
      parsed.release();
      const stored = new Uint8Array(
        await (
          (await git.bucket.get(
            packObjectKey(git.networkId(), outcome.packId, "idx"),
          )) as R2ObjectBody
        ).arrayBuffer(),
      );
      return { count: PackIdx.parse(stored).count, read: Object.fromEntries(read) };
    });
    expect(result.count).toBe(3);
    expect(result.read).toEqual({ [oid.X]: hex(X), [oid.B]: hex(B), [oid.C]: hex(C) });
  });
});
