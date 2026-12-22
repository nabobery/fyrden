import { Link } from "react-router";
import { type Entry, encodePath } from "../lib/types.js";
import { FileIcon, FolderIcon } from "./icons.js";
import { RuledList, RuledRow } from "./ruled-list.js";
import "./listing.css";

const KIND: Record<Entry["type"], string> = {
  dir: "Folder",
  file: "File",
  symlink: "Symbolic link",
  submodule: "Submodule",
};

const EXECUTABLE = "100755";

const holdsFiles = (type: Entry["type"]) => type === "dir" || type === "submodule";

/** Folders and submodules first, then files and links, each group in the API's order. */
export function foldersFirst(entries: readonly Entry[]): Entry[] {
  return [
    ...entries.filter((e) => holdsFiles(e.type)),
    ...entries.filter((e) => !holdsFiles(e.type)),
  ];
}

function KindIcon({ type }: { type: Entry["type"] }) {
  return (
    <span role="img" aria-label={KIND[type]} className={`entry-icon entry-icon-${type}`}>
      {holdsFiles(type) ? <FolderIcon /> : <FileIcon />}
    </span>
  );
}

export function Listing({
  owner,
  repo,
  gitRef,
  entries,
}: {
  owner: string;
  repo: string;
  gitRef: string;
  entries: Entry[];
}) {
  const base = `/${owner}/${repo}`;
  const ref = encodeURIComponent(gitRef);
  return (
    <RuledList label="Files">
      {foldersFirst(entries).map((e) => (
        <RuledRow
          key={e.path}
          icon={<KindIcon type={e.type} />}
          meta={e.mode === EXECUTABLE ? "executable" : undefined}
        >
          {e.type === "dir" ? (
            <Link className="entry-name" to={`${base}/tree/${ref}/${encodePath(e.path)}`}>
              {e.name}/
            </Link>
          ) : e.type === "file" || e.type === "symlink" ? (
            <Link className="entry-name" to={`${base}/blob/${ref}/${encodePath(e.path)}`}>
              {e.name}
            </Link>
          ) : (
            <span className="entry-name">{e.name}</span>
          )}
        </RuledRow>
      ))}
    </RuledList>
  );
}
