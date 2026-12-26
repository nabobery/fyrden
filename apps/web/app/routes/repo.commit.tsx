import { Link } from "react-router";
import { ChangedFiles } from "../components/changed-files.js";
import { CommitTime, CopyButton, VerificationBadge } from "../components/commit-facts.js";
import { Message } from "../components/message.js";
import { RepoHeader } from "../components/repo-header.js";
import { apiCall, apiGet, bodyOf } from "../lib/api.server.js";
import {
  type Commit,
  type CommitFilesPage,
  commitPage,
  messageParts,
  shortSha,
} from "../lib/commits.js";
import { changedFilesPage, FILE_TOO_LARGE } from "../lib/commits.server.js";
import { pageLinks } from "../lib/pages.js";
import { problemCode, problemDetail, repoApiPath } from "../lib/pulls.js";
import { refAndPath } from "../lib/target.js";
import type { Repo } from "../lib/types.js";
import type { Route } from "./+types/repo.commit";
import "./repo.commit.css";

export function meta({ params, loaderData }: Route.MetaArgs): Route.MetaDescriptors {
  const subject = loaderData ? messageParts(loaderData.commit.commit.message).subject : "";
  const name = subject || `Commit ${shortSha(loaderData?.commit.sha ?? params.sha)}`;
  return [{ title: `${name} · ${params.owner}/${params.repo} · Fyrden` }];
}

export type CommitFiles =
  | { readonly state: "listed"; readonly page: CommitFilesPage }
  | { readonly state: "stale-cursor" }
  | { readonly state: "refused"; readonly detail: string };

export async function loader({ request, context, params }: Route.LoaderArgs) {
  const { ref } = refAndPath(request);
  const url = new URL(request.url);
  const api = repoApiPath(params.owner, params.repo);
  const cursor = url.searchParams.get("cursor");
  const at = `${api}/commits/${encodeURIComponent(ref)}`;
  const [repo, commit, listed] = await Promise.all([
    apiGet<Repo>(context, request, api),
    apiCall<Commit>(context, request, "GET", at),
    changedFilesPage<CommitFilesPage>(context, request, `${at}/files`, cursor),
  ]);
  const shown = bodyOf(commit, request);
  const files: CommitFiles =
    listed === null
      ? { state: "refused", detail: "The changes can't be listed." }
      : listed === "too-large"
        ? { state: "refused", detail: FILE_TOO_LARGE }
        : listed.status === 200
          ? listed.body.head_sha === shown.sha
            ? { state: "listed", page: listed.body }
            : cursor
              ? { state: "stale-cursor" }
              : { state: "refused", detail: "The branch moved while this page loaded: reload it." }
          : listed.status === 422 && problemCode(listed.body) === "invalid_cursor"
            ? { state: "stale-cursor" }
            : listed.status === 401
              ? { state: "refused", detail: "Sign in to see this commit's changes." }
              : {
                  state: "refused",
                  detail: problemDetail(listed.body, "The changes can't be listed."),
                };
  return {
    repo,
    commit: shown,
    files,
    pages: pageLinks(url, "cursor", files.state === "listed" ? files.page.next_cursor : null),
    now: Date.now(),
  };
}

function Files({ files, firstPage }: { files: CommitFiles; firstPage: string }) {
  if (files.state === "stale-cursor")
    return (
      <p className="muted">
        This page of changes is no longer valid. <Link to={firstPage}>Back to the first page</Link>
      </p>
    );
  if (files.state === "refused")
    return (
      <Message tone="warning" announce={false}>
        {files.detail}
      </Message>
    );
  return null;
}

export default function CommitDetail({ loaderData }: Route.ComponentProps) {
  const { repo, commit, files, pages, now } = loaderData;
  const base = `/${repo.owner}/${repo.name}`;
  const { subject, body } = messageParts(commit.commit.message);
  const { author, committer } = commit.commit;
  const sameCommitter =
    author.name === committer.name &&
    author.email === committer.email &&
    author.date === committer.date;
  const page = commitPage(repo.owner, repo.name, commit.sha);
  return (
    <main className="wide">
      <RepoHeader repo={repo} active="commits" />
      <header className="commit-head">
        <h2 className="commit-subject">{subject || `Commit ${shortSha(commit.sha)}`}</h2>
        {body !== "" && <pre className="commit-body">{body}</pre>}
        <dl className="commit-facts">
          <div>
            <dt>Commit</dt>
            <dd>
              <code className="commit-full-sha">{commit.sha}</code>
              <CopyButton text={commit.sha} label="Copy SHA" />
            </dd>
          </div>
          <div>
            <dt>{commit.parents.length === 1 ? "Parent" : "Parents"}</dt>
            <dd>
              {commit.parents.length === 0
                ? "None: the first commit"
                : commit.parents.map((p, i) => (
                    <span key={p.sha}>
                      {i > 0 && " "}
                      <Link to={commitPage(repo.owner, repo.name, p.sha)}>
                        <code>{shortSha(p.sha)}</code>
                      </Link>
                    </span>
                  ))}
            </dd>
          </div>
          <div>
            <dt>{sameCommitter ? "Author" : "Authored"}</dt>
            <dd>
              {author.name} <CommitTime iso={author.date} now={now} />
            </dd>
          </div>
          {!sameCommitter && (
            <div>
              <dt>Committed</dt>
              <dd>
                {committer.name} <CommitTime iso={committer.date} now={now} />
              </dd>
            </div>
          )}
          <div>
            <dt>Signature</dt>
            <dd>
              <VerificationBadge verification={commit.commit.verification} />
            </dd>
          </div>
        </dl>
        <p className="commit-actions">
          <Link className="button" to={`${base}/tree/${commit.sha}`}>
            Browse files
          </Link>
          <Link className="button" to={`${base}/commits/${commit.sha}`}>
            History from here
          </Link>
        </p>
      </header>
      {files.state === "listed" ? (
        <>
          {files.page.base_sha === null && (
            <p className="muted">The first commit: every file it holds is added.</p>
          )}
          <ChangedFiles files={files.page.files} truncated={files.page.truncated} pages={pages} />
        </>
      ) : (
        <Files files={files} firstPage={page} />
      )}
    </main>
  );
}
