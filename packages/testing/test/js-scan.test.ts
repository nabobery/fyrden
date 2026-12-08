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
    expect(commentsOf("const half = of / 2 /* a */;")).toEqual(["/* a */"]);
    expect(commentsOf("for (const x of /[// a]/.exec(s)) {}")).toEqual([]);
    expect(commentsOf("const of = 8; if (of / 2 /* a */) {}")).toEqual(["/* a */"]);
    expect(commentsOf("while (of / 2 /* a */) {}")).toEqual(["/* a */"]);
    expect(commentsOf("for (let i = 0; of / 2 /* a */; i++) {}")).toEqual(["/* a */"]);
    expect(commentsOf("for (const x of f(of / 2 /* a */)) {}")).toEqual(["/* a */"]);
    expect(commentsOf("for (let i = of / 2 /* a */; i < 3; i++) {}")).toEqual(["/* a */"]);
    expect(commentsOf("for (of / 2 /* a */; ;) {}")).toEqual(["/* a */"]);
    expect(commentsOf("for (let a = 1, b = of / 2 /* a */; ;) {}")).toEqual(["/* a */"]);
    expect(commentsOf("for (let of of /[// a]/.exec(s)) {}")).toEqual([]);
    for (const target of ["x", "{ a }", "[a]", "a.b"]) {
      expect(commentsOf(`for (${target} of /[// a]/.exec(s)) {}`)).toEqual([]);
    }
    for (const division of [
      "for (let i = await of / 2 /* a */; i < 3; i++) {}",
      "for (await of / 2 /* a */; ;) {}",
      "for (typeof of / 2 /* a */; ;) {}",
      "for (const { a = await of / 2 /* a */ } of xs) {}",
      "for (const [a = await of / 2 /* a */] of xs) {}",
      "for (const x of of / 2 /* a */) {}",
    ]) {
      expect(commentsOf(division)).toEqual(["/* a */"]);
    }
    for (const head of [
      "let await",
      "a.await",
      "of",
      "const { a = 1 }",
      "const [a = 1]",
      "await (const x",
    ]) {
      const loop = head.startsWith("await") ? `for ${head}` : `for (${head}`;
      expect(commentsOf(`${loop} of /[// a]/.exec(s)) {}`)).toEqual([]);
    }
    expect(commentsOf("const n = function () {} / 2 /* a */;")).toEqual(["/* a */"]);
    expect(commentsOf("const n = function (): number {} / 2 /* a */;")).toEqual(["/* a */"]);
    expect(commentsOf("function f() {}\n/[// a]/.test(s);")).toEqual([]);
  });

  it("rolls a speculative JSX element back without repeating its comments", () => {
    expect(commentsOf("const f = <T /* one */ extends object>(x: T) => x;", true)).toEqual([
      "/* one */",
    ]);
    expect(commentsOf("const a = <Input</* t */ Value> />;", true)).toEqual(["/* t */"]);
    expect(commentsOf("const a = <Input<{ value: string }>>// text</Input>;", true)).toEqual([]);
    expect(
      commentsOf("const a = <Input<{ value: string; id: string }>>// text</Input>;", true),
    ).toEqual([]);
    expect(commentsOf("const f = <T,>(x: T) => x; // one", true)).toEqual(["// one"]);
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
