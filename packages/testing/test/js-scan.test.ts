import { isExpressionStatement, SyntaxKind } from "typescript/unstable/ast";
import { afterAll, describe, expect, it } from "vitest";
import {
  createSourceParser,
  type JsScan,
  scanSource,
  withoutTypeWrappers,
} from "../src/js-scan.js";

const withInterpolation = (text: string) => text.replaceAll("%{", "${");

const parser = createSourceParser();
afterAll(() => parser.close());

function scan(text: string, path = "probe.ts"): JsScan {
  const [parsed] = parser.parse([{ path, text: withInterpolation(text) }]);
  if (parsed === undefined) throw new Error(`no parse for ${path}`);
  return scanSource(parsed);
}

function commentsOf(text: string, jsx = false): string[] {
  return scan(text, jsx ? "probe.tsx" : "probe.ts").comments.map(({ text: comment }) => comment);
}

function tokensOf(text: string, path = "probe.ts"): string[] {
  return scan(text, path).tokens.map(({ kind, value }) => `${kind}:${value}`);
}

describe("createSourceParser", () => {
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

  it("reads comments inside type arguments of a TSX element once", () => {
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
    expect(commentsOf(text, true)).toEqual(["// end"]);
  });

  it("reads Unicode identifiers and JSX text after export default", () => {
    expect(commentsOf("const café = 8; const half = café / 2 /* a */;")).toEqual(["/* a */"]);
    expect(commentsOf("export default <span>https://example.com/a</span>;", true)).toEqual([]);
    expect(commentsOf("export default <p> // a {/* b */}</p>;", true)).toEqual(["/* b */"]);
  });

  it("splits punctuation into characters and keeps literals whole", () => {
    expect(tokensOf("a?.b => c === 'x\\n';")).toEqual([
      "ident:a",
      "punct:?",
      "punct:.",
      "ident:b",
      "punct:=",
      "punct:>",
      "ident:c",
      "punct:=",
      "punct:=",
      "punct:=",
      "string:x\n",
      "punct:;",
    ]);
    expect(tokensOf("class A { #b = /c/g; }")).toEqual([
      "ident:class",
      "ident:A",
      "punct:{",
      "punct:#",
      "ident:b",
      "punct:=",
      "regex:/c/g",
      "punct:;",
      "punct:}",
    ]);
    expect(tokensOf("<a href='x'>y</a>", "probe.tsx")).toEqual([
      "punct:<",
      "punct:=",
      "string:x",
      "punct:>",
      "punct:<",
      "punct:/",
      "punct:>",
    ]);
  });

  it("emits no token for an intrinsic JSX tag name, but keeps a component or member tag as code", () => {
    expect(
      tokensOf(
        "<setTimeout><my-timer /><svg:setInterval /></setTimeout>; <Timer.Wait>{setImmediate}</Timer.Wait>; <timers.wait />",
        "probe.tsx",
      ),
    ).toEqual([
      "punct:<",
      "punct:>",
      "punct:<",
      "punct:/",
      "punct:>",
      "punct:<",
      "punct:/",
      "punct:>",
      "punct:<",
      "punct:/",
      "punct:>",
      "punct:;",
      "punct:<",
      "ident:Timer",
      "punct:.",
      "ident:Wait",
      "punct:>",
      "punct:{",
      "ident:setImmediate",
      "punct:}",
      "punct:<",
      "punct:/",
      "ident:Timer",
      "punct:.",
      "ident:Wait",
      "punct:>",
      "punct:;",
      "punct:<",
      "ident:timers",
      "punct:.",
      "ident:wait",
      "punct:/",
      "punct:>",
    ]);
  });

  it("emits no token for a JSX attribute name, but scans its value as code", () => {
    expect(
      tokensOf("<X setTimeout data-set-interval='a' xlink:href={go(1)} {...rest} />", "probe.tsx"),
    ).toEqual([
      "punct:<",
      "ident:X",
      "punct:=",
      "string:a",
      "punct:=",
      "punct:{",
      "ident:go",
      "punct:(",
      "number:1",
      "punct:)",
      "punct:}",
      "punct:{",
      "punct:.",
      "punct:.",
      "punct:.",
      "ident:rest",
      "punct:}",
      "punct:/",
      "punct:>",
    ]);
  });

  it("marks template substitutions and emits no closing token the source never wrote", () => {
    expect(tokensOf("`a%{b}c%{d}e`; `f`;")).toEqual([
      "punct:`",
      "punct:{",
      "ident:b",
      "punct:}",
      "punct:{",
      "ident:d",
      "punct:}",
      "punct:`",
      "punct:;",
      "string:f",
      "punct:;",
    ]);
    expect(tokensOf("`a%{b")).toEqual(["punct:`", "punct:{", "ident:b"]);
  });

  it("skips a shebang line", () => {
    expect(tokensOf("#!/usr/bin/env node\n// a\nx;", "probe.mjs")).toEqual(["ident:x", "punct:;"]);
    expect(commentsOf("#!/usr/bin/env node\n// a\nx;")).toEqual(["// a"]);
  });

  it("parses numeric literals whose value is longer than the source before them", () => {
    expect(tokensOf("const total = 1e20;")).toEqual([
      "ident:const",
      "ident:total",
      "punct:=",
      "number:1e20",
      "punct:;",
    ]);
    expect(tokensOf(".5.toString();")).toEqual([
      "number:.5",
      "punct:.",
      "ident:toString",
      "punct:(",
      "punct:)",
      "punct:;",
    ]);
  });

  it("recovers from unterminated templates and dropped strings", () => {
    expect(tokensOf("`a%{b}tail")).toEqual(["punct:`", "punct:{", "ident:b", "punct:}"]);
    expect(tokensOf('import { "name"')).toEqual(["ident:import", "punct:{", "string:name"]);
  });

  it("keeps sources whose paths differ only in case apart", () => {
    const parsed = parser.parse([
      { path: "a/p.ts", text: "// lower" },
      { path: "a/P.ts", text: "// upper" },
    ]);
    expect(parsed.map((source) => scanSource(source).comments.map(({ text }) => text))).toEqual([
      ["// lower"],
      ["// upper"],
    ]);
  });

  it("parses many sources in one batch, each by its own extension", () => {
    const parsed = parser.parse([
      { path: "a/one.ts", text: "const x = <T>(y: T) => y; // ts" },
      { path: "b/two.tsx", text: "const x = <p>// text</p>; // tsx" },
      { path: "c/three.mjs", text: "export const x = 1 / 2 / 3; // mjs" },
    ]);
    expect(
      parsed.map((source) => [source.path, scanSource(source).comments.map(({ text }) => text)]),
    ).toEqual([
      ["a/one.ts", ["// ts"]],
      ["b/two.tsx", ["// tsx"]],
      ["c/three.mjs", ["// mjs"]],
    ]);
  });
});

describe("withoutTypeWrappers", () => {
  it("strips parentheses and type-only wrappers, but not a wrapper inside the expression", () => {
    const [parsed] = parser.parse([
      { path: "probe.ts", text: "((<T>value as U) satisfies V)!;\n(value);\nvalue!.x;\n" },
    ]);
    const kinds = parsed?.ast.statements.map((statement) =>
      isExpressionStatement(statement) ? withoutTypeWrappers(statement.expression).kind : null,
    );
    expect(kinds).toEqual([
      SyntaxKind.Identifier,
      SyntaxKind.Identifier,
      SyntaxKind.PropertyAccessExpression,
    ]);
  });
});
