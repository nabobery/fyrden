import { describe, expect, it } from "vitest";
import { redacted, shellWord, vhsString } from "../src/vhs.js";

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

describe("redacted", () => {
  it("hides every occurrence of each secret, and nothing else", () => {
    const output = "Env AGENT_TOKEN fyrden_pat_abc\n> node session.ts\nfyrden_pat_abc refused";
    expect(redacted(output, ["fyrden_pat_abc", ""])).toBe(
      "Env AGENT_TOKEN [redacted]\n> node session.ts\n[redacted] refused",
    );
  });
});
