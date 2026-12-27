import { useEffect, useRef, useState } from "react";
import { fenceLanguage } from "../lib/highlight-languages.js";
import type { MarkdownPlace } from "../lib/markdown-place.js";
import { drawDiagrams } from "../lib/mermaid.client.js";
import "./markdown.css";

/**
 * Markdown, rendered in the browser: the server never parses it (Markdown
 * is costly to render, and the server's CPU budget is small), so a page
 * shows the source as plain text, whitespace kept, until it is hydrated;
 * then the renderer (`lib/markdown.client.ts`, loaded on demand and never
 * in the server build) turns it into safe HTML: raw HTML escaped, only safe
 * link protocols, and with `at` a README's links into the repository. Its Mermaid code blocks are then
 * drawn (`lib/mermaid.client.ts`, which loads Mermaid only when there is a
 * diagram), and its code blocks fenced with a language the highlighter
 * knows highlighted (`lib/highlight.client.ts`, loaded only when there is
 * such a block).
 */
export function Markdown({ source, at }: { source: string; at?: MarkdownPlace | undefined }) {
  const [html, setHtml] = useState<string | null>(null);
  const [drawnFor, setDrawnFor] = useState<string | null>(null);
  const drawn = html !== null && drawnFor === html;
  const ref = useRef<HTMLDivElement>(null);
  const base = at?.base;
  const gitRef = at?.ref;
  const dir = at?.dir;
  const rawImages = at?.rawImages;
  useEffect(() => {
    let live = true;
    setHtml(null);
    void import("../lib/markdown.client.js")
      .then(({ renderMarkdown }) => {
        const place =
          base !== undefined
            ? {
                base,
                ref: gitRef ?? "",
                dir: dir ?? "",
                ...(rawImages !== undefined && { rawImages }),
              }
            : undefined;
        if (live) setHtml(renderMarkdown(source, place));
      })
      .catch(() => undefined);
    return () => {
      live = false;
    };
  }, [source, base, gitRef, dir, rawImages]);
  useEffect(() => {
    if (html === null) return;
    const blocks = [...(ref.current?.querySelectorAll("pre > code.language-mermaid") ?? [])];
    if (blocks.length === 0) {
      setDrawnFor(html);
      return;
    }
    let cancelled = false;
    void drawDiagrams(blocks, () => cancelled)
      .catch(() => undefined)
      .then(() => cancelled || setDrawnFor(html));
    return () => {
      cancelled = true;
    };
  }, [html]);
  useEffect(() => {
    if (html === null) return;
    const tables = [...(ref.current?.querySelectorAll<HTMLElement>(".table-scroll") ?? [])];
    const blocks: HTMLElement[] = [];
    for (const pre of ref.current?.querySelectorAll<HTMLElement>("pre") ?? []) {
      if (drawn || !pre.querySelector(":scope > code.language-mermaid")) blocks.push(pre);
      else pre.tabIndex = -1;
    }
    if (tables.length === 0 && blocks.length === 0) return;
    const mark = (blurred?: HTMLElement) => {
      markScrolling(tables, "Table", blurred);
      markScrolling(blocks, "Code block", blurred);
    };
    const observer = new ResizeObserver(() => mark());
    const listeners = new AbortController();
    for (const region of [...tables, ...blocks]) {
      observer.observe(region);
      if (region.firstElementChild) observer.observe(region.firstElementChild);
      region.addEventListener("blur", () => mark(region), { signal: listeners.signal });
    }
    let live = true;
    void document.fonts?.ready.then(() => live && mark()).catch(() => undefined);
    return () => {
      live = false;
      observer.disconnect();
      listeners.abort();
    };
  }, [html, drawn]);
  useEffect(() => {
    if (html === null) return;
    const blocks = [...(ref.current?.querySelectorAll("pre > code") ?? [])].filter(
      (code) => fenceLanguage(code.className) !== null,
    );
    if (blocks.length === 0) return;
    let cancelled = false;
    void import("../lib/highlight.client.js")
      .then(({ highlightBlocks }) => highlightBlocks(blocks, () => cancelled))
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [html]);
  if (html === null)
    return (
      <div className="markdown">
        {/* biome-ignore lint/a11y/useSemanticElements: the pre is what scrolls, as a rendered code block's pre is when it is marked a region. */}
        <pre
          className="markdown-source"
          role="region"
          aria-label="Markdown source"
          // biome-ignore lint/a11y/noNoninteractiveTabindex: shown without scripts, where its overflow can't be measured, so the keyboard can always scroll it (verified: https://dequeuniversity.com/rules/axe/4.10/scrollable-region-focusable).
          tabIndex={0}
        >
          {source}
        </pre>
      </div>
    );
  // biome-ignore lint/security/noDangerouslySetInnerHtml: rendered by micromark with raw HTML escaped and unsafe URLs dropped.
  return <div ref={ref} className="markdown" dangerouslySetInnerHTML={{ __html: html }} />;
}

function markScrolling(
  regions: readonly HTMLElement[],
  name: string,
  blurred: HTMLElement | undefined,
): void {
  for (const [index, wrapper] of regions.entries()) {
    if (wrapper.scrollWidth > wrapper.clientWidth) {
      wrapper.setAttribute("role", "region");
      wrapper.setAttribute("aria-label", `${name} ${index + 1}`);
      wrapper.tabIndex = 0;
    } else if (wrapper !== blurred && wrapper === wrapper.ownerDocument.activeElement) {
      wrapper.tabIndex = -1;
    } else {
      wrapper.removeAttribute("role");
      wrapper.removeAttribute("aria-label");
      wrapper.removeAttribute("tabindex");
    }
  }
}
