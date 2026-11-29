import { describe, expect, it } from "vitest";
import {
  assemblyParts,
  BLOCK_LIST_MAX_BYTES,
  beginPart,
  blockListWork,
  checkPartLengths,
  commitPart,
  encodeManifest,
  MANIFEST_ENTRY_BYTES,
  MANIFEST_MAX_SEQ,
  MAX_BLOCK_BYTES,
  parseBlockId,
  parseBlockList,
  readManifestEntry,
} from "../../src/ci/artifacts.js";
import { encodeBlockId } from "./block-ids.js";

const UUID = "0f8a3c2e-5b6d-4e7f-9a1b-2c3d4e5f6a7b";
const OTHER_UUID = "11111111-2222-4333-8444-555555555555";
const MIB = 1024 * 1024;

const list = (ids: readonly string[], tag = "Latest") =>
  `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><BlockList>${ids
    .map((id) => `<${tag}>${id}</${tag}>`)
    .join("")}</BlockList>`;
const ids = (n: number, uuid = UUID) => Array.from({ length: n }, (_, i) => encodeBlockId(uuid, i));
const etag = (n: number) => `opaque-etag-${n}_AbC-0123`;

describe("parseBlockId", () => {
  it("reads the ids the stock client sent in the spike: base64 of a UUID and a 12-digit index", () => {
    const recorded = "24cc03d0-07a6-4895-9d92-b5581724ad49";
    const first = btoa(`${recorded}000000000000`);
    const sixth = btoa(`${recorded}000000000005`);
    expect(first).toHaveLength(64);
    expect(parseBlockId(first, 256)).toEqual({ ok: true, uuid: recorded, index: 0 });
    expect(parseBlockId(sixth, 256)).toEqual({ ok: true, uuid: recorded, index: 5 });
    expect(encodeBlockId(recorded, 5)).toBe(sixth);
  });

  it("accepts the last index under the cap and refuses the next", () => {
    expect(parseBlockId(encodeBlockId(UUID, 255), 256)).toEqual({
      ok: true,
      uuid: UUID,
      index: 255,
    });
    expect(parseBlockId(encodeBlockId(UUID, 256), 256)).toEqual({
      ok: false,
      code: "past_part_cap",
    });
    expect(parseBlockId(btoa(`${UUID}999999999999`), 1280)).toEqual({
      ok: false,
      code: "past_part_cap",
    });
  });

  it("refuses ids whose UUID is not version 4 of the RFC 4122 variant", () => {
    for (const uuid of [
      "00000000-0000-0000-0000-000000000000",
      "24cc03d0-07a6-1895-9d92-b5581724ad49",
      "24cc03d0-07a6-4895-7d92-b5581724ad49",
      "24cc03d0-07a6-4895-cd92-b5581724ad49",
    ]) {
      expect(parseBlockId(btoa(`${uuid}000000000000`), 256)).toEqual({
        ok: false,
        code: "not_a_block_id",
      });
      expect(parseBlockList(list([btoa(`${uuid}000000000000`)]), 256)).toEqual({
        ok: false,
        code: "bad_block_id",
      });
    }
  });

  it("refuses base64 of other lengths", () => {
    for (const text of [`${UUID}00000000000`, `${UUID}0000000000000`, `${UUID}000000`, ""]) {
      expect(parseBlockId(btoa(text), 256)).toEqual({ ok: false, code: "not_a_block_id" });
    }
  });

  it("refuses a non-digit index, a malformed UUID and an upper-case UUID", () => {
    for (const text of [
      `${UUID}00000000000a`,
      `${UUID}-00000000001`,
      `${UUID}00000000 001`,
      `${UUID.replace(/-/g, "x")}000000000000`,
      `${UUID.toUpperCase()}000000000000`,
      `${"z".repeat(36)}000000000000`,
    ]) {
      expect(text).toHaveLength(48);
      expect(parseBlockId(btoa(text), 256)).toEqual({ ok: false, code: "not_a_block_id" });
    }
  });

  it("refuses bad base64 without throwing", () => {
    const good = encodeBlockId(UUID, 0);
    for (const id of [
      `${good.slice(0, 63)}!`,
      `${good.slice(0, 62)}==`,
      ` ${good.slice(1)}`,
      good.replace(/[+/]/g, "-").replace(/^./, "-"),
      `${good}\n`,
      "%%%",
    ]) {
      expect(parseBlockId(id, 256)).toEqual({ ok: false, code: "not_a_block_id" });
    }
  });
});

describe("parseBlockList", () => {
  it("reads a list of <Latest> ids in order", () => {
    expect(parseBlockList(list(ids(3)), 256)).toEqual({ ok: true, uuid: UUID, count: 3 });
  });

  it("allows whitespace between elements and no XML declaration", () => {
    const body = `<BlockList>\n  <Latest>${encodeBlockId(UUID, 0)}</Latest>\r\n\t<Latest>${encodeBlockId(UUID, 1)}</Latest>\n</BlockList>\n`;
    expect(parseBlockList(body, 256)).toEqual({ ok: true, uuid: UUID, count: 2 });
  });

  it("parses an empty list to no ids", () => {
    for (const body of [
      "<BlockList/>",
      "<BlockList />",
      "<BlockList></BlockList>",
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><BlockList/>',
      "<?xml version='1.0'?><BlockList/>",
      '<?xml version = "1.0" encoding="utf-8" ?>\n<BlockList/>',
      '<?xml version="1.0" standalone="no"?><BlockList/>',
      list([]),
    ]) {
      expect(parseBlockList(body, 256)).toEqual({ ok: true, uuid: null, count: 0 });
    }
  });

  it("refuses <Committed> and <Uncommitted> entries", () => {
    expect(parseBlockList(list(ids(1), "Committed"), 256)).toEqual({
      ok: false,
      code: "not_latest",
    });
    expect(parseBlockList(list(ids(1), "Uncommitted"), 256)).toEqual({
      ok: false,
      code: "not_latest",
    });
  });

  it("refuses a gap, a repeat and ids out of order", () => {
    const [a, b, c] = ids(3) as [string, string, string];
    for (const order of [[a, c], [a, a, b], [b, a], [b]]) {
      expect(parseBlockList(list(order), 256)).toEqual({ ok: false, code: "not_in_order" });
    }
  });

  it("refuses two UUIDs", () => {
    const body = list([encodeBlockId(UUID, 0), encodeBlockId(OTHER_UUID, 1)]);
    expect(parseBlockList(body, 256)).toEqual({ ok: false, code: "mixed_uuids" });
  });

  it("refuses an id the block id parser refuses", () => {
    expect(parseBlockList(list(["AAAA"]), 256)).toEqual({ ok: false, code: "bad_block_id" });
  });

  it("refuses more ids than the part cap", () => {
    expect(parseBlockList(list(ids(256)), 256)).toEqual({ ok: true, uuid: UUID, count: 256 });
    expect(parseBlockList(list(ids(257)), 256)).toEqual({ ok: false, code: "too_many_blocks" });
  });

  it("refuses 10,001 ids whatever the part cap", () => {
    const body = `<BlockList>${ids(10_001)
      .map((id) => `<Latest>${id}</Latest>`)
      .join("")}</BlockList>`;
    expect(parseBlockList(body, 20_000)).toEqual({ ok: false, code: "too_many_blocks" });
    const tenThousand = `<BlockList>${ids(10_000)
      .map((id) => `<Latest>${id}</Latest>`)
      .join("")}</BlockList>`;
    expect(parseBlockList(tenThousand, 20_000)).toEqual({ ok: true, uuid: UUID, count: 10_000 });
  });

  it("refuses a body of 1 MiB + 1 byte, counting UTF-8 bytes", () => {
    expect(BLOCK_LIST_MAX_BYTES).toBe(MIB);
    const head = "<BlockList>";
    const tail = "</BlockList>";
    const exact = `${head}${" ".repeat(MIB - head.length - tail.length)}${tail}`;
    expect(parseBlockList(exact, 256)).toEqual({ ok: true, uuid: null, count: 0 });
    const over = `${head}${" ".repeat(MIB - head.length - tail.length + 1)}${tail}`;
    expect(parseBlockList(over, 256)).toEqual({ ok: false, code: "too_large" });
    const twoByteChars = `${head}${"é".repeat((MIB - head.length - tail.length) / 2 + 1)}${tail}`;
    expect(twoByteChars.length).toBeLessThan(MIB);
    expect(parseBlockList(twoByteChars, 256)).toEqual({ ok: false, code: "too_large" });
  });

  it("refuses an XML bomb's shapes: DOCTYPE, entities, processing instructions, nesting", () => {
    const id = encodeBlockId(UUID, 0);
    for (const body of [
      `<!DOCTYPE lolz [<!ENTITY lol "lol"><!ENTITY lol2 "&lol;&lol;">]><BlockList><Latest>&lol2;</Latest></BlockList>`,
      `<?xml version="1.0"?><!DOCTYPE BlockList SYSTEM "file:///etc/passwd"><BlockList/>`,
      `<BlockList><Latest>&amp;</Latest></BlockList>`,
      `<BlockList><Latest>${id.slice(0, 10)}&#65;${id.slice(11)}</Latest></BlockList>`,
      `<?xml version="1.0"?><?xml-stylesheet href="a"?><BlockList/>`,
      `<BlockList><?pi x?></BlockList>`,
      `<BlockList><Latest><Latest>${id}</Latest></Latest></BlockList>`,
      `<BlockList><BlockList/></BlockList>`,
      `<BlockList><!-- c --></BlockList>`,
      `<BlockList><![CDATA[${id}]]></BlockList>`,
      `<BlockList><Latest><![CDATA[${id}]]></Latest></BlockList>`,
    ]) {
      expect(parseBlockList(body, 256)).toEqual({ ok: false, code: "malformed" });
    }
  });

  it("refuses attributes, other roots, unclosed tags and trailing content", () => {
    const id = encodeBlockId(UUID, 0);
    for (const body of [
      `<BlockList a="1"><Latest>${id}</Latest></BlockList>`,
      `<BlockList><Latest x="y">${id}</Latest></BlockList>`,
      `<Blocklist><Latest>${id}</Latest></Blocklist>`,
      `<BlockList><Latest>${id}</Latest>`,
      `<BlockList><Latest>${id}</BlockList>`,
      `<BlockList><Latest>${id}</Latest></BlockList><BlockList/>`,
      `<BlockList><Latest>${id}</Latest></BlockList>x`,
      `<BlockList>x<Latest>${id}</Latest></BlockList>`,
      `<BlockList><Latest> ${id}</Latest></BlockList>`,
      `<BlockList><Latest>${id}</Latest ></BlockList>`,
      `x<BlockList/>`,
      `<?xml version="1.0"?>`,
      `<BlockList><Latest/></BlockList>`,
      "",
      "<",
      `<?xml version="1.0"`,
      ` <?xml version="1.0"?><BlockList/>`,
      `<?xml gibberish?><BlockList/>`,
      `<?xml version="1.0?><BlockList/>`,
      `<?xml version='1.0"?><BlockList/>`,
      `<?xml encoding="UTF-8"?><BlockList/>`,
      `<?xml version="1.0" standalone="yes" encoding="UTF-8"?><BlockList/>`,
      `<?xml version="1.0" standalone="maybe"?><BlockList/>`,
      `<?xml version="1.0" encoding=""?><BlockList/>`,
      `<?xml version="2.0"?><BlockList/>`,
      `<?xml\u000bversion="1.0"?><BlockList/>`,
      `<?xml\u00a0version="1.0"?><BlockList/>`,
      `<?xml version="1.0"\u000c?><BlockList/>`,
    ]) {
      expect(parseBlockList(body, 256)).toEqual({ ok: false, code: "malformed" });
    }
  });

  it("examines each character a bounded number of times", () => {
    const bodies = [
      list(ids(5_000)),
      "<".repeat(500_000),
      `<BlockList>${"<Latest>".repeat(50_000)}`,
      `<?xml ${"a".repeat(500_000)}`,
      `<BlockList>${" ".repeat(500_000)}`,
    ];
    for (const body of bodies) {
      expect(blockListWork(body, 10_000)).toBeLessThanOrEqual(3 * body.length + 64);
    }
  });
});

describe("the part manifest", () => {
  it("lays out 8 bytes a part: seq and length, big-endian", () => {
    expect(MANIFEST_ENTRY_BYTES).toBe(8);
    const bytes = encodeManifest([
      { seq: 0x01020304, length: 0x00800000 },
      { seq: 7, length: 0 },
    ]);
    expect(bytes).toHaveLength(16);
    expect([...bytes.subarray(0, 8)]).toEqual([1, 2, 3, 4, 0, 0x80, 0, 0]);
    expect([...bytes.subarray(8, 16)]).toEqual([0, 0, 0, 7, 0, 0, 0, 0]);
    expect(readManifestEntry(bytes, 2)).toEqual({ seq: 7, length: 0 });
    expect(readManifestEntry(bytes, 3)).toBeNull();
    expect(readManifestEntry(bytes, 0)).toBeNull();
  });

  it("a Begin writes a pending entry with the next seq, growing the manifest as needed", () => {
    const begun = beginPart(new Uint8Array(0), 3, 0);
    expect(begun.ok).toBe(true);
    if (!begun.ok) return;
    expect(begun.seq).toBe(1);
    expect(begun.manifest).toHaveLength(24);
    expect(readManifestEntry(begun.manifest, 3)).toEqual({ seq: 1, length: 0 });
    expect(readManifestEntry(begun.manifest, 1)).toEqual({ seq: 0, length: 0 });
    expect(commitPart(begun.manifest, [], 1, 0, 10, etag(1))).toEqual({ applied: false });
  });

  it("a Commit records the ETag R2 returned at the part's index, as given", () => {
    const begun = beginPart(new Uint8Array(0), 3, 0);
    if (!begun.ok) throw new Error("begin refused");
    const opaque = 'AbC-_+/=~ "quoted" 0123';
    const c = commitPart(begun.manifest, [], 3, begun.seq, 10, opaque);
    expect(c).toEqual({
      applied: true,
      manifest: expect.any(Uint8Array),
      etags: ["", "", opaque],
    });
    if (!c.applied) return;
    expect(readManifestEntry(c.manifest, 3)).toEqual({ seq: 1, length: 10 });
  });

  it("a Begin makes a committed entry pending again", () => {
    const first = beginPart(new Uint8Array(0), 1, 0);
    if (!first.ok) throw new Error("begin refused");
    const committed = commitPart(first.manifest, [], 1, first.seq, 5 * MIB, etag(9));
    if (!committed.applied) throw new Error("commit refused");
    const again = beginPart(committed.manifest, 1, first.seq);
    if (!again.ok) throw new Error("begin refused");
    expect(readManifestEntry(again.manifest, 1)).toEqual({ seq: 2, length: 0 });
    expect(assemblyParts(again.manifest, committed.etags, 1)).toEqual({
      ok: false,
      code: "pending",
      part: 1,
    });
  });

  it("a Commit of an older seq, or to an entry not pending, does not apply", () => {
    const one = beginPart(new Uint8Array(0), 1, 0);
    if (!one.ok) throw new Error("begin refused");
    const two = beginPart(one.manifest, 1, one.seq);
    if (!two.ok) throw new Error("begin refused");
    expect(commitPart(two.manifest, [], 1, one.seq, 10, etag(1))).toEqual({ applied: false });
    const applied = commitPart(two.manifest, [], 1, two.seq, 10, etag(2));
    expect(applied.applied).toBe(true);
    if (!applied.applied) return;
    expect(readManifestEntry(applied.manifest, 1)).toEqual({ seq: 2, length: 10 });
    expect(applied.etags).toEqual([etag(2)]);
    expect(commitPart(applied.manifest, applied.etags, 1, two.seq, 11, etag(3))).toEqual({
      applied: false,
    });
    expect(commitPart(applied.manifest, applied.etags, 2, two.seq, 11, etag(3))).toEqual({
      applied: false,
    });
  });

  it("refuses a Begin once next_seq is at 2^32 − 1", () => {
    expect(MANIFEST_MAX_SEQ).toBe(2 ** 32 - 1);
    const last = beginPart(new Uint8Array(0), 1, MANIFEST_MAX_SEQ - 1);
    expect(last.ok && last.seq).toBe(MANIFEST_MAX_SEQ);
    expect(beginPart(new Uint8Array(0), 1, MANIFEST_MAX_SEQ)).toEqual({
      ok: false,
      code: "seq_exhausted",
    });
  });

  it("assembly lists committed parts with their ETags and refuses a pending or missing one", () => {
    let manifest: Uint8Array = new Uint8Array(0);
    let etags: readonly string[] = [];
    let seq = 0;
    for (const part of [1, 2, 3]) {
      const begun = beginPart(manifest, part, seq);
      if (!begun.ok) throw new Error("begin refused");
      seq = begun.seq;
      manifest = begun.manifest;
      if (part !== 2) {
        const c = commitPart(manifest, etags, part, seq, part * 100, etag(part));
        if (!c.applied) throw new Error("commit refused");
        manifest = c.manifest;
        etags = c.etags;
      }
    }
    expect(assemblyParts(manifest, etags, 1)).toEqual({
      ok: true,
      parts: [{ part: 1, length: 100, etag: etag(1) }],
    });
    expect(assemblyParts(manifest, etags, 3)).toEqual({ ok: false, code: "pending", part: 2 });
    expect(assemblyParts(manifest, etags, 4)).toEqual({ ok: false, code: "pending", part: 2 });
    const c = commitPart(manifest, etags, 2, 2, 200, etag(2));
    if (!c.applied) throw new Error("commit refused");
    expect(assemblyParts(c.manifest, c.etags, 3)).toEqual({
      ok: true,
      parts: [1, 2, 3].map((part) => ({ part, length: part * 100, etag: etag(part) })),
    });
    expect(assemblyParts(c.manifest, c.etags, 4)).toEqual({ ok: false, code: "missing", part: 4 });
    expect(assemblyParts(c.manifest, c.etags, 0)).toEqual({ ok: true, parts: [] });
    expect(assemblyParts(c.manifest, [], 1)).toEqual({ ok: false, code: "missing", part: 1 });
  });

  it("rejects a part number, length or ETag outside the codec's range", () => {
    expect(() => beginPart(new Uint8Array(0), 0, 0)).toThrow(RangeError);
    expect(() => beginPart(new Uint8Array(0), 1.5, 0)).toThrow(RangeError);
    expect(() => beginPart(new Uint8Array(0), 10_001, 0)).toThrow(RangeError);
    const begun = beginPart(new Uint8Array(0), 1, 0);
    if (!begun.ok) throw new Error("begin refused");
    const commit = (length: number, tag: string) =>
      commitPart(begun.manifest, [], 1, 1, length, tag);
    expect(() => commit(0, etag(1))).toThrow(RangeError);
    expect(() => commit(MAX_BLOCK_BYTES + 1, etag(1))).toThrow(RangeError);
    for (const bad of ["", "x".repeat(257), "tab\there", "new\nline", "\u0007", "é", "\u007f"])
      expect(() => commit(1, bad), JSON.stringify(bad)).toThrow(RangeError);
    expect(commit(1, "x".repeat(256)).applied).toBe(true);
    expect(commit(1, " ~").applied).toBe(true);
  });
});

describe("checkPartLengths", () => {
  const parts = (...lengths: number[]) => lengths.map((length, i) => ({ part: i + 1, length }));

  it("accepts equal parts of 5 to 8 MiB and a last part of 1 byte to 8 MiB", () => {
    expect(checkPartLengths(parts(8 * MIB, 8 * MIB, 1))).toEqual({ ok: true, size: 16 * MIB + 1 });
    expect(checkPartLengths(parts(5 * MIB, 5 * MIB))).toEqual({ ok: true, size: 10 * MIB });
    expect(checkPartLengths(parts(5 * MIB, 5 * MIB - 1))).toEqual({ ok: true, size: 10 * MIB - 1 });
    expect(checkPartLengths(parts(1))).toEqual({ ok: true, size: 1 });
    expect(checkPartLengths(parts(8 * MIB))).toEqual({ ok: true, size: 8 * MIB });
  });

  it("refuses unequal, too small or too large parts", () => {
    expect(checkPartLengths(parts(5 * MIB, 5 * MIB + 1))).toEqual({
      ok: false,
      code: "unequal_parts",
    });
    expect(checkPartLengths(parts(8 * MIB, 6 * MIB, 1))).toEqual({
      ok: false,
      code: "unequal_parts",
    });
    expect(checkPartLengths(parts(5 * MIB - 1, 1))).toEqual({ ok: false, code: "part_too_small" });
    expect(checkPartLengths(parts(8 * MIB + 1, 1))).toEqual({ ok: false, code: "part_too_large" });
    expect(checkPartLengths(parts(8 * MIB, 8 * MIB + 1))).toEqual({
      ok: false,
      code: "part_too_large",
    });
    expect(checkPartLengths(parts(8 * MIB, 0))).toEqual({ ok: false, code: "part_too_small" });
  });
});
