import { Link } from "react-router";
import type { Repo } from "../lib/types.js";
import "./repo-header.css";

const VISIBILITY: Readonly<Record<string, string>> = {
  public: "Public",
  internal: "Internal",
  private: "Private",
};

const TABS = [
  ["code", "", "Code"],
  ["commits", "/commits", "Commits"],
  ["issues", "/issues", "Issues"],
  ["pulls", "/pulls", "Pull requests"],
  ["actions", "/actions", "Actions"],
  ["releases", "/releases", "Releases"],
  ["watching", "/watching", "Watch"],
  ["settings", "/settings", "Settings"],
] as const;

export function VisibilityTag({ visibility }: { visibility: string }) {
  return (
    <span className="repo-visibility">
      {Object.hasOwn(VISIBILITY, visibility) ? VISIBILITY[visibility] : visibility}
    </span>
  );
}

export type RepoHeading = Pick<Repo, "owner" | "name"> & { visibility: Repo["visibility"] | null };

export function RepoHeader({
  repo,
  active,
}: {
  repo: RepoHeading;
  active: (typeof TABS)[number][0];
}) {
  const base = `/${repo.owner}/${repo.name}`;
  return (
    <div className="repo-head">
      <div className="repo-title">
        <h1>
          <Link className="repo-owner" to={`/`}>
            {repo.owner}
          </Link>
          <span className="repo-slash"> / </span>
          <Link className="repo-name" to={base}>
            {repo.name}
          </Link>
        </h1>
        {repo.visibility !== null && <VisibilityTag visibility={repo.visibility} />}
      </div>
      <nav aria-label="Repository" className="tab-strip">
        {TABS.map(([tab, path, label]) => (
          <Link
            key={tab}
            to={`${base}${path}`}
            aria-current={active === tab ? "page" : undefined}
            className={tab === "settings" ? "tab-end" : undefined}
          >
            {label}
          </Link>
        ))}
      </nav>
    </div>
  );
}
