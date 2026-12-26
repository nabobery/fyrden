// The three-layer stack the demo opens on `atlas`: in the README's hero (hero.ts), as the agent
// does on camera, and on a public demo instance (seed/). Node runs the demo seed directly, so this
// file imports nothing and uses only erasable syntax.

export interface Layer {
  readonly branch: string;
  readonly title: string;
  readonly body: string;
  readonly files: Record<string, string>;
}

const ETAG_TS = `import { createHash } from "node:crypto";

export const etagOf = (tile: Uint8Array) =>
  \`"\${createHash("sha1").update(tile).digest("hex").slice(0, 16)}"\`;
`;

export const conditional = (notModifiedHeaders: string) => `import { etagOf } from "./etag.js";

const CACHE = "public, max-age=86400";

export function conditional(tile: Uint8Array, ifNoneMatch: string | null) {
  const etag = etagOf(tile);
  if (ifNoneMatch === etag) return { status: 304, headers: ${notModifiedHeaders} };
  return { status: 200, headers: { ETag: etag, "Cache-Control": CACHE }, body: tile };
}
`;

export const LAYERS: readonly Layer[] = [
  {
    branch: "tile-etags",
    title: "Send an ETag with each tile",
    body: "First of three: a strong `ETag` for every tile, from its bytes.",
    files: { "src/lib/etag.ts": ETAG_TS },
  },
  {
    branch: "tile-etags-304",
    title: "Answer 304 when the ETag matches",
    body: "Second of three: `If-None-Match` with the tile's `ETag` gets a 304 and no body.",
    files: { "src/lib/conditional.ts": conditional("{ ETag: etag }") },
  },
  {
    branch: "tile-etags-tests",
    title: "Test the ETag answers",
    body: "Third of three: the 200 and the 304, with and without a matching `If-None-Match`.",
    files: {
      "src/lib/conditional.test.ts": `import { conditional } from "./conditional.js";

const tile = new Uint8Array([1, 2, 3]);
const first = conditional(tile, null);
console.assert(first.status === 200);
console.assert(conditional(tile, first.headers.ETag).status === 304);
`,
    },
  },
];

export const ASK =
  "The 304 drops `Cache-Control`, so a cache forgets the tile's lifetime. Could it keep it?";
export const FIXED_HEADERS = '{ ETag: etag, "Cache-Control": CACHE }';
