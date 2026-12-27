import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  createRequestHandler,
  UNSAFE_decodeViaTurboStream as decodeViaTurboStream,
  type ServerBuild,
  UNSAFE_SingleFetchRedirectSymbol as SingleFetchRedirectSymbol,
} from "react-router";
import { describe, expect, it } from "vitest";
import { signInRedirect } from "../app/lib/api.server.js";

function sourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...sourceFiles(full));
    else if (/\.(ts|tsx)$/.test(entry.name)) out.push(full);
  }
  return out;
}

describe("sign-in navigation", () => {
  it("never routes /auth/* or signInUrl through React Router redirect() or client Link", () => {
    const root = new URL("../app", import.meta.url).pathname;
    const offenders: string[] = [];
    for (const file of sourceFiles(root)) {
      const text = readFileSync(file, "utf8");
      if (/\bredirect\(\s*[^)]*(?:signInUrl|['"`]\/auth\/)/.test(text)) {
        offenders.push(`${file}: redirect() to sign-in`);
      }
      if (!file.endsWith("/lib/api.server.ts") && /\bLocation\s*:\s*[^,\n}]*signInUrl/.test(text)) {
        offenders.push(`${file}: Location redirect to signInUrl`);
      }
      for (const match of text.matchAll(/<(?:Nav)?Link\b([\s\S]*?)>/g)) {
        const attrs = match[1] ?? "";
        if (/\bto=(?:\{[^}]*(?:signIn|\/auth\/)|['"`]\/auth\/)/.test(attrs)) {
          if (!/\breloadDocument\b/.test(attrs)) {
            offenders.push(`${file}: <Link> to sign-in without reloadDocument`);
          }
        }
      }
    }
    expect(offenders).toEqual([]);
  });

  it("emits X-Remix-Reload-Document and decodes as reload: true in single-fetch", async () => {
    const build = {
      entry: { module: { default: () => new Response(null, { status: 500 }) } },
      routes: {
        root: { id: "root", path: "", module: { default: () => null } },
        protected: {
          id: "protected",
          parentId: "root",
          path: "settings/tokens",
          module: {
            loader: ({ request }: { request: Request }) => {
              throw signInRedirect(request, {
                headers: { "Cache-Control": "private, no-store" },
              });
            },
          },
        },
      },
      assets: { routes: {}, entry: { module: "", imports: [] }, url: "", version: "1" },
      publicPath: "/",
      future: {},
      isSpaMode: false,
      ssr: true,
      prerender: [],
      basename: "/",
      routeDiscovery: { mode: "lazy", manifestPath: "/__manifest" },
    } as unknown as ServerBuild;

    const response = await createRequestHandler(
      build,
      "production",
    )(new Request("https://fyrden.test/settings/tokens.data"));
    expect(response.headers.get("X-Remix-Reload-Document")).toBe("true");
    expect(response.headers.get("Cache-Control")).toBe("private, no-store");
    expect(response.body).not.toBeNull();
    const { value } = await decodeViaTurboStream(response.body as ReadableStream, globalThis);
    const decoded = value as Record<symbol, { redirect: string; status: number; reload: boolean }>;
    expect(decoded[SingleFetchRedirectSymbol]).toMatchObject({
      redirect: "/auth/sign-in?return_to=%2Fsettings%2Ftokens",
      status: 302,
      reload: true,
    });
  });

  it("preserves custom headers on signInRedirect responses directly", () => {
    const res = signInRedirect(new Request("https://fyrden.test/search?q=hi"), {
      headers: { "Cache-Control": "private, no-store" },
    });
    expect(res.status).toBe(302);
    expect(res.headers.get("Location")).toBe("/auth/sign-in?return_to=%2Fsearch%3Fq%3Dhi");
    expect(res.headers.get("X-Remix-Reload-Document")).toBe("true");
    expect(res.headers.get("Cache-Control")).toBe("private, no-store");
  });
});
