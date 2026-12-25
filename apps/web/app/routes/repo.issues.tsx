import { useRef } from "react";
import { Form, Link, redirect, useActionData, useNavigation } from "react-router";
import { FilterTabs } from "../components/filter-tabs.js";
import { LabelChip } from "../components/label-chip.js";
import { Pager } from "../components/pager.js";
import { SubjectColumns, SubjectOpened } from "../components/pull-header.js";
import { RepoHeader } from "../components/repo-header.js";
import { RuledList, RuledRow } from "../components/ruled-list.js";
import { StatusBadge } from "../components/status-badge.js";
import {
  apiCall,
  apiCallBounded,
  apiGet,
  assertSameOrigin,
  bodyOf,
  checkSession,
  readForm,
} from "../lib/api.server.js";
import {
  ISSUE_FILTERS,
  ISSUE_FORM_MAX_BYTES,
  ISSUE_STATES,
  type Issue,
  type IssuesPage,
  issuePage,
  issueStatus,
  listingOf,
} from "../lib/issues.js";
import { pageLinks, pageQuery } from "../lib/pages.js";
import { field, problemDetail, pullPage, rawField, repoApiPath } from "../lib/pulls.js";
import type { Repo } from "../lib/types.js";
import type { Route } from "./+types/repo.issues";
import "./repo.pulls.css";

export function meta({ params }: Route.MetaArgs): Route.MetaDescriptors {
  return [{ title: `Issues · ${params.owner}/${params.repo} · Fyrden` }];
}

const FILTER_LABEL = {
  labels: "Labels (names, comma-separated)",
  label_ids: "Label ids (comma-separated, for names holding a comma)",
  assignee: "Assignee (a handle, none or *)",
  milestone: "Milestone (a number, none or *)",
  creator: "Author (a handle)",
} as const;

export async function loader({ request, context, params }: Route.LoaderArgs) {
  const url = new URL(request.url);
  const base = repoApiPath(params.owner, params.repo);
  const { state, kind, filters } = listingOf(url);
  const query = new URLSearchParams({
    state,
    ...(kind === "issues" && { type: "issues" }),
    ...filters,
  });
  const [repo, page, session] = await Promise.all([
    apiGet<Repo>(context, request, base),
    apiCallBounded<IssuesPage>(
      context,
      request,
      `${base}/issues?${query}&${pageQuery(url, "cursor", 30)}`,
    ),
    checkSession(context, request),
  ]);
  const listed = bodyOf(page, request);
  return {
    repo,
    state,
    kind,
    filters,
    issues: listed.issues,
    pages: pageLinks(url, "cursor", listed.next_cursor),
    viewer: session.state === "signed-in" ? session.user.id : null,
    viewerHandle: session.state === "signed-in" ? session.user.handle : null,
    viewerKnown: session.state !== "unknown",
    proposed: url.searchParams.get("new") === "1",
  };
}

export async function action({ request, context, params }: Route.ActionArgs) {
  assertSameOrigin(request);
  const form = await readForm(request, ISSUE_FORM_MAX_BYTES);
  const body = rawField(form, "body");
  // The form was made for one viewer: another signed in since (another tab) sends nothing.
  const session = await checkSession(context, request);
  const draft = (viewer: string) => ({ title: field(form, "title"), body, viewer });
  if (session.state === "unknown")
    // Not known who is signed in: nothing is sent; the text comes back to the form's viewer.
    return {
      error: "Your session could not be checked just now: nothing was sent; send it again.",
      draft: draft(field(form, "viewer")),
    };
  if (session.state !== "signed-in" || session.user.id !== field(form, "viewer"))
    return { error: "You are signed in as someone else now: reload the page.", draft: undefined };
  let made: Awaited<ReturnType<typeof apiCall<Issue>>>;
  try {
    made = await apiCall<Issue>(
      context,
      request,
      "POST",
      `${repoApiPath(params.owner, params.repo)}/issues`,
      { title: field(form, "title"), ...(body.trim() && { body }) },
    );
  } catch {
    return {
      error:
        "Fyrden could not be reached, or its answer read: the issue may or may not have been opened. Check the list before sending again (your text is kept below).",
      draft: draft(session.user.id),
    };
  }
  if (made.status !== 201)
    return {
      error: problemDetail(made.body, "The issue was not opened."),
      draft: draft(session.user.id),
    };
  return redirect(issuePage(params.owner, params.repo, made.body.number));
}

export default function Issues({ loaderData }: Route.ComponentProps) {
  const failed = useActionData<typeof action>();
  const navigation = useNavigation();
  const { repo, state, kind, filters, issues, pages, proposed } = loaderData;
  // A failed session check keeps the viewer last known (its draft with it); a confirmed one is taken.
  const known = useRef(loaderData.viewer);
  if (loaderData.viewerKnown) known.current = loaderData.viewer;
  const viewer = known.current;
  const draft = failed?.draft?.viewer === viewer ? failed?.draft : undefined;
  const base = `/${repo.owner}/${repo.name}`;
  const withState = (s: string) => {
    const query = new URLSearchParams({
      ...(s !== "open" && { state: s }),
      ...(kind === "all" && { kind }),
      ...filters,
    });
    const search = query.toString();
    return search ? `${base}/issues?${search}` : `${base}/issues`;
  };
  const filtered = Object.keys(filters).length > 0;
  const kept = new URLSearchParams({
    ...(state !== "open" && { state }),
    ...(kind === "all" && { kind }),
  }).toString();
  // Clearing the filters keeps the state and kinds asked for.
  const withoutFilters = kept ? `${base}/issues?${kept}` : `${base}/issues`;
  return (
    <main>
      <RepoHeader repo={repo} active="issues" />
      <FilterTabs
        label="Issues"
        tabs={[
          { to: `${base}/issues`, name: "Issues", current: true },
          { to: `${base}/labels`, name: "Labels", current: false },
          { to: `${base}/milestones`, name: "Milestones", current: false },
        ]}
      />
      <FilterTabs
        label="Filter issues by state"
        tabs={ISSUE_STATES.map((s) => ({
          to: withState(s),
          name: s === "open" ? "Open" : s === "closed" ? "Closed" : "All",
          current: state === s,
        }))}
      />
      <details className="panel" open={filtered}>
        <summary>Filters</summary>
        {/* Keyed by the filters applied: its fields always show them (clearing clears them). */}
        <Form method="get" key={JSON.stringify(filters)}>
          {state !== "open" && <input type="hidden" name="state" value={state} />}
          {kind === "all" && <input type="hidden" name="kind" value="all" />}
          {ISSUE_FILTERS.map((name) => (
            <p key={name}>
              <label htmlFor={`filter-${name}`}>{FILTER_LABEL[name]}</label>
              <input id={`filter-${name}`} name={name} defaultValue={filters[name] ?? ""} />
            </p>
          ))}
          <p className="row">
            <button type="submit">Filter</button>
            {filtered && <Link to={withoutFilters}>Clear filters</Link>}
          </p>
        </Form>
      </details>
      {issues.length === 0 ? (
        <p className="muted">
          {pages.first || pages.next
            ? "None on this page (filtered pages can be short)."
            : filtered
              ? "No issues match."
              : state === "all"
                ? "No issues yet."
                : `No ${state} issues.`}
        </p>
      ) : (
        <div className="subject-rows">
          <SubjectColumns kind="Issue" />
          <RuledList label="Issues">
            {issues.map((issue) => {
              const status = issueStatus(issue);
              return (
                <RuledRow
                  key={issue.number}
                  icon={<StatusBadge tone={status.tone}>{status.label}</StatusBadge>}
                  meta={
                    <SubjectOpened
                      author={issue.user}
                      agents={issue.performed_via_agent_actors}
                      at={issue.created_at}
                      viewer={viewer}
                      viewerHandle={loaderData.viewerHandle}
                    />
                  }
                >
                  <Link
                    className="ruled-row-title"
                    to={
                      issue.pull_request
                        ? pullPage(repo.owner, repo.name, issue.number)
                        : issuePage(repo.owner, repo.name, issue.number)
                    }
                  >
                    {issue.title}
                  </Link>{" "}
                  {issue.labels.length > 0 && (
                    <span className="ruled-row-labels">
                      {issue.labels.map((label) => (
                        <LabelChip key={label.id} label={label} />
                      ))}
                    </span>
                  )}
                  <span className="ruled-row-detail">
                    <span className="subject-rows-number">#{issue.number}</span>
                  </span>
                </RuledRow>
              );
            })}
          </RuledList>
        </div>
      )}
      <Pager links={pages} label="Issue" />
      {!loaderData.viewerKnown && (
        <p className="muted" role="status">
          Your session could not be checked just now; your draft is kept.
        </p>
      )}
      {viewer !== null && (
        // Keyed by the repository and who writes: another viewer's page starts empty.
        <details
          key={`${repo.full_name}:${viewer}`}
          className="panel"
          open={proposed || draft !== undefined}
        >
          <summary>New issue</summary>
          <Form method="post">
            <input type="hidden" name="viewer" value={viewer} />
            <label htmlFor="issue-title">Title</label>
            <input
              id="issue-title"
              name="title"
              required
              maxLength={256}
              size={60}
              defaultValue={draft?.title ?? ""}
            />
            <label htmlFor="issue-body">Description (Markdown, optional)</label>
            <textarea
              id="issue-body"
              name="body"
              className="short"
              defaultValue={draft?.body ?? ""}
            />
            <p>
              <button
                className="primary"
                type="submit"
                disabled={navigation.state === "submitting"}
              >
                Open issue
              </button>
            </p>
            {failed?.error && (
              <p className="error" role="alert">
                {failed.error}
              </p>
            )}
          </Form>
        </details>
      )}
    </main>
  );
}
