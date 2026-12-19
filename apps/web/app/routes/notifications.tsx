import { Form, Link, redirect, useNavigation } from "react-router";
import { DegradedNote, InboxNav, type InboxTab } from "../components/inbox-nav.js";
import { Message } from "../components/message.js";
import { Pager } from "../components/pager.js";
import { RuledList, RuledRow } from "../components/ruled-list.js";
import {
  apiCall,
  apiGet,
  assertSameOrigin,
  readForm,
  signedInUser,
  signInUrl,
} from "../lib/api.server.js";
import { useKeptActionData } from "../lib/kept-action.js";
import { pageLinks, pageQuery } from "../lib/pages.js";
import { LiveNote, useLiveHints } from "../lib/use-live.js";
import { OTHER_VIEWER, sameViewer } from "../lib/viewer.server.js";
import type { Route } from "./+types/notifications";
import "./inbox.css";

/*
 * The inbox: the signed-in person's notification threads, as GitHub's
 * notifications page shows them (Unread, All, Participating), newest
 * first, paged by the API's cursor. A thread is marked read or done here,
 * or every unread one read. Threads link to their issue or pull request.
 * The digests of watched repositories are a page of their own beside the
 * tabs (`notifications.digests`).
 */

export function meta(): Route.MetaDescriptors {
  return [{ title: "Inbox · Fyrden" }];
}

interface Thread {
  id: string;
  repository: { full_name: string; name: string; owner: { login: string } };
  subject: { title: string; url: string; type: "Issue" | "PullRequest" };
  reason: string;
  unread: boolean;
  updated_at: string;
}

interface Page {
  notifications: Thread[];
  next_cursor: string | null;
  delivery: "complete" | "degraded";
}

type Tab = Exclude<InboxTab, "digests">;

const QUERIES = {
  unread: "",
  all: "all=true",
  participating: "participating=true",
} as const satisfies Record<Tab, string>;

const tabOf = (url: URL): Tab => {
  const asked = url.searchParams.get("tab");
  return asked !== null && Object.hasOwn(QUERIES, asked) ? (asked as Tab) : "unread";
};

export async function loader({ request, context }: Route.LoaderArgs) {
  const url = new URL(request.url);
  const tab = tabOf(url);
  const query = QUERIES[tab];
  const [viewer, page] = await Promise.all([
    signedInUser(context, request),
    apiGet<Page>(
      context,
      request,
      `/notifications?${[query, pageQuery(url, "cursor", 50)].filter(Boolean).join("&")}`,
    ),
  ]);
  if (!viewer) throw redirect(signInUrl(request));
  return {
    viewer: viewer.id,
    tab,
    threads: page.notifications.map((t) => ({ ...t, page: pageOf(t) })),
    degraded: page.delivery === "degraded",
    pages: pageLinks(url, "cursor", page.next_cursor),
  };
}

/** A thread's issue or pull request page: its number is the last segment of its API URL. */
function pageOf(thread: Thread): string | null {
  const number = /\/(?:issues|pulls)\/([1-9][0-9]{0,15})$/.exec(thread.subject.url)?.[1];
  if (!number) return null;
  const { owner, name } = { owner: thread.repository.owner.login, name: thread.repository.name };
  const repo = `/${encodeURIComponent(owner)}/${encodeURIComponent(name)}`;
  return `${repo}/${thread.subject.type === "PullRequest" ? "pull" : "issues"}/${number}`;
}

export async function action({ request, context }: Route.ActionArgs) {
  assertSameOrigin(request);
  const form = await readForm(request);
  const intent = String(form.get("intent") ?? "");
  if (!(await sameViewer(context, request, form))) return { error: OTHER_VIEWER };
  const id = String(form.get("id") ?? "");
  const thread = `/notifications/threads/${encodeURIComponent(id)}`;
  type Answer = { status: number; body: { detail?: string } | null };
  if (intent === "read") {
    const read = (await apiCall(context, request, "PATCH", thread)) as Answer;
    return read.status === 205 || read.status === 200
      ? { done: "Marked read." }
      : { error: read.body?.detail ?? "It was not marked read." };
  }
  if (intent === "done") {
    const done = (await apiCall(context, request, "DELETE", thread)) as Answer;
    return done.status === 204
      ? { done: "Marked done: it comes back when something new happens." }
      : { error: done.body?.detail ?? "It was not marked done." };
  }
  if (intent === "read-all") {
    const before = String(form.get("before") ?? "");
    const marked = (await apiCall(context, request, "PUT", "/notifications", {
      ...(before && { last_read_at: before }),
    })) as Answer;
    // One request marks up to 500: the page offers to go on from the same time.
    return marked.status === 202 || marked.status === 205
      ? {
          done: "Marked up to 500 threads read. If some are still unread, mark again: it goes on from the same time.",
          before,
        }
      : { error: marked.body?.detail ?? "They were not marked read." };
  }
  return { error: "That is not something this page does." };
}

const REASONS: Record<string, string> = {
  review_requested: "Review requested",
  mention: "Mentioned",
  team_mention: "Team mentioned",
  assign: "Assigned",
  author: "Yours",
  manual: "Subscribed",
  comment: "Commented",
  subscribed: "Watching",
  state_change: "State changed",
};

export default function Inbox({ loaderData }: Route.ComponentProps) {
  // Kept through the page's live rereads (an answer saying what to do next, or why not).
  const result = useKeptActionData<typeof action>();
  const busy = useNavigation().state !== "idle";
  const { tab, threads, degraded, pages, viewer } = loaderData;
  const live = useLiveHints(() => true);
  // Marking again after a partial pass keeps that pass's time, so nothing newer is marked.
  const newest =
    result && "before" in result && result.before ? result.before : threads[0]?.updated_at;
  const viewerField = <input type="hidden" name="viewer" value={viewer} />;
  return (
    <main>
      <h1 className="inbox-title">Inbox</h1>
      <InboxNav current={tab} />
      <LiveNote status={live} />
      {degraded && <DegradedNote />}
      {result && "done" in result && <Message tone="success">{result.done}</Message>}
      {result && "error" in result && <Message tone="error">{result.error}</Message>}
      <div className="inbox-head">
        <h2 className="inbox-section">
          {TAB_NAMES[tab]}{" "}
          <span className="inbox-shown">
            {shownOf(threads.length, pages.next !== null || pages.first !== null)}
          </span>
        </h2>
        {tab === "unread" && threads.length > 0 && (
          <Form method="post" key={viewer}>
            {viewerField}
            {newest && <input type="hidden" name="before" value={newest} />}
            <button type="submit" name="intent" value="read-all" disabled={busy}>
              Mark all read
            </button>
          </Form>
        )}
      </div>
      {threads.length === 0 ? (
        <p className="muted">Nothing here.</p>
      ) : (
        <RuledList label="Notifications">
          {threads.map((t) => (
            <RuledRow
              key={t.id}
              icon={<span className="inbox-mark" data-unread={t.unread} aria-hidden="true" />}
              meta={
                <Form method="post" className="inbox-actions">
                  {viewerField}
                  <input type="hidden" name="id" value={t.id} />
                  {t.unread && (
                    <button
                      type="submit"
                      name="intent"
                      value="read"
                      disabled={busy}
                      aria-label={`Mark read: ${t.subject.title}`}
                    >
                      Mark read
                    </button>
                  )}
                  <button
                    type="submit"
                    name="intent"
                    value="done"
                    disabled={busy}
                    aria-label={`Done: ${t.subject.title}`}
                  >
                    Done
                  </button>
                </Form>
              }
            >
              <span className="inbox-subject" data-unread={t.unread}>
                {t.page ? (
                  <Link className="ruled-row-title" to={t.page}>
                    {t.subject.title}
                  </Link>
                ) : (
                  <span className="ruled-row-title">{t.subject.title}</span>
                )}{" "}
                <span className="inbox-repo">{t.repository.full_name}</span>
              </span>
              <span className="ruled-row-detail inbox-detail">
                {t.unread && <strong className="inbox-unread">Unread</strong>}
                <span
                  className="inbox-kind"
                  data-kind={t.subject.type === "PullRequest" ? "pull" : "issue"}
                >
                  {t.subject.type === "PullRequest" ? "Pull request" : "Issue"}
                </span>
                <span>{REASONS[t.reason] ?? t.reason}</span>
                <time dateTime={t.updated_at}>
                  {t.updated_at.slice(0, 16).replace("T", " ")} UTC
                </time>
              </span>
            </RuledRow>
          ))}
        </RuledList>
      )}
      <Pager links={pages} label="Inbox" />
    </main>
  );
}

const TAB_NAMES = { unread: "Unread", all: "All", participating: "Participating" } as const;

function shownOf(shown: number, paged: boolean): string {
  const threads = `${shown} ${shown === 1 ? "thread" : "threads"}`;
  return paged ? `${threads} on this page` : threads;
}
