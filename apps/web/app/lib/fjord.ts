/**
 * Fjord, the web app's one palette: page colours, code colours, diff fills and the
 * landing illustration's colours for each colour scheme. `app.css` repeats every
 * value but the code colours, each token as `light-dark(light, dark)`, so a page
 * paints before any script runs; a test keeps the two equal.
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
   * Rules, quiet text, the fills behind states, controls, principals' marks and the site header;
   * `beacon` marks live work and is never text, and `shadow` is only mixed into shadows and scrims.
   * `agent` marks an agent, and the beam of the brand mark; it is never text, a link, a state or a focus ring.
   * `mast` is the header fill in both schemes.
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
    readonly primary: string;
    readonly primaryFg: string;
    readonly agent: string;
    readonly agentFg: string;
    readonly agentWash: string;
    readonly face: string;
    readonly faceFg: string;
    readonly mast: string;
    readonly mastFg: string;
    readonly mastMuted: string;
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
  /** The colours of one landing illustration, for that illustration only. */
  readonly scene: {
    readonly sky: string;
    readonly back: string;
    readonly far: string;
    readonly coast: string;
    readonly rock: string;
    readonly foam: string;
    readonly beam: string;
    readonly sea: string;
    readonly sun: string;
    readonly ink: string;
    readonly band: string;
    readonly glass: string;
  };
}

export const FJORD: { readonly light: Scheme; readonly dark: Scheme } = {
  light: {
    page: {
      bg: "#ffffff",
      panel: "#f1f5fb",
      border: "#d4e0ee",
      fg: "#142a60",
      muted: "#536380",
      accent: "#2445d8",
      accentFg: "#ffffff",
      danger: "#b3300e",
      ok: "#00735e",
    },
    chrome: {
      borderStrong: "#7283a0",
      faint: "#5d6d8b",
      raised: "#ffffff",
      accentWash: "#e4ebff",
      beacon: "#f2a900",
      okWash: "#dcf7ef",
      dangerWash: "#ffe5d6",
      merged: "#142a60",
      mergedWash: "#e4ebff",
      pending: "#885006",
      pendingWash: "#fff0cf",
      shadow: "#142a60",
      primary: "#2445d8",
      primaryFg: "#ffffff",
      agent: "#ff729f",
      agentFg: "#142a60",
      agentWash: "#ffeef4",
      face: "#b2f4ea",
      faceFg: "#142a60",
      mast: "#142a60",
      mastFg: "#ffffff",
      mastMuted: "#cfd9f5",
    },
    diff: {
      added: "#dcf7ef",
      removed: "#ffe5d6",
      addedWord: "#a9ebd8",
      removedWord: "#ffc5a8",
      selected: "#e4ebff",
    },
    syntax: {
      keyword: "#a0145a",
      string: "#00594a",
      function: "#1d3bc4",
      type: "#5b36a8",
      number: "#7a4203",
      comment: "#46557a",
      variable: "#142a60",
      tag: "#005e78",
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
    scene: {
      sky: "#b2f4ea",
      back: "#80dacf",
      far: "#44afa9",
      coast: "#254bd7",
      rock: "#142a60",
      foam: "#f2fff9",
      beam: "#f2fff9",
      sea: "#75dcd4",
      sun: "#ff729f",
      ink: "#142a60",
      band: "#2445d8",
      glass: "#b2f4ea",
    },
  },
  dark: {
    page: {
      bg: "#101a2f",
      panel: "#17233b",
      border: "#2b3a58",
      fg: "#eef2fb",
      muted: "#aab8d2",
      accent: "#a2c4ff",
      accentFg: "#101a2f",
      danger: "#ffa07f",
      ok: "#70ecce",
    },
    chrome: {
      borderStrong: "#8798b8",
      faint: "#98a7c4",
      raised: "#101a2f",
      accentWash: "#233a6b",
      beacon: "#f2a900",
      okWash: "#12403f",
      dangerWash: "#4a2a22",
      merged: "#eef2fb",
      mergedWash: "#233a6b",
      pending: "#ffd386",
      pendingWash: "#3d2f14",
      shadow: "#050a16",
      primary: "#b2f4ea",
      primaryFg: "#142a60",
      agent: "#ff729f",
      agentFg: "#142a60",
      agentWash: "#3b2342",
      face: "#b2f4ea",
      faceFg: "#142a60",
      mast: "#070e1c",
      mastFg: "#eef2fb",
      mastMuted: "#cfd9f5",
    },
    diff: {
      added: "#12403f",
      removed: "#4a2a22",
      addedWord: "#185a53",
      removedWord: "#7b3d2c",
      selected: "#233a6b",
    },
    syntax: {
      keyword: "#ffb3cc",
      string: "#9df0d6",
      function: "#b9d2ff",
      type: "#d6c4ff",
      number: "#ffd9a0",
      comment: "#b9c5dc",
      variable: "#eef2fb",
      tag: "#a6e9f2",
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
    scene: {
      sky: "#132c61",
      back: "#20417c",
      far: "#2858ac",
      coast: "#396bf3",
      rock: "#081a44",
      foam: "#91e9e2",
      beam: "#b2f4ea",
      sea: "#214aa4",
      sun: "#ff729f",
      ink: "#142a60",
      band: "#2445d8",
      glass: "#b2f4ea",
    },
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
  --diffs-bg-separator-override: var(--panel);
  --diffs-fg-number-override: var(--muted);
  --diffs-fg-number-addition-override: var(--muted);
  --diffs-fg-number-deletion-override: var(--muted);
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
  --diffs-selection-number-fg: var(--fg);
}
[data-line-annotation],
[data-gutter-buffer="annotation"] {
  --diffs-annotation-bg: var(--panel);
  box-shadow: inset 0 1px var(--border), inset 0 -1px var(--border);
}
[data-no-newline] span {
  color: var(--muted);
  opacity: 1;
}
[data-code]:focus-visible {
  outline: 2px solid var(--primary);
  outline-offset: -2px;
}
`;
