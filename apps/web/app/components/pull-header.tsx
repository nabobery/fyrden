import type { ActorSummary } from "@fyrden/api-contract";
import type { ReactNode } from "react";
import { Link } from "react-router";
import { conflicted, type PullStatus } from "../lib/merge.js";
import { type ActorRef, type PullRequest, pullPage, statusOf, when } from "../lib/pulls.js";
import { Principal } from "./identity.js";
import { Author, Stamp } from "./pull-timeline.js";
import { StatusBadge } from "./status-badge.js";
import "./pull-header.css";

const STATUS_LABEL = { open: "Open", draft: "Draft", closed: "Closed", merged: "Merged" } as const;

export function PullStatusBadge({
  pull,
}: {
  pull: Pick<PullRequest, "state" | "merged" | "draft">;
}) {
  const status = statusOf(pull);
  return <StatusBadge tone={status}>{STATUS_LABEL[status]}</StatusBadge>;
}

/** A branch name as code; a head in a fork says so (the API names the fork by id only). */
export function BranchName({ name, fork }: { name: string; fork?: boolean }) {
  return (
    <code className="branch">
      {fork ? "fork:" : ""}
      {name}
    </code>
  );
}

export function SubjectColumns({ kind }: { kind: string }) {
  return (
    <div className="subject-columns" aria-hidden="true">
      <span>State</span>
      <span>{kind}</span>
      <span>Opened by</span>
      <span>Opened</span>
    </div>
  );
}

export function SubjectOpened({
  author,
  agents,
  at,
  viewer,
  viewerHandle,
}: {
  author: ActorRef;
  agents: readonly ActorSummary[];
  at: number;
  viewer: string | null;
  viewerHandle: string | null;
}) {
  return (
    <>
      <span className="subject-rows-by">
        <span className="visually-hidden">Opened by </span>
        <Author actor={author} agents={agents} viewer={viewer} viewerHandle={viewerHandle} />
      </span>
      <span className="subject-rows-when">
        <span className="visually-hidden">opened </span>
        <Stamp at={at} />
      </span>
    </>
  );
}

export function SubjectHeading({
  owner,
  repo,
  list,
  title,
  number,
  children,
}: {
  owner: string;
  repo: string;
  list: { path: "pulls" | "issues"; name: string };
  title: string;
  number: number;
  children: ReactNode;
}) {
  return (
    <div className="subject-header">
      <p className="subject-crumbs">
        <Link to={`/${owner}/${repo}`}>
          {owner}/{repo}
        </Link>{" "}
        / <Link to={`/${owner}/${repo}/${list.path}`}>{list.name}</Link>
      </p>
      <h1 className="subject-title">
        {title} <span className="subject-number">#{number}</span>
      </h1>
      <div className="subject-meta">{children}</div>
    </div>
  );
}

function PullBranches({
  pull,
  viewer,
  viewerHandle,
}: {
  pull: PullRequest;
  viewer: string | null;
  viewerHandle: string | null;
}) {
  const branches = (
    <>
      <BranchName name={pull.head.ref} fork={pull.head_is_fork} /> into{" "}
      <BranchName name={pull.base.ref} />
    </>
  );
  if (pull.merged && !pull.merged_by)
    return (
      <span>
        <BranchName name={pull.head.ref} fork={pull.head_is_fork} /> was merged into{" "}
        <BranchName name={pull.base.ref} />
      </span>
    );
  const [actor, verb] =
    pull.merged && pull.merged_by
      ? [pull.merged_by, "merged"]
      : [pull.user, pull.state === "open" ? "wants to merge" : "wanted to merge"];
  return (
    <>
      <Principal actor={actor} viewer={viewer} viewerHandle={viewerHandle} />
      <span>
        {verb} {branches}
      </span>
    </>
  );
}

/**
 * A pull request's title, number, state and branches, and its pages:
 * the conversation, the files it changes, its requested reviewers, its
 * code owners and, while it conflicts, its conflicts.
 */
export function PullHeader({
  owner,
  repo,
  pull,
  viewer,
  viewerHandle = null,
  active,
  status,
}: {
  owner: string;
  repo: string;
  pull: PullRequest;
  viewer: string | null;
  viewerHandle?: string | null | undefined;
  active: "conversation" | "files" | "checks" | "conflicts" | "reviewers" | "code-owners";
  /**
   * The merge readiness, where the page read it: its conflicts decide the
   * Conflicts tab (else the pull request's own mergeability) and alone
   * show the banner.
   */
  status?: Pick<PullStatus, "conflicts" | "head_sha"> | null | undefined;
}) {
  const page = pullPage(owner, repo, pull.number);
  const open = pull.state === "open";
  const readiness = status && status.head_sha === pull.head.sha ? status : null;
  const confirmed = readiness !== null && conflicted(readiness);
  const conflicts = readiness ? confirmed : pull.mergeable_state === "dirty";
  return (
    <>
      <SubjectHeading
        owner={owner}
        repo={repo}
        list={{ path: "pulls", name: "Pull requests" }}
        title={pull.title}
        number={pull.number}
      >
        <PullStatusBadge pull={pull} />
        <PullBranches pull={pull} viewer={viewer} viewerHandle={viewerHandle} />
        <span className="muted">opened {when(pull.created_at)}</span>
        {pull.head_ref_deleted && <span className="badge">head branch deleted</span>}
      </SubjectHeading>
      <nav aria-label="Pull request" className="tab-strip">
        <Link to={page} aria-current={active === "conversation" ? "page" : undefined}>
          Conversation
        </Link>
        <Link to={`${page}/files`} aria-current={active === "files" ? "page" : undefined}>
          Files changed
        </Link>
        <Link to={`${page}/checks`} aria-current={active === "checks" ? "page" : undefined}>
          Checks
        </Link>
        <Link to={`${page}/reviewers`} aria-current={active === "reviewers" ? "page" : undefined}>
          Reviewers
        </Link>
        <Link
          to={`${page}/code-owners`}
          aria-current={active === "code-owners" ? "page" : undefined}
        >
          Code owners
        </Link>
        {(conflicts || active === "conflicts") && open && (
          <Link to={`${page}/conflicts`} aria-current={active === "conflicts" ? "page" : undefined}>
            Conflicts
          </Link>
        )}
      </nav>
      {confirmed && open && active !== "conflicts" && (
        <section className="conflict-banner" aria-labelledby="conflict-banner-title">
          <h2 id="conflict-banner-title" className="conflict-banner-title">
            <span aria-hidden="true">✗</span> This branch has conflicts with{" "}
            <BranchName name={pull.base.ref} />
          </h2>
          <p>
            They must be resolved before it can be merged.{" "}
            <Link to={`${page}/conflicts`}>Resolve conflicts</Link>
          </p>
        </section>
      )}
    </>
  );
}
