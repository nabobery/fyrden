import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const app = fileURLToPath(new URL("../app/", import.meta.url));

function cssUnder(dir: string): string[] {
  return readdirSync(dir, { recursive: true, encoding: "utf8" })
    .filter((name) => name.endsWith(".css"))
    .map((name) => join(dir, name));
}

const NAMED_COLOURS = new Set(
  `aliceblue antiquewhite aqua aquamarine azure beige bisque black blanchedalmond blue blueviolet
  brown burlywood cadetblue chartreuse chocolate coral cornflowerblue cornsilk crimson cyan darkblue
  darkcyan darkgoldenrod darkgray darkgreen darkgrey darkkhaki darkmagenta darkolivegreen darkorange
  darkorchid darkred darksalmon darkseagreen darkslateblue darkslategray darkslategrey darkturquoise
  darkviolet deeppink deepskyblue dimgray dimgrey dodgerblue firebrick floralwhite forestgreen
  fuchsia gainsboro ghostwhite gold goldenrod gray green greenyellow grey honeydew hotpink indianred
  indigo ivory khaki lavender lavenderblush lawngreen lemonchiffon lightblue lightcoral lightcyan
  lightgoldenrodyellow lightgray lightgreen lightgrey lightpink lightsalmon lightseagreen
  lightskyblue lightslategray lightslategrey lightsteelblue lightyellow lime limegreen linen magenta
  maroon mediumaquamarine mediumblue mediumorchid mediumpurple mediumseagreen mediumslateblue
  mediumspringgreen mediumturquoise mediumvioletred midnightblue mintcream mistyrose moccasin
  navajowhite navy oldlace olive olivedrab orange orangered orchid palegoldenrod palegreen
  paleturquoise palevioletred papayawhip peachpuff peru pink plum powderblue purple rebeccapurple red
  rosybrown royalblue saddlebrown salmon sandybrown seagreen seashell sienna silver skyblue slateblue
  slategray slategrey snow springgreen steelblue tan teal thistle tomato turquoise violet wheat white
  whitesmoke yellow yellowgreen`.split(/\s+/),
);

const COLOUR_FUNCTIONS = new Set([
  "rgb",
  "rgba",
  "hsl",
  "hsla",
  "hwb",
  "lab",
  "lch",
  "oklab",
  "oklch",
  "color",
]);

interface Declaration {
  readonly property: string;
  readonly value: string;
}

function declarations(css: string): Declaration[] {
  const found: Declaration[] = [];
  let segment = "";
  let quote = "";
  for (let i = 0; i < css.length; i++) {
    const c = css[i] ?? "";
    if (quote) {
      segment += c;
      if (c === "\\") segment += css[++i] ?? "";
      else if (c === quote) quote = "";
      continue;
    }
    if (c === "/" && css[i + 1] === "*") {
      const end = css.indexOf("*/", i + 2);
      i = end === -1 ? css.length : end + 1;
      segment += " ";
      continue;
    }
    if (c === '"' || c === "'") {
      quote = c;
      segment += c;
      continue;
    }
    if (c === "{" || c === "}" || c === ";") {
      const colon = segment.indexOf(":");
      if (c !== "{" && colon !== -1)
        found.push({
          property: segment.slice(0, colon).trim().toLowerCase(),
          value: segment.slice(colon + 1),
        });
      segment = "";
      continue;
    }
    segment += c;
  }
  return found;
}

function rawColoursInValue(value: string): string[] {
  const code = value
    .replace(/"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'/g, " ")
    .replace(/\burl\([^)]*\)/gi, " ");
  const found: string[] = [];
  for (const [token, hex, ident, call] of code.matchAll(/#([0-9a-z]+)|(-?-?[a-z_][\w-]*)(\()?/gi)) {
    if (hex !== undefined) {
      if (/^(?:[0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})$/i.test(hex)) found.push(token);
    } else if (ident !== undefined) {
      const name = ident.toLowerCase();
      if (call ? COLOUR_FUNCTIONS.has(name) : NAMED_COLOURS.has(name)) found.push(token);
    }
  }
  return found;
}

function rawColours(css: string): string[] {
  return declarations(css).flatMap(({ value }) => rawColoursInValue(value));
}

const FONT_TOKEN = String.raw`var\(--font-(?:sans|mono)\)`;
const FONT_FAMILY = new RegExp(`^(?:${FONT_TOKEN}|inherit)$`);
const FONT_SHORTHAND = new RegExp(`^(?:inherit|.*[^,\\s]\\s+${FONT_TOKEN})$`);

function rawFonts(css: string): string[] {
  return declarations(css).flatMap(({ property, value }) => {
    const shown = value
      .replace(/!important\s*$/i, "")
      .replace(/\s+/g, " ")
      .trim();
    if (property === "font-family") return FONT_FAMILY.test(shown) ? [] : [shown];
    if (property === "font") return FONT_SHORTHAND.test(shown) ? [] : [shown];
    return [];
  });
}

const files = [
  ...cssUnder(join(app, "components")),
  ...cssUnder(join(app, "routes")),
  ...cssUnder(join(app, "styles")),
];

describe("colour literals in CSS files (TSX inline styles are not checked)", () => {
  it("are found", () => {
    expect(files.length).toBeGreaterThan(3);
    expect(files.map((file) => relative(app, file))).toEqual(
      expect.arrayContaining(["styles/base.css", "styles/components.css", "styles/legacy.css"]),
    );
  });

  it.each(files.map((file) => [relative(app, file), file]))(
    "%s takes every colour from a token, never a literal",
    (_name, file) => {
      expect(rawColours(readFileSync(file, "utf8"))).toEqual([]);
    },
  );

  it.each([
    [".x { color: #fff; }", ["#fff"]],
    [".x { color: #ffff; }", ["#ffff"]],
    [".x { color: #0f1b20; }", ["#0f1b20"]],
    [".x { color: #0f1b2080; }", ["#0f1b2080"]],
    [".x { color: rgb(0 0 0); }", ["rgb("]],
    [".x { color: hsl(1 2% 3%); }", ["hsl("]],
    [".x { color: hwb(1 2% 3%); }", ["hwb("]],
    [".x { color: lab(1 2 3); }", ["lab("]],
    [".x { color: lch(1 2 3); }", ["lch("]],
    [".x { color: oklab(1 0 0); }", ["oklab("]],
    [".x { color: oklch(1 0 0); }", ["oklch("]],
    [".x { color: white; }", ["white"]],
    [".x { color: teal; }", ["teal"]],
    [".x { color: color-mix(in srgb, tomato, var(--fg)); }", ["tomato"]],
    [".x { --accent: Red; }", ["Red"]],
    [".x{border:1px solid navy}", ["navy"]],
    [".x { border: 1px solid/*x*/red; }", ["red"]],
    [".x { color: #000/*x*/12; }", ["#000"]],
  ])("catches the literal in %s", (css, literals) => {
    expect(rawColours(css)).toEqual(literals);
  });

  it.each([
    "#abc { color: var(--fg); }",
    ".x { background: url(#abc); }",
    '.x::before { content: "red"; }',
    ".x { color: transparent; }",
    ".x { color: currentColor; }",
    ".x { color: inherit; }",
    ".x { color: var(--fg); }",
    ".x { background: color-mix(in srgb, var(--fg) 20%, transparent); }",
    ".x { white-space: nowrap; }",
    ".x { transition: color 0.2s; }",
    "/* color: red */ .x { color: var(--fg); }",
    ".x:hover, a.red { color: var(--red); }",
    ".x { color: re/*x*/d; }",
  ])("allows %s", (css) => {
    expect(rawColours(css)).toEqual([]);
  });
});

describe("font families in CSS files", () => {
  it.each(files.map((file) => [relative(app, file), file]))(
    "%s takes every font family from --font-sans or --font-mono",
    (_name, file) => {
      expect(rawFonts(readFileSync(file, "utf8"))).toEqual([]);
    },
  );

  it.each([
    [".x { font-family: monospace; }", ["monospace"]],
    ['.x { font-family: "SF Mono", Monaco, monospace; }', ['"SF Mono", Monaco, monospace']],
    [".x { font-family: system-ui, sans-serif; }", ["system-ui, sans-serif"]],
    [".x { font-family: var(--font-mono), monospace; }", ["var(--font-mono), monospace"]],
    [".x { font-family: var(--font-serif); }", ["var(--font-serif)"]],
    [".x { FONT-FAMILY: Menlo; }", ["Menlo"]],
    [".x{font-family:Menlo}", ["Menlo"]],
    [".x { font: 12px Menlo; }", ["12px Menlo"]],
    [
      ".x { font: 600 1rem / 1 ui-monospace, var(--font-mono); }",
      ["600 1rem / 1 ui-monospace, var(--font-mono)"],
    ],
    [".x { font: caption; }", ["caption"]],
    [".x { font-family: /*x*/ Menlo; }", ["Menlo"]],
  ])("catches the family in %s", (css, families) => {
    expect(rawFonts(css)).toEqual(families);
  });

  it.each([
    ".x { font-family: var(--font-sans); }",
    ".x { font-family: var(--font-mono); }",
    ".x { font-family: inherit; }",
    ".x { font-family: var(--font-mono) !important; }",
    ".x { font: inherit; }",
    ".x { font: 400 0.875rem / 1.5 var(--font-sans); }",
    ".x { font: 600 clamp(3rem, 2rem + 6vw, 5rem) / 1 var(--font-mono); }",
    '.x { font-size: 13px; font-weight: 600; font-feature-settings: "tnum"; }',
    '.x::before { content: "font-family: Menlo"; }',
    "/* font-family: Menlo */ .x { font-family: var(--font-sans); }",
  ])("allows %s", (css) => {
    expect(rawFonts(css)).toEqual([]);
  });
});
