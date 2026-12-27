import { type ReactNode, useEffect, useRef, useState } from "react";
import { Form, useActionData, useNavigation } from "react-router";
import { type Outcome, useBaseline } from "../components/kept-drafts.js";
import { Markdown } from "../components/markdown.js";
import { MarkdownEditor } from "../components/markdown-editor.js";
import { MergeAnnouncer, MergeBox, MergeOutcome } from "../components/merge-box.js";
import { Message } from "../components/message.js";
import { Pager } from "../components/pager.js";
import { ChecksSummary } from "../components/pull-checks.js";
import { PullHeader } from "../components/pull-header.js";
import {
  Author,
  inOrder,
  Stamp,
  Timeline,
  type TimelineItem,
} from "../components/pull-timeline.js";
import { Reactions } from "../components/reactions.js";
import { ReviewForm } from "../components/review-form.js";
import { SignInPrompt } from "../components/sign-in-prompt.js";
import { StackLanding } from "../components/stack-landing.js";
import { StackStrip } from "../components/stack-strip.js";
import { SubjectSidebar } from "../components/subject-sidebar.js";
import {
  apiCall,
  apiGet,
  assertSameOrigin,
  bodyOf,
  checkSession,
  readForm,
  signInUrl,
} from "../lib/api.server.js";
import type { CheckRunsPage, CombinedStatus } from "../lib/checks.js";
import { optionalRead } from "../lib/checks.server.js";
import {
  type Continuation,
  readContinuation,
  utf8Length,
  within,
  writeContinuation,
} from "../lib/continuation.js";
import { NO_VERSION, viewerRefusal } from "../lib/edits.server.js";
import type { PullStatus } from "../lib/merge.js";
import { type PageLinks, pageLinks, positiveId } from "../lib/pages.js";
import {
  actorsById,
  field,
  type IssueCommentsPage,
  type PullRequest,
  problemCode,
  problemDetail,
  pullNumber,
  pullPage,
  type ReviewsPage,
  rawField,
  repoApiPath,
} from "../lib/pulls.js";
import {
  type ActionResult,
  type MergeResult,
  mergePull,
  pullApiOf,
  send,
  submitReview,
} from "../lib/pulls.server.js";
import { reactionCall } from "../lib/reactions.js";
import {
  readinessOf,
  STACK_READINESS,
  type StackLand,
  type StackReadiness,
  type StackResult,
  type StackSummary,
  shownStack,
  withReadiness,
} from "../lib/stacks.js";
import { freshLandKeys, stackAction } from "../lib/stacks.server.js";
import { isMetaIntent, META_DONE } from "../lib/subject-meta.js";
import { metaCall } from "../lib/subject-meta.server.js";
import { pageUrl } from "../lib/target.js";
import type { Repo } from "../lib/types.js";
import type { Route } from "./+types/repo.pull";
import "./subject.css";

export function meta({ params, loaderData }: Route.MetaArgs): Route.MetaDescriptors {
  const title = loaderData?.pull.title ?? `#${params.number}`;
  return [
    {
      title: `${title} · Pull request #${params.number} · ${params.owner}/${params.repo} · Fyrden`,
    },
  ];
}

/** Comments, and reviews, read from the API at a time: one page of each per navigation. */
const CONVERSATION_PAGE = 25;
/**
 * Markdown source (UTF-8 bytes) one response carries at most, for the
 * comments and for the reviews each (the page renders it in the browser):
 * the rest of an API page follows on the next navigation.
 */
const SOURCE_BUDGET = 256 * 1024;

/** Bytes of a conversation form at most: a body of 65,536 characters, URL-encoded, and the rest. */
const PULL_FORM_MAX_BYTES = 9 * 65_536 + 16 * 1024;

/**
 * `links` of the conversation's comments, from a permalink's page (`url`,
 * null for none): its first page is the conversation's own start.
 */
function fromPermalink(links: PageLinks, url: URL | null): PageLinks {
  if (url === null || links.first) return links;
  const start = withoutPermalink(url);
  start.searchParams.delete("comments");
  return { ...links, first: `${start.pathname}${start.search}` };
}

/** `url` as the page's own, its permalink's `comment` off: pages of comments go on from there. */
function withoutPermalink(url: URL): URL {
  const page = pageUrl(url);
  page.searchParams.delete("comment");
  return page;
}

function sameSubject(status: PullStatus, pull: PullRequest): boolean {
  return (
    status.head_sha === pull.head.sha &&
    status.base_ref === pull.base.ref &&
    status.state === pull.state &&
    status.draft === pull.draft
  );
}

export async function loader({ request, context, params }: Route.LoaderArgs) {
  const url = new URL(request.url);
  const number = pullNumber(params.number);
  const api = pullApiOf(params);
  const pulling = apiGet<PullRequest>(context, request, api);
  const checkingSession = checkSession(context, request);
  const repoApi = repoApiPath(params.owner, params.repo);
  const commentsAt = readContinuation(url.searchParams.get("comments"));
  // A comment's permalink (when no page of comments is named): the page that starts with it.
  const named = commentsAt.cursor !== null || commentsAt.after !== null;
  const linked = named ? null : positiveId(url.searchParams.get("comment"));
  // Comments and reviews are in id order: a continuation that names the last one shown (a page
  // cut by its source, or a permalink's) resumes after it, never from the API page it saved,
  // which may have grown or shrunk since; one that names none starts at its API page.
  const page = (at: Continuation, after: number | null = at.after) => {
    const query = new URLSearchParams({ per_page: String(CONVERSATION_PAGE) });
    if (after !== null) query.set("after", String(after));
    else if (at.cursor) query.set("cursor", at.cursor);
    return query.toString();
  };
  const commentsQuery = page(
    commentsAt,
    commentsAt.after ?? (linked !== null && linked > 1 ? linked - 1 : null),
  );
  const reviewsAt = readContinuation(url.searchParams.get("reviews"));
  const independent = Promise.all([
    apiCall<IssueCommentsPage>(
      context,
      request,
      "GET",
      `${repoApi}/issues/${number}/comments?${commentsQuery}`,
    ),
    apiCall<ReviewsPage>(context, request, "GET", `${api}/reviews?${page(reviewsAt)}`),
    apiCall<Repo>(context, request, "GET", repoApi),
  ]);
  // Observe failures now; the pull's redirect or refusal takes precedence.
  void independent.catch(() => undefined);
  const pull = await pulling;
  const open = pull.state === "open";
  const head = encodeURIComponent(pull.head.sha);
  // Each layer's readiness costs what a status read of each does: only when asked for.
  const requested = url.searchParams.get(STACK_READINESS) === "readiness";
  const judged = open && requested;
  const readLand = () =>
    optionalRead(() => apiCall<StackLand>(context, request, "GET", `${api}/stack/land`));
  const [
    session,
    [comments, reviews, repo],
    readiness,
    stacked,
    stackJudged,
    mergedLand,
    checkRuns,
    statuses,
  ] = await Promise.all([
    checkingSession,
    independent,
    open ? optionalRead(() => apiCall<PullStatus>(context, request, "GET", `${api}/status`)) : null,
    open
      ? optionalRead(() => apiCall<StackSummary>(context, request, "GET", `${api}/stack/summary`))
      : null,
    judged
      ? apiCall<StackReadiness>(context, request, "GET", `${api}/stack`).catch(() => null)
      : null,
    pull.merged ? readLand() : null,
    optionalRead(() =>
      apiCall<CheckRunsPage>(
        context,
        request,
        "GET",
        `${repoApi}/commits/${head}/check-runs?per_page=100`,
      ),
    ),
    optionalRead(() =>
      apiCall<CombinedStatus>(
        context,
        request,
        "GET",
        `${repoApi}/commits/${head}/status?per_page=100`,
      ),
    ),
  ]);
  const stack = stacked?.state === "read" ? shownStack(stacked.body) : null;
  const active = stackJudged?.status === 200 ? stackJudged.body.land : null;
  const latest =
    mergedLand ??
    (!active && (requested || (stacked?.state === "read" && stacked.body.land))
      ? await readLand()
      : null);
  const land = active ?? (latest?.state === "read" ? latest.body : null);
  // Readiness is read once, when asked for: paging the timeline does not read it again.
  const browsed = new URL(url);
  browsed.searchParams.delete(STACK_READINESS);
  // Judged on the head this page shows, or not shown: a push between the reads moves it.
  const status =
    readiness?.state === "read" && sameSubject(readiness.body, pull) ? readiness.body : null;
  const commentPage = bodyOf(comments, request);
  const reviewPage = bodyOf(reviews, request);
  const shownComments = within(
    commentPage.comments,
    commentsAt,
    (c) => utf8Length(c.body),
    SOURCE_BUDGET,
    commentPage.next_cursor,
  );
  const shownReviews = within(
    reviewPage.reviews,
    reviewsAt,
    (r) => utf8Length(r.body ?? ""),
    SOURCE_BUDGET,
    reviewPage.next_cursor,
  );
  const known = actorsById([
    pull.user,
    ...pull.performed_via_agent_actors,
    ...(pull.merged_by ? [pull.merged_by] : []),
    ...pull.assignees,
    ...commentPage.comments.flatMap((c) => [c.user, ...c.performed_via_agent_actors]),
    ...reviewPage.reviews.flatMap((r) => [r.user, ...r.performed_via_agent_actors]),
  ]);
  const items: TimelineItem[] = [
    ...shownComments.items.map(
      (c): TimelineItem => ({
        kind: "comment",
        id: c.id,
        at: c.created_at,
        author: c.user,
        agents: c.performed_via_agent_actors,
        body: c.body,
        edited: c.updated_at > c.created_at,
        reactions: c.reactions,
      }),
    ),
    ...shownReviews.items.map(
      (r): TimelineItem => ({
        kind: "review",
        id: r.id,
        at: r.submitted_at,
        author: r.user,
        agents: r.performed_via_agent_actors,
        state: r.state,
        commit: r.commit_id,
        body: r.body,
        dismissal: r.dismissal && {
          ...r.dismissal,
          by: known.get(r.dismissal.by) ?? r.dismissal.by,
        },
      }),
    ),
  ];
  if (pull.merged && pull.merged_at !== null)
    items.push({
      kind: "merged",
      at: pull.merged_at,
      by: pull.merged_by,
      commit: pull.merge_commit_sha,
    });
  else if (pull.state === "closed" && pull.closed_at !== null)
    items.push({ kind: "closed", at: pull.closed_at, by: null, commit: null });
  return {
    owner: params.owner,
    repo: params.repo,
    pull,
    viewer: session.state === "signed-in" ? session.user.id : null,
    viewerHandle: session.state === "signed-in" ? session.user.handle : null,
    viewerKnown: session.state !== "unknown",
    signIn: signInUrl(request),
    body: pull.body,
    timeline: inOrder(items),
    commentPages: fromPermalink(
      pageLinks(
        withoutPermalink(browsed),
        "comments",
        shownComments.next && writeContinuation(shownComments.next),
      ),
      linked === null ? null : browsed,
    ),
    // The comment a permalink named; `missing` when it is not this one's now (deleted, or another's).
    linked: linked === null ? null : { id: linked, missing: shownComments.items[0]?.id !== linked },
    reviewPages: pageLinks(
      browsed,
      "reviews",
      shownReviews.next && writeContinuation(shownReviews.next),
    ),
    status,
    stack,
    land,
    landKeys: land && freshLandKeys(),
    stackReadiness:
      !judged || !stack
        ? null
        : stackJudged?.status === 200
          ? readinessOf(stackJudged.body, stack, {
              number: pull.number,
              headSha: pull.head.sha,
              baseRef: pull.base.ref,
              draft: pull.draft,
            })
          : stackJudged?.status === 401 ||
              (stackJudged?.status === 403 && session.state === "signed-out")
            ? ({ state: "sign-in" } as const)
            : ({ state: "unread" } as const),
    stackReadinessLink: withReadiness(pageUrl(url), true),
    checkRuns,
    statuses,
    // What the viewer's role allows (none when the repository could not be read).
    permissions: (repo.status === 200 && repo.body.permissions) || null,
  };
}

const UNREAD_COMMENT =
  "Fyrden could not be reached, or its answer read: check whether your comment was added before sending it again.";

async function addComment(
  { request, context, params }: Route.ActionArgs,
  form: FormData,
  fallback: string,
): Promise<ActionResult> {
  const body = rawField(form, "body");
  const unsent = { body, viewer: field(form, "viewer") };
  const issue = `${repoApiPath(params.owner, params.repo)}/issues/${pullNumber(params.number)}`;
  try {
    const sent = await send(
      context,
      request,
      "POST",
      `${issue}/comments`,
      { body },
      "comment",
      fallback,
    );
    return sent.error === undefined ? sent : { ...sent, unsent };
  } catch (error) {
    if (error instanceof Response) throw error;
    return { error: UNREAD_COMMENT, unsent };
  }
}

export async function action(
  args: Route.ActionArgs,
): Promise<MergeResult | { stack: StackResult }> {
  const { request, context, params } = args;
  assertSameOrigin(request);
  const form = await readForm(request, PULL_FORM_MAX_BYTES);
  const intent = field(form, "intent");
  const refused = await viewerRefusal(context, request, form);
  switch (intent) {
    case "stack-preview":
    case "stack-start":
    case "stack-resume":
    case "stack-abort":
      return {
        stack: refused ? { error: refused } : await stackAction(context, request, params, form),
      };
  }
  if (refused) return { error: refused };
  const api = pullApiOf(params);
  const patch = (body: Record<string, unknown>, intent: string, fallback: string) =>
    send(context, request, "PATCH", api, body, intent, fallback);
  // Labels, assignees, the milestone and the lock, through its number as an issue's are.
  if (isMetaIntent(intent) && intent !== "delete-issue") {
    const call = metaCall(
      intent,
      form,
      `${repoApiPath(params.owner, params.repo)}/issues/${pullNumber(params.number)}`,
    );
    if ("refused" in call) return { error: call.refused };
    return send(
      context,
      request,
      call.method,
      call.path,
      call.body,
      intent,
      "Nothing was changed.",
    );
  }
  switch (intent) {
    case "comment": {
      const body = rawField(form, "body");
      if (!body.trim()) return { error: "Write a comment first." };
      return addComment(args, form, "The comment was not added.");
    }
    case "edit": {
      const title = field(form, "title");
      const body = rawField(form, "body");
      // At the version the form was written from only: never over a change made since.
      const sent = Number(field(form, "version"));
      const version = Number.isSafeInteger(sent) && sent > 0 ? sent : undefined;
      const kept = { title, body, version, viewer: field(form, "viewer") };
      if (version === undefined) return { error: NO_VERSION, kept };
      const answer = await apiCall<unknown>(context, request, "PATCH", api, {
        title,
        body: body.trim() ? body : null,
        expected_version: version,
      });
      if (answer.status >= 200 && answer.status < 300)
        return { ok: "edit", version: (answer.body as { version?: number } | null)?.version };
      return {
        error:
          problemCode(answer.body) === "stale"
            ? "This pull request changed since you opened it: nothing was saved. Its new text is in the form; yours is below."
            : problemDetail(answer.body, "The pull request was not changed."),
        kept,
      };
    }
    case "close":
    case "reopen": {
      // Text written in the composer goes first, as a comment: a refused one changes no state.
      const commented = rawField(form, "body").trim() !== "";
      if (commented) {
        const sent = await addComment(
          args,
          form,
          "The comment was not added, and nothing else was changed.",
        );
        if (sent.error !== undefined) return sent;
      }
      const closing = intent === "close";
      const changing = patch(
        { state: closing ? "closed" : "open" },
        `${intent}${commented ? "-comment" : ""}`,
        closing ? "The pull request was not closed." : "The pull request was not reopened.",
      );
      if (!commented) return changing;
      const changed = await changing.catch(() => ({
        error: `Fyrden could not be reached, or its answer read: reload to see whether the pull request was ${closing ? "closed" : "reopened"}.`,
      }));
      return commented && changed.error !== undefined
        ? { error: `Your comment was added. ${changed.error}`, commented: true }
        : changed;
    }
    case "draft":
    case "ready": {
      const body = rawField(form, "body");
      const answer = await patch(
        { draft: intent === "draft" },
        intent,
        intent === "draft"
          ? "The pull request was not made a draft."
          : "The pull request was not marked ready.",
      );
      return body.trim() ? { ...answer, unsent: { body, viewer: field(form, "viewer") } } : answer;
    }
    case "maintainer":
      return patch(
        { maintainer_can_modify: form.get("maintainer_can_modify") === "on" },
        "maintainer",
        "The setting was not saved.",
      );
    case "review":
      return submitReview(context, request, api, form);
    case "merge":
      return mergePull(context, request, api, form);
    case "update-branch": {
      const sha = field(form, "expected_head_sha");
      return send(
        context,
        request,
        "PUT",
        `${api}/update-branch`,
        /^[0-9a-f]{40}$/.test(sha) ? { expected_head_sha: sha } : {},
        "update-branch",
        "The branch was not updated.",
      );
    }
    case "react":
    case "unreact": {
      const call = reactionCall(
        form,
        `${repoApiPath(params.owner, params.repo)}/issues/${pullNumber(params.number)}`,
        repoApiPath(params.owner, params.repo),
      );
      if (!call) return { error: "No such reaction." };
      return send(
        context,
        request,
        call.method,
        call.path,
        call.body,
        field(form, "intent"),
        "The reaction was not changed.",
      );
    }
    default:
      return { error: "Unknown action." };
  }
}

/**
 * The title and description's editor, inside the page drawn for one
 * viewer: its version and kept text are theirs, and an answer to another
 * viewer's edit (signed in from another tab meanwhile) is not shown.
 */
function PullEditor({
  pull,
  viewer,
  result,
  busy,
  viewerField,
}: {
  pull: PullRequest;
  viewer: string | null;
  result: MergeResult | undefined;
  busy: boolean;
  viewerField: ReactNode;
}) {
  // An edit's text the API refused, given back to the viewer who wrote it.
  const refused = result && "kept" in result ? result.kept : undefined;
  const kept = refused && refused.viewer === viewer ? refused : undefined;
  const editOutcome: Outcome =
    result?.ok === "edit"
      ? { saved: true, version: "version" in result ? result.version : undefined }
      : kept
        ? { saved: false, version: kept.version }
        : undefined;
  const baseline = useBaseline(pull.version, editOutcome, editOutcome && result, undefined);
  return (
    <details className="disclosure" open={kept !== undefined}>
      <summary>Edit title and description</summary>
      {kept && (
        <div className="panel">
          <p className="muted">Your text, not saved:</p>
          <pre>{kept.title}</pre>
          <pre>{kept.body}</pre>
        </div>
      )}
      {/* Drawn again at each version while nothing is written in it; once something is,
          kept, with the version it was written from. */}
      <Form
        method="post"
        key={baseline.key}
        onInput={baseline.onInput}
        onSubmit={baseline.onSubmit}
      >
        <input type="hidden" name="intent" value="edit" />
        <input type="hidden" name="version" value={baseline.version} />
        {viewerField}
        <label htmlFor="edit-title">Title</label>
        <input
          id="edit-title"
          name="title"
          required
          maxLength={256}
          size={60}
          defaultValue={pull.title}
        />
        <label htmlFor="edit-body">Description (Markdown)</label>
        <textarea id="edit-body" name="body" className="short" defaultValue={pull.body ?? ""} />
        <p>
          <button type="submit" className="primary" disabled={busy}>
            Save
          </button>
        </p>
      </Form>
    </details>
  );
}

const SENDS_COMMENT: ReadonlySet<string> = new Set(["comment", "close-comment", "reopen-comment"]);

const DONE: Record<string, string> = {
  comment: "Comment added.",
  edit: "Saved.",
  close: "Closed.",
  "close-comment": "Commented and closed.",
  reopen: "Reopened.",
  "reopen-comment": "Commented and reopened.",
  merge: "Merged.",
  draft: "Marked as a draft.",
  ready: "Marked ready for review.",
  maintainer: "Saved.",
  react: "Reaction added.",
  unreact: "Reaction taken back.",
  ...META_DONE,
};

export default function Pull({ loaderData }: Route.ComponentProps) {
  const answer = useActionData<typeof action>();
  const result = answer && !("stack" in answer) ? answer : undefined;
  const stackResult = answer && "stack" in answer ? answer.stack : undefined;
  const navigation = useNavigation();
  const busy = navigation.state !== "idle";
  // The viewer as last known: a session that could not be checked keeps it (and the editors).
  const known = useRef({ id: loaderData.viewer, handle: loaderData.viewerHandle });
  if (loaderData.viewerKnown)
    known.current = { id: loaderData.viewer, handle: loaderData.viewerHandle };
  const { id: viewer, handle: viewerHandle } = known.current;
  const {
    owner,
    repo,
    pull,
    body,
    timeline,
    commentPages,
    reviewPages,
    status,
    stack,
    stackReadiness,
    stackReadinessLink,
    permissions,
    checkRuns,
    statuses,
  } = loaderData;
  const push = permissions?.push === true;
  const roleUnread = permissions === null;
  // Locked: comments, reviews and reactions from write access only (the API decides each). A role
  // that could not be read keeps the editors, and what is written in them.
  const converse = viewer !== null && (!pull.locked || push || roleUnread);
  const react = { canReact: viewer !== null && (!pull.locked || push), busy };
  const isAuthor = viewer !== null && pull.user.id === viewer;
  const open = pull.state === "open";
  const viewerField = <input type="hidden" name="viewer" value={viewer ?? ""} />;
  const names = { viewer, viewerHandle };
  const mayAllowMaintainers = isAuthor && pull.head_is_fork;
  const mayDraft = isAuthor || push || roleUnread;
  const mayClose = isAuthor || permissions?.triage === true || roleUnread;
  const mayChangeState = open ? mayClose || mayDraft : mayClose;
  const showState = !pull.merged && (mayChangeState || mayAllowMaintainers);
  // Editors only for a viewer known to be signed in: one written before the viewer is known would
  // be drawn anew (and lost) once it is.
  const writable = viewer !== null;
  // A comment being written stays as the page is read again; only its own sending clears it.
  const commentForm = useRef<HTMLFormElement>(null);
  const [written, setWritten] = useState(false);
  const writtenSinceSent = useRef(false);
  useEffect(() => {
    const sent = (result?.ok && SENDS_COMMENT.has(result.ok)) || (result && "commented" in result);
    if (sent && !writtenSinceSent.current) commentForm.current?.reset();
  }, [result]);
  return (
    // Drawn anew for another viewer (signed in from another tab): what one account wrote in the
    // page's editors is never sent as another's.
    <main key={`${owner}/${repo}#${pull.number}:${viewer ?? ""}`} className="wide">
      <PullHeader
        owner={owner}
        repo={repo}
        pull={pull}
        viewer={viewer}
        viewerHandle={viewerHandle}
        active="conversation"
        status={status}
      />
      {stack && (
        <StackStrip
          owner={owner}
          repo={repo}
          number={pull.number}
          stack={stack}
          readiness={stackReadiness}
          readinessLink={stackReadinessLink}
          signedOut={loaderData.viewerKnown && viewer === null}
          signIn={loaderData.signIn}
        />
      )}
      <StackLanding
        stack={stack}
        readiness={stackReadiness}
        link={stackReadinessLink}
        land={loaderData.land}
        keys={loaderData.landKeys}
        writer={push ? loaderData.viewer : null}
        result={stackResult}
        busy={busy}
      />
      {!loaderData.viewerKnown && (
        <p className="muted" role="status">
          Your session could not be checked just now
          {writable ? "; your drafts are kept." : ": reload the page to write here."}
        </p>
      )}
      <div className="subject-layout">
        <div className="subject-main">
          <section
            className="subject-description"
            aria-labelledby="pull-description"
            data-by={pull.performed_via_agent_actors.length > 0 ? "agent" : undefined}
          >
            <h2 id="pull-description" className="visually-hidden">
              Description
            </h2>
            <header className="thread-byline">
              <Author actor={pull.user} agents={pull.performed_via_agent_actors} {...names} />
              <span>
                opened <Stamp at={pull.created_at} />
              </span>
            </header>
            {body ? <Markdown source={body} /> : <p className="muted">No description.</p>}
            <Reactions rollup={pull.reactions} target="issue" {...react} hidden={viewerField} />
            {writable && (
              <PullEditor
                pull={pull}
                viewer={viewer}
                result={result}
                busy={busy}
                viewerField={viewerField}
              />
            )}
          </section>

          <section className="subject-conversation" aria-labelledby="conversation">
            <h2 id="conversation">Conversation</h2>
            {loaderData.linked?.missing && (
              <p className="muted" role="status">
                The comment linked to is not on this pull request now (deleted, or another's): the
                conversation is shown from where it was.
              </p>
            )}
            <Timeline
              items={timeline}
              {...names}
              react={react}
              linked={loaderData.linked?.id ?? null}
              hidden={viewerField}
            />
            <Pager links={commentPages} label="Comment" />
            <Pager links={reviewPages} label="Review" />
          </section>

          <ChecksSummary
            checks={checkRuns}
            statuses={statuses}
            required={
              status?.required_checks.status === "unavailable" || status?.required_checks.stale
                ? null
                : (status?.required_checks.checks ?? null)
            }
            owner={owner}
            repo={repo}
            tab={`${pullPage(owner, repo, pull.number)}/checks`}
          />
          <MergeAnnouncer pull={pull} />
          {open ? (
            <MergeBox
              pull={pull}
              status={status}
              owner={owner}
              repo={repo}
              conflicts={`${pullPage(owner, repo, pull.number)}/conflicts`}
              hidden={viewerField}
              canAct={writable}
              signedOut={loaderData.viewerKnown && viewer === null}
              signIn={loaderData.signIn}
              answer={result && "pending" in result ? result : undefined}
              review={
                converse && (
                  <details className="disclosure review-disclosure">
                    <summary>Review changes</summary>
                    <ReviewForm
                      headSha={pull.head.sha}
                      isAuthor={isAuthor}
                      hidden={viewerField}
                      framed={false}
                    />
                  </details>
                )
              }
            />
          ) : (
            <MergeOutcome pull={pull} />
          )}

          {loaderData.viewerKnown && viewer === null && (
            <SignInPrompt signIn={loaderData.signIn} to="to join this conversation." />
          )}
          {writable && (converse || showState) && (
            <section className="composer" aria-labelledby="composer-title">
              <h2 id="composer-title" className="composer-title">
                {converse ? "Add a comment" : "State"}
              </h2>
              {(converse || mayChangeState) && (
                <Form
                  method="post"
                  ref={commentForm}
                  onInput={(e) => {
                    writtenSinceSent.current = true;
                    setWritten(new FormData(e.currentTarget).get("body") !== "");
                  }}
                  onSubmit={() => {
                    writtenSinceSent.current = false;
                  }}
                  onReset={() => setWritten(false)}
                >
                  {viewerField}
                  {converse && (
                    <MarkdownEditor
                      id="comment-body"
                      name="body"
                      label="Comment (Markdown)"
                      required
                      defaultValue={
                        result && "unsent" in result && result.unsent?.viewer === viewer
                          ? result.unsent.body
                          : undefined
                      }
                    />
                  )}
                  <p className="composer-actions">
                    {converse && (
                      <button
                        type="submit"
                        name="intent"
                        value="comment"
                        className="primary"
                        data-shortcut-submit
                        disabled={busy}
                      >
                        Comment
                      </button>
                    )}
                    {mayChangeState &&
                      (open ? (
                        <>
                          {mayDraft &&
                            (pull.draft ? (
                              <button
                                type="submit"
                                name="intent"
                                value="ready"
                                formNoValidate
                                disabled={busy}
                              >
                                Ready for review
                              </button>
                            ) : (
                              <button
                                type="submit"
                                name="intent"
                                value="draft"
                                formNoValidate
                                disabled={busy}
                              >
                                Convert to draft
                              </button>
                            ))}
                          {mayClose && (
                            <button
                              type="submit"
                              name="intent"
                              value="close"
                              formNoValidate
                              disabled={busy}
                            >
                              {written ? "Close with comment" : "Close pull request"}
                            </button>
                          )}
                        </>
                      ) : (
                        mayClose &&
                        !pull.merged && (
                          <button
                            type="submit"
                            name="intent"
                            value="reopen"
                            formNoValidate
                            disabled={busy}
                          >
                            {written ? "Reopen with comment" : "Reopen pull request"}
                          </button>
                        )
                      ))}
                  </p>
                  {mayChangeState && converse && mayClose && (
                    <p className="muted composer-hint">
                      Text written here is added as a comment before the pull request is closed or
                      reopened.
                    </p>
                  )}
                </Form>
              )}
              {mayAllowMaintainers && !pull.merged && (
                <Form method="post" className="composer-setting">
                  <input type="hidden" name="intent" value="maintainer" />
                  {viewerField}
                  <p>
                    <input
                      id="maintainer"
                      name="maintainer_can_modify"
                      type="checkbox"
                      defaultChecked={pull.maintainer_can_modify}
                      aria-describedby="maintainer-help"
                    />{" "}
                    <label htmlFor="maintainer" className="inline">
                      Allow edits by maintainers
                    </label>{" "}
                    <button type="submit" disabled={busy}>
                      Save
                    </button>
                  </p>
                  <p id="maintainer-help" className="muted">
                    Those with write access here may update your fork's head branch, resolve its
                    conflicts and apply suggestions to it.
                  </p>
                </Form>
              )}
            </section>
          )}
          {pull.locked && !converse && (
            <Message tone="warning" announce={false}>
              {open
                ? "This conversation is locked: only those with write access may comment or review."
                : "This conversation is locked: only those with write access may comment."}
            </Message>
          )}

          {result?.error && <Message tone="error">{result.error}</Message>}
          {result?.ok && <Message tone="success">{DONE[result.ok] ?? "Done."}</Message>}
        </div>
        <SubjectSidebar
          owner={owner}
          repo={repo}
          number={pull.number}
          kind="pull"
          labels={pull.labels}
          assignees={pull.assignees}
          milestone={pull.milestone}
          locked={pull.locked}
          lockReason={pull.active_lock_reason}
          roles={{ triage: permissions?.triage === true, push, admin: permissions?.admin === true }}
          viewer={viewer}
          viewerHandle={viewerHandle}
          busy={busy}
          hidden={viewerField}
        />
      </div>
    </main>
  );
}
