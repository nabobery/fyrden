import { describe, expect, it } from "vitest";
import { concatList, videoTime } from "../src/timeline.js";

/** The frames shown, without the one-frame repeat of the last that closes every list. */
const entries = (list: string) =>
  [...list.matchAll(/file '([^']+)'\nduration ([\d.]+)/g)]
    .map(([, file, d]) => [file, Number(d)])
    .slice(0, -1);

describe("the hero's timeline", () => {
  it("maps real time to video time with the cuts taken out", () => {
    const cuts = [{ from: 2_000, to: 5_000 }];
    expect(videoTime(1_000, 0, cuts)).toBe(1_000);
    expect(videoTime(3_000, 0, cuts)).toBe(2_000);
    expect(videoTime(6_000, 0, cuts)).toBe(3_000);
    expect(videoTime(6_000, 4_000, cuts)).toBe(1_000);
    expect(videoTime(500, 1_000, [])).toBe(0);
  });

  it("shows each frame until the next, from the last one before the start", () => {
    const frames = [
      { file: "a.jpg", at: 0 },
      { file: "b.jpg", at: 1_500 },
      { file: "c.jpg", at: 2_000 },
      { file: "d.jpg", at: 9_000 },
    ];
    const list = concatList(frames, 1_000, 4_000, []);
    expect(list.startsWith("ffconcat version 1.0\n")).toBe(true);
    expect(entries(list)).toEqual([
      ["a.jpg", 0.52],
      ["b.jpg", 0.48],
      ["c.jpg", 2],
    ]);
    expect(
      list
        .trimEnd()
        .endsWith("file 'c.jpg'\nduration 2.000\nfile 'c.jpg'\nduration 0.040\nfile 'c.jpg'"),
    ).toBe(true);
  });

  it("shortens the frames a cut crosses and drops the ones it covers", () => {
    const frames = [
      { file: "a.jpg", at: 0 },
      { file: "b.jpg", at: 1_000 },
      { file: "c.jpg", at: 2_000 },
      { file: "d.jpg", at: 3_000 },
    ];
    const list = concatList(frames, 0, 4_000, [{ from: 500, to: 2_500 }]);
    expect(entries(list)).toEqual([
      ["a.jpg", 0.52],
      ["c.jpg", 0.48],
      ["d.jpg", 1],
    ]);
    const total = entries(list).reduce((sum, [, d]) => sum + Number(d), 0);
    expect(total).toBe(2);
  });

  it("shows the first frame from the start when none was drawn before it", () => {
    const list = concatList(
      [
        { file: "a.jpg", at: 240 },
        { file: "b.jpg", at: 800 },
      ],
      0,
      1_000,
      [],
    );
    expect(entries(list)).toEqual([
      ["a.jpg", 0.8],
      ["b.jpg", 0.2],
    ]);
  });

  it("snaps frames to the 25 fps grid the image demuxer gives each file", () => {
    const frames = Array.from({ length: 100 }, (_, i) => ({ file: `${i}.jpg`, at: i * 13 }));
    const list = concatList(frames, 0, 2_000, []);
    const durations = entries(list).map(([, d]) => Number(d));
    expect(Math.min(...durations)).toBeGreaterThanOrEqual(0.04);
    for (const d of durations) expect(Math.round(d * 1000) % 40).toBe(0);
    expect(durations.reduce((sum, d) => sum + d, 0)).toBeCloseTo(2, 5);
  });

  it("refuses a video no frame falls in, and quotes a file name the list would misread", () => {
    expect(() => concatList([{ file: "late.jpg", at: 5_000 }], 0, 1_000, [])).toThrow(/no frame/);
    const list = concatList([{ file: "it's.jpg", at: 0 }], 0, 1_000, []);
    expect(list).toContain("file 'it'\\''s.jpg'");
  });
});
