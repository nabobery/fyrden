import { describe, expect, it } from "vitest";
import {
  BundleError,
  type BundleHeader,
  encodeBundleHeader,
  missingPrerequisites,
  readBundle,
  writeBundle,
} from "../../src/bundle/bundle.js";
import { oidFromHex, oidToHex } from "../../src/object/oid.js";
import { bytes, EMPTY_PACK, OID_A, OID_B, OID_C, text } from "./helpers.js";

const header = (lines: string[], pack: Uint8Array = EMPTY_PACK) =>
  new Uint8Array([...bytes(`${lines.join("\n")}\n\n`), ...pack]);

const codeOf = (input: Uint8Array): string | undefined => {
  try {
    readBundle(input);
    return undefined;
  } catch (error) {
    if (!(error instanceof BundleError)) throw error;
    return error.code;
  }
};

describe("readBundle", () => {
  it("reads a v2 bundle: prerequisites, references and the pack in place", () => {
    const input = header([
      "# v2 git bundle",
      `-${OID_A} second commit`,
      `-${OID_B}`,
      `${OID_C} refs/heads/main`,
      `${OID_A} HEAD`,
    ]);
    const bundle = readBundle(input);
    expect(bundle.version).toBe(2);
    expect(
      bundle.prerequisites.map((p) => [oidToHex(p.oid), p.comment && text(p.comment)]),
    ).toEqual([
      [OID_A, "second commit"],
      [OID_B, undefined],
    ]);
    expect(bundle.references.map((r) => [oidToHex(r.oid), r.name])).toEqual([
      [OID_C, "refs/heads/main"],
      [OID_A, "HEAD"],
    ]);
    expect(bundle.packOffset).toBe(input.length - EMPTY_PACK.length);
    expect(bundle.pack).toEqual(EMPTY_PACK);
    expect(bundle.pack.buffer).toBe(input.buffer);
    expect(bundle.pack.byteOffset).toBe(bundle.packOffset);
  });

  it("keeps an empty comment apart from no comment", () => {
    const bundle = readBundle(header(["# v2 git bundle", `-${OID_A} `, `${OID_C} refs/heads/a`]));
    expect(bundle.prerequisites[0]?.comment).toEqual(new Uint8Array());
  });

  it("reads a v3 bundle with and without @object-format=sha1", () => {
    for (const caps of [["@object-format=sha1"], []]) {
      const bundle = readBundle(header(["# v3 git bundle", ...caps, `${OID_C} refs/tags/v1`]));
      expect(bundle.version).toBe(3);
      expect(bundle.references.map((r) => r.name)).toEqual(["refs/tags/v1"]);
    }
  });

  it("accepts upper-case hex object ids, as git does", () => {
    const bundle = readBundle(header(["# v2 git bundle", `${OID_C.toUpperCase()} refs/heads/a`]));
    expect(bundle.references[0]?.oid).toEqual(oidFromHex(OID_C));
  });

  it("reads a non-ASCII UTF-8 ref name", () => {
    const bundle = readBundle(header(["# v2 git bundle", `${OID_C} refs/heads/été`]));
    expect(bundle.references[0]?.name).toBe("refs/heads/été");
  });

  it.each<[string, string[], string]>([
    ["no signature", ["", `${OID_C} refs/heads/a`], "bad-signature"],
    ["an unknown version", ["# v4 git bundle", `${OID_C} refs/heads/a`], "bad-signature"],
    [
      "sha256",
      ["# v3 git bundle", "@object-format=sha256", `${OID_C} refs/heads/a`],
      "unsupported-capability",
    ],
    [
      "@filter",
      ["# v3 git bundle", "@filter=blob:none", `${OID_C} refs/heads/a`],
      "unsupported-capability",
    ],
    [
      "an unknown capability",
      ["# v3 git bundle", "@future", `${OID_C} refs/heads/a`],
      "unsupported-capability",
    ],
    [
      "object-format without a value",
      ["# v3 git bundle", "@object-format", `${OID_C} refs/heads/a`],
      "unsupported-capability",
    ],
    [
      "a capability in a v2 bundle",
      ["# v2 git bundle", "@object-format=sha1", `${OID_C} refs/heads/a`],
      "bad-reference",
    ],
    [
      "a capability after a reference",
      ["# v3 git bundle", `${OID_C} refs/heads/a`, "@object-format=sha1"],
      "bad-line-order",
    ],
    [
      "a short prerequisite id",
      ["# v2 git bundle", `-${OID_A.slice(1)}`, `${OID_C} refs/heads/a`],
      "bad-prerequisite",
    ],
    [
      "a non-hex prerequisite id",
      ["# v2 git bundle", `-${"g".repeat(40)}`, `${OID_C} refs/heads/a`],
      "bad-prerequisite",
    ],
    [
      "a prerequisite id followed by text",
      ["# v2 git bundle", `-${OID_A}x`, `${OID_C} refs/heads/a`],
      "bad-prerequisite",
    ],
    [
      "a zero prerequisite id",
      ["# v2 git bundle", `-${"0".repeat(40)}`, `${OID_C} refs/heads/a`],
      "bad-prerequisite",
    ],
    ["a reference without a name", ["# v2 git bundle", OID_C], "bad-reference"],
    ["a reference with an empty name", ["# v2 git bundle", `${OID_C} `], "bad-reference"],
    [
      "a reference separated by a tab",
      ["# v2 git bundle", `${OID_C}\trefs/heads/a`],
      "bad-reference",
    ],
    ["a zero reference id", ["# v2 git bundle", `${"0".repeat(40)} refs/heads/a`], "bad-reference"],
    ["an invalid ref name", ["# v2 git bundle", `${OID_C} refs/heads/a..b`], "bad-refname"],
    ["a one-level ref name other than HEAD", ["# v2 git bundle", `${OID_C} main`], "bad-refname"],
    ["a ref name outside refs/", ["# v2 git bundle", `${OID_C} heads/main`], "bad-refname"],
    [
      "a capability after a prerequisite",
      ["# v3 git bundle", `-${OID_A}`, "@object-format=sha1", `${OID_C} refs/heads/a`],
      "bad-line-order",
    ],
    ...["constructor", "__proto__", "toString", "hasOwnProperty"].map(
      (key): [string, string[], string] => [
        `the signature ${key}`,
        [key, `${OID_C} refs/heads/a`],
        "bad-signature",
      ],
    ),
    [
      "a ref name with a trailing CR",
      ["# v2 git bundle", `${OID_C} refs/heads/a\r`],
      "bad-refname",
    ],
    [
      "a duplicate ref name",
      ["# v2 git bundle", `${OID_C} refs/heads/a`, `${OID_A} refs/heads/a`],
      "duplicate-reference",
    ],
    ["no references", ["# v2 git bundle", `-${OID_A}`], "no-references"],
  ])("refuses %s", (_, lines, code) => {
    expect(codeOf(header(lines))).toBe(code);
  });

  it("reports the header line at fault", () => {
    const input = header(["# v2 git bundle", `-${OID_A}`, `${OID_C} refs/heads/a`, `${OID_C} x`]);
    expect(() => readBundle(input)).toThrow(
      expect.objectContaining({
        line: 4,
        message: "bad-refname on line 4: ref name is neither HEAD nor under refs/",
      }),
    );
    expect(() => readBundle(header(["# v2 git bundle"]))).toThrow(
      expect.objectContaining({
        line: undefined,
        message: "no-references: the bundle names no refs",
      }),
    );
  });

  it("refuses a prerequisite after a reference", () => {
    for (const signature of ["# v2 git bundle", "# v3 git bundle"]) {
      const input = header([signature, `${OID_C} refs/heads/a`, `-${OID_A}`]);
      expect(() => readBundle(input)).toThrow(
        expect.objectContaining({ code: "bad-line-order", line: 3 }),
      );
    }
  });

  it("accepts @object-format=sha1 named twice, as git does", () => {
    const bundle = readBundle(
      header(["# v3 git bundle", "@object-format=sha1", "@object-format=sha1", `${OID_C} HEAD`]),
    );
    expect(bundle.version).toBe(3);
  });

  it.each<[string, string[], string, number]>([
    ["signature", [`# v2 git bundle${"x".repeat(1 << 20)}`], "bad-signature", 1],
    [
      "capability",
      ["# v3 git bundle", `@object-format=sha1${"x".repeat(1 << 20)}`],
      "unsupported-capability",
      2,
    ],
  ])(
    "refuses a long %s line that starts with the valid token, with a short message",
    (_, lines, code, line) => {
      let caught: unknown;
      try {
        readBundle(header([...lines, `${OID_C} HEAD`]));
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(BundleError);
      expect(caught).toMatchObject({ code, line });
      expect((caught as Error).message.length).toBeLessThan(200);
    },
  );

  it("refuses a byte order mark before HEAD", () => {
    expect(codeOf(header(["# v2 git bundle", `${OID_C} \uFEFFHEAD`]))).toBe("bad-refname");
  });

  it("keeps a byte order mark at the start of a ref name component", () => {
    const name = "refs/heads/\uFEFFx";
    const bundle = readBundle(header(["# v2 git bundle", `${OID_C} ${name}`]));
    expect(bundle.references[0]?.name).toBe(name);
  });

  it("copies a comment out of the input, even a Buffer whose slice is a view", () => {
    const input = Buffer.from(
      header(["# v2 git bundle", `-${OID_A} note`, `${OID_C} refs/heads/a`]),
    );
    const comment = readBundle(input).prerequisites[0]?.comment;
    input.fill(0);
    expect(text(comment ?? new Uint8Array())).toBe("note");
  });

  it("refuses a ref name that is not UTF-8", () => {
    const input = new Uint8Array([
      ...bytes(`# v2 git bundle\n${OID_C} refs/heads/`),
      0xff,
      ...bytes("\n\n"),
      ...EMPTY_PACK,
    ]);
    expect(() => readBundle(input)).toThrow(
      expect.objectContaining({
        code: "bad-refname",
        message: "bad-refname on line 2: ref name is not UTF-8",
      }),
    );
  });

  it("refuses a header that ends before its blank line", () => {
    expect(codeOf(bytes(`# v2 git bundle\n${OID_C} refs/heads/a\n`))).toBe("truncated-header");
    expect(codeOf(bytes(`# v2 git bundle\n${OID_C} refs/heads/a`))).toBe("truncated-header");
    expect(codeOf(new Uint8Array())).toBe("truncated-header");
  });

  it("refuses a pack that does not start with PACK", () => {
    expect(codeOf(header(["# v2 git bundle", `${OID_C} refs/heads/a`], bytes("JUNK")))).toBe(
      "bad-pack",
    );
    expect(codeOf(header(["# v2 git bundle", `${OID_C} refs/heads/a`], bytes("PAC")))).toBe(
      "bad-pack",
    );
    expect(codeOf(header(["# v2 git bundle", `${OID_C} refs/heads/a`], new Uint8Array()))).toBe(
      "bad-pack",
    );
  });
});

describe("writeBundle", () => {
  const sample: BundleHeader = {
    version: 2,
    prerequisites: [{ oid: oidFromHex(OID_A), comment: bytes("base") }, { oid: oidFromHex(OID_B) }],
    references: [
      { oid: oidFromHex(OID_C), name: "refs/heads/main" },
      { oid: oidFromHex(OID_C), name: "HEAD" },
    ],
  };

  it("writes the v2 header git writes, then the pack", () => {
    expect(text(writeBundle(sample, EMPTY_PACK))).toBe(
      `# v2 git bundle\n-${OID_A} base\n-${OID_B}\n${OID_C} refs/heads/main\n${OID_C} HEAD\n\n${text(EMPTY_PACK)}`,
    );
  });

  it("writes a v3 header with @object-format=sha1", () => {
    expect(text(encodeBundleHeader({ ...sample, version: 3, prerequisites: [] }))).toBe(
      `# v3 git bundle\n@object-format=sha1\n${OID_C} refs/heads/main\n${OID_C} HEAD\n\n`,
    );
  });

  it("is the header followed by the pack", () => {
    const header = encodeBundleHeader(sample);
    expect(writeBundle(sample, EMPTY_PACK)).toEqual(new Uint8Array([...header, ...EMPTY_PACK]));
  });

  it.each<[string, BundleHeader, string]>([
    ["no references", { ...sample, references: [] }, "no-references"],
    [
      "a duplicate ref name",
      { ...sample, references: [...sample.references, { oid: oidFromHex(OID_A), name: "HEAD" }] },
      "duplicate-reference",
    ],
    [
      "an invalid ref name",
      { ...sample, references: [{ oid: oidFromHex(OID_A), name: "refs/heads/a b" }] },
      "bad-refname",
    ],
    [
      "a ref name with a newline",
      { ...sample, references: [{ oid: oidFromHex(OID_A), name: "refs/heads/a\nb" }] },
      "bad-refname",
    ],
    [
      "a comment with a newline",
      { ...sample, prerequisites: [{ oid: oidFromHex(OID_A), comment: bytes("a\nb") }] },
      "bad-prerequisite",
    ],
    [
      "a zero prerequisite",
      { ...sample, prerequisites: [{ oid: oidFromHex("0".repeat(40)) }] },
      "bad-prerequisite",
    ],
    [
      "a zero reference",
      { ...sample, references: [{ oid: oidFromHex("0".repeat(40)), name: "HEAD" }] },
      "bad-reference",
    ],
    [
      "an object id of the wrong length",
      {
        ...sample,
        references: [{ oid: new Uint8Array(19).fill(1) as never, name: "HEAD" }],
      },
      "bad-reference",
    ],
    ["an unknown version", { ...sample, version: 4 as never }, "bad-signature"],
    ["the version constructor", { ...sample, version: "constructor" as never }, "bad-signature"],
    [
      "a ref name outside refs/",
      { ...sample, references: [{ oid: oidFromHex(OID_A), name: "heads/main" }] },
      "bad-refname",
    ],
    [
      "a ref name with a lone surrogate",
      { ...sample, references: [{ oid: oidFromHex(OID_A), name: "refs/heads/\uD800" }] },
      "bad-refname",
    ],
  ])("refuses %s", (_, input, code) => {
    expect(() => encodeBundleHeader(input)).toThrow(expect.objectContaining({ code }));
  });

  it("refuses a pack that does not start with PACK", () => {
    expect(() => writeBundle(sample, bytes("JUNK"))).toThrow(
      expect.objectContaining({ code: "bad-pack" }),
    );
  });
});

describe("missingPrerequisites", () => {
  const prerequisites = [OID_A, OID_B, OID_C].map((hex) => ({ oid: oidFromHex(hex) }));

  it("lists the prerequisites the store does not have, in order", async () => {
    const have = new Set([OID_B]);
    const missing = await missingPrerequisites(prerequisites, (oid) => have.has(oidToHex(oid)));
    expect(missing.map(oidToHex)).toEqual([OID_A, OID_C]);
  });

  it("awaits an asynchronous lookup", async () => {
    const missing = await missingPrerequisites(
      prerequisites,
      async (oid) => oidToHex(oid) !== OID_C,
    );
    expect(missing.map(oidToHex)).toEqual([OID_C]);
  });

  it("is empty with no prerequisites", async () => {
    expect(await missingPrerequisites([], () => false)).toEqual([]);
  });
});
