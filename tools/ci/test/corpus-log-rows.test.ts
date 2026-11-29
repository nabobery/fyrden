import { describe, expect, it } from "vitest";
import { joinLogRows } from "../corpus/log-rows.ts";

const t = null;

describe("joinLogRows", () => {
  it("joins whole rows and split rows in order", () => {
    expect(
      joinLogRows([
        { i: 0, t, c: "first" },
        { i: 1, t, c: "sec", o: 0, end: false },
        { i: 1, t, c: "ond", o: 3, end: true },
        { i: 2, t, c: "third" },
      ]),
    ).toEqual(["first", "second", "third"]);
    expect(joinLogRows([])).toEqual([]);
  });

  it("refuses a new row while a split row is unfinished", () => {
    expect(() =>
      joinLogRows([
        { i: 0, t, c: "prefix", o: 0, end: false },
        { i: 1, t, c: "next" },
      ]),
    ).toThrow("log row 0 is unfinished");
  });

  it("refuses an unfinished last row, a wrong offset, a gap and an omitted row", () => {
    expect(() => joinLogRows([{ i: 0, t, c: "pre", o: 0, end: false }])).toThrow("unfinished");
    expect(() =>
      joinLogRows([
        { i: 0, t, c: "pre", o: 0, end: false },
        { i: 0, t, c: "fix", o: 4, end: true },
      ]),
    ).toThrow("wrong offset");
    expect(() =>
      joinLogRows([
        { i: 0, t, c: "a" },
        { i: 2, t, c: "c" },
      ]),
    ).toThrow("follows row 0");
    expect(() => joinLogRows([{ i: 0, omitted: "row_too_large", bytes: 9 }])).toThrow("omitted");
    expect(() => joinLogRows([{ i: 0, t, c: "fix", o: 3, end: true }])).toThrow("mid-row");
  });
});
