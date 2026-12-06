import { describe, expect, it } from "vitest";
import { scanJs } from "../src/js-scan.js";

const withInterpolation = (text: string) => text.replaceAll("%{", "${");

function commentsOf(text: string, jsx = false): string[] {
  return scanJs(withInterpolation(text), { jsx }).comments.map(({ text: comment }) => comment);
}

describe("scanJs", () => {
  it("tells division from a regex literal", () => {
    expect(commentsOf("metrics. if() / 2 /* a */;")).toEqual(["/* a */"]);
    expect(commentsOf("metrics.return++ / 2 /* a */;")).toEqual(["/* a */"]);
    expect(commentsOf("[...await /[// a]/.exec(s)];")).toEqual([]);
    expect(commentsOf("const q = { a: 1 } / 2 /* a */;")).toEqual(["/* a */"]);
    expect(commentsOf("const q = divisor! / 2 /* a */;")).toEqual(["/* a */"]);
    expect(commentsOf("if (x) {}\n/[// a]/.test(s);")).toEqual([]);
    expect(commentsOf("const f = () => {}\n/[// a]/.test(s);")).toEqual([]);
    expect(commentsOf("if (!/[// a]/.test(s)) {}")).toEqual([]);
  });

  it("rolls a speculative JSX element back without repeating its comments", () => {
    expect(commentsOf("const f = <T /* one */ extends object>(x: T) => x;", true)).toEqual([
      "/* one */",
    ]);
    expect(commentsOf("const a = <Input</* t */ Value> />;", true)).toEqual(["/* t */"]);
    expect(commentsOf("const a = <Input<{ value: string }>>// text</Input>;", true)).toEqual([]);
  });

  it("finishes a file of many generic signatures that are not elements", () => {
    const text = `${Array.from({ length: 5000 }, (_, k) => `type Fn${k} = <T>(x: T) => T;`).join("\n")}\n// end`;
    expect(scanJs(text, { jsx: true }).comments.map(({ text: comment }) => comment)).toEqual([
      "// end",
    ]);
  });

  it("emits no closing token for a delimiter the source never closes", () => {
    const template = scanJs(withInterpolation("`a%{b"));
    expect(template.tokens.map(({ value }) => value)).toEqual(["`", "{", "b"]);
    const element = scanJs("const a = <div>{x", { jsx: true });
    expect(element.tokens.some(({ kind }) => kind === "jsx")).toBe(false);
  });
});
