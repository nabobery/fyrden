import type { ActorSummary, listRepoAudit, Output } from "@fyrden/api-contract";
import { useEffect, useRef } from "react";
import { Form, Link, redirect, useActionData, useNavigation } from "react-router";
import { ConnectAgentSheet, grantPathFor } from "../components/connect-agent-sheet.js";
import {
  DelegationChain,
  GrantRepositories,
  type ListedGrant,
} from "../components/grant-summary.js";
import { Message } from "../components/message.js";
import { Pager } from "../components/pager.js";
import { Author } from "../components/pull-timeline.js";
import { RepoHeader } from "../components/repo-header.js";
import { RuledList, RuledRow } from "../components/ruled-list.js";
import { SettingsSection } from "../components/settings-shell.js";
import {
  apiCall,
  apiGet,
  assertSameOrigin,
  readForm,
  signedInUser,
  signInUrl,
} from "../lib/api.server.js";
import { type PageLinks, pageLinks, positiveId } from "../lib/pages.js";
import {
  problemCode,
  problemDetail,
  relativeWhen,
  repoApiPath,
  UNAVAILABLE_ACTOR,
  when,
} from "../lib/pulls.js";
import { pageUrl } from "../lib/target.js";
import type { Repo } from "../lib/types.js";
import { OTHER_VIEWER, sameViewer } from "../lib/viewer.server.js";
import type { Route } from "./+types/repo.agents";
import "./repo.agents.css";

export function meta({ params }: Route.MetaArgs): Route.MetaDescriptors {
  return [{ title: `Agents · ${params.owner}/${params.repo} · Fyrden` }];
}

type AuditPage = Output<typeof listRepoAudit>;
export type AuditEntry = AuditPage["entries"][number];

export const GRANTS_READ = 100;
const AUDIT_PAGE = 30;
const GRANT_ID = /^grt_[0-9A-HJKMNP-TV-Z]{26}$/;
const ACTION_SHAPE = /^[a-z_]+(?:\.[a-z_]+)*$/;
const MAX_ACTION_LENGTH = 100;
const MAX_ACTOR_ID_LENGTH = 64;
const MAX_CURSOR_LENGTH = 200;

export interface AuditFilters {
  action: string;
  actorId: string;
}

export type AuditRead =
  | {
      state: "read";
      entries: AuditEntry[];
      archivedBefore: number | null;
      pages: PageLinks;
      /** Which page this is, as the link that led here numbered it; null when it did not. */
      page: number | null;
    }
  | { state: "forbidden" }
  | { state: "stale"; restart: string }
  | { state: "refused"; detail: string }
  | { state: "unavailable" };

export type GrantsRead =
  { state: "read"; grants: ListedGrant[]; partial: boolean } | { state: "unavailable" };

export function auditFilters(url: URL): AuditFilters & { refusal: string | null } {
  const action = url.searchParams.get("action")?.trim() ?? "";
  const actorId = url.searchParams.get("actor_id")?.trim() ?? "";
  const cursor = url.searchParams.get("cursor") ?? "";
  const refusal =
    action !== "" && (action.length > MAX_ACTION_LENGTH || !ACTION_SHAPE.test(action))
      ? "An action is lower-case words joined by dots, such as pull_request.merge."
      : actorId.length > MAX_ACTOR_ID_LENGTH
        ? "That is not an account's id."
        : cursor.length > MAX_CURSOR_LENGTH
          ? "That page link is not one this page made: start from the first page."
          : null;
  return { action, actorId, refusal };
}

export function auditQuery(url: URL, filters: AuditFilters): string {
  const query = new URLSearchParams({ per_page: String(AUDIT_PAGE) });
  if (filters.action) query.set("action", filters.action);
  if (filters.actorId) query.set("actor_id", filters.actorId);
  const cursor = url.searchParams.get("cursor");
  if (cursor) query.set("cursor", cursor);
  return query.toString();
}

const MAX_PAGE_NUMBER = 100_000;

export function auditPageNumber(url: URL): number | null {
  if (!url.searchParams.has("cursor")) return 1;
  const page = positiveId(url.searchParams.get("page"));
  return page !== null && page >= 2 && page <= MAX_PAGE_NUMBER ? page : null;
}

function numberedPageLinks(url: URL, nextCursor: string | null, page: number | null): PageLinks {
  const unnumbered = new URL(url);
  unnumbered.searchParams.delete("page");
  const links = pageLinks(unnumbered, "cursor", nextCursor);
  if (links.next === null || page === null || page >= MAX_PAGE_NUMBER) return links;
  const next = new URL(links.next, url.origin);
  next.searchParams.set("page", String(page + 1));
  return { ...links, next: `${next.pathname}${next.search}` };
}

export function firstPageOf(url: URL): string {
  const page = pageUrl(url);
  page.searchParams.delete("cursor");
  page.searchParams.delete("page");
  const search = page.searchParams.toString();
  return search ? `${page.pathname}?${search}` : page.pathname;
}

export function activeGrantsFor(
  grants: readonly ListedGrant[],
  repoId: string,
  now: number,
): ListedGrant[] {
  return grants.filter(
    (g) =>
      g.revoked_at === null &&
      g.expires_at > now &&
      (g.repositories === null || g.repositories.includes(repoId)),
  );
}

function readAudit(
  answer: { status: number; body: unknown },
  url: URL,
  request: Request,
): AuditRead {
  if (answer.status === 401) throw redirect(signInUrl(request));
  if (answer.status === 200) {
    const page = answer.body as AuditPage;
    const number = auditPageNumber(url);
    return {
      state: "read",
      entries: page.entries,
      archivedBefore: page.archived_before,
      pages: numberedPageLinks(url, page.next_cursor, number),
      page: number,
    };
  }
  // The repository was just read: the log's 404 hides it from a reader who is not an administrator.
  if (answer.status === 403 || answer.status === 404) return { state: "forbidden" };
  if (answer.status === 409 && problemCode(answer.body) === "cursor_stale")
    return { state: "stale", restart: firstPageOf(url) };
  if (answer.status === 400 || answer.status === 422)
    return { state: "refused", detail: problemDetail(answer.body, "The log was not read.") };
  return { state: "unavailable" };
}

export async function loader({ request, context, params }: Route.LoaderArgs) {
  const url = new URL(request.url);
  const base = repoApiPath(params.owner, params.repo);
  const filters = auditFilters(url);
  const unread = { status: 503, body: null };
  const repoAnswer = apiGet<Repo>(context, request, base);
  const [viewer, repo, grantAnswer, auditAnswer] = await Promise.all([
    signedInUser(context, request),
    repoAnswer,
    apiCall<{ grants: ListedGrant[]; next_cursor: string | null }>(
      context,
      request,
      "GET",
      `/grants?per_page=${GRANTS_READ}`,
    ).catch(() => unread),
    repoAnswer.then((repo) =>
      repo.permissions?.admin === false || filters.refusal !== null
        ? null
        : apiCall<AuditPage>(
            context,
            request,
            "GET",
            `${base}/audit?${auditQuery(url, filters)}`,
          ).catch(() => unread),
    ),
  ]);
  if (!viewer) throw redirect(signInUrl(request));
  const now = Date.now();
  if (grantAnswer.status === 401) throw redirect(signInUrl(request));
  const grants: GrantsRead =
    grantAnswer.status === 200 && grantAnswer.body
      ? {
          state: "read",
          grants: activeGrantsFor(grantAnswer.body.grants, repo.id, now),
          partial: grantAnswer.body.next_cursor !== null,
        }
      : { state: "unavailable" };
  const audit: AuditRead =
    repo.permissions?.admin === false
      ? { state: "forbidden" }
      : auditAnswer === null
        ? { state: "refused", detail: filters.refusal ?? "" }
        : readAudit(auditAnswer, url, request);
  return {
    repo,
    viewer,
    origin: url.origin,
    now,
    grants,
    audit,
    filters: { action: filters.action, actorId: filters.actorId },
    filtered: filters.action !== "" || filters.actorId !== "",
    unfiltered: pageUrl(url).pathname,
  };
}

export async function action({ request, context }: Route.ActionArgs) {
  assertSameOrigin(request);
  const form = await readForm(request);
  if (form.get("intent") !== "revoke-grant")
    return { error: "That is not something this page does." };
  if (!(await sameViewer(context, request, form))) return { error: OTHER_VIEWER };
  const grant = String(form.get("grant") ?? "");
  if (!GRANT_ID.test(grant)) return { error: "No such grant." };
  // The API lets only the grant's own user or agents revoke it, whoever administers the repository.
  const revoked = await apiCall(context, request, "DELETE", `/grants/${grant}`);
  if (revoked.status === 401) throw redirect(signInUrl(request));
  return revoked.status === 200
    ? { done: "Grant revoked." }
    : { error: problemDetail(revoked.body, "The grant was not revoked.") };
}

const DETAIL_LABELS: readonly [keyof AuditEntry["details"], string][] = [
  ["number", "#"],
  ["comment", "comment "],
  ["thread", "thread "],
  ["milestone", "milestone "],
  ["label", "label "],
  ["release", "release "],
  ["tag", "tag "],
  ["method", "by "],
  ["refs", ""],
  ["via", "via "],
  ["reason", "reason: "],
];

export function detailPhrases(details: AuditEntry["details"]): string[] {
  const phrases: string[] = [];
  for (const [key, label] of DETAIL_LABELS) {
    const value = details[key];
    if (value === undefined) continue;
    if (key === "refs") phrases.push(`${value} ${value === 1 ? "ref" : "refs"}`);
    else phrases.push(`${label}${value}`);
  }
  if (details.base !== undefined || details.head !== undefined)
    phrases.push(`${details.head ?? "?"} into ${details.base ?? "?"}`);
  if (details.sha !== undefined) phrases.push(details.sha.slice(0, 7));
  return phrases;
}

// `actor_id` matches an entry's actor, never an agent in its delegation chain.
export function actorChoices(
  entries: readonly AuditEntry[],
  chosen: string,
): { id: string; label: string }[] {
  const seen = new Map<string, string>();
  for (const { actor } of entries)
    if (actor && !seen.has(actor.id)) seen.set(actor.id, labelOf(actor));
  if (chosen && !seen.has(chosen)) seen.set(chosen, "the account chosen");
  return [...seen].map(([id, label]) => ({ id, label }));
}

function labelOf(actor: ActorSummary): string {
  if (actor.login === null) return UNAVAILABLE_ACTOR;
  return actor.type === "agent" ? `${actor.login} (agent)` : actor.login;
}

function GrantRow({
  grant,
  grants,
  viewer,
  busy,
}: {
  grant: ListedGrant;
  grants: readonly ListedGrant[];
  viewer: string;
  busy: boolean;
}) {
  const mine = grant.grantor_id === viewer;
  return (
    <RuledRow
      meta={
        mine && (
          <Form method="post" className="repo-agents-revoke">
            <input type="hidden" name="viewer" value={viewer} />
            <input type="hidden" name="grant" value={grant.id} />
            <button
              className="danger"
              type="submit"
              name="intent"
              value="revoke-grant"
              disabled={busy}
              aria-label={`Revoke ${grant.agent}'s grant`}
            >
              Revoke
            </button>
          </Form>
        )
      }
    >
      <DelegationChain grant={grant} grants={grants} />
      <span className="repo-agents-facts">
        <span>
          <span className="visually-hidden">Scopes: </span>
          <code>{grant.scopes.join(", ")}</code>
        </span>
        <GrantRepositories grant={grant} />
        <span>
          Expires{" "}
          <time dateTime={new Date(grant.expires_at).toISOString()}>
            {new Date(grant.expires_at).toISOString().slice(0, 10)}
          </time>
        </span>
      </span>
    </RuledRow>
  );
}

function AuditRow({
  entry,
  viewer,
  viewerHandle,
  now,
}: {
  entry: AuditEntry;
  viewer: string;
  viewerHandle: string;
  now: number;
}) {
  const phrases = detailPhrases(entry.details);
  return (
    <RuledRow>
      <span className="repo-audit-who">
        {entry.actor === null ? (
          <span className="muted">The system</span>
        ) : (
          <Author
            actor={entry.actor}
            agents={entry.performed_via_agent_actors}
            viewer={viewer}
            viewerHandle={viewerHandle}
          />
        )}
        <code className="repo-audit-action">{entry.action}</code>
      </span>
      <span className="repo-audit-facts">
        {phrases.length > 0 && (
          <span className="repo-audit-details">
            <span className="visually-hidden">Details: </span>
            {phrases.join(" · ")}
          </span>
        )}
        <time dateTime={new Date(entry.at).toISOString()} title={when(entry.at)}>
          {relativeWhen(entry.at, now)}
        </time>
      </span>
    </RuledRow>
  );
}

function AuditFilterForm({
  filters,
  entries,
  unfiltered,
  filtered,
}: {
  filters: AuditFilters;
  entries: readonly AuditEntry[];
  unfiltered: string;
  filtered: boolean;
}) {
  const actions = [...new Set(entries.map((e) => e.action))].sort();
  const actionField = useRef<HTMLInputElement>(null);
  const actorField = useRef<HTMLSelectElement>(null);
  useEffect(() => {
    if (actionField.current) actionField.current.value = filters.action;
    if (actorField.current) actorField.current.value = filters.actorId;
  }, [filters.action, filters.actorId]);
  return (
    <Form method="get" className="repo-audit-filters">
      <div className="repo-audit-field">
        <label htmlFor="audit-action">Action</label>
        <input
          ref={actionField}
          id="audit-action"
          name="action"
          list="audit-actions"
          defaultValue={filters.action}
          placeholder="pull_request.merge"
          maxLength={MAX_ACTION_LENGTH}
          autoComplete="off"
          spellCheck={false}
        />
        <datalist id="audit-actions">
          {actions.map((name) => (
            <option key={name} value={name} />
          ))}
        </datalist>
      </div>
      <div className="repo-audit-field">
        <label htmlFor="audit-actor">Done by</label>
        <select ref={actorField} id="audit-actor" name="actor_id" defaultValue={filters.actorId}>
          <option value="">Anyone</option>
          {actorChoices(entries, filters.actorId).map((choice) => (
            <option key={choice.id} value={choice.id}>
              {choice.label}
            </option>
          ))}
        </select>
      </div>
      <p className="repo-audit-filter-actions">
        <button type="submit">Filter</button>
        {filtered && <Link to={unfiltered}>Clear filters</Link>}
      </p>
    </Form>
  );
}

function emptyText(pages: PageLinks, filtered: boolean): string {
  if (pages.next) return "None of the entries this page looked at match: go on to the next page.";
  if (pages.first) return filtered ? "No more matching entries." : "No more entries.";
  return filtered ? "No entries match these filters." : "Nothing has been recorded yet.";
}

function filtersText(filters: AuditFilters, actorLabel: string | undefined): string {
  const applied = [
    filters.action && `action ${filters.action}`,
    filters.actorId && `done by ${actorLabel ?? "the account chosen"}`,
  ].filter(Boolean);
  return applied.length ? ` Filters: ${applied.join(", ")}.` : "";
}

function resultText(
  entries: readonly AuditEntry[],
  pages: PageLinks,
  page: number | null,
  filters: AuditFilters,
  actorLabel: string | undefined,
): string {
  const newest = entries[0];
  const oldest = entries.at(-1);
  const later = page === null ? "a later page" : `page ${page}`;
  const shown =
    newest === undefined || oldest === undefined
      ? `${page !== null && page > 1 ? `Page ${page}. ` : ""}${emptyText(pages, filters.action !== "" || filters.actorId !== "")}`
      : `${entries.length} ${entries.length === 1 ? "entry" : "entries"} shown${
          pages.first ? ` on ${later}` : ""
        }: ${
          newest === oldest
            ? `log entry ${newest.id}`
            : `log entries ${newest.id} back to ${oldest.id}`
        }.`;
  return `${shown}${filtersText(filters, actorLabel)}`;
}

function AuditLog({
  audit,
  filters,
  filtered,
  unfiltered,
  viewer,
  viewerHandle,
  now,
}: {
  audit: AuditRead;
  filters: AuditFilters;
  filtered: boolean;
  unfiltered: string;
  viewer: string;
  viewerHandle: string;
  now: number;
}) {
  if (audit.state === "forbidden")
    return (
      <Message tone="info" announce={false}>
        Only this repository's administrators can read its audit log. Your grants for it are above.
      </Message>
    );
  if (audit.state === "unavailable")
    return (
      <Message tone="warning" announce={false}>
        The audit log could not be read just now; reload to try again.
      </Message>
    );
  const entries = audit.state === "read" ? audit.entries : [];
  return (
    <>
      <AuditFilterForm
        filters={filters}
        entries={entries}
        unfiltered={unfiltered}
        filtered={filtered}
      />
      <p className="visually-hidden" role="status">
        {audit.state === "read"
          ? resultText(
              audit.entries,
              audit.pages,
              audit.page,
              filters,
              actorChoices(audit.entries, filters.actorId).find((c) => c.id === filters.actorId)
                ?.label,
            )
          : ""}
      </p>
      {audit.state === "stale" && (
        <Message tone="warning" announce={false}>
          The repository was restored since that page was listed.{" "}
          <Link to={audit.restart}>Start again from the newest entries</Link>.
        </Message>
      )}
      {audit.state === "refused" && <Message tone="error">{audit.detail}</Message>}
      {audit.state === "read" && (
        <>
          {audit.archivedBefore !== null && (
            <p className="muted repo-audit-archived">
              Complete only for events after{" "}
              <time dateTime={new Date(audit.archivedBefore).toISOString()}>
                {when(audit.archivedBefore)}
              </time>
              : older ones may have moved to the archive.
            </p>
          )}
          {entries.length === 0 ? (
            <p className="muted">{emptyText(audit.pages, filtered)}</p>
          ) : (
            <RuledList label="Audit log">
              {entries.map((entry) => (
                <AuditRow
                  key={entry.id}
                  entry={entry}
                  viewer={viewer}
                  viewerHandle={viewerHandle}
                  now={now}
                />
              ))}
            </RuledList>
          )}
          <Pager links={audit.pages} label="Audit log" />
        </>
      )}
    </>
  );
}

export default function RepoAgents({ loaderData }: Route.ComponentProps) {
  const result = useActionData<typeof action>();
  const busy = useNavigation().state !== "idle";
  const { repo, viewer, origin, now, grants, audit, filters, filtered, unfiltered } = loaderData;
  const fullName = `${repo.owner}/${repo.name}`;
  return (
    <main>
      <RepoHeader repo={repo} active="agents" />
      <div role="status">
        {result && "done" in result && (
          <Message tone="success" announce={false}>
            {result.done}
          </Message>
        )}
      </div>
      {result && "error" in result && <Message tone="error">{result.error}</Message>}
      <SettingsSection
        id="repo-agents-grants"
        title="Your grants for this repository"
        actions={<ConnectAgentSheet origin={origin} repository={fullName} />}
      >
        <p className="muted">
          Your unrevoked, unexpired grants that reach this repository. Only you, or the agents
          themselves, can revoke them.
        </p>
        {grants.state === "unavailable" ? (
          <Message tone="warning" announce={false}>
            Your grants could not be read just now; reload to try again.
          </Message>
        ) : grants.grants.length === 0 ? (
          <p className="muted">
            {grants.partial
              ? "None of the grants checked reaches this repository."
              : "No grant of yours reaches this repository."}
          </p>
        ) : (
          <RuledList label="Your grants for this repository">
            {grants.grants.map((grant) => (
              <GrantRow
                key={grant.id}
                grant={grant}
                grants={grants.grants}
                viewer={viewer.id}
                busy={busy}
              />
            ))}
          </RuledList>
        )}
        {grants.state === "read" && grants.partial && (
          <p className="muted">
            Only your newest grants were checked:{" "}
            <Link to="/settings/agents#grants">see them all</Link>.
          </p>
        )}
        <p className="repo-agents-links">
          <Link to={grantPathFor(fullName)}>Grant an agent access to {fullName}</Link>
        </p>
      </SettingsSection>
      <SettingsSection id="repo-agents-audit" title="Recent activity">
        <AuditLog
          audit={audit}
          filters={filters}
          filtered={filtered}
          unfiltered={unfiltered}
          viewer={viewer.id}
          viewerHandle={viewer.handle}
          now={now}
        />
      </SettingsSection>
    </main>
  );
}
