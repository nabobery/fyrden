import { describe, expect, it } from "vitest";
import { shellWord, vhsString } from "../src/vhs.js";

describe("vhsString", () => {
  it("uses double quotes when it can", () => {
    expect(vhsString("node mcp-session.ts")).toBe('"node mcp-session.ts"');
  });

  it("switches delimiter around quotes in the text", () => {
    expect(vhsString(`cd "/a b"`)).toBe(`'cd "/a b"'`);
    expect(vhsString(`export PS1='> ' && say "hi"`)).toBe("`export PS1='> ' && say \"hi\"`");
  });

  it("refuses text no delimiter can hold, and newlines", () => {
    expect(() => vhsString(`"'\``)).toThrow(/no VHS delimiter/);
    expect(() => vhsString("a\nb")).toThrow(/one line/);
  });
});

describe("shellWord", () => {
  it("single-quotes and escapes single quotes", () => {
    expect(shellWord("/a b")).toBe("'/a b'");
    expect(shellWord("it's")).toBe(`'it'\\''s'`);
  });
});
