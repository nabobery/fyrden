import { describe, expect, it } from "vitest";
import { BRAND_MARK } from "../../../apps/web/app/lib/brand-mark.js";
import { FJORD } from "../../../apps/web/app/lib/fjord.js";
import { logoSvg } from "../src/brand.js";
import { WORDMARK } from "../src/wordmark.js";

describe("the logos", () => {
  it("draw the header's mark and the wordmark in outlines, needing no font", () => {
    for (const background of ["light", "dark"] as const) {
      const svg = logoSvg(background);
      expect(svg).toContain(`d="${BRAND_MARK.beam}"`);
      expect(svg).toContain(`rx="${BRAND_MARK.tileRadius}"`);
      expect(svg).toContain(
        `<circle cx="${BRAND_MARK.lamp.cx}" cy="${BRAND_MARK.lamp.cy}" r="${BRAND_MARK.lamp.r}"`,
      );
      expect(svg).toContain(`d="${WORDMARK.d}"`);
      expect(svg).not.toMatch(/<text|font-family|<image|href="http/);
      expect(svg).toMatch(/role="img"/);
      expect(svg).toContain("<title");
    }
  });

  it("ink the mark and name for their background, the beam in the agent colour", () => {
    const light = logoSvg("light");
    const dark = logoSvg("dark");
    expect(light).toContain(`fill="${FJORD.light.chrome.mast}"`);
    expect(light).not.toContain(`fill="${FJORD.dark.chrome.mastFg}"`);
    expect(dark).toContain(`fill="${FJORD.dark.chrome.mastFg}"`);
    expect(dark).not.toContain(`fill="${FJORD.light.chrome.mast}"`);
    expect(light).toContain(`fill="${FJORD.light.chrome.agent}"`);
    expect(dark).toContain(`fill="${FJORD.dark.chrome.agent}"`);
  });

  it("fit the wordmark inside the box beside the mark", () => {
    const svg = logoSvg("light");
    const [, width = "0", height = "0"] = /viewBox="0 0 (\S+) (\S+)"/.exec(svg) ?? [];
    expect(Number(height)).toBe(BRAND_MARK.size);
    const [, x = "0", , s = "0"] = /translate\((\S+) (\S+)\) scale\((\S+)\)/.exec(svg) ?? [];
    expect(Number(x)).toBeGreaterThan(BRAND_MARK.size);
    expect(Number(x) + WORDMARK.advance * Number(s)).toBeLessThanOrEqual(Number(width));
  });
});
