import { Link } from "react-router";
import { type Entry, encodePath } from "../lib/types.js";
import { RuledList, RuledRow } from "./ruled-list.js";
import "./listing.css";

const KIND: Record<Entry["type"], string> = {
  dir: "Folder",
  file: "File",
  symlink: "Symbolic link",
  submodule: "Submodule",
};

const EXECUTABLE = "100755";

function KindIcon({ type }: { type: Entry["type"] }) {
  return (
    <svg
      role="img"
      aria-label={KIND[type]}
      width="16"
      height="16"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.25"
      strokeLinejoin="round"
    >
      {type === "dir" ? (
        <path d="M1.75 3.25h4.5l1.5 1.5h6.5v8h-12.5z" fill="currentColor" fillOpacity=".18" />
      ) : type === "submodule" ? (
        <>
          <rect x="2" y="2" width="12" height="12" rx="1.5" />
          <path d="M5.5 8h5M8 5.5v5" />
        </>
      ) : (
        <>
          <path d="M3.25 1.75h6l3.5 3.5v9h-9.5z" />
          <path d="M9.25 1.75v3.5h3.5" />
          {type === "symlink" && <path d="M5.5 11.5 9.5 8M7 8h2.5v2.5" />}
        </>
      )}
    </svg>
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
      {entries.map((e) => (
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
