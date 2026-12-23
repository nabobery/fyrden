import { Link, redirect } from "react-router";
import { FilterTabs } from "../components/filter-tabs.js";
import { Principal } from "../components/identity.js";
import { LabelChip } from "../components/label-chip.js";
import { Pager } from "../components/pager.js";
import { BranchName, PullStatusBadge } from "../components/pull-header.js";
import { RepoHeader } from "../components/repo-header.js";
import { RuledList, RuledRow } from "../components/ruled-list.js";
import { apiGet, signedInUser } from "../lib/api.server.js";
import { pickedComparePage } from "../lib/commits.js";
import { pageLinks, pageQuery } from "../lib/pages.js";
import { type PullRequest, pullPage, repoApiPath, when } from "../lib/pulls.js";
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
  };
}

export default function Pulls({ loaderData }: Route.ComponentProps) {
  const { repo, state, pulls, pages, viewer, viewerHandle } = loaderData;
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
        <Link className="button pulls-new" to={`${base}/compare`}>
          New pull request
        </Link>
      </div>
      {pulls.length === 0 ? (
        <p className="muted">
          {state === "all" ? "No pull requests yet." : `No ${state} pull requests.`}
        </p>
      ) : (
        <RuledList label="Pull requests">
          {pulls.map((p) => (
            <RuledRow key={p.number} icon={<PullStatusBadge pull={p} />}>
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
                #{p.number} · <BranchName name={p.head.ref} fork={p.head_repo_id !== null} /> into{" "}
                <BranchName name={p.base.ref} /> · by{" "}
                <Principal id={p.user.id} viewer={viewer} viewerHandle={viewerHandle} /> · opened{" "}
                {when(p.created_at)}
              </span>
            </RuledRow>
          ))}
        </RuledList>
      )}
      <Pager links={pages} label="Pull request" />
    </main>
  );
}
