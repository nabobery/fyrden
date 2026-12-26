import { Link, redirect } from "react-router";
import { FilterTabs } from "../components/filter-tabs.js";
import { LabelChip } from "../components/label-chip.js";
import { Pager } from "../components/pager.js";
import {
  BranchName,
  PullStatusBadge,
  SubjectColumns,
  SubjectOpened,
} from "../components/pull-header.js";
import { RepoHeader } from "../components/repo-header.js";
import { RuledList, RuledRow } from "../components/ruled-list.js";
import { apiGet, signedInUser, signInUrl } from "../lib/api.server.js";
import { pickedComparePage } from "../lib/commits.js";
import { pageLinks, pageQuery } from "../lib/pages.js";
import { type PullRequest, pullPage, repoApiPath } from "../lib/pulls.js";
import type { Repo } from "../lib/types.js";
import type { Route } from "./+types/repo.pulls";
import "./repo.pulls.css";

export function meta({ params }: Route.MetaArgs): Route.MetaDescriptors {
  return [{ title: `Pull requests · ${params.owner}/${params.repo} · Fyrden` }];
}

const STATES = ["open", "closed", "all"] as const;
type StateFilter = (typeof STATES)[number];

/** The listing's state filter from the page's URL (open unless it names another). */
function stateFilter(url: URL): StateFilter {
  const state = url.searchParams.get("state");
  return STATES.find((s) => s === state) ?? "open";
}

export async function loader({ request, context, params }: Route.LoaderArgs) {
  const url = new URL(request.url);
  if (url.searchParams.get("new") === "1")
    throw redirect(pickedComparePage(params.owner, params.repo, url.searchParams));
  const base = repoApiPath(params.owner, params.repo);
  const state = stateFilter(url);
  const [repo, page, user] = await Promise.all([
    apiGet<Repo>(context, request, base),
    apiGet<{ pull_requests: PullRequest[]; next_cursor: string | null }>(
      context,
      request,
      `${base}/pulls?state=${state}&${pageQuery(url, "cursor", 30)}`,
    ),
    signedInUser(context, request),
  ]);
  return {
    repo,
    state,
    pulls: page.pull_requests,
    pages: pageLinks(url, "cursor", page.next_cursor),
    viewer: user?.id ?? null,
    viewerHandle: user?.handle ?? null,
    signIn: signInUrl(request),
  };
}

export default function Pulls({ loaderData }: Route.ComponentProps) {
  const { repo, state, pulls, pages, viewer, viewerHandle, signIn } = loaderData;
  const base = `/${repo.owner}/${repo.name}`;
  return (
    <main>
      <RepoHeader repo={repo} active="pulls" />
      <div className="pulls-toolbar">
        <FilterTabs
          label="Filter pull requests"
          tabs={STATES.map((s) => ({
            to: s === "open" ? `${base}/pulls` : `${base}/pulls?state=${s}`,
            name: s === "open" ? "Open" : s === "closed" ? "Closed" : "All",
            current: state === s,
          }))}
        />
        {viewer === null ? (
          <a className="button primary pulls-new" href={signIn}>
            Sign in to propose changes
          </a>
        ) : (
          <Link className="button primary pulls-new" to={`${base}/compare`}>
            New pull request
          </Link>
        )}
      </div>
      {pulls.length === 0 ? (
        <p className="muted">
          {state === "all" ? "No pull requests yet." : `No ${state} pull requests.`}
        </p>
      ) : (
        <div className="subject-rows">
          <SubjectColumns kind="Pull request" />
          <RuledList label="Pull requests">
            {pulls.map((p) => (
              <RuledRow
                key={p.number}
                icon={<PullStatusBadge pull={p} />}
                meta={
                  <SubjectOpened
                    author={p.user}
                    agents={p.performed_via_agent_actors}
                    at={p.created_at}
                    viewer={viewer}
                    viewerHandle={viewerHandle}
                  />
                }
              >
                <Link className="ruled-row-title" to={pullPage(repo.owner, repo.name, p.number)}>
                  {p.title}
                </Link>{" "}
                {p.labels.length > 0 && (
                  <span className="ruled-row-labels">
                    {p.labels.map((label) => (
                      <LabelChip key={label.id} label={label} />
                    ))}
                  </span>
                )}
                <span className="ruled-row-detail">
                  <span className="subject-rows-number">#{p.number}</span>{" "}
                  <span className="subject-rows-branches">
                    <BranchName name={p.head.ref} fork={p.head_repo_id !== null} /> into{" "}
                    <BranchName name={p.base.ref} />
                  </span>
                </span>
              </RuledRow>
            ))}
          </RuledList>
        </div>
      )}
      <Pager links={pages} label="Pull request" />
    </main>
  );
}
