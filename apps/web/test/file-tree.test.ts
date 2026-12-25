import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { fileTree, nameParts, type TreeNode } from "../app/components/file-tree.js";

type File = { filename: string };
const treeOf = (...names: string[]) => fileTree(names.map((filename) => ({ filename })));
const outline = (nodes: readonly TreeNode<File>[]): unknown[] =>
  nodes.map((n) => ("file" in n ? `${n.name}#${n.index}` : [n.name, ...outline(n.children)]));

describe("the changed files' tree", () => {
  it("nests files under their folders", () => {
    expect(outline(treeOf("a.ts", "src/a.ts", "src/lib/b.ts", "src/lib/c.ts", "z"))).toEqual([
      "a.ts#0",
      ["src", "a.ts#1", ["lib", "b.ts#2", "c.ts#3"]],
      "z#4",
    ]);
    expect(treeOf()).toEqual([]);
  });

  it("makes one row of folders that hold only another", () => {
    expect(outline(treeOf("a/b/c/one", "a/b/d/e/two"))).toEqual([
      ["a/b", ["c", "one#0"], ["d/e", "two#1"]],
    ]);
  });

  it("keeps apart a file and a folder of one name, and names like Object's own", () => {
    expect(outline(treeOf("a", "a/b", "constructor/x", "__proto__/y"))).toEqual([
      "a#0",
      ["a", "b#1"],
      ["constructor", "x#2"],
      ["__proto__", "y#3"],
    ]);
  });

  it("holds every file once, never nested deeper than there are files", () => {
    const part = fc.constantFrom("a", "b", " ", "c.ts");
    const path = fc.array(part, { minLength: 1, maxLength: 40 }).map((parts) => parts.join("/"));
    fc.assert(
      fc.property(fc.uniqueArray(path, { maxLength: 12 }), (names) => {
        const seen: [string, number][] = [];
        const walk = (nodes: readonly TreeNode<File>[], at: string, depth: number) => {
          expect(depth).toBeLessThanOrEqual(names.length);
          for (const n of nodes) {
            if ("file" in n) {
              expect(at + n.name).toBe(n.file.filename);
              seen.push([n.file.filename, n.index]);
            } else walk(n.children, `${at}${n.name}/`, depth + 1);
          }
        };
        walk(treeOf(...names), "", 0);
        expect(seen.sort((a, b) => a[1] - b[1])).toEqual(names.map((n, i) => [n, i]));
      }),
    );
  });

  it("cuts a name between whole characters, keeping its last eight", () => {
    expect(nameParts("a.ts")).toEqual(["", "a.ts"]);
    expect(nameParts(".gitignore")).toEqual([".g", "itignore"]);
    expect(nameParts("a\u{1f600}1234.ts")).toEqual(["a", "\u{1f600}1234.ts"]);
    expect(nameParts("abe\u0301menu.md")).toEqual(["ab", "e\u0301menu.md"]);
    fc.assert(
      fc.property(fc.string({ unit: "grapheme" }), (name) => {
        const [start, end] = nameParts(name);
        expect(start + end).toBe(name);
        expect(start.isWellFormed() && end.isWellFormed()).toBe(name.isWellFormed());
      }),
    );
  });
});
