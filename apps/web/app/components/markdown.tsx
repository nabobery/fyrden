import { useEffect, useRef, useState } from "react";
import { fenceLanguage } from "../lib/highlight-languages.js";
import type { MarkdownPlace } from "../lib/markdown-place.js";
import { drawDiagrams } from "../lib/mermaid.client.js";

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
  const ref = useRef<HTMLDivElement>(null);
  const base = at?.base;
  const gitRef = at?.ref;
  const dir = at?.dir;
  useEffect(() => {
    let live = true;
    setHtml(null);
    void import("../lib/markdown.client.js").then(({ renderMarkdown }) => {
      const place = base !== undefined ? { base, ref: gitRef ?? "", dir: dir ?? "" } : undefined;
      if (live) setHtml(renderMarkdown(source, place));
    });
    return () => {
      live = false;
    };
  }, [source, base, gitRef, dir]);
  useEffect(() => {
    if (html === null) return;
    const blocks = [...(ref.current?.querySelectorAll("pre > code.language-mermaid") ?? [])];
    if (blocks.length === 0) return;
    let cancelled = false;
    void drawDiagrams(blocks, () => cancelled);
    return () => {
      cancelled = true;
    };
  }, [html]);
  useEffect(() => {
    if (html === null) return;
    const wrappers = [...(ref.current?.querySelectorAll<HTMLElement>(".table-scroll") ?? [])];
    if (wrappers.length === 0) return;
    const observer = new ResizeObserver(() => markScrollingTables(wrappers));
    const listeners = new AbortController();
    for (const wrapper of wrappers) {
      observer.observe(wrapper);
      if (wrapper.firstElementChild) observer.observe(wrapper.firstElementChild);
      wrapper.addEventListener("blur", () => markScrollingTables(wrappers, wrapper), {
        signal: listeners.signal,
      });
    }
    return () => {
      observer.disconnect();
      listeners.abort();
    };
  }, [html]);
  useEffect(() => {
    if (html === null) return;
    const blocks = [...(ref.current?.querySelectorAll("pre > code") ?? [])].filter(
      (code) => fenceLanguage(code.className) !== null,
    );
    if (blocks.length === 0) return;
    let cancelled = false;
    void import("../lib/highlight.client.js").then(({ highlightBlocks }) =>
      highlightBlocks(blocks, () => cancelled),
    );
    return () => {
      cancelled = true;
    };
  }, [html]);
  if (html === null)
    return (
      <div className="markdown">
        <pre className="markdown-source">{source}</pre>
      </div>
    );
  // biome-ignore lint/security/noDangerouslySetInnerHtml: rendered by micromark with raw HTML escaped and unsafe URLs dropped.
  return <div ref={ref} className="markdown" dangerouslySetInnerHTML={{ __html: html }} />;
}

function markScrollingTables(wrappers: readonly HTMLElement[], blurred?: HTMLElement): void {
  for (const [index, wrapper] of wrappers.entries()) {
    if (wrapper.scrollWidth > wrapper.clientWidth) {
      wrapper.setAttribute("role", "region");
      wrapper.setAttribute("aria-label", `Table ${index + 1}`);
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
