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

function declarationValues(css: string): string[] {
  const values: string[] = [];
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
      if (c !== "{" && colon !== -1) values.push(segment.slice(colon + 1));
      segment = "";
      continue;
    }
    segment += c;
  }
  return values;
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
  return declarationValues(css).flatMap(rawColoursInValue);
}

describe("colour literals in CSS files (TSX inline styles are not checked)", () => {
  const files = [
    ...cssUnder(join(app, "components")),
    ...cssUnder(join(app, "routes")),
    join(app, "styles/components.css"),
  ];

  it("are found", () => {
    expect(files.length).toBeGreaterThan(3);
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
