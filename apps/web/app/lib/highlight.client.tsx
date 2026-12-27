import type { ThemedFileResult } from "@pierre/diffs";
import { useWorkerPool, WorkerPoolContextProvider } from "@pierre/diffs/react";
import type { FileRendererInstance, WorkerPoolManager } from "@pierre/diffs/worker";
import { useEffect, useSyncExternalStore } from "react";
import { PoolWatch, sessionHighlighter, settingsOf } from "../components/diff/highlighter.js";
import { newPoolWorker } from "../components/diff/pool-worker.client.js";
import { fenceLanguage, fits } from "./highlight-languages.js";

const choice = await sessionHighlighter();
const encoder = new TextEncoder();
const sizes = new WeakMap<Element, number>();

function spentNow() {
  let bytes = 0;
  let blocks = 0;
  for (const code of document.querySelectorAll("pre.highlights > code")) {
    bytes += sizes.get(code) ?? encoder.encode(code.textContent ?? "").length;
    blocks++;
  }
  return { bytes, blocks };
}

function fragmentOf({ code }: ThemedFileResult) {
  const fragment = document.createDocumentFragment();
  for (const [index, line] of code.entries()) {
    if (index) fragment.append("\n");
    if (line.type !== "element") continue;
    for (const token of line.children) {
      if (token.type !== "element" || token.tagName !== "span") continue;
      const span = document.createElement("span");
      for (const part of token.children) if (part.type === "text") span.append(part.value);
      const style = token.properties.style;
      if (typeof style === "string") span.style.cssText = style;
      fragment.append(span);
    }
  }
  return fragment;
}

let nextId = 0;
function highlight(pool: WorkerPoolManager, blocks: readonly Element[]) {
  let active: FileRendererInstance | undefined;
  const remaining = blocks.values();
  function next() {
    for (const code of remaining) {
      const lang = fenceLanguage(code.className);
      if (!lang || !code.isConnected || code.parentElement?.classList.contains("highlights"))
        continue;
      const text = code.textContent ?? "";
      const size = encoder.encode(text).length;
      if (!fits(spentNow(), size)) continue;
      const task: FileRendererInstance = {
        __id: `markdown-${nextId++}`,
        onHighlightSuccess(_, result) {
          if (active !== task) return;
          if (code.isConnected && code.textContent === text && fits(spentNow(), size)) {
            const fragment = fragmentOf(result);
            if (fragment.textContent === text) {
              code.replaceChildren(fragment);
              sizes.set(code, size);
              code.parentElement?.classList.add("highlights");
            }
          }
          next();
        },
        onHighlightError() {
          if (active === task) next();
        },
        onLocalFallback() {
          active = undefined;
        },
      };
      active = task;
      pool.highlightFileAST(task, { name: "fence", contents: text, lang });
      return;
    }
    active = undefined;
  }
  next();
  return () => {
    const task = active;
    active = undefined;
    if (task) pool.cleanUpTasks(task);
  };
}

function Blocks({ blocks }: { blocks: readonly Element[] }) {
  const pool = useWorkerPool();
  useEffect(() => pool && highlight(pool, blocks), [pool, blocks]);
  return null;
}

export function Highlight({ blocks }: { blocks: readonly Element[] }) {
  const current = useSyncExternalStore(choice.subscribe, choice.current, choice.current);
  if (!current?.pool || current.name === "plain") return null;
  const { pool, highlighter } = settingsOf(choice, newPoolWorker, {
    name: current.name,
    step: current.step,
  });
  return (
    <WorkerPoolContextProvider
      key={current.step}
      poolOptions={pool}
      highlighterOptions={highlighter}
    >
      <PoolWatch choice={choice} step={current.step} />
      <Blocks blocks={blocks} />
    </WorkerPoolContextProvider>
  );
}
