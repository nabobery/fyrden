import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import type { Page } from "@playwright/test";
import { FJORD } from "../../../apps/web/app/lib/fjord.js";

const WEB = resolve(import.meta.dirname, "../../../apps/web/node_modules/@fontsource-variable");
const FONTS: Record<string, string> = {
  "sans.woff2": join(WEB, "schibsted-grotesk/files/schibsted-grotesk-latin-wght-normal.woff2"),
  "mono.woff2": join(WEB, "geist-mono/files/geist-mono-latin-wght-normal.woff2"),
};

/** An origin no request leaves the browser for: the pages the pipeline draws itself. */
export const STAGE = "https://stage.invalid";

/** The web app's own fonts, under the names `stageFonts` gives them. */
export const stageFonts = `
@font-face { font-family: "Fyrden Sans"; src: url("${STAGE}/fonts/sans.woff2") format("woff2"); font-weight: 100 900; }
@font-face { font-family: "Fyrden Mono"; src: url("${STAGE}/fonts/mono.woff2") format("woff2"); font-weight: 100 900; }
`;

export async function stage(
  page: Page,
  html: string,
  files: Readonly<Record<string, { body: Buffer; type: string }>> = {},
): Promise<void> {
  await page.route(`${STAGE}/**`, async (route) => {
    const path = new URL(route.request().url()).pathname.slice(1);
    if (path === "") return route.fulfill({ body: html, contentType: "text/html; charset=utf-8" });
    const font = path.startsWith("fonts/") ? FONTS[path.slice("fonts/".length)] : undefined;
    if (font) return route.fulfill({ body: await readFile(font), contentType: "font/woff2" });
    const file = files[path];
    if (file) return route.fulfill({ body: file.body, contentType: file.type });
    return route.fulfill({ status: 404, body: "" });
  });
  await page.goto(`${STAGE}/`);
  await page.evaluate(
    () =>
      (globalThis as unknown as { document: { fonts: { ready: Promise<unknown> } } }).document.fonts
        .ready,
  );
}

export type PaneLine =
  | { readonly kind: "call"; readonly tool: string; readonly detail: string }
  | { readonly kind: "result"; readonly text: string }
  | { readonly kind: "human"; readonly text: string }
  | { readonly kind: "note"; readonly text: string };

const dark = FJORD.dark;

/** The hero's left pane: the agent's MCP calls as they are made, and the person's own. */
export function paneHtml(heading: string, scope: string): string {
  return `<!doctype html><html><head><meta charset="utf-8"><style>
${stageFonts}
html, body { margin: 0; height: 100%; background: ${dark.chrome.mast}; color: ${dark.page.fg}; }
body { font: 14px/1.55 "Fyrden Mono", monospace; padding: 22px 22px 0; box-sizing: border-box; overflow: hidden; display: flex; flex-direction: column; }
header { font-family: "Fyrden Sans", sans-serif; padding-bottom: 14px; border-bottom: 1px solid ${dark.page.border}; margin-bottom: 12px; }
header strong { font-size: 18px; display: flex; align-items: center; gap: 10px; }
header .pennant { width: 12px; height: 12px; border-radius: 3px; background: ${dark.chrome.agent}; display: inline-block; }
header .scope { color: ${dark.chrome.mastMuted}; font: 13px/1.5 "Fyrden Mono", monospace; margin-top: 6px; }
#log { flex: 1; display: flex; flex-direction: column; justify-content: flex-end; overflow: hidden; padding-bottom: 22px; }
.line { white-space: pre-wrap; word-break: break-word; animation: in 180ms ease-out; margin-top: 6px; }
.call .arrow { color: ${dark.chrome.agent}; }
.call .tool { color: #ffffff; font-weight: 650; }
.call .detail { color: ${dark.page.muted}; }
.result { color: ${dark.page.ok}; padding-left: 2ch; margin-top: 0; }
.human { color: ${dark.page.accent}; margin-top: 14px; }
.note { color: ${dark.chrome.mastMuted}; font-family: "Fyrden Sans", sans-serif; font-size: 14px; margin-top: 14px; }
@keyframes in { from { opacity: 0; transform: translateY(4px); } }
</style></head><body>
<header><strong><span class="pennant"></span>${heading}</strong><div class="scope">${scope}</div></header>
<div id="log"></div>
</body></html>`;
}

export async function paneSay(page: Page, line: PaneLine): Promise<void> {
  await page.evaluate((line) => {
    const { document } = globalThis as unknown as {
      document: {
        getElementById(id: string): { append(node: unknown): void } | null;
        createElement(tag: string): { className: string; append(...nodes: unknown[]): void };
      };
    };
    const span = (cls: string, text: string) => {
      const el = document.createElement("span");
      el.className = cls;
      el.append(text);
      return el;
    };
    const row = document.createElement("div");
    row.className = `line ${line.kind}`;
    if (line.kind === "call")
      row.append(span("arrow", "→ "), span("tool", line.tool), span("detail", `  ${line.detail}`));
    else row.append(line.kind === "result" ? `← ${line.text}` : line.text);
    document.getElementById("log")?.append(row);
  }, line);
}
