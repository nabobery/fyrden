import { cloudflare } from "@cloudflare/vite-plugin";
import { reactRouter } from "@react-router/dev/vite";
import { defineConfig } from "vite";
import { docsSite } from "./docs-site.js";

export default defineConfig({
  plugins: [cloudflare({ viteEnvironment: { name: "ssr" } }), reactRouter(), docsSite()],
  // Module workers keep the diff renderer's highlighter worker small: its
  // WebAssembly engine (never used: the JavaScript one is) stays a chunk of
  // its own, loaded only on demand, instead of being inlined (measured: 836
  // KB inlined, 214 KB as a module worker).
  worker: { format: "es" },
  // The page's one Highlights engine (its WebAssembly with the code around it),
  // which both the page's highlighter and the diff renderer load, gets a name
  // of its own: the end-to-end suite fails exactly this chunk to prove the
  // renderer falls back to Shiki.
  environments: {
    client: {
      build: {
        rolldownOptions: {
          output: {
            codeSplitting: {
              groups: [
                {
                  name: "site",
                  test: /\/app\/(?:lib\/(?:brand-mark|counts|path-pages|shortcuts|types|use-menu-details|use-theme-mode|use-live|theme|pulls|ref-pages)|components\/(?:icons|identity|message|ruled-list|repo-header))\.tsx?$/,
                },
                {
                  name: "browse",
                  test: /\/app\/components\/(?:code-menu|file-finder|listing|ref-switcher)\.tsx$/,
                },
              ],
            },
            chunkFileNames: (chunk) =>
              chunk.moduleIds.some((id) =>
                id.endsWith("/@pierre/highlights/dist/highlights.wasm.mjs"),
              )
                ? "assets/pierre-highlights-[hash].js"
                : "assets/[name]-[hash].js",
          },
        },
      },
    },
  },
});
