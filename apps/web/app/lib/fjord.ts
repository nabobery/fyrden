/**
 * Fjord, the web app's one palette: page colours, code colours and diff fills
 * for each colour scheme. `app.css` repeats the page and diff values, each token
 * as `light-dark(light, dark)`, so a page paints before any script runs; a test
 * keeps the two equal, and another checks every colour against every surface it
 * can land on (4.5:1 or more, WCAG AA).
 */

import type { Theme } from "@pierre/highlights";

export interface Scheme {
  readonly page: {
    readonly bg: string;
    readonly panel: string;
    readonly border: string;
    readonly fg: string;
    readonly muted: string;
    readonly accent: string;
    readonly accentFg: string;
    readonly danger: string;
    readonly ok: string;
  };
  /**
   * Rules, quiet text and the fills behind states; `beacon` marks live work and is never text,
   * and `shadow` is only mixed into shadows and scrims.
   */
  readonly chrome: {
    readonly borderStrong: string;
    readonly faint: string;
    readonly raised: string;
    readonly accentWash: string;
    readonly beacon: string;
    readonly okWash: string;
    readonly dangerWash: string;
    readonly merged: string;
    readonly mergedWash: string;
    readonly pending: string;
    readonly pendingWash: string;
    readonly shadow: string;
  };
  readonly diff: {
    readonly added: string;
    readonly removed: string;
    readonly addedWord: string;
    readonly removedWord: string;
    readonly selected: string;
  };
  readonly syntax: {
    readonly keyword: string;
    readonly string: string;
    readonly function: string;
    readonly type: string;
    readonly number: string;
    readonly comment: string;
    readonly variable: string;
    readonly tag: string;
  };
  /** A job log's 16 terminal colours, each readable on the panel (other colours are mapped onto them). */
  readonly ansi: readonly string[];
}

export const FJORD: { readonly light: Scheme; readonly dark: Scheme } = {
  light: {
    page: {
      bg: "#fcfdfd",
      panel: "#f2f5f6",
      border: "#d6dee1",
      fg: "#0f1b20",
      muted: "#4f626a",
      accent: "#00616b",
      accentFg: "#fcfdfd",
      danger: "#b3261e",
      ok: "#1b6f38",
    },
    chrome: {
      borderStrong: "#7a8c93",
      faint: "#5e7077",
      raised: "#ffffff",
      accentWash: "#e2f0f1",
      beacon: "#f2a900",
      okWash: "#e4f2e8",
      dangerWash: "#f9e7e5",
      merged: "#6b4fa8",
      mergedWash: "#eee9f7",
      pending: "#8a5d00",
      pendingWash: "#faf0d7",
      shadow: "#0f1b20",
    },
    diff: {
      added: "#e2eee5",
      removed: "#f4e5e4",
      addedWord: "#d6e7dc",
      removedWord: "#ecd9d7",
      selected: "#dce9eb",
    },
    syntax: {
      keyword: "#7b354a",
      string: "#27643e",
      function: "#165a83",
      type: "#6b4c80",
      number: "#855017",
      comment: "#465a62",
      variable: "#243338",
      tag: "#006b75",
    },
    ansi: [
      "#1f2a2e",
      "#a1222b",
      "#1d6b33",
      "#715500",
      "#0b4fb8",
      "#8a2f8f",
      "#00626b",
      "#4b5b61",
      "#52676f",
      "#a3121c",
      "#17602b",
      "#664c00",
      "#1a52bf",
      "#8f2794",
      "#005861",
      "#36454b",
    ],
  },
  dark: {
    page: {
      bg: "#0e171b",
      panel: "#0a1114",
      border: "#22323a",
      fg: "#e6edef",
      muted: "#a0b0b7",
      accent: "#7bc9cf",
      accentFg: "#0e171b",
      danger: "#f0857c",
      ok: "#5fcb85",
    },
    chrome: {
      borderStrong: "#647a83",
      faint: "#84969d",
      raised: "#16232a",
      accentWash: "#12333a",
      beacon: "#f2a900",
      okWash: "#12301f",
      dangerWash: "#3a1917",
      merged: "#b49ceb",
      mergedWash: "#261f3d",
      pending: "#e2b24a",
      pendingWash: "#33270c",
      shadow: "#000000",
    },
    diff: {
      added: "#1a302a",
      removed: "#342529",
      addedWord: "#224034",
      removedWord: "#483037",
      selected: "#1f3a42",
    },
    syntax: {
      keyword: "#e5a8b9",
      string: "#99d3a5",
      function: "#9fcaf0",
      type: "#c7b3e4",
      number: "#e5bc85",
      comment: "#a0b0b7",
      variable: "#dce6e8",
      tag: "#7bc9cf",
    },
    ansi: [
      "#a0b0b7",
      "#ff8f8a",
      "#7fd492",
      "#e6c75a",
      "#8cb4ff",
      "#e59cf0",
      "#6fd6dc",
      "#dce6e8",
      "#a0b0b7",
      "#ffa5a0",
      "#99e2a8",
      "#f0d878",
      "#a8c6ff",
      "#f0b0f8",
      "#8fe3e8",
      "#ffffff",
    ],
  },
};

export const FJORD_THEME_NAMES = { light: "fjord-light", dark: "fjord-dark" } as const;

export type Appearance = "light" | "dark";

/** Highlights' scopes; ones not named inherit their parent's colour, the rest the text's. */
export function highlightScopes(scheme: Scheme): Readonly<Record<string, string>> {
  const { syntax, page } = scheme;
  return {
    attribute: syntax.tag,
    boolean: syntax.number,
    comment: syntax.comment,
    constant: syntax.number,
    constructor: syntax.type,
    "diff.minus": page.danger,
    "diff.plus": page.ok,
    function: syntax.function,
    keyword: syntax.keyword,
    label: syntax.tag,
    namespace: syntax.type,
    number: syntax.number,
    operator: syntax.variable,
    preproc: syntax.keyword,
    property: syntax.variable,
    punctuation: syntax.variable,
    selector: syntax.tag,
    string: syntax.string,
    tag: syntax.tag,
    title: syntax.function,
    type: syntax.type,
    variable: syntax.variable,
  };
}

type Palette = { readonly background: string; readonly foreground: string } & {
  readonly syntax: Readonly<Record<string, string>>;
};

const markdownPalette = (scheme: Scheme): Palette => ({
  background: scheme.page.panel,
  foreground: scheme.page.fg,
  syntax: highlightScopes(scheme),
});

/** The colours Markdown code is highlighted in, on the page's code background (`--panel`). */
export const LIGHT = markdownPalette(FJORD.light);
export const DARK = markdownPalette(FJORD.dark);

export function themeOf(name: string, appearance: Appearance, palette: Palette): Theme {
  return {
    name,
    appearance,
    style: {
      "editor.background": palette.background,
      "editor.foreground": palette.foreground,
      syntax: Object.fromEntries(
        Object.entries(palette.syntax).map(([scope, color]) => [scope, { color }]),
      ),
    },
  } satisfies Theme;
}

/**
 * The renderers' fonts and final diff fills, set inside their shadow root (its stylesheet
 * otherwise mixes each fill from a base colour and falls back to system fonts). The values
 * come from the page's custom properties, which inherit into the shadow root, so they follow
 * the scheme and match the page's server-drawn lines.
 */
export const FJORD_RENDERER_CSS = `
:host {
  --diffs-font-family: var(--font-mono);
  --diffs-header-font-family: var(--font-sans);
  --diffs-bg-addition-emphasis-override: var(--diff-added-word);
  --diffs-bg-deletion-emphasis-override: var(--diff-removed-word);
  --diffs-fg-number-override: var(--muted);
  --diffs-addition-color-override: var(--ok);
  --diffs-deletion-color-override: var(--danger);
  --diffs-modified-color-override: var(--accent);
}
[data-line-type="change-addition"] {
  --diffs-computed-diff-line-bg: var(--diff-added);
}
[data-line-type="change-deletion"] {
  --diffs-computed-diff-line-bg: var(--diff-removed);
}
[data-selected-line] {
  --diffs-computed-selected-line-bg: var(--diff-selected);
  --diffs-selection-number-fg: var(--accent);
}
[data-no-newline] span {
  color: var(--muted);
  opacity: 1;
}
[data-code]:focus-visible {
  outline: 2px solid var(--accent);
  outline-offset: -2px;
}
`;
