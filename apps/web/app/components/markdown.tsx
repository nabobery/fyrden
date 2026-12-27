import { useEffect, useRef, useState } from "react";
import { useParams } from "react-router";
import { fenceLanguage } from "../lib/highlight-languages.js";
import type { MarkdownPlace } from "../lib/markdown-place.js";
import "./markdown.css";

export function Markdown({ source, at }: { source: string; at?: MarkdownPlace | undefined }) {
  const [rendered, setRendered] = useState<{ scope: string; html: string } | null>(null);
  const [highlighting, setHighlighting] = useState<{
    html: string;
    blocks: Element[];
    Highlight: typeof import("../lib/highlight.client.js").Highlight;
  } | null>(null);
  const [drawnFor, setDrawnFor] = useState<string | null>(null);
  const ref = useRef<HTMLDivElement>(null);
  const base = at?.base;
  const gitRef = at?.ref;
  const dir = at?.dir;
  const rawImages = at?.rawImages;
  const { owner, repo, number } = useParams();
  const scope = JSON.stringify([owner, repo, number, base, gitRef, dir, rawImages]);
  const html = rendered?.scope === scope ? rendered.html : null;
  const drawn = html !== null && drawnFor === html;
  useEffect(() => {
    let live = true;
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
        if (live) setRendered({ scope, html: renderMarkdown(source, place) });
      })
      .catch(() => {
        if (live) setRendered(null);
      });
    return () => {
      live = false;
    };
  }, [source, base, gitRef, dir, rawImages, scope]);
  useEffect(() => {
    if (html === null) return;
    const blocks = [...(ref.current?.querySelectorAll("pre > code.language-mermaid") ?? [])];
    if (blocks.length === 0) {
      setDrawnFor(html);
      return;
    }
    let cancelled = false;
    void import("../lib/mermaid.client.js")
      .then(({ drawDiagrams }) => (cancelled ? undefined : drawDiagrams(blocks, () => cancelled)))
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
    if (html === null) {
      setHighlighting(null);
      return;
    }
    const blocks = [...(ref.current?.querySelectorAll("pre > code") ?? [])].filter(
      (code) => fenceLanguage(code.className) !== null,
    );
    if (blocks.length === 0) {
      setHighlighting(null);
      return;
    }
    let cancelled = false;
    void import("../lib/highlight.client.js")
      .then(({ Highlight }) => {
        if (!cancelled) setHighlighting({ html, blocks, Highlight });
      })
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
  return (
    <>
      {/* biome-ignore lint/security/noDangerouslySetInnerHtml: rendered by micromark with raw HTML escaped and unsafe URLs dropped. */}
      <div ref={ref} className="markdown" dangerouslySetInnerHTML={{ __html: html }} />
      {highlighting?.html === html && <highlighting.Highlight blocks={highlighting.blocks} />}
    </>
  );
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
