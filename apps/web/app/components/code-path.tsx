import { Link } from "react-router";
import type { RepoHeading } from "./repo-header.js";
import "./code-path.css";

export const LINKED_FOLDERS = 10;

export const shownName = (part: string) => (part.trim() === "" ? encodeURIComponent(part) : part);

export function CodePath({
  repo,
  gitRef,
  path,
}: {
  repo: Pick<RepoHeading, "owner" | "name">;
  gitRef: string;
  path: string;
}) {
  const base = `/${repo.owner}/${repo.name}`;
  const tree = `${base}/tree/${encodeURIComponent(gitRef)}`;
  const parts = path.split("/").filter(Boolean);
  const folders = parts.slice(0, -1);
  const unlinked = folders.slice(0, Math.max(0, folders.length - LINKED_FOLDERS));
  let href = unlinked.reduce((at, folder) => `${at}/${encodeURIComponent(folder)}`, tree);
  const linked: { name: string; href: string }[] = [];
  for (const folder of folders.slice(unlinked.length)) {
    href = `${href}/${encodeURIComponent(folder)}`;
    linked.push({ name: shownName(folder), href });
  }
  const current = parts.at(-1);
  return (
    <nav aria-label="Path" className="code-path">
      {/* biome-ignore lint/a11y/noRedundantRoles: Safari drops a markerless list's semantics (verified: https://developer.mozilla.org/en-US/docs/Web/CSS/list-style#accessibility). */}
      <ol role="list">
        <li>
          <Link to={base}>{repo.name}</Link>
        </li>
        <li className="code-path-ref">
          {current === undefined ? (
            <code aria-current="page">{gitRef}</code>
          ) : (
            <Link to={tree}>
              <code>{gitRef}</code>
            </Link>
          )}
        </li>
        {unlinked.length > 0 && <li>{unlinked.map(shownName).join("/")}</li>}
        {linked.map((folder) => (
          <li key={folder.href}>
            <Link to={folder.href}>{folder.name}</Link>
          </li>
        ))}
        {current !== undefined && <li aria-current="page">{shownName(current)}</li>}
      </ol>
    </nav>
  );
}
