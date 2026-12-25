import { useSyncExternalStore } from "react";
import { DiffStat, type FileEntry, FileStatus, shownPath } from "./changed-file.js";
import { shownName } from "./code-path.js";
import { type Viewed, ViewedCheckbox } from "./diff/viewed.js";
import "./file-tree.css";

export interface TreeFile<F> {
  readonly file: F;
  /** Its place in the listing, which names its section (`#file-N`). */
  readonly index: number;
  readonly name: string;
}

export interface TreeFolder<F> {
  /** Its path below the folder that holds it: several names where each holds only the next. */
  readonly name: string;
  readonly children: readonly TreeNode<F>[];
}

export type TreeNode<F> = TreeFile<F> | TreeFolder<F>;

interface Folder<F> {
  readonly name: string;
  readonly folders: Map<string, Folder<F>>;
  readonly entries: (TreeFile<F> | Folder<F>)[];
}

const emptyFolder = <F,>(name: string): Folder<F> => ({ name, folders: new Map(), entries: [] });

export function fileTree<F extends { filename: string }>(files: readonly F[]): TreeNode<F>[] {
  const root = emptyFolder<F>("");
  for (const [index, file] of files.entries()) {
    const parts = file.filename.split("/");
    const name = parts.pop() ?? "";
    let at = root;
    for (const part of parts) {
      let next = at.folders.get(part);
      if (!next) {
        next = emptyFolder(part);
        at.folders.set(part, next);
        at.entries.push(next);
      }
      at = next;
    }
    at.entries.push({ file, index, name });
  }
  return root.entries.map(nodeOf);
}

/** Folders holding only another become one row, so nesting is never deeper than the files listed. */
function nodeOf<F>(entry: TreeFile<F> | Folder<F>): TreeNode<F> {
  if ("file" in entry) return entry;
  let { name, entries } = entry;
  for (
    let only = entries[0];
    entries.length === 1 && only && "entries" in only;
    only = entries[0]
  ) {
    name += `/${only.name}`;
    entries = only.entries;
  }
  return { name, children: entries.map(nodeOf) };
}

const NAME_END = 8;
const characters = new Intl.Segmenter("en", { granularity: "grapheme" });

/** A name's start and its last characters, cut between whole characters. */
export function nameParts(name: string): readonly [start: string, end: string] {
  const parts = Array.from(characters.segment(name), (part) => part.segment);
  const cut = Math.max(0, parts.length - NAME_END);
  return [parts.slice(0, cut).join(""), parts.slice(cut).join("")];
}

function TreeName({ name }: { name: string }) {
  const shown = shownName(name);
  const [start, end] = nameParts(shown);
  return (
    <>
      <span className="visually-hidden">{shown}</span>
      <span className="file-tree-name" aria-hidden="true">
        <span className="file-tree-name-start">{start}</span>
        <span className="file-tree-name-end">{end}</span>
      </span>
    </>
  );
}

const onHashChange = (change: () => void) => {
  window.addEventListener("hashchange", change);
  return () => window.removeEventListener("hashchange", change);
};

function useHash(): string {
  return useSyncExternalStore(
    onHashChange,
    () => window.location.hash,
    () => "",
  );
}

function Nodes({
  nodes,
  viewed,
  current,
}: {
  nodes: readonly TreeNode<FileEntry>[];
  viewed: Viewed;
  current: string;
}) {
  return (
    // biome-ignore lint/a11y/noRedundantRoles: Safari drops a markerless list's semantics (verified: https://developer.mozilla.org/en-US/docs/Web/CSS/list-style#accessibility).
    <ul role="list" className="file-tree">
      {nodes.map((node) =>
        "file" in node ? (
          <li key={`file:${node.file.filename}`} className="file-tree-file">
            <a
              href={`#file-${node.index}`}
              title={shownPath(node.file.filename)}
              aria-current={current === `#file-${node.index}` ? "location" : undefined}
            >
              <TreeName name={node.name} />
            </a>
            <span className="file-tree-facts">
              <FileStatus status={node.file.status} brief />
              <DiffStat additions={node.file.additions} deletions={node.file.deletions} />
              <ViewedCheckbox file={node.file.filename} viewed={viewed} />
            </span>
          </li>
        ) : (
          <li key={`folder:${node.name}`}>
            <details open className="disclosure">
              <summary>{shownPath(node.name)}</summary>
              <Nodes nodes={node.children} viewed={viewed} current={current} />
            </details>
          </li>
        ),
      )}
    </ul>
  );
}

export function FileTree({ files, viewed }: { files: readonly FileEntry[]; viewed: Viewed }) {
  return <Nodes nodes={fileTree(files)} viewed={viewed} current={useHash()} />;
}
