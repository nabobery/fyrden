import {
  createSha1Hasher,
  encodeTag,
  hashObject as hashWith,
  type ObjectType,
  type Oid,
  oidToHex,
} from "@fyrden/git-core";
import { describe, expect, it } from "vitest";
import {
  MAX_TAG_CHAIN,
  PEEL_READ_BUDGET,
  PeelBudgetExceeded,
  type PeelReader,
  peelAll,
  peelOid,
} from "../src/git/peel.js";
import { requestedProtocolVersion } from "../src/git/protocol.js";

describe("requestedProtocolVersion", () => {
  it.each([
    [undefined, 0],
    ["", 0],
    ["version=2", 2],
    ["version=1", 1],
    ["version=0", 0],
    ["object-format=sha1:version=2", 2],
    ["version=2:version=1", 2],
    ["version=1:version=2", 2],
    ["version=3", 0],
    ["version=02", 0],
    ["Version=2", 0],
    ["version=2 ", 0],
  ] as const)("%j asks for version %i", (header, version) => {
    expect(requestedProtocolVersion(header)).toBe(version);
  });
});

const hashObject = (type: ObjectType, body: Uint8Array) => hashWith(createSha1Hasher, type, body);

type Stored = { type: ObjectType; bytes: Uint8Array };

async function store(objects: Stored[]): Promise<{ oids: Oid[]; reader: PeelReader }> {
  const byHex = new Map<string, Stored>();
  const oids: Oid[] = [];
  for (const object of objects) {
    const oid = await hashObject(object.type, object.bytes);
    byHex.set(oidToHex(oid), object);
    oids.push(oid);
  }
  const reader: PeelReader = {
    readHeader: async (oid) => byHex.get(oidToHex(oid)),
    readObject: async (oid) => byHex.get(oidToHex(oid)),
  };
  return { oids, reader };
}

const tagOf = (object: Oid, type: ObjectType, name = "t"): Stored => ({
  type: "tag",
  bytes: encodeTag({
    object,
    type,
    name: new TextEncoder().encode(name),
    tagger: null,
    headers: [],
    message: new TextEncoder().encode("m\n"),
  }),
});

describe("peelOid", () => {
  it("peels a chain of tags to the first object declared as not a tag", async () => {
    const { oids } = await store([{ type: "blob", bytes: new TextEncoder().encode("x") }]);
    const blob = oids[0] as Oid;
    const inner = await store([tagOf(blob, "blob")]);
    const innerOid = inner.oids[0] as Oid;
    const outer = await store([
      { type: "blob", bytes: new TextEncoder().encode("x") },
      tagOf(blob, "blob"),
      tagOf(innerOid, "tag"),
    ]);
    expect(oidToHex((await peelOid(outer.reader, outer.oids[2] as Oid)) as Oid)).toBe(
      oidToHex(blob),
    );
    expect(await peelOid(outer.reader, blob)).toBeUndefined();
  });

  it("gives no value for a missing object, a missing tag in the chain or a broken tag", async () => {
    const missing = new Uint8Array(20).fill(7) as Oid;
    const { oids, reader } = await store([
      tagOf(missing, "tag"),
      { type: "tag", bytes: new TextEncoder().encode("not a tag\n") },
    ]);
    expect(await peelOid(reader, missing)).toBeUndefined();
    expect(await peelOid(reader, oids[0] as Oid)).toBeUndefined();
    expect(await peelOid(reader, oids[1] as Oid)).toBeUndefined();
  });

  it("does not follow a chain longer than the limit", async () => {
    const objects: Stored[] = [];
    let target = new Uint8Array(20).fill(1) as Oid;
    let type: ObjectType = "commit";
    for (let i = 0; i <= MAX_TAG_CHAIN; i++) {
      const tag = tagOf(target, type, `t${i}`);
      objects.push(tag);
      target = await hashObject("tag", tag.bytes);
      type = "tag";
    }
    const { oids, reader } = await store(objects);
    expect(await peelOid(reader, oids[MAX_TAG_CHAIN - 1] as Oid)).toBeDefined();
    expect(await peelOid(reader, oids[MAX_TAG_CHAIN] as Oid)).toBeUndefined();
  });
});

describe("peelAll", () => {
  it("never opens the reader when every oid is a known commit", async () => {
    let opened = 0;
    const peeled = await peelAll(
      [new Uint8Array(20).fill(1) as Oid],
      (list) => list.map(() => true),
      async () => {
        opened++;
        return undefined;
      },
      PEEL_READ_BUDGET,
    );
    expect(peeled.size).toBe(0);
    expect(opened).toBe(0);
  });

  it("opens the reader once and closes it", async () => {
    const { oids, reader } = await store([tagOf(new Uint8Array(20).fill(3) as Oid, "commit")]);
    let opened = 0;
    let closed = 0;
    const peeled = await peelAll(
      [oids[0] as Oid, oids[0] as Oid, new Uint8Array(20).fill(9) as Oid],
      (list) => list.map(() => false),
      async () => {
        opened++;
        return { reader, close: () => closed++ };
      },
      PEEL_READ_BUDGET,
    );
    expect([opened, closed, peeled.size]).toEqual([1, 1, 1]);
  });
});

describe("peelAll read budget", () => {
  async function counted(count: number) {
    const target = new Uint8Array(20).fill(3) as Oid;
    const { oids, reader } = await store(
      Array.from({ length: count }, (_, i) => tagOf(target, "commit", `t${i}`)),
    );
    let reads = 0;
    const counting: PeelReader = {
      readHeader: (oid) => {
        reads++;
        return reader.readHeader(oid);
      },
      readObject: (oid) => {
        reads++;
        return reader.readObject(oid);
      },
    };
    return { oids, open: async () => ({ reader: counting, close() {} }), reads: () => reads };
  }

  it("peels within the budget, two reads per annotated tag", async () => {
    const { oids, open, reads } = await counted(3);
    const peeled = await peelAll(oids, (list) => list.map(() => false), open, 6);
    expect([peeled.size, reads()]).toEqual([3, 6]);
  });

  it("stops at the budget, never reading past it, and says so", async () => {
    const { oids, open, reads } = await counted(4);
    await expect(peelAll(oids, (list) => list.map(() => false), open, 7)).rejects.toBeInstanceOf(
      PeelBudgetExceeded,
    );
    expect(reads()).toBe(7);
  });

  it("reads a tail shared by many tags' chains once", async () => {
    let target = new Uint8Array(20).fill(5) as Oid;
    let type: ObjectType = "commit";
    const objects: Stored[] = [];
    for (let i = 0; i < MAX_TAG_CHAIN - 1; i++) {
      const tag = tagOf(target, type, `tail${i}`);
      objects.push(tag);
      target = await hashObject("tag", tag.bytes);
      type = "tag";
    }
    const tailHead = target;
    const refCount = 100;
    for (let i = 0; i < refCount; i++) objects.push(tagOf(tailHead, "tag", `ref${i}`));
    const { oids, reader } = await store(objects);
    const refs = oids.slice(MAX_TAG_CHAIN - 1);
    let reads = 0;
    const counting: PeelReader = {
      readHeader: (oid) => {
        reads++;
        return reader.readHeader(oid);
      },
      readObject: (oid) => {
        reads++;
        return reader.readObject(oid);
      },
    };
    const peeled = await peelAll(
      refs,
      (list) => list.map(() => false),
      async () => ({ reader: counting, close() {} }),
      2 * refCount + MAX_TAG_CHAIN,
    );
    expect(peeled.size).toBe(refCount);
    expect(new Set([...peeled.values()].map(oidToHex))).toEqual(
      new Set([oidToHex(new Uint8Array(20).fill(5) as Oid)]),
    );
    expect(reads).toBe(2 * refCount + MAX_TAG_CHAIN - 1);
  });

  it("does not peel through a shared tail that the chain limit puts out of reach", async () => {
    let target = new Uint8Array(20).fill(6) as Oid;
    let type: ObjectType = "commit";
    const objects: Stored[] = [];
    for (let i = 0; i < MAX_TAG_CHAIN; i++) {
      const tag = tagOf(target, type, `deep${i}`);
      objects.push(tag);
      target = await hashObject("tag", tag.bytes);
      type = "tag";
    }
    objects.push(tagOf(target, "tag", "over"));
    const { oids, reader } = await store(objects);
    const atLimit = oids[MAX_TAG_CHAIN - 1] as Oid;
    const overLimit = oids[MAX_TAG_CHAIN] as Oid;
    const peeled = await peelAll(
      [atLimit, overLimit],
      (list) => list.map(() => false),
      async () => ({ reader, close() {} }),
      PEEL_READ_BUDGET,
    );
    expect(peeled.has(oidToHex(atLimit))).toBe(true);
    expect(peeled.has(oidToHex(overLimit))).toBe(false);
  });

  it("allows two reads for each ref a repository at its ref limit can hold, and one deepest chain", () => {
    expect(PEEL_READ_BUDGET).toBe(2 * 20_000 + MAX_TAG_CHAIN + 1);
  });
});
