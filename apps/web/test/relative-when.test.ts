import { describe, expect, it } from "vitest";
import { relativeWhen, when } from "../app/lib/pulls.js";

const NOW = Date.UTC(2026, 11, 22, 12, 0, 0);
const SECOND = 1000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

describe("relativeWhen", () => {
  it.each([
    [0, "just now"],
    [44_999, "just now"],
    [45 * SECOND, "1 minute ago"],
    [2 * MINUTE - 1, "1 minute ago"],
    [2 * MINUTE, "2 minutes ago"],
    [59 * MINUTE + 59 * SECOND, "59 minutes ago"],
    [HOUR, "1 hour ago"],
    [2 * HOUR, "2 hours ago"],
    [23 * HOUR + 59 * MINUTE, "23 hours ago"],
    [DAY, "1 day ago"],
    [2 * DAY, "2 days ago"],
    [30 * DAY, "30 days ago"],
    [30 * DAY + 1, "2026-11-22"],
  ])("describes an age of %i ms as %s", (age, text) => {
    expect(relativeWhen(NOW - age, NOW)).toBe(text);
  });

  it.each([1, HOUR, 400 * DAY])("says just now for a moment %i ms ahead", (ahead) => {
    expect(relativeWhen(NOW + ahead, NOW)).toBe("just now");
  });

  it("dates an old moment by its UTC day", () => {
    expect(relativeWhen(Date.parse("2026-01-01T23:30:00Z"), NOW)).toBe("2026-01-01");
    expect(relativeWhen(Date.parse("2026-01-02T00:30:00Z"), NOW)).toBe("2026-01-02");
  });

  it.each([Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, 1e20])(
    "is empty for the unusable moment %s",
    (ms) => {
      expect(relativeWhen(ms, NOW)).toBe("");
    },
  );

  it.each([Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY])(
    "falls back to the absolute time when now is %s",
    (now) => {
      expect(relativeWhen(NOW, now)).toBe(when(NOW));
    },
  );
});
