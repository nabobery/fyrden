// What `atlas` holds, wherever it is seeded: the screenshot gallery (gallery-fixture.ts), the
// README's assets and a public demo instance (tools/demo). Node runs the demo seed directly, so
// this file imports nothing and uses only erasable syntax.

export const REPO_DESCRIPTION = "A small map-tile service for demos";

export const README = `# Atlas

Atlas is a small **map-tile service** for demos. It renders tiles, caches them and
serves them over HTTP. See [the guide](docs/guide.md) for the long version.

## Quick start

\`\`\`ts
import { createServer } from "./src/server.js";

const server = createServer({ port: 8080, cache: "memory" });
await server.listen();
\`\`\`

## Configuration

| Option | Type | Default | Description |
|---|---|---|---|
| \`port\` | number | 8080 | The port to listen on |
| \`cache\` | "memory" \\| "disk" | "memory" | Where rendered tiles are kept |
| \`maxZoom\` | number | 18 | The deepest zoom level served |

> Tiles are rendered lazily: the first request for a tile is the slowest.
`;

const SERVER_TS = `import { Cache } from "./lib/cache.js";
import { render } from "./lib/render.js";

export interface ServerOptions {
  port: number;
  cache: "memory" | "disk";
  maxZoom?: number;
}

export function createServer(options: ServerOptions) {
  const cache = new Cache(options.cache);
  const maxZoom = options.maxZoom ?? 18;
  return {
    async listen() {
      console.log("listening on", options.port);
    },
    async tile(z: number, x: number, y: number) {
      if (z > maxZoom) throw new Error("zoom too deep");
      const key = \`\${z}/\${x}/\${y}\`;
      const hit = cache.get(key);
      if (hit) return hit;
      const tile = await render(z, x, y);
      cache.set(key, tile);
      return tile;
    },
  };
}
`;

export const CACHE_TS = `export class Cache {
  readonly #entries = new Map<string, Uint8Array>();
  constructor(readonly kind: "memory" | "disk") {}
  get(key: string): Uint8Array | undefined {
    return this.#entries.get(key);
  }
  set(key: string, value: Uint8Array): void {
    this.#entries.set(key, value);
  }
}
`;

const RENDER_TS = `export async function render(z: number, x: number, y: number): Promise<Uint8Array> {
  const bytes = new Uint8Array(256 * 256);
  for (let i = 0; i < bytes.length; i++) bytes[i] = (z * 31 + x * 17 + y * 13 + i) % 256;
  return bytes;
}
`;

export interface AtlasCommit {
  readonly files: Readonly<Record<string, string>>;
  readonly message: string;
}

/** `main`'s history, oldest first: each commit adds one path. */
export const MAIN_COMMITS: readonly AtlasCommit[] = [
  { files: { "README.md": README }, message: "Add the README" },
  { files: { "src/server.ts": SERVER_TS }, message: "Add the server" },
  { files: { "src/lib/cache.ts": CACHE_TS }, message: "Add the tile cache" },
  { files: { "src/lib/render.ts": RENDER_TS }, message: "Add the renderer" },
  {
    files: {
      "docs/guide.md":
        "# Guide\n\nTiles are addressed as `z/x/y`.\n\n## Caching\n\nTwo caches are offered: memory and disk.\n",
    },
    message: "Write the guide",
  },
  { files: { LICENSE: "Apache License 2.0\n" }, message: "Add a licence" },
];

export const ISSUE = {
  title: "Tiles at zoom 18 render blank, the cache keeps them",
  body: "Steps:\n\n1. Request `/18/0/0`\n2. See a **blank** tile\n\nExpected: a rendered tile.",
} as const;
