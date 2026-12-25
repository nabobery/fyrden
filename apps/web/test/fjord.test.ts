// The Fjord palette: every colour readable on every surface it can land on, the page's
// CSS tokens equal to the palette, and both highlighters' themes drawn from one table.

import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { DARK, FJORD, FJORD_THEME_NAMES, LIGHT, type Scheme } from "../app/lib/fjord.js";
import { textMateTheme, zedTheme } from "../app/lib/fjord-themes.js";

function luminance(hex: string): number {
  const n = Number.parseInt(hex.slice(1), 16);
  const channel = (v: number) => {
    const c = v / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  };
  return (
    0.2126 * channel((n >> 16) & 255) + 0.7152 * channel((n >> 8) & 255) + 0.0722 * channel(n & 255)
  );
}

function contrast(a: string, b: string): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x) as [number, number];
  return (hi + 0.05) / (lo + 0.05);
}

const SCHEMES: readonly (readonly [string, Scheme])[] = [
  ["light", FJORD.light],
  ["dark", FJORD.dark],
];

const HEX = "#[0-9a-f]{6}";
const PAIR = new RegExp(`^light-dark\\((${HEX}), (${HEX})\\)$`);

function rootTokens(css: string): Map<string, string> {
  const opening = "@layer tokens {\n  :root {";
  const start = css.indexOf(opening);
  expect(start, opening).toBeGreaterThanOrEqual(0);
  const body = css.slice(start + opening.length, css.indexOf("\n  }", start));
  return new Map(
    [...body.matchAll(/(--[\w-]+):\s*([^;]+);/g)].map((m) => [m[1] ?? "", (m[2] ?? "").trim()]),
  );
}

function schemesIn(css: string): { light: Record<string, string>; dark: Record<string, string> } {
  const light: Record<string, string> = {};
  const dark: Record<string, string> = {};
  for (const [token, value] of rootTokens(css)) {
    if (!value.includes("#")) continue;
    const pair = PAIR.exec(value);
    expect(pair, `${token}: ${value}`).not.toBeNull();
    light[token] = pair?.[1] ?? "";
    dark[token] = pair?.[2] ?? "";
  }
  return { light, dark };
}

const APP = new URL("../app/", import.meta.url);

function otherStylesheets(): string[] {
  return readdirSync(APP, { recursive: true, encoding: "utf8" })
    .filter((path) => path.endsWith(".css") && path !== "app.css")
    .map((path) => readFileSync(new URL(path, APP), "utf8"));
}

function themeFaults(css: string, others: readonly string[], palette: readonly string[]): string[] {
  const faults: string[] = [];
  for (const theme of ["light", "dark"]) {
    const selector = `:root[data-theme="${theme}"]`;
    const count = css.split(selector).length - 1;
    if (count !== 1) faults.push(`${selector} appears ${count} times`);
    const at = css.indexOf(selector);
    const open = at < 0 ? -1 : css.indexOf("{", at + selector.length);
    const close = open < 0 ? -1 : css.indexOf("}", open);
    const body =
      close >= 0 && css.slice(at + selector.length, open).trim() === ""
        ? css.slice(open + 1, close).trim()
        : undefined;
    if (body !== `color-scheme: ${theme};`) faults.push(`${selector} holds ${body}`);
  }
  const opening = "@layer tokens {\n  :root {";
  const start = css.indexOf(opening);
  const end = css.indexOf("\n  }", start);
  const outside = [css.slice(0, start) + css.slice(end), ...others];
  for (const token of palette) {
    const declared = new RegExp(`(?<![\\w-])${token}\\s*:`);
    if (outside.some((text) => declared.test(text)))
      faults.push(`${token} declared outside the tokens :root`);
  }
  return faults;
}

describe("Fjord", () => {
  describe.each(SCHEMES)("%s", (_name, scheme) => {
    const code = Object.entries(scheme.syntax);
    const surfaces = {
      page: scheme.page.bg,
      panel: scheme.page.panel,
      added: scheme.diff.added,
      removed: scheme.diff.removed,
      "added word": scheme.diff.addedWord,
      "removed word": scheme.diff.removedWord,
      selected: scheme.diff.selected,
    };

    it.each(code)("%s stays readable on every code surface", (_token, color) => {
      for (const [surface, background] of Object.entries(surfaces))
        expect(contrast(color, background), surface).toBeGreaterThanOrEqual(4.5);
    });

    it("page text stays readable on page and panel", () => {
      const { fg, muted, accent, danger, ok, bg, panel } = scheme.page;
      for (const color of [fg, muted, accent, danger, ok]) {
        expect(contrast(color, bg), color).toBeGreaterThanOrEqual(4.5);
        expect(contrast(color, panel), color).toBeGreaterThanOrEqual(4.5);
      }
      expect(contrast(scheme.page.accentFg, accent)).toBeGreaterThanOrEqual(4.5);
    });

    it("quiet text, state text and control borders stay readable where they land", () => {
      const { bg, panel, fg, accent, danger, ok } = scheme.page;
      const chrome = scheme.chrome;
      for (const surface of [bg, panel, chrome.raised]) {
        for (const text of [scheme.page.muted, accent, danger, ok])
          expect(contrast(text, surface), `${text} on ${surface}`).toBeGreaterThanOrEqual(4.5);
        expect(contrast(chrome.faint, surface), surface).toBeGreaterThanOrEqual(4.5);
        expect(contrast(fg, surface), surface).toBeGreaterThanOrEqual(4.5);
        expect(contrast(chrome.borderStrong, surface), surface).toBeGreaterThanOrEqual(3);
      }
      for (const [text, wash] of [
        [accent, chrome.accentWash],
        [ok, chrome.okWash],
        [danger, chrome.dangerWash],
        [chrome.merged, chrome.mergedWash],
        [chrome.pending, chrome.pendingWash],
        [fg, chrome.accentWash],
        [fg, chrome.okWash],
        [fg, chrome.dangerWash],
        [fg, chrome.pendingWash],
      ] as const)
        expect(contrast(text, wash), `${text} on ${wash}`).toBeGreaterThanOrEqual(4.5);
      for (const text of [chrome.merged, chrome.pending])
        expect(contrast(text, bg), text).toBeGreaterThanOrEqual(4.5);
    });

    it("buttons, marks and the header keep their text and edges readable", () => {
      const { bg, panel, fg, muted, accent, danger, ok } = scheme.page;
      const chrome = scheme.chrome;
      for (const [text, fill] of [
        [chrome.primaryFg, chrome.primary],
        [chrome.agentFg, chrome.agent],
        [chrome.faceFg, chrome.face],
        [chrome.mastFg, chrome.mast],
        [chrome.mastMuted, chrome.mast],
        [bg, chrome.merged],
        [bg, danger],
        [muted, chrome.accentWash],
        [muted, chrome.okWash],
        [muted, chrome.dangerWash],
      ] as const)
        expect(contrast(text, fill), `${text} on ${fill}`).toBeGreaterThanOrEqual(4.5);
      for (const text of [fg, muted, accent, danger, ok, chrome.faint])
        expect(contrast(text, chrome.agentWash), text).toBeGreaterThanOrEqual(4.5);
      for (const surface of [bg, panel, chrome.raised])
        expect(contrast(chrome.primary, surface), surface).toBeGreaterThanOrEqual(3);
      expect(contrast(chrome.face, chrome.mast)).toBeGreaterThanOrEqual(3);
      expect(contrast(chrome.agent, chrome.mast)).toBeGreaterThanOrEqual(3);
    });

    it("page text stays readable on a selected row", () => {
      expect(contrast(scheme.page.fg, scheme.diff.selected)).toBeGreaterThanOrEqual(4.5);
      expect(contrast(scheme.page.accent, scheme.diff.selected)).toBeGreaterThanOrEqual(3);
    });

    it("line numbers and change markers stay readable on the line fills", () => {
      const { muted, ok, danger } = scheme.page;
      const { added, removed, selected } = scheme.diff;
      for (const fill of [added, removed, selected])
        expect(contrast(muted, fill), fill).toBeGreaterThanOrEqual(4.5);
      expect(contrast(ok, added)).toBeGreaterThanOrEqual(4.5);
      expect(contrast(danger, removed)).toBeGreaterThanOrEqual(4.5);
    });
  });

  it("app.css declares exactly the palette's tokens, once, as light-dark pairs", () => {
    const css = readFileSync(new URL("../app/app.css", import.meta.url), "utf8");
    const expected = (scheme: Scheme) => ({
      "--bg": scheme.page.bg,
      "--fg": scheme.page.fg,
      "--muted": scheme.page.muted,
      "--border": scheme.page.border,
      "--accent": scheme.page.accent,
      "--accent-fg": scheme.page.accentFg,
      "--panel": scheme.page.panel,
      "--danger": scheme.page.danger,
      "--ok": scheme.page.ok,
      "--border-strong": scheme.chrome.borderStrong,
      "--faint": scheme.chrome.faint,
      "--raised": scheme.chrome.raised,
      "--accent-wash": scheme.chrome.accentWash,
      "--beacon": scheme.chrome.beacon,
      "--ok-wash": scheme.chrome.okWash,
      "--danger-wash": scheme.chrome.dangerWash,
      "--merged": scheme.chrome.merged,
      "--merged-wash": scheme.chrome.mergedWash,
      "--pending": scheme.chrome.pending,
      "--pending-wash": scheme.chrome.pendingWash,
      "--shadow": scheme.chrome.shadow,
      "--primary": scheme.chrome.primary,
      "--primary-fg": scheme.chrome.primaryFg,
      "--agent": scheme.chrome.agent,
      "--agent-fg": scheme.chrome.agentFg,
      "--agent-wash": scheme.chrome.agentWash,
      "--face": scheme.chrome.face,
      "--face-fg": scheme.chrome.faceFg,
      "--mast": scheme.chrome.mast,
      "--mast-fg": scheme.chrome.mastFg,
      "--mast-muted": scheme.chrome.mastMuted,
      "--diff-added": scheme.diff.added,
      "--diff-removed": scheme.diff.removed,
      "--diff-added-word": scheme.diff.addedWord,
      "--diff-removed-word": scheme.diff.removedWord,
      "--diff-selected": scheme.diff.selected,
      ...Object.fromEntries(scheme.ansi.map((c, k) => [`--ansi-${k}`, c])),
      "--scene-sky": scheme.scene.sky,
      "--scene-back": scheme.scene.back,
      "--scene-far": scheme.scene.far,
      "--scene-coast": scheme.scene.coast,
      "--scene-rock": scheme.scene.rock,
      "--scene-foam": scheme.scene.foam,
      "--scene-beam": scheme.scene.beam,
      "--scene-sea": scheme.scene.sea,
      "--scene-sun": scheme.scene.sun,
      "--scene-ink": scheme.scene.ink,
      "--scene-band": scheme.scene.band,
      "--scene-glass": scheme.scene.glass,
    });
    const { light, dark } = schemesIn(css);
    expect(light).toEqual(expected(FJORD.light));
    expect(dark).toEqual(expected(FJORD.dark));
    const pairs = [...css.matchAll(/light-dark\(/g)].length;
    expect(pairs, "every hex sits in a :root token").toBe(Object.keys(light).length);
    expect(css.match(/#[0-9a-f]{3,8}\b/gi)).toHaveLength(2 * pairs);
    expect(css).not.toContain("prefers-color-scheme");
    expect(rootTokens(css).size).toBeGreaterThan(Object.keys(light).length);
    const opening = "@layer tokens {\n  :root {";
    const root = css.slice(css.indexOf(opening), css.indexOf("\n  }", css.indexOf(opening)));
    expect(root).toContain("color-scheme: light dark;");
    expect(css.match(/\b(?:rgba?|hsla?|hwb|lab|lch|oklab|oklch|color)\(/gi)).toBeNull();
    expect(themeFaults(css, otherStylesheets(), Object.keys(light))).toEqual([]);
  });

  it("refuses a theme block that sets more than its scheme and a palette token set anywhere else", () => {
    const css = readFileSync(new URL("app.css", APP), "utf8");
    const palette = Object.keys(schemesIn(css).light);
    const dark = ':root[data-theme="dark"] {\n    color-scheme: dark;\n  }';
    expect(css).toContain(dark);
    const mutations = {
      "a second dark block": `${css}\n:root[data-theme="dark"] { color-scheme: light; }`,
      "a dark block that swaps a token": css.replace(
        dark,
        ':root[data-theme="dark"] {\n    color-scheme: dark;\n    --fg: var(--bg);\n  }',
      ),
      "a token set in a later layer": `${css}\n@layer routes { :root { --bg: var(--fg); } }`,
    };
    for (const [name, mutated] of Object.entries(mutations))
      expect(themeFaults(mutated, [], palette), name).not.toEqual([]);
    expect(themeFaults(css, [".repo { --accent: var(--danger); }"], palette)).toEqual([
      "--accent declared outside the tokens :root",
    ]);
  });

  it("gives Highlights and Shiki the same colours for the same kinds of code", () => {
    for (const [name, scheme] of SCHEMES) {
      const appearance = name as "light" | "dark";
      const zed = zedTheme(appearance);
      const textMate = textMateTheme(appearance);
      expect(zed.name).toBe(FJORD_THEME_NAMES[appearance]);
      expect(textMate.name).toBe(FJORD_THEME_NAMES[appearance]);
      expect(textMate.type).toBe(appearance);
      expect(zed.style["editor.background"]).toBe(scheme.page.bg);
      expect(textMate.colors["editor.background"]).toBe(scheme.page.bg);
      expect(zed.style["editor.foreground"]).toBe(scheme.page.fg);
      expect(textMate.colors["editor.foreground"]).toBe(scheme.page.fg);

      const zedColor = (scope: string) =>
        (zed.style.syntax as Record<string, { color: string }>)[scope]?.color;
      const shikiColor = (scope: string) =>
        textMate.tokenColors.find((rule) => rule.scope.includes(scope))?.settings.foreground;
      for (const [zedScope, textMateScope, token] of [
        ["keyword", "keyword", "keyword"],
        ["string", "string", "string"],
        ["function", "entity.name.function", "function"],
        ["type", "entity.name.type", "type"],
        ["number", "constant.numeric", "number"],
        ["comment", "comment", "comment"],
        ["variable", "variable", "variable"],
        ["tag", "entity.name.tag", "tag"],
        ["attribute", "entity.other.attribute-name", "tag"],
      ] as const) {
        expect(zedColor(zedScope), zedScope).toBe(scheme.syntax[token]);
        expect(shikiColor(textMateScope), textMateScope).toBe(scheme.syntax[token]);
      }
    }
  });

  it("gives Markdown's palette the panel it is drawn on", () => {
    expect(LIGHT.background).toBe(FJORD.light.page.panel);
    expect(DARK.background).toBe(FJORD.dark.page.panel);
  });
});
