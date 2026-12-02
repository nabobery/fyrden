import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  type Bundle,
  BundleError,
  type BundleHeader,
  readBundle,
  writeBundle,
} from "../../src/bundle/bundle.js";
import type { Oid } from "../../src/object/oid.js";
import { bytes, EMPTY_PACK, OID_A, OID_C } from "./helpers.js";

const oid = fc
  .uint8Array({ minLength: 20, maxLength: 20 })
  .filter((b) => b.some((x) => x !== 0))
  .map((b) => b as Oid);

const component = fc
  .stringMatching(/^[a-zA-Z0-9_-][a-zA-Z0-9_.@{}é-]{0,11}$/)
  .filter(
    (c) => !c.includes("..") && !c.includes("@{") && !c.endsWith(".") && !c.endsWith(".lock"),
  );
const refname = fc.oneof(
  { weight: 1, arbitrary: fc.constant("HEAD") },
  {
    weight: 9,
    arbitrary: fc
      .array(component, { minLength: 1, maxLength: 4 })
      .map((parts) => `refs/${parts.join("/")}`),
  },
);

const comment = fc.option(
  fc.uint8Array({ maxLength: 40 }).map((b) => b.map((x) => (x === 0x0a ? 0x20 : x))),
  { nil: undefined },
);

const header: fc.Arbitrary<BundleHeader> = fc.record({
  version: fc.constantFrom(2 as const, 3 as const),
  prerequisites: fc.array(
    fc.record({ oid, comment }).map(({ oid, comment }) => (comment ? { oid, comment } : { oid })),
    { maxLength: 4 },
  ),
  references: fc.uniqueArray(fc.record({ oid, name: refname }), {
    minLength: 1,
    maxLength: 5,
    selector: (r) => r.name,
  }),
});

const pack = fc
  .uint8Array({ maxLength: 64 })
  .map((tail) => new Uint8Array([...bytes("PACK"), ...tail]));

const headerOf = (b: Bundle): BundleHeader => ({
  version: b.version,
  prerequisites: b.prerequisites,
  references: b.references,
});

describe("bundle round trip", () => {
  it("reads back what it writes", () => {
    fc.assert(
      fc.property(header, pack, (h, p) => {
        const written = writeBundle(h, p);
        const read = readBundle(written);
        expect(headerOf(read)).toEqual(h);
        expect(read.pack).toEqual(p);
        expect(read.packOffset + p.length).toBe(written.length);
      }),
    );
  });

  it("writes the same bytes for the same input", () => {
    fc.assert(
      fc.property(header, pack, (h, p) => {
        expect(writeBundle(h, p)).toEqual(writeBundle(structuredClone(h), p.slice()));
      }),
    );
  });
});

const SEEDS = [
  `# v2 git bundle\n${OID_C} refs/heads/main\n\n`,
  `# v2 git bundle\n-${OID_A} subject line\n-${OID_A}\n${OID_C} refs/heads/main\n${OID_C} HEAD\n\n`,
  `# v3 git bundle\n@object-format=sha1\n-${OID_A} x\n${OID_C} refs/tags/v1.0\n\n`,
].map((h) => new Uint8Array([...bytes(h), ...EMPTY_PACK]));

const mutated = fc
  .tuple(
    fc.constantFrom(...SEEDS),
    fc.nat(),
    fc.constantFrom("truncate", "overwrite", "insert", "delete"),
    fc.oneof(fc.integer({ min: 0, max: 255 }), fc.constantFrom(...bytes("\n -@#~^:?*[\\.\0\r/"))),
  )
  .map(([seed, at, edit, byte]) => {
    const i = at % (seed.length + 1);
    const out = [...seed];
    if (edit === "truncate") out.length = i;
    else if (edit === "overwrite") out[Math.min(i, seed.length - 1)] = byte;
    else if (edit === "insert") out.splice(i, 0, byte);
    else out.splice(i, 1);
    return new Uint8Array(out);
  });

describe("bundle header parser on malformed input", () => {
  it("either refuses with a BundleError or returns a header that round-trips", () => {
    fc.assert(
      fc.property(fc.oneof(mutated, fc.uint8Array({ maxLength: 200 })), (input) => {
        let read: Bundle;
        try {
          read = readBundle(input);
        } catch (error) {
          expect(error).toBeInstanceOf(BundleError);
          return;
        }
        expect(read.pack.byteOffset - input.byteOffset).toBe(read.packOffset);
        expect(headerOf(readBundle(writeBundle(headerOf(read), read.pack)))).toEqual(
          headerOf(read),
        );
      }),
      { numRuns: 2000 },
    );
  });

  it("refuses a forbidden byte anywhere in a ref name", () => {
    fc.assert(
      fc.property(
        refname.filter((n) => n !== "HEAD"),
        fc.nat(),
        fc.constantFrom(...bytes(" :?*[\\^~\t\x7f\x01")),
        (name, at, bad) => {
          const nameBytes = [...bytes(name)];
          nameBytes.splice(at % (nameBytes.length + 1), 0, bad);
          const input = new Uint8Array([
            ...bytes(`# v2 git bundle\n${OID_C} `),
            ...nameBytes,
            ...bytes("\n\n"),
            ...EMPTY_PACK,
          ]);
          expect(() => readBundle(input)).toThrow(expect.objectContaining({ code: "bad-refname" }));
        },
      ),
    );
  });
});
