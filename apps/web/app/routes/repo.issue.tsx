import { type ReactNode, useEffect, useMemo, useRef, useState } from "react";
import { Form, Link, redirect, useNavigation } from "react-router";
import { Principal } from "../components/identity.js";
import {
  DraftDetails,
  type DraftEditors,
  type Drafts,
  fieldsOf,
  type Outcome,
  UnsentText,
  useBaseline,
  useDrafts,
} from "../components/kept-drafts.js";
import { Markdown } from "../components/markdown.js";
import { MarkdownEditor } from "../components/markdown-editor.js";
import { Message } from "../components/message.js";
import { Pager } from "../components/pager.js";
import { SubjectHeading } from "../components/pull-header.js";
import { Author, Stamp, Thread, ThreadEntry } from "../components/pull-timeline.js";
import { Reactions } from "../components/reactions.js";
import { SignInPrompt } from "../components/sign-in-prompt.js";
import { StatusBadge } from "../components/status-badge.js";
import { SubjectSidebar } from "../components/subject-sidebar.js";
import {
  apiCall,
  apiCallBounded,
  apiGet,
  assertSameOrigin,
  bodyOf,
  checkSession,
  readForm,
  signInUrl,
} from "../lib/api.server.js";
import { utf8Length } from "../lib/continuation.js";
import type { EditResult, Scope, Written } from "../lib/edits.js";
import { editSender, NO_VERSION } from "../lib/edits.server.js";
import {
  ISSUE_FORM_MAX_BYTES,
  type Issue,
  issueApiPath,
  issuePage,
  issueStatus,
} from "../lib/issues.js";
import { useKeptActionData } from "../lib/kept-action.js";
import { positiveId } from "../lib/pages.js";
import {
  field,
  type IssueCommentsPage,
  pullNumber,
  pullPage,
  rawField,
  repoApiPath,
  when,
  whoActed,
} from "../lib/pulls.js";
import { reactionCall } from "../lib/reactions.js";
import { isMetaIntent, META_DONE } from "../lib/subject-meta.js";
import { metaCall } from "../lib/subject-meta.server.js";
import { pageUrl } from "../lib/target.js";
import type { Repo } from "../lib/types.js";
import { LiveNote, useLiveHints } from "../lib/use-live.js";
import type { Route } from "./+types/repo.issue";
import "./subject.css";

export function meta({ params, loaderData }: Route.MetaArgs): Route.MetaDescriptors {
  const title = loaderData?.issue.title ?? `#${params.number}`;
  return [
    { title: `${title} · Issue #${params.number} · ${params.owner}/${params.repo} · Fyrden` },
  ];
}

/** Comments a page shows at most (the API may end a page of large ones sooner). */
const COMMENTS_PAGE = 25;
/**
 * Markdown source (UTF-8 bytes) a page carries at most (the browser renders
 * it, and editable comments carry it twice): past it, the page ends after
 * the last comment shown and the next one goes on from there.
 */
const SOURCE_BUDGET = 256 * 1024;

export async function loader({ request, context, params }: Route.LoaderArgs) {
  const url = pageUrl(new URL(request.url));
  const number = pullNumber(params.number);
  const api = issueApiPath(params.owner, params.repo, number);
  // A comment's permalink: the page of comments that starts with it (no comment given otherwise).
  const linked = positiveId(url.searchParams.get("comment"));
  const after =
    linked !== null ? (linked > 1 ? linked - 1 : null) : positiveId(url.searchParams.get("after"));
  const [issue, comments, repo, session] = await Promise.all([
    apiCall<Issue>(context, request, "GET", api),
    apiCallBounded<IssueCommentsPage>(
      context,
      request,
      `${api}/comments?per_page=${COMMENTS_PAGE}${after === null ? "" : `&after=${after}`}`,
    ),
    apiGet<Repo>(context, request, repoApiPath(params.owner, params.repo)),
    checkSession(context, request),
  ]);
  const shown = bodyOf(issue, request);
  // A pull request's number: its own page (as GitHub's).
  if (shown.pull_request) throw redirect(pullPage(params.owner, params.repo, number));
  const page = bodyOf(comments, request);
  const shownComments: IssueCommentsPage["comments"] = [];
  let bytes = 0;
  for (const comment of page.comments) {
    bytes += utf8Length(comment.body);
    if (shownComments.length > 0 && bytes > SOURCE_BUDGET) break;
    shownComments.push(comment);
  }
  const cut = shownComments.length < page.comments.length;
  const last = shownComments.at(-1);
  const at = (id: number | null) => {
    const query = new URLSearchParams(url.search);
    query.delete("comment");
    if (id === null) query.delete("after");
    else query.set("after", String(id));
    const search = query.toString();
    return search ? `${url.pathname}?${search}` : url.pathname;
  };
  return {
    owner: params.owner,
    repo: params.repo,
    issue: shown,
    comments: shownComments,
    pages: {
      // Cut by its source, or with more in the API: the next page goes on after the last shown.
      next: (cut || page.next_cursor) && last ? at(last.id) : null,
      first: after === null && linked === null ? null : at(null),
    },
    // The comment a permalink named; `missing` when it is not this issue's now (deleted, or another's).
    linked: linked === null ? null : { id: linked, missing: shownComments[0]?.id !== linked },
    permissions: repo.permissions ?? null,
    repoId: repo.id,
    viewer: session.state === "signed-in" ? session.user.id : null,
    viewerHandle: session.state === "signed-in" ? session.user.handle : null,
    // A session check that failed says nothing of who is viewing: the page keeps the last known.
    viewerKnown: session.state !== "unknown",
    signIn: signInUrl(request),
  };
}

type IssueScope = Scope & { owner: string; repo: string; number: number };

type Result = EditResult<IssueScope> & {
  /** The composer's text was added as a comment before the state change was refused. */
  commented?: true;
  /** A refused close's reason, chosen again on the page. */
  closeReason?: CloseReason;
  /** A duplicate close refused, with the number it was sent with. */
  duplicateOf?: string;
};

const CLOSE_REASONS = ["completed", "not_planned", "duplicate"] as const;
type CloseReason = (typeof CLOSE_REASONS)[number];
const isCloseReason = (value: string): value is CloseReason =>
  (CLOSE_REASONS as readonly string[]).includes(value);

/** A refused close's choices, for the page to offer again. */
function closeChoices(form: FormData): Pick<Result, "closeReason" | "duplicateOf"> {
  const reason = field(form, "state_reason");
  if (field(form, "intent") !== "close" || !isCloseReason(reason)) return {};
  return {
    closeReason: reason,
    ...(reason === "duplicate" && { duplicateOf: field(form, "duplicate_of") }),
  };
}

function draftOf(form: FormData): Written | undefined {
  switch (field(form, "intent")) {
    case "comment":
      return { fields: { comment: rawField(form, "body") } };
    case "close":
    case "reopen": {
      const body = rawField(form, "body");
      return body.trim() ? { fields: { comment: body } } : undefined;
    }
    case "edit":
      return { fields: { title: field(form, "title"), body: rawField(form, "body") } };
    case "edit-comment": {
      const id = positiveId(field(form, "comment_id"));
      return id === null ? undefined : { fields: { body: rawField(form, "body") }, target: id };
    }
    default:
      return undefined;
  }
}

export async function action({
  request,
  context,
  params,
}: Route.ActionArgs): Promise<Result | Response> {
  assertSameOrigin(request);
  const form = await readForm(request, ISSUE_FORM_MAX_BYTES);
  const number = pullNumber(params.number);
  // The form was made for one viewer: another signed in since (another tab) sends nothing.
  const sender = await editSender(
    context,
    request,
    form,
    (viewer): IssueScope => ({ viewer, owner: params.owner, repo: params.repo, number }),
    draftOf,
  );
  // A refusal for this viewer (the session unchecked) keeps the close's choices with its text.
  if (sender.refused)
    return sender.refused.scope ? { ...sender.refused, ...closeChoices(form) } : sender.refused;
  const { scope, expected, send, refuse } = sender;
  const api = issueApiPath(params.owner, params.repo, number);
  const repoApi = repoApiPath(params.owner, params.repo);
  const intent = field(form, "intent");
  const withComment = async (change: "close" | "reopen", body: Record<string, unknown>) => {
    const comment = rawField(form, "body");
    const commented = comment.trim() !== "";
    if (commented) {
      const sent = await send(
        "POST",
        `${api}/comments`,
        { body: comment },
        "comment",
        "The comment was not added, and nothing else was changed.",
        { fields: { comment } },
      );
      if (sent.error !== undefined) return sent;
    }
    const answer = await send(
      "PATCH",
      api,
      body,
      commented ? `${change}-comment` : change,
      change === "close" ? "The issue was not closed." : "The issue was not reopened.",
    );
    return commented && answer.error !== undefined
      ? { ...answer, error: `Your comment was added. ${answer.error}`, commented: true as const }
      : answer;
  };
  if (isMetaIntent(intent)) {
    const call = metaCall(intent, form, api);
    if ("refused" in call) return { error: call.refused, scope };
    const answer = await send(call.method, call.path, call.body, intent, "Nothing was changed.");
    // Deleted: its page is gone; the list is where it was.
    return answer.ok === "delete-issue"
      ? redirect(`/${encodeURIComponent(params.owner)}/${encodeURIComponent(params.repo)}/issues`)
      : answer;
  }
  switch (intent) {
    case "comment": {
      const body = rawField(form, "body");
      if (!body.trim()) return { error: "Write a comment first.", scope };
      return send("POST", `${api}/comments`, { body }, "comment", "The comment was not added.", {
        fields: { comment: body },
      });
    }
    case "edit": {
      const title = field(form, "title");
      const body = rawField(form, "body");
      if (!expected) return refuse(NO_VERSION, { fields: { title, body } });
      return send(
        "PATCH",
        api,
        { title, body: body.trim() ? body : null, ...expected },
        "edit",
        "The issue was not changed.",
        { fields: { title, body } },
      );
    }
    case "edit-comment": {
      const id = positiveId(field(form, "comment_id"));
      const body = rawField(form, "body");
      if (id === null || !body.trim()) return { error: "Write the comment first.", scope };
      if (!expected) return refuse(NO_VERSION, { fields: { body }, target: id });
      return send(
        "PATCH",
        `${repoApi}/issues/comments/${id}`,
        { body, ...expected },
        "edit-comment",
        "The comment was not changed.",
        { fields: { body }, target: id },
      );
    }
    case "delete-comment": {
      const id = positiveId(field(form, "comment_id"));
      if (id === null) return { error: "No such comment.", scope };
      return send(
        "DELETE",
        `${repoApi}/issues/comments/${id}`,
        undefined,
        "delete-comment",
        "The comment was not deleted.",
        undefined,
        id,
      );
    }
    case "close": {
      const reason = field(form, "state_reason");
      if (!isCloseReason(reason)) return { error: "Choose why it is closed.", scope };
      const duplicate = positiveId(field(form, "duplicate_of"));
      if (reason === "duplicate" && duplicate === null)
        return {
          error: "Name the issue or pull request it duplicates.",
          scope,
          draft: { fields: { comment: rawField(form, "body") }, version: sender.version },
          ...closeChoices(form),
        };
      const closed = await withComment("close", {
        state: "closed",
        state_reason: reason,
        ...(reason === "duplicate" && { duplicate_of: duplicate }),
      });
      return closed.error === undefined ? closed : { ...closed, ...closeChoices(form) };
    }
    case "reopen":
      return withComment("reopen", { state: "open" });
    case "react":
    case "unreact": {
      const call = reactionCall(form, api, repoApi);
      if (!call) return { error: "No such reaction.", scope };
      return send(
        call.method,
        call.path,
        call.body,
        field(form, "intent"),
        "The reaction was not changed.",
        undefined,
        call.target,
      );
    }
    default:
      return { error: "Unknown action.", scope };
  }
}

const SENDS_COMMENT: ReadonlySet<string> = new Set(["comment", "close-comment", "reopen-comment"]);

const DONE: Record<string, string> = {
  comment: "Comment added.",
  edit: "Saved.",
  "edit-comment": "Comment saved.",
  "delete-comment": "Comment deleted.",
  close: "Closed.",
  "close-comment": "Commented and closed.",
  reopen: "Reopened.",
  "reopen-comment": "Commented and reopened.",
  react: "Reaction added.",
  unreact: "Reaction taken back.",
  ...META_DONE,
};

type ActionData = Exclude<Awaited<ReturnType<typeof action>>, Response> | undefined;

const EDITORS: DraftEditors = {
  ofDraft: (draft) => {
    if (draft.target !== undefined) return `comment-${draft.target}`;
    return "title" in draft.fields ? "issue" : "comment";
  },
  ofAnswer: (ok, target) => {
    if (ok === "edit") return { editor: "issue" };
    if (SENDS_COMMENT.has(ok)) return { editor: "comment" };
    if ((ok === "edit-comment" || ok === "delete-comment") && target !== undefined)
      return { editor: `comment-${target}`, gone: ok === "delete-comment" };
    return undefined;
  },
};

function unsentLabel(editor: string, field: string): string {
  if (editor === "issue") return field === "title" ? "Title" : "Description";
  return editor === "comment" ? "New comment" : "Your edit of a comment";
}

/** The title and description editor (the author's, or write access's: a lock does not stop it). */
function IssueEditor({
  issue,
  own,
  busy,
  viewerField,
  drafts,
}: {
  issue: Issue;
  own: ActionData;
  busy: boolean;
  viewerField: ReactNode;
  drafts: Drafts;
}) {
  const draft =
    own?.draft && own.draft.target === undefined && "title" in own.draft.fields
      ? own.draft
      : undefined;
  const outcome: Outcome =
    own?.ok === "edit"
      ? { saved: true, version: own.version }
      : draft
        ? { saved: false, version: draft.version }
        : undefined;
  const kept = drafts.get("issue");
  const baseline = useBaseline(issue.version, outcome, outcome && own, kept);
  const shown = draft ?? kept;
  return (
    <DraftDetails held={shown !== undefined} summary="Edit title and description">
      <Form
        method="post"
        key={baseline.key}
        onInput={(event) => {
          baseline.onInput();
          drafts.write("issue", {
            fields: fieldsOf(event, ["title", "body"]),
            version: baseline.version,
          });
        }}
        onSubmit={() => {
          baseline.onSubmit();
          drafts.sent("issue");
        }}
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
          defaultValue={shown?.fields.title ?? issue.title}
        />
        <label htmlFor="edit-body">Description (Markdown)</label>
        <textarea
          id="edit-body"
          name="body"
          className="short"
          defaultValue={shown?.fields.body ?? issue.body ?? ""}
        />
        <p>
          <button type="submit" className="primary" disabled={busy}>
            Save
          </button>
        </p>
      </Form>
    </DraftDetails>
  );
}

/** A comment's own editor, its baseline kept as the issue editor's is, and moved by its own save only. */
function CommentEditor({
  comment,
  own,
  busy,
  viewerField,
  drafts,
}: {
  comment: IssueCommentsPage["comments"][number];
  own: ActionData;
  busy: boolean;
  viewerField: ReactNode;
  drafts: Drafts;
}) {
  const draft = own?.draft?.target === comment.id ? own.draft : undefined;
  const outcome: Outcome =
    own?.ok === "edit-comment" && own.target === comment.id
      ? { saved: true, version: own.version }
      : draft
        ? { saved: false, version: draft.version }
        : undefined;
  const editor = `comment-${comment.id}`;
  const kept = drafts.get(editor);
  const baseline = useBaseline(comment.version, outcome, outcome && own, kept);
  return (
    <Form
      method="post"
      key={baseline.key}
      onInput={(event) => {
        baseline.onInput();
        drafts.write(editor, {
          fields: fieldsOf(event, ["body"]),
          version: baseline.version,
          target: comment.id,
        });
      }}
      onSubmit={() => {
        baseline.onSubmit();
        drafts.sent(editor);
      }}
    >
      <input type="hidden" name="intent" value="edit-comment" />
      <input type="hidden" name="comment_id" value={comment.id} />
      <input type="hidden" name="version" value={baseline.version} />
      {viewerField}
      <label htmlFor={`comment-body-${comment.id}`}>Comment (Markdown)</label>
      <textarea
        id={`comment-body-${comment.id}`}
        name="body"
        className="short"
        required
        defaultValue={(draft ?? kept)?.fields.body ?? comment.body}
      />
      <p>
        <button type="submit" disabled={busy}>
          Save comment
        </button>
      </p>
    </Form>
  );
}

export default function IssuePage({ loaderData }: Route.ComponentProps) {
  const result = useKeptActionData<typeof action>();
  const navigation = useNavigation();
  const busy = navigation.state !== "idle";
  const { owner, repo, issue, comments, pages, permissions, linked, repoId } = loaderData;
  // A failed session check keeps the viewer last known (its drafts with it); a confirmed one is taken.
  const known = useRef({ id: loaderData.viewer, handle: loaderData.viewerHandle });
  if (loaderData.viewerKnown)
    known.current = { id: loaderData.viewer, handle: loaderData.viewerHandle };
  const { id: viewer, handle: viewerHandle } = known.current;
  const names = { viewer, viewerHandle };
  // Read again when this repository's issues change (unsent text is kept across it).
  const live = useLiveHints((s) => s.repo === repoId && s.kind === "issue");
  const isAuthor = viewer !== null && issue.user.id === viewer;
  const push = permissions?.push === true;
  const triage = permissions?.triage === true;
  // A locked conversation takes comments from write access only (the API decides each).
  const mayTalk = viewer !== null && (!issue.locked || push);
  const mayEdit = viewer !== null && (isAuthor || push);
  const mayClose = viewer !== null && (isAuthor || triage);
  const status = issueStatus(issue);
  const commentForm = useRef<HTMLFormElement>(null);
  const [written, setWritten] = useState(false);
  // Cleared after its comment is added, unless something new was written while it was sent.
  const commentWritten = useRef(false);
  useEffect(() => {
    const sent = (result?.ok && SENDS_COMMENT.has(result.ok)) || result?.commented;
    const form = commentForm.current;
    if (!sent || commentWritten.current || !form) return;
    // Only the text sent is cleared: a refused close keeps its reason and duplicate's number.
    const closeControls = ["state_reason", "duplicate_of"].flatMap((name) => {
      const control = form.elements.namedItem(name) as HTMLInputElement | HTMLSelectElement | null;
      return control ? [[control, control.value] as const] : [];
    });
    form.reset();
    for (const [control, value] of closeControls) control.value = value;
  }, [result]);
  const viewerField = <input type="hidden" name="viewer" value={viewer ?? ""} />;
  // An answer is this page's only in its scope (a draft never shows under another viewer or issue).
  const own =
    result?.scope === undefined ||
    (result.scope.viewer === viewer &&
      result.scope.owner === owner &&
      result.scope.repo === repo &&
      result.scope.number === issue.number)
      ? result
      : undefined;
  const duplicateOf = own?.duplicateOf;
  const closeReason = own?.closeReason ?? "completed";
  const drafts = useDrafts(
    `${owner}/${repo}#${issue.number}:${viewer ?? "anonymous"}`,
    useMemo(() => (own?.commented ? { ok: "comment" } : own), [own]),
    EDITORS,
  );
  // A kept draft whose editor is not on this page now: shown to copy, never lost.
  const editorHere = (editor: string) =>
    editor === "issue"
      ? mayEdit
      : mayTalk &&
        (editor === "comment" ||
          comments.some((c) => `comment-${c.id}` === editor && c.user.id === viewer));
  const unsent = drafts.entries().filter(([editor]) => !editorHere(editor));
  return (
    // Keyed by what it edits and who: another issue's or viewer's page starts with empty forms.
    <main key={`${owner}/${repo}#${issue.number}:${viewer ?? "anonymous"}`}>
      <SubjectHeading
        owner={owner}
        repo={repo}
        list={{ path: "issues", name: "Issues" }}
        title={issue.title}
        number={issue.number}
      >
        <StatusBadge tone={status.tone}>{status.label}</StatusBadge>
        <Principal actor={issue.user} viewer={viewer} viewerHandle={viewerHandle} />
        <span>
          opened it {when(issue.created_at)}
          {issue.locked && " · locked"}
        </span>
        {issue.duplicate_of !== null && (
          <span>
            duplicate of{" "}
            <Link to={issuePage(owner, repo, issue.duplicate_of)}>#{issue.duplicate_of}</Link>
          </span>
        )}
      </SubjectHeading>
      {!loaderData.viewerKnown && (
        <Message tone="warning">
          Your session could not be checked just now; your drafts are kept.
        </Message>
      )}
      <LiveNote status={live} />

      <div className="subject-layout">
        <div className="subject-main">
          <section
            className="subject-description"
            aria-labelledby="issue-description"
            data-by={issue.performed_via_agent_actors.length > 0 ? "agent" : undefined}
          >
            <h2 id="issue-description" className="visually-hidden">
              Description
            </h2>
            <header className="thread-byline">
              <Author actor={issue.user} agents={issue.performed_via_agent_actors} {...names} />
              <span>
                opened <Stamp at={issue.created_at} />
              </span>
            </header>
            {issue.body ? (
              <Markdown source={issue.body} />
            ) : (
              <p className="muted">No description.</p>
            )}
            <Reactions
              rollup={issue.reactions}
              target="issue"
              canReact={mayTalk}
              busy={busy}
              hidden={viewerField}
            />
            {mayEdit && (
              <IssueEditor
                issue={issue}
                own={own}
                busy={busy}
                viewerField={viewerField}
                drafts={drafts}
              />
            )}
          </section>

          <section className="subject-conversation" aria-labelledby="conversation">
            <h2 id="conversation">Conversation</h2>
            {linked?.missing && (
              <Message tone="warning">
                The comment linked to is not on this issue now (deleted, or another's): the
                conversation is shown from where it was.
              </Message>
            )}
            {comments.length === 0 ? (
              <p className="muted">{pages.first ? "No more comments." : "No comments yet."}</p>
            ) : (
              <Thread label="Comments">
                {comments.map((comment) => {
                  const mine = viewer !== null && comment.user.id === viewer;
                  return (
                    <ThreadEntry
                      key={comment.id}
                      anchor={`comment-${comment.id}`}
                      label={`Comment by ${whoActed(comment.user, comment.performed_via_agent_actors, viewer)}`}
                      linked={linked?.id === comment.id}
                      byAgent={comment.performed_via_agent_actors.length > 0}
                      byline={
                        <>
                          <Author
                            actor={comment.user}
                            agents={comment.performed_via_agent_actors}
                            {...names}
                          />
                          <span>
                            commented{" "}
                            <Link to={`?comment=${comment.id}#comment-${comment.id}`}>
                              <Stamp at={comment.created_at} />
                            </Link>
                            {comment.updated_at > comment.created_at && " (edited)"}
                          </span>
                        </>
                      }
                    >
                      <Markdown source={comment.body} />
                      <Reactions
                        rollup={comment.reactions}
                        target={comment.id}
                        canReact={mayTalk}
                        busy={busy}
                        hidden={viewerField}
                      />
                      {mayTalk && (mine || push) && (
                        <DraftDetails
                          held={mine && drafts.get(`comment-${comment.id}`) !== undefined}
                          summary="Edit or delete"
                        >
                          {mine && (
                            <CommentEditor
                              comment={comment}
                              own={own}
                              busy={busy}
                              viewerField={viewerField}
                              drafts={drafts}
                            />
                          )}
                          <Form method="post">
                            <input type="hidden" name="intent" value="delete-comment" />
                            <input type="hidden" name="comment_id" value={comment.id} />
                            {viewerField}
                            <button type="submit" disabled={busy}>
                              Delete comment
                            </button>
                          </Form>
                        </DraftDetails>
                      )}
                    </ThreadEntry>
                  );
                })}
              </Thread>
            )}
            <Pager links={pages} label="Comment" />
          </section>

          {mayTalk || mayClose ? (
            <section className="composer" aria-labelledby="composer-title">
              <h2 id="composer-title" className="composer-title">
                {mayTalk ? "Add a comment" : "State"}
              </h2>
              <Form
                method="post"
                ref={commentForm}
                onInput={(event) => {
                  if (!mayTalk || (event.target as Element).getAttribute("name") !== "body") return;
                  commentWritten.current = true;
                  const body = fieldsOf(event, ["body"]).body;
                  if (body !== undefined) {
                    setWritten(body !== "");
                    drafts.write("comment", { fields: { comment: body } });
                  }
                }}
                onReset={() => setWritten(false)}
                onSubmit={() => {
                  commentWritten.current = false;
                  if (mayTalk) drafts.sent("comment");
                }}
              >
                {viewerField}
                {mayTalk && (
                  <MarkdownEditor
                    id="comment-body"
                    name="body"
                    label="Comment (Markdown)"
                    required
                    defaultValue={drafts.get("comment")?.fields.comment ?? ""}
                  />
                )}
                {mayClose && issue.state === "open" && (
                  <p className="composer-close-as">
                    <label htmlFor="close-reason" className="inline">
                      Close as
                    </label>{" "}
                    <select id="close-reason" name="state_reason" defaultValue={closeReason}>
                      <option value="completed">Completed</option>
                      <option value="not_planned">Not planned</option>
                      {/* Marking a duplicate takes triage, the author's own issue included. */}
                      {triage && <option value="duplicate">Duplicate</option>}
                    </select>
                    {triage && (
                      <>
                        {" "}
                        <label htmlFor="duplicate-of" className="inline">
                          Duplicate of (a number, for a duplicate)
                        </label>{" "}
                        <input
                          id="duplicate-of"
                          name="duplicate_of"
                          inputMode="numeric"
                          size={8}
                          defaultValue={duplicateOf}
                        />
                      </>
                    )}
                  </p>
                )}
                <p className="composer-actions">
                  {mayTalk && (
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
                  {mayClose &&
                    (issue.state === "open" ? (
                      <button
                        type="submit"
                        name="intent"
                        value="close"
                        formNoValidate
                        disabled={busy}
                      >
                        {written ? "Close with comment" : "Close issue"}
                      </button>
                    ) : (
                      <button
                        type="submit"
                        name="intent"
                        value="reopen"
                        formNoValidate
                        disabled={busy}
                      >
                        {written ? "Reopen with comment" : "Reopen issue"}
                      </button>
                    ))}
                </p>
                {mayTalk && mayClose && (
                  <p className="muted composer-hint">
                    Text written here is added as a comment before the issue is closed or reopened.
                  </p>
                )}
              </Form>
            </section>
          ) : null}
          {loaderData.viewerKnown && viewer === null && (
            <SignInPrompt signIn={loaderData.signIn} to="to join this conversation." />
          )}
          {issue.locked && !mayTalk && <p className="muted">This conversation is locked.</p>}

          <UnsentText
            unsent={unsent}
            drafts={drafts}
            why="another page of comments, or the conversation was locked"
            label={unsentLabel}
          />
          {own?.error && <Message tone="error">{own.error}</Message>}
          {own?.ok && <Message tone="success">{DONE[own.ok] ?? "Done."}</Message>}
        </div>
        <SubjectSidebar
          owner={owner}
          repo={repo}
          number={issue.number}
          kind="issue"
          labels={issue.labels}
          assignees={issue.assignees}
          milestone={issue.milestone}
          locked={issue.locked}
          lockReason={issue.active_lock_reason}
          roles={{ triage, push, admin: permissions?.admin === true }}
          viewer={viewer}
          viewerHandle={viewerHandle}
          busy={busy}
          hidden={viewerField}
        />
      </div>
    </main>
  );
}
