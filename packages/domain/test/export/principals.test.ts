import { describe, expect, it } from "vitest";
import { MAX_LINE_BYTES, utf8Length } from "../../src/export/format.js";
import { externalAuthorId } from "../../src/export/id-map.js";
import { PrincipalCatalog } from "../../src/export/validate.js";

const usr = "usr_0000000000000000000000000A";
const lines = [
  { kind: "principal", id: usr, type: "user", handle: "ada" },
  {
    kind: "external",
    id: externalAuthorId({ system: "fyrden", id: usr }),
    system: "fyrden",
    sourceId: usr,
    login: null,
  },
]
  .map((v) => JSON.stringify(v))
  .reverse(); // ext_… sorts before usr_…
const declared = (ls: string[]) => ({
  path: "principals.jsonl",
  count: ls.length,
  bytes: ls.reduce((n, l) => n + utf8Length(l) + 1, 0),
  sha256: "0".repeat(64),
});
const unitsRead = (run: () => void): number => {
  const charCodeAt = String.prototype.charCodeAt;
  let reads = 0;
  String.prototype.charCodeAt = function (this: string, index: number) {
    reads++;
    return charCodeAt.call(this, index);
  };
  try {
    run();
  } finally {
    String.prototype.charCodeAt = charCodeAt;
  }
  return reads;
};

const feed = (ls: string[], d = declared(ls)) => {
  const c = new PrincipalCatalog(d);
  const immediate = ls.map((l) => c.add(l)).filter((e) => e !== undefined);
  return { c, immediate, errors: c.finish().map((e) => `${e.code}:${e.path?.join(".")}`) };
};

describe("PrincipalCatalog", () => {
  it("lists a principal and the external author derived from it as two actors", () => {
    const { c, errors } = feed(lines);
    expect(errors).toEqual([]);
    expect(c.has(usr)).toBe(true);
    expect(c.has(externalAuthorId({ system: "fyrden", id: usr }))).toBe(true);
    expect(c.has("usr_0000000000000000000000000B")).toBe(false);
  });

  it("refuses an actor listed twice, a line past the count, and counts or bytes that disagree", () => {
    expect(feed([...lines].reverse()).errors).toContain("inconsistent:principals.1.id");
    const twice = [lines[0] as string, lines[0] as string];
    expect(feed(twice).errors).toContain("inconsistent:principals.1.id");
    const over = feed(lines, { ...declared(lines), count: 1 });
    expect(over.immediate).toMatchObject([{ code: "inconsistent", path: ["principals", 1] }]);
    expect(over.errors).toContain("inconsistent:principals.count");
    expect(feed(lines, { ...declared(lines), bytes: 3 }).errors).toContain(
      "inconsistent:principals.bytes",
    );
    expect(feed(["{"]).errors).toContain("invalid:principals.0");
  });

  it("does not scan a line past the count or over the line cap", () => {
    const extra = new PrincipalCatalog({ ...declared([]), count: 0 });
    let error: ReturnType<PrincipalCatalog["add"]>;
    expect(unitsRead(() => (error = extra.add("x".repeat(1000))))).toBe(0);
    expect(error).toMatchObject({ code: "inconsistent", path: ["principals", 0] });
    const long = "x".repeat(MAX_LINE_BYTES);
    const capped = new PrincipalCatalog({ ...declared([]), count: 1 });
    expect(unitsRead(() => (error = capped.add(long)))).toBeLessThan(long.length);
    expect(error).toMatchObject({ code: "too_large" });
  });

  it("reports bytes it did not measure only when even their lower bound disagrees", () => {
    const long = "\u00e9".repeat(MAX_LINE_BYTES);
    const exact = { ...declared([]), count: 1, bytes: utf8Length(long) + 1 };
    expect(feed([long], exact).errors).toEqual(["too_large:principals.0"]);
    const under = new PrincipalCatalog({ ...exact, bytes: 1 });
    under.add(long);
    expect(under.finish()).toContainEqual(
      expect.objectContaining({
        message: `at least ${MAX_LINE_BYTES + 1} bytes`,
        path: ["principals", "bytes"],
      }),
    );
    expect(feed(lines, { ...declared(lines), count: 1 }).errors).toEqual([
      "inconsistent:principals.1",
      "inconsistent:principals.count",
    ]);
  });
});
