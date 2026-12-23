import type { listMembers, listTeams, listUserOrgs, Output } from "@fyrden/api-contract";
import { isReservedHandle, isValidHandle } from "@fyrden/domain";
import type { ReactNode } from "react";
import { data, Link, type RouterContextProvider } from "react-router";
import { Message } from "../components/message.js";
import { Pager } from "../components/pager.js";
import { VisibilityTag } from "../components/repo-header.js";
import { RuledList, RuledRow } from "../components/ruled-list.js";
import { ORG_SETTINGS } from "../components/settings-shell.js";
import { type ApiResult, apiCall, apiCallBounded, bodyOf } from "../lib/api.server.js";
import { pageLinks, pageQuery } from "../lib/pages.js";
import type { ReposPage } from "../lib/types.js";
import type { Route } from "./+types/org";
import "./org.css";

export const ORG_REPOS_PER_PAGE = 30;
export const ORG_SUMMARY = 20;
const MY_ORGS_PAGES = 2;

type Role = Output<typeof listUserOrgs>[number]["role"];

export function meta({ params }: Route.MetaArgs): Route.MetaDescriptors {
  return [{ title: `${params.org} · Fyrden` }];
}

const notFound = () => data("Not found", { status: 404 });

/** The viewer's role in `org` and its handle as written there, from their own list; null when not found. */
async function viewerRole(
  context: Readonly<RouterContextProvider>,
  request: Request,
  org: string,
): Promise<{ login: string; role: Role } | null> {
  const wanted = org.toLowerCase();
  for (let page = 1; page <= MY_ORGS_PAGES; page++) {
    const res = await apiCall<Output<typeof listUserOrgs>>(
      context,
      request,
      "GET",
      `/user/orgs?per_page=100&page=${page}`,
    ).catch(() => null);
    if (res?.status !== 200 || !Array.isArray(res.body)) return null;
    const found = res.body.find((o) => o.login.toLowerCase() === wanted);
    if (found) return { login: found.login, role: found.role };
    if (res.body.length < 100) return null;
  }
  return null;
}

/** A summary the page can do without: null when it could not be read. */
async function optional<T>(read: Promise<ApiResult<T>>): Promise<T | null> {
  const res = await read.catch(() => null);
  return res?.status === 200 ? res.body : null;
}

/**
 * An organization's overview for its members: its repositories, a page at a time, the first
 * of its members and teams, and its settings for owners. An organization that does not exist
 * and one the viewer is not a member of are the same plain 404.
 */
export async function loader({ request, context, params }: Route.LoaderArgs) {
  const org = params.org;
  if (!isValidHandle(org) || isReservedHandle(org)) throw notFound();
  const url = new URL(request.url);
  const base = `/orgs/${encodeURIComponent(org)}`;
  const repos = await apiCallBounded<ReposPage>(
    context,
    request,
    `${base}/repos?${pageQuery(url, "cursor", ORG_REPOS_PER_PAGE)}`,
  );
  if (repos.status === 404) throw notFound();
  const listed = bodyOf(repos, request);
  const [members, teams, viewer] = await Promise.all([
    optional(
      apiCall<Output<typeof listMembers>>(
        context,
        request,
        "GET",
        `${base}/members?per_page=${ORG_SUMMARY}`,
      ),
    ),
    optional(
      apiCall<Output<typeof listTeams>>(
        context,
        request,
        "GET",
        `${base}/teams?per_page=${ORG_SUMMARY}`,
      ),
    ),
    viewerRole(context, request, org),
  ]);
  return {
    login: viewer?.login ?? listed.repos[0]?.owner ?? org,
    role: viewer?.role ?? null,
    repos: listed.repos.map(({ id, owner, name, visibility, description, fork }) => ({
      id,
      owner,
      name,
      visibility,
      description,
      fork,
    })),
    pages: pageLinks(url, "cursor", listed.next_cursor),
    members: members && {
      list: members.members.map(({ id, login, role }) => ({ id, login, role })),
      more: members.next_cursor !== null,
    },
    teams: teams && {
      list: teams.teams.map(({ slug, name }) => ({ slug, name })),
      more: teams.next_cursor !== null,
    },
  };
}

function Summary({
  id,
  title,
  more,
  empty,
  children,
}: {
  id: string;
  title: string;
  more: boolean;
  empty: string | null;
  children: ReactNode;
}) {
  return (
    <section className="org-summary" aria-labelledby={id}>
      <h2 id={id}>{title}</h2>
      {empty !== null ? <p className="muted">{empty}</p> : children}
      {more && <p className="muted">{`Only the first ${ORG_SUMMARY} are listed.`}</p>}
    </section>
  );
}

export default function Organization({ loaderData }: Route.ComponentProps) {
  const { login, role, repos, pages, members, teams } = loaderData;
  const scope = { kind: "organization" as const, org: login };
  return (
    <main className="org-page">
      <div className="org-head">
        <h1>{login}</h1>
        <span className="repo-visibility">Organization</span>
        {role !== null && (
          <span className="muted">
            {role === "admin" ? "You are an owner" : "You are a member"}
          </span>
        )}
      </div>
      <div className="org-layout">
        <section className="org-repos" aria-labelledby="org-repos-title">
          <h2 id="org-repos-title">Repositories</h2>
          {repos.length === 0 ? (
            <Message tone="info" announce={false}>
              {pages.first ? "No more repositories." : "No repositories yet."}
            </Message>
          ) : (
            <RuledList label="Repositories">
              {repos.map((r) => (
                <RuledRow key={r.id}>
                  <Link className="ruled-row-title" to={`/${r.owner}/${r.name}`}>
                    {r.name}
                  </Link>{" "}
                  <VisibilityTag visibility={r.visibility} />
                  {r.fork && <span className="repo-visibility">Fork</span>}
                  {r.description && <span className="ruled-row-detail">{r.description}</span>}
                </RuledRow>
              ))}
            </RuledList>
          )}
          <Pager links={pages} label="Repositories" />
        </section>
        <aside className="org-side" aria-label="About this organization">
          {members && (
            <Summary
              id="org-members-title"
              title="Members"
              more={members.more}
              empty={members.list.length === 0 ? "No members." : null}
            >
              {/* biome-ignore lint/a11y/noRedundantRoles: Safari drops a markerless list's semantics (verified: https://developer.mozilla.org/en-US/docs/Web/CSS/list-style#accessibility). */}
              <ul role="list" className="org-names" aria-label="Members">
                {members.list.map((m) => (
                  <li key={m.id}>
                    {m.login}
                    {m.role === "admin" && <span className="repo-visibility">Owner</span>}
                  </li>
                ))}
              </ul>
            </Summary>
          )}
          {teams && (
            <Summary
              id="org-teams-title"
              title="Teams"
              more={teams.more}
              empty={teams.list.length === 0 ? "No teams." : null}
            >
              {/* biome-ignore lint/a11y/noRedundantRoles: Safari drops a markerless list's semantics (verified: https://developer.mozilla.org/en-US/docs/Web/CSS/list-style#accessibility). */}
              <ul role="list" className="org-names" aria-label="Teams">
                {teams.list.map((t) => (
                  <li key={t.slug}>{t.name}</li>
                ))}
              </ul>
            </Summary>
          )}
          <nav className="org-summary org-links" aria-labelledby="org-settings-title">
            <h2 id="org-settings-title">Settings</h2>
            {role === "admin" ? (
              // biome-ignore lint/a11y/noRedundantRoles: Safari drops a markerless list's semantics (verified: https://developer.mozilla.org/en-US/docs/Web/CSS/list-style#accessibility).
              <ul role="list" className="org-names">
                {ORG_SETTINGS.filter((entry) => entry.visible(scope)).map((entry) => (
                  <li key={entry.key}>
                    <Link to={entry.path(scope)}>{entry.label}</Link>
                  </li>
                ))}
              </ul>
            ) : (
              <p className="muted">Owners only.</p>
            )}
            <Link to="/settings/organizations">Your organizations</Link>
          </nav>
        </aside>
      </div>
    </main>
  );
}
