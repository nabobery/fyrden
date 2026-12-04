import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { parseBoundedJson } from "../../src/export/format.js";

const MAX = 1024;

describe("parseBoundedJson", () => {
  it("parses every safe integer written as JSON.stringify writes it", () => {
    fc.assert(
      fc.property(fc.maxSafeInteger(), (n) => {
        expect(parseBoundedJson(JSON.stringify({ n }), MAX)).toEqual({ ok: true, value: { n } });
      }),
    );
  });

  it("refuses a number token that is not the shortest spelling of its value", () => {
    for (const token of [
      "1.0000000000000001",
      "1.0",
      "1e0",
      "10E-1",
      "9007199254740993",
      "-0",
      "0.10",
    ])
      expect(parseBoundedJson(`{"number":${token}}`, MAX)).toMatchObject({
        ok: false,
        error: { code: "invalid" },
      });
  });

  it("refuses every number when the runtime does not give the parser its source text", () => {
    const parse = JSON.parse;
    JSON.parse = ((text: string, reviver?: (key: string, value: unknown) => unknown) =>
      parse(text, reviver && ((key, value) => reviver(key, value)))) as typeof JSON.parse;
    try {
      expect(parseBoundedJson('{"number":1}', MAX)).toMatchObject({
        ok: false,
        error: { code: "invalid" },
      });
    } finally {
      JSON.parse = parse;
    }
  });
});
