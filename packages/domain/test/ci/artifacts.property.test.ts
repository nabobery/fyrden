import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  assemblyParts,
  beginPart,
  blockListWork,
  commitPart,
  decodeManifest,
  encodeManifest,
  MANIFEST_MAX_SEQ,
  MAX_BLOCK_BYTES,
  type ManifestEntry,
  parseBlockId,
  parseBlockList,
  readManifestEntry,
} from "../../src/ci/artifacts.js";
import { encodeBlockId } from "./block-ids.js";

const entry: fc.Arbitrary<ManifestEntry> = fc.record({
  seq: fc.integer({ min: 0, max: MANIFEST_MAX_SEQ }),
  length: fc.integer({ min: 0, max: MAX_BLOCK_BYTES }),
});
const etagArb = fc.string({
  unit: fc.integer({ min: 0x20, max: 0x7e }).map((c) => String.fromCharCode(c)),
  minLength: 1,
  maxLength: 256,
});

const xmlish = fc.string({
  unit: fc.constantFrom(
    "<",
    ">",
    "/",
    "?",
    "!",
    "=",
    '"',
    " ",
    "\n",
    "&",
    ";",
    "BlockList",
    "Latest",
    "Committed",
    "<?xml",
    "?>",
    "<!DOCTYPE",
    "<![CDATA[",
    "]]>",
    "A",
    "é",
    "\uD800",
  ),
  maxLength: 400,
});

describe("block id properties", () => {
  it("encode then parse returns the UUID and index for any index under the cap", () => {
    fc.assert(
      fc.property(
        fc.uuid({ version: 4 }),
        fc.integer({ min: 1, max: 10_000 }),
        fc.nat(),
        (uuid, maxParts, raw) => {
          const index = raw % maxParts;
          expect(parseBlockId(encodeBlockId(uuid, index), maxParts)).toEqual({
            ok: true,
            uuid,
            index,
          });
        },
      ),
    );
  });

  it("refuses any index at or past the cap", () => {
    fc.assert(
      fc.property(
        fc.uuid({ version: 4 }),
        fc.integer({ min: 1, max: 10_000 }),
        fc.integer({ min: 0, max: 999_999_999_999 }),
        (uuid, maxParts, index) => {
          fc.pre(index >= maxParts);
          expect(parseBlockId(encodeBlockId(uuid, index), maxParts)).toEqual({
            ok: false,
            code: "past_part_cap",
          });
        },
      ),
    );
  });

  it("never throws on any string", () => {
    fc.assert(
      fc.property(fc.oneof(fc.string(), fc.base64String(), fc.string({ unit: "binary" })), (s) => {
        expect(() => parseBlockId(s, 256)).not.toThrow();
      }),
    );
  });
});

describe("block list properties", () => {
  it("never throws and examines at most three steps a character on any string", () => {
    fc.assert(
      fc.property(fc.oneof(xmlish, fc.string({ unit: "binary", maxLength: 400 })), (s) => {
        expect(() => parseBlockList(s, 256)).not.toThrow();
        expect(blockListWork(s, 256)).toBeLessThanOrEqual(3 * s.length + 64);
      }),
    );
  });

  it("never throws and stays within the step bound on any edit of a valid list", () => {
    const edits = fc.oneof(
      fc.record({ kind: fc.constant("truncate" as const), at: fc.nat() }),
      fc.record({
        kind: fc.constant("delete" as const),
        at: fc.nat(),
        n: fc.integer({ min: 1, max: 20 }),
      }),
      fc.record({ kind: fc.constant("insert" as const), at: fc.nat(), text: xmlish }),
      fc.record({ kind: fc.constant("swap" as const), a: fc.nat(), b: fc.nat() }),
    );
    fc.assert(
      fc.property(
        fc.uuid({ version: 4 }),
        fc.integer({ min: 1, max: 12 }),
        fc.array(edits, { maxLength: 4 }),
        (uuid, n, changes) => {
          const blocks = Array.from(
            { length: n },
            (_, i) => `<Latest>${encodeBlockId(uuid, i)}</Latest>`,
          );
          for (const change of changes) {
            if (change.kind !== "swap") continue;
            const a = change.a % n;
            const b = change.b % n;
            [blocks[a], blocks[b]] = [blocks[b] as string, blocks[a] as string];
          }
          let body = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><BlockList>${blocks.join("")}</BlockList>`;
          for (const change of changes) {
            const at = "at" in change ? change.at % (body.length + 1) : 0;
            if (change.kind === "truncate") body = body.slice(0, at);
            else if (change.kind === "delete") body = body.slice(0, at) + body.slice(at + change.n);
            else if (change.kind === "insert")
              body = body.slice(0, at) + change.text + body.slice(at);
          }
          expect(() => parseBlockList(body, 256)).not.toThrow();
          expect(blockListWork(body, 256)).toBeLessThanOrEqual(3 * body.length + 64);
        },
      ),
    );
  });

  it("reads back any in-order list of one UUID", () => {
    fc.assert(
      fc.property(fc.uuid({ version: 4 }), fc.integer({ min: 0, max: 300 }), (uuid, n) => {
        const body = `<BlockList>${Array.from(
          { length: n },
          (_, i) => `<Latest>${encodeBlockId(uuid, i)}</Latest>`,
        ).join("")}</BlockList>`;
        expect(parseBlockList(body, 1_280)).toEqual(
          n === 0 ? { ok: true, uuid: null, count: 0 } : { ok: true, uuid, count: n },
        );
      }),
    );
  });
});

describe("manifest properties", () => {
  it("a Commit stores any accepted ETag exactly as given, at its part's index", () => {
    fc.assert(
      fc.property(fc.integer({ min: 1, max: 1_280 }), etagArb, (part, tag) => {
        const begun = beginPart(new Uint8Array(0), part, 0);
        if (!begun.ok) throw new Error("begin refused");
        const c = commitPart(begun.manifest, [], part, begun.seq, 1, tag);
        expect(c.applied && c.etags[part - 1]).toBe(tag);
        expect(c.applied && c.etags.length).toBe(part);
      }),
    );
  });

  it("encode then decode round-trips for any parts up to 1,280", () => {
    fc.assert(
      fc.property(fc.array(entry, { maxLength: 1_280 }), (entries) => {
        const bytes = encodeManifest(entries);
        expect(bytes).toHaveLength(entries.length * 8);
        expect(decodeManifest(bytes)).toEqual(entries);
        entries.forEach((e, i) => {
          expect(readManifestEntry(bytes, i + 1)).toEqual(e);
        });
      }),
      { numRuns: 30 },
    );
  });

  type Op =
    | { kind: "begin"; part: number }
    | { kind: "commit"; part: number; back: number; length: number; etag: string };
  const ops = fc.array(
    fc.oneof(
      fc.record({ kind: fc.constant("begin" as const), part: fc.integer({ min: 1, max: 6 }) }),
      fc.record({
        kind: fc.constant("commit" as const),
        part: fc.integer({ min: 1, max: 6 }),
        back: fc.integer({ min: 0, max: 3 }),
        length: fc.integer({ min: 1, max: MAX_BLOCK_BYTES }),
        etag: etagArb,
      }),
    ) as fc.Arbitrary<Op>,
    { maxLength: 60 },
  );

  it("only the part's latest Begin can commit, once, and a stale seq never replaces a newer entry", () => {
    fc.assert(
      fc.property(ops, (sequence) => {
        let manifest: Uint8Array = new Uint8Array(0);
        let etags: readonly string[] = [];
        let nextSeq = 0;
        const begun = new Map<number, number[]>();
        const committed = new Map<number, number>();
        for (const op of sequence) {
          if (op.kind === "begin") {
            const r = beginPart(manifest, op.part, nextSeq);
            if (!r.ok) throw new Error("begin refused");
            expect(r.seq).toBe(nextSeq + 1);
            nextSeq = r.seq;
            manifest = r.manifest;
            begun.set(op.part, [...(begun.get(op.part) ?? []), r.seq]);
            committed.delete(op.part);
            expect(readManifestEntry(manifest, op.part)?.length).toBe(0);
            continue;
          }
          const seqs = begun.get(op.part) ?? [];
          const seq = seqs[seqs.length - 1 - op.back] ?? nextSeq + 1;
          const before = manifest.slice();
          const etagsBefore = [...etags];
          const r = commitPart(manifest, etags, op.part, seq, op.length, op.etag);
          const latest = seqs[seqs.length - 1];
          const shouldApply = seq === latest && !committed.has(op.part);
          expect(r.applied).toBe(shouldApply);
          if (r.applied) {
            manifest = r.manifest;
            etags = r.etags;
            committed.set(op.part, seq);
            expect(readManifestEntry(manifest, op.part)).toEqual({ seq, length: op.length });
            expect(etags[op.part - 1]).toBe(op.etag);
          } else {
            expect(manifest).toEqual(before);
            expect(etags).toEqual(etagsBefore);
          }
        }
        const highest = Math.max(0, ...begun.keys());
        const assembled = assemblyParts(manifest, etags, highest);
        const allCommitted = Array.from({ length: highest }, (_, i) => i + 1).every((p) =>
          committed.has(p),
        );
        expect(assembled.ok).toBe(allCommitted);
        if (assembled.ok) for (const p of assembled.parts) expect(p.etag).toBe(etags[p.part - 1]);
      }),
    );
  });

  it("a Begin past next_seq 2^32 − 1 is refused and leaves nothing to write", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 1, max: 1_280 }),
        fc.integer({ min: 0, max: 5 }),
        (part, over) => {
          expect(beginPart(new Uint8Array(0), part, MANIFEST_MAX_SEQ + over)).toEqual({
            ok: false,
            code: "seq_exhausted",
          });
        },
      ),
    );
  });
});
