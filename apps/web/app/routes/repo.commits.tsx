import { Link } from "react-router";
import { VerificationBadge } from "../components/commit-facts.js";
import { RepoHeader } from "../components/repo-header.js";
import { RuledList, RuledRow } from "../components/ruled-list.js";
import { apiCall, bodyOf, type Problem } from "../lib/api.server.js";
import {
  commitPage,
  messageParts,
  type ShownCommit,
  shortSha,
  shownCommit,
} from "../lib/commits.js";
import { when } from "../lib/pulls.js";
import { refAndPath } from "../lib/target.js";
import { type CommitsPage, encodePath, type Repo } from "../lib/types.js";
import type { Route } from "./+types/repo.commits";
import "./repo.commits.css";

export function meta({ params }: Route.MetaArgs): Route.MetaDescriptors {
  return [{ title: `Commits · ${params.owner}/${params.repo} · Fyrden` }];
}

type HistoryState =
  | "commits"
  | "repo-empty"
  | "none-here"
  | "none-at-revision"
  | "no-older"
  | "stretch-empty"
  | "too-wide"
  | "stale-cursor";

export async function loader({ request, context, params }: Route.LoaderArgs) {
  const base = `/repos/${encodeURIComponent(params.owner)}/${encodeURIComponent(params.repo)}`;
  const url = new URL(request.url);
  const at = "ref" in params ? refAndPath(request) : null;
  const ref = at?.ref ?? null;
  const path = at?.path || null;
  const cursor = url.searchParams.get("cursor");
  const query = [
    "per_page=50",
    ...(ref !== null ? [`sha=${encodeURIComponent(ref)}`] : []),
    // A cursor says where to go on from, and wins over `sha`: all three go together.
    ...(path !== null ? [`path=${encodeURIComponent(path)}`] : []),
    ...(cursor ? [`cursor=${encodeURIComponent(cursor)}`] : []),
  ].join("&");
  const [repoRes, result] = await Promise.all([
    apiCall<Repo>(context, request, "GET", base),
    apiCall<CommitsPage>(context, request, "GET", `${base}/commits?${query}`),
  ]);
  const repo = bodyOf(repoRes, request);
  const firstPage = `/${params.owner}/${params.repo}/commits${
    ref !== null ? `/${encodeURIComponent(ref)}${path !== null ? `/${encodePath(path)}` : ""}` : ""
  }`;
  const shared = { repo, owner: params.owner, ref, path, firstPage };
  const refused = (result.body as unknown as Problem | null)?.code;
  const none = (history: HistoryState) => ({
    ...shared,
    history,
    commits: [] as ShownCommit[],
    next: null,
  });
  // An empty repository has no history; a page that can't be read says so and leads back.
  if (result.status === 409 && refused === "repo_empty") return none("repo-empty");
  if (result.status === 422 && refused === "history_too_wide") return none("too-wide");
  if (result.status === 422 && refused === "invalid_cursor") return none("stale-cursor");
  const page = bodyOf(result, request);
  const history: HistoryState =
    page.commits.length > 0
      ? "commits"
      : page.next_cursor
        ? "stretch-empty"
        : cursor
          ? "no-older"
          : path !== null
            ? "none-here"
            : ref !== null
              ? "none-at-revision"
              : "repo-empty";
  return { ...shared, history, commits: page.commits.map(shownCommit), next: page.next_cursor };
}

function shownDate(iso: string): string {
  const at = Date.parse(iso);
  return Number.isNaN(at) ? iso : when(at);
}

function rowNames(sha: string, message: string) {
  const { subject } = messageParts(message);
  const short = shortSha(sha);
  if (subject === "") return { shown: `Commit ${short}`, files: `Files at ${short}` };
  return {
    shown: subject,
    commit: `${subject}, commit ${short}`,
    files: `${subject}, files at ${short}`,
  };
}

/** What a page without rows says. The pager's link goes on from an empty stretch. */
function NoRows({ history, firstPage }: { history: HistoryState; firstPage: string }) {
  const start = <Link to={firstPage}>Back to the newest commits</Link>;
  switch (history) {
    case "repo-empty":
      return <p className="muted">No commits yet.</p>;
    case "none-here":
      return <p className="muted">No commits changed this path at this revision.</p>;
    case "none-at-revision":
      return <p className="muted">No commits at this revision.</p>;
    case "stretch-empty":
      return <p className="muted">No changes in this stretch of history.</p>;
    case "no-older":
      return <p className="muted">No older changes. {start}</p>;
    case "too-wide":
      return <p className="muted">This history is too branched to walk further. {start}</p>;
    case "stale-cursor":
      return <p className="muted">This page of history is no longer valid. {start}</p>;
    default:
      return null;
  }
}

export default function Commits({ loaderData }: Route.ComponentProps) {
  const { repo, commits, next, history, ref, path, firstPage } = loaderData;
  const base = `/${repo.owner}/${repo.name}`;
  return (
    <main>
      <RepoHeader repo={repo} active="commits" />
      {ref !== null && (
        <h2 className="commits-scope">
          {path !== null ? (
            <>
              History of <code>{path}</code> at <code>{ref}</code>
            </>
          ) : (
            <>
              History at <code>{ref}</code>
            </>
          )}
        </h2>
      )}
      {path !== null && <p className="muted">Renames aren't followed.</p>}
      {commits.length === 0 ? (
        <NoRows history={history} firstPage={firstPage} />
      ) : (
        <RuledList label="Commits">
          {commits.map((c) => {
            const names = rowNames(c.sha, c.commit.message);
            return (
              <RuledRow key={c.sha} meta={<code className="commit-sha">{shortSha(c.sha)}</code>}>
                <Link
                  className="ruled-row-title"
                  to={commitPage(repo.owner, repo.name, c.sha)}
                  aria-label={names.commit}
                >
                  {names.shown}
                </Link>
                <span className="ruled-row-detail commit-detail">
                  <span>{c.commit.author.name}</span>
                  <time dateTime={c.commit.author.date}>{shownDate(c.commit.author.date)}</time>
                  <VerificationBadge verification={c.commit.verification} />
                  <Link to={`${base}/tree/${c.sha}`} aria-label={names.files}>
                    Files
                  </Link>
                  {path !== null && (
                    <Link to={`${base}/blob/${c.sha}/${encodePath(path)}`}>View file</Link>
                  )}
                </span>
              </RuledRow>
            );
          })}
        </RuledList>
      )}
      {next && (
        <nav className="pager" aria-label="Commit pages">
          <Link className="button" to={`${firstPage}?cursor=${encodeURIComponent(next)}`}>
            {commits.length === 0 ? "Continue" : "Older commits"}
          </Link>
        </nav>
      )}
    </main>
  );
}
