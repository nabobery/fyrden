// A changed file's Viewed mark: kept in the browser for one head of one pull request, so it
// outlasts the page and never says a file was viewed at a head it was not.

import { describe, expect, it } from "vitest";
import { keepViewed, readViewed, viewedScope } from "../app/components/diff/viewed.js";

function memory() {
  const kept = new Map<string, string>();
  return {
    kept,
    storage: () => ({
      getItem: (key: string) => kept.get(key) ?? null,
      setItem: (key: string, value: string) => void kept.set(key, value),
      removeItem: (key: string) => void kept.delete(key),
    }),
  };
}

const HEAD = "b".repeat(40);
const files = ["a.ts", "src/a.ts", "src/b.ts"];
const scope = viewedScope("ada", "demo", 7, HEAD);

describe("viewed marks", () => {
  it("are read back until dropped, each file's alone", () => {
    const { kept, storage } = memory();
    keepViewed(storage, scope, "src/a.ts", true);
    keepViewed(storage, scope, "src/b.ts", true);
    expect(readViewed(storage, scope, files)).toEqual(new Set(["src/a.ts", "src/b.ts"]));
    keepViewed(storage, scope, "src/a.ts", false);
    expect(readViewed(storage, scope, files)).toEqual(new Set(["src/b.ts"]));
    expect([...kept.keys()]).toEqual([`fyrden.viewed:ada/demo/7/${HEAD}/src/b.ts`]);
  });

  it("belong to one repository, pull request and head", () => {
    const { storage } = memory();
    for (const file of files) keepViewed(storage, scope, file, true);
    for (const other of [
      viewedScope("bo", "demo", 7, HEAD),
      viewedScope("ada", "demo2", 7, HEAD),
      viewedScope("ada", "demo", 70, HEAD),
      viewedScope("ada", "demo", 7, "c".repeat(40)),
    ])
      expect(readViewed(storage, other, files), other).toEqual(new Set());
  });

  it("are none, without failing the page, where the browser refuses storage", () => {
    const refused = () => {
      throw new Error("SecurityError");
    };
    expect(readViewed(refused, scope, files)).toEqual(new Set());
    expect(() => keepViewed(refused, scope, "a.ts", true)).not.toThrow();
  });
});
