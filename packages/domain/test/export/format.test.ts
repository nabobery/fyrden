import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { parseBoundedJson } from "../../src/export/format.js";

const MAX = 4096;
const notCanonical = {
  ok: false,
  error: { code: "invalid", message: expect.stringContaining("canonical") },
};

describe("parseBoundedJson", () => {
  it("parses any value written as JSON.stringify writes it", () => {
    fc.assert(
      fc.property(fc.jsonValue({ maxDepth: 3 }), (v) => {
        const text = JSON.stringify(v);
        expect(parseBoundedJson(text, MAX)).toEqual({ ok: true, value: JSON.parse(text) });
      }),
    );
  });

  it("refuses text that is not exactly JSON.stringify of its value", () => {
    for (const text of [
      '{"head":{"kind":"same","addedLater":1},"head":{"kind":"same"}}',
      '{"a":1,"a":1}',
      '{"a": 1}',
      ' {"a":1}',
      '{"a":1}\t',
      "[1, 2]",
      '{"\\u0061":1}',
      '{"a":"\\u0041"}',
      '{"a":"\\/"}',
    ])
      expect(parseBoundedJson(text, MAX), text).toMatchObject(notCanonical);
  });

  it("refuses a number not written in its shortest form", () => {
    for (const token of [
      "1.0",
      "1.0000000000000001",
      "1e0",
      "10E-1",
      "9007199254740993",
      "-0",
      "0.10",
    ])
      expect(parseBoundedJson(`{"number":${token}}`, MAX), token).toMatchObject(notCanonical);
  });

  it("refuses, not throws, a value the serializer cannot write back", () => {
    const stringify = JSON.stringify;
    JSON.stringify = (() => {
      throw new RangeError("Maximum call stack size exceeded");
    }) as typeof JSON.stringify;
    try {
      expect(parseBoundedJson("[[1]]", MAX)).toMatchObject(notCanonical);
    } finally {
      JSON.stringify = stringify;
    }
  });
});
