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

/** The files nested by folder, in the listing's order. */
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

function Nodes({ nodes, viewed }: { nodes: readonly TreeNode<FileEntry>[]; viewed: Viewed }) {
  return (
    // biome-ignore lint/a11y/noRedundantRoles: Safari drops a markerless list's semantics (verified: https://developer.mozilla.org/en-US/docs/Web/CSS/list-style#accessibility).
    <ul role="list" className="file-tree">
      {nodes.map((node) =>
        "file" in node ? (
          <li key={`file:${node.file.filename}`} className="file-tree-file">
            <a href={`#file-${node.index}`} title={shownPath(node.file.filename)}>
              {shownName(node.name)}
            </a>
            <span className="file-tree-facts">
              <FileStatus status={node.file.status} />
              <DiffStat additions={node.file.additions} deletions={node.file.deletions} />
              <ViewedCheckbox file={node.file.filename} viewed={viewed} />
            </span>
          </li>
        ) : (
          <li key={`folder:${node.name}`}>
            <details open className="disclosure">
              <summary>{shownPath(node.name)}</summary>
              <Nodes nodes={node.children} viewed={viewed} />
            </details>
          </li>
        ),
      )}
    </ul>
  );
}

export function FileTree({ files, viewed }: { files: readonly FileEntry[]; viewed: Viewed }) {
  return <Nodes nodes={fileTree(files)} viewed={viewed} />;
}
