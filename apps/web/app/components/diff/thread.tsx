import { useEffect, useId, useRef, useState } from "react";
import { useFetcher } from "react-router";
import { type DiffSide, type Thread, when } from "../../lib/pulls.js";
import {
  useDraft,
  useDraftRevision,
  useDraftsUnder,
  useScopedKey,
  ViewerField,
} from "../drafts.js";
import { Markdown } from "../markdown.js";
import { Message } from "../message.js";
import { Author } from "../pull-timeline.js";
import "./thread.css";

type Answer = { ok?: string; error?: string } | undefined;

/** A line comment the action refused, as its form sent it. */
export interface RefusedLineComment {
  readonly error: string;
  readonly path: string;
  readonly side: "LEFT" | "RIGHT";
  readonly start: string;
  readonly line: string;
  readonly body: string;
  /** The head its lines were picked on: shown at another, they are asked for again. */
  readonly head: string;
  /** The merge base its old side's lines were picked on: shown at another, those are asked for again. */
  readonly base: string;
  readonly viewer: string;
}

function Outcome({ answer, done }: { answer: Answer; done: string }) {
  if (answer?.error)
    return (
      <p className="error" role="alert">
        {answer.error}
      </p>
    );
  return answer?.ok ? <p role="status">{done}</p> : null;
}

/**
 * The comments of `thread` holding a suggested change that can be applied:
 * read in the browser once the page is hydrated (the parser loads on
 * demand), only for comments on the current head's side.
 */
function useSuggestions(thread: Thread): ReadonlySet<number> {
  const [found, setFound] = useState<ReadonlySet<number>>(new Set());
  useEffect(() => {
    const candidates = thread.comments.filter((c) => c.onHead);
    if (candidates.length === 0) return setFound(new Set());
    let live = true;
    void import("../../lib/suggestion.client.js").then(({ holdsSuggestion }) => {
      if (live)
        setFound(new Set(candidates.filter((c) => holdsSuggestion(c.body)).map((c) => c.id)));
    });
    return () => {
      live = false;
    };
  }, [thread]);
  return found;
}

/**
 * The fetcher applying suggestions on a file's threads. Applying moves the
 * head, so the thread goes outdated and moves off the diff (remounting it);
 * the file's section shares the fetcher and keeps its answer.
 */
const applyKey = (file: string) => `apply-suggestion:${file}`;

export function AppliedSuggestion({ file }: { file: string }) {
  const apply = useFetcher<Answer>({ key: applyKey(file) });
  return <Outcome answer={apply.data} done="Suggestion applied." />;
}

/**
 * A thread's reply being written, and the fetcher sending it: both outlive
 * the thread's view, which remounts when it moves between the diff and the
 * list (or is drawn again as the diff scrolls).
 */
const replyKey = (thread: number) => `reply:${thread}`;

/**
 * Empties a thread's reply once it is sent, wherever the thread is drawn by
 * then: the file's section keeps one for each of its threads.
 */
export function SentReply({ thread }: { thread: number }) {
  const reply = useFetcher<Answer>({ key: useScopedKey(replyKey(thread)) });
  const [, setDraft] = useDraft(replyKey(thread));
  const sending = useRef(false);
  useEffect(() => {
    if (reply.state !== "idle") sending.current = true;
    else if (sending.current) {
      sending.current = false;
      if (reply.data?.ok) setDraft("");
    }
  }, [reply.state, reply.data, setDraft]);
  return null;
}

const sideName = (side: DiffSide) => (side === "LEFT" ? "old" : "new");

export function anchorText(
  thread: Pick<Thread, "side" | "line" | "startLine" | "originalLine">,
): string {
  const last = thread.line ?? thread.originalLine;
  const lines =
    thread.startLine !== null && thread.startLine !== last
      ? `lines ${thread.startLine}-${last}`
      : `line ${last}`;
  return `${lines} of the ${sideName(thread.side)} file`;
}

export function ThreadView({
  thread,
  viewer,
  canAct,
}: {
  thread: Thread;
  viewer: string | null;
  canAct: boolean;
}) {
  const suggestions = useSuggestions(thread);
  const reply = useFetcher<Answer>({ key: useScopedKey(replyKey(thread.id)) });
  const [draft, setDraft] = useDraft(replyKey(thread.id));
  const resolve = useFetcher<Answer>();
  const apply = useFetcher<Answer>({ key: applyKey(thread.file) });
  const replyId = useId();
  return (
    <section
      className={`thread panel${thread.resolved ? " resolved" : ""}`}
      aria-label={`Comments on ${anchorText(thread)}`}
      id={`thread-${thread.id}`}
    >
      <p className="muted thread-anchor">
        {anchorText(thread)}
        {thread.outdated && (
          <>
            {" "}
            at <code>{thread.commit.slice(0, 7)}</code> <span className="badge">outdated</span>
          </>
        )}
        {thread.resolved && <span className="badge">resolved</span>}
      </p>
      <ol className="thread-comments">
        {thread.comments.map((c) => (
          <li
            key={c.id}
            id={`review-comment-${c.id}`}
            data-by={c.agents.length > 0 ? "agent" : undefined}
          >
            <p className="thread-comment-byline">
              <Author actor={c.author} agents={c.agents} viewer={viewer} />{" "}
              <time className="muted" dateTime={new Date(c.at).toISOString()}>
                {when(c.at)}
              </time>
            </p>
            <Markdown source={c.body} />
            {suggestions.has(c.id) && canAct && (
              <apply.Form method="post" className="thread-apply">
                <input type="hidden" name="intent" value="apply" />
                <ViewerField />
                <input type="hidden" name="comment_id" value={c.id} />
                <button type="submit" disabled={apply.state !== "idle"}>
                  Apply suggestion
                </button>
              </apply.Form>
            )}
          </li>
        ))}
      </ol>
      {canAct && (
        <div className="thread-actions">
          <reply.Form method="post" className="thread-reply">
            <input type="hidden" name="intent" value="reply" />
            <ViewerField />
            <input type="hidden" name="in_reply_to" value={thread.comments[0]?.id ?? ""} />
            <label htmlFor={replyId}>Reply</label>
            <textarea
              id={replyId}
              name="body"
              className="short"
              required
              value={draft}
              onChange={(e) => setDraft(e.currentTarget.value)}
            />
            <p className="thread-reply-send">
              <button type="submit" disabled={reply.state !== "idle"}>
                Reply
              </button>
            </p>
          </reply.Form>
          <Outcome answer={reply.data} done="Reply added." />
          <resolve.Form method="post">
            <input type="hidden" name="intent" value={thread.resolved ? "unresolve" : "resolve"} />
            <ViewerField />
            <input type="hidden" name="thread_id" value={thread.id} />
            <button type="submit" disabled={resolve.state !== "idle"}>
              {thread.resolved ? "Unresolve conversation" : "Resolve conversation"}
            </button>
          </resolve.Form>
          <Outcome answer={resolve.data} done={thread.resolved ? "Resolved." : "Unresolved."} />
        </div>
      )}
    </section>
  );
}

/** The threads on lines of a file whose lines are not drawn by the renderer, listed after it. */
export function LineThreads({
  threads,
  viewer,
  canAct,
}: {
  threads: Thread[];
  viewer: string | null;
  canAct: boolean;
}) {
  if (threads.length === 0) return null;
  return (
    <div className="threads">
      <h4>Comments on its lines</h4>
      {threads.map((t) => (
        <ThreadView key={t.id} thread={t} viewer={viewer} canAct={canAct} />
      ))}
    </div>
  );
}

export interface LinePick {
  side: DiffSide;
  start: number;
  end: number;
}

export interface LineFields {
  side: DiffSide;
  start: string;
  line: string;
}

function fieldsOf(pick: LinePick | null): LineFields {
  return {
    side: pick?.side ?? "RIGHT",
    start: pick && pick.start !== pick.end ? String(pick.start) : "",
    line: pick ? String(pick.end) : "",
  };
}

const isLine = (value: string) => /^[1-9][0-9]*$/.test(value);

const LINE_COMMENT = "line-comment:";
const lineCommentKey = (path: string) => `${LINE_COMMENT}${path}`;

const lineCommentSentKey = (path: string) => `line-comment-sent:${path}`;
const lineCommentRefusalKey = (path: string) => `line-comment-refused:${path}`;

const settledAnswers = new WeakSet<object>();
const keptRefusals = new WeakSet<RefusedLineComment>();

function useLineCommentSend(path: string) {
  const fetcher = useFetcher<Answer>({ key: useScopedKey(lineCommentKey(path)) });
  const [, setDraft] = useDraft(lineCommentKey(path));
  const draftRevision = useDraftRevision(lineCommentKey(path));
  const [sent, setSent] = useDraft(lineCommentSentKey(path));
  const [refusal, setRefusal] = useDraft(lineCommentRefusalKey(path));
  useEffect(() => {
    const answer = fetcher.data;
    if (fetcher.state === "submitting" || answer === undefined || settledAnswers.has(answer))
      return;
    settledAnswers.add(answer);
    if (answer.ok) {
      if (sent !== "" && draftRevision() === Number(sent)) setDraft("");
      setRefusal("");
    } else if (answer.error) setRefusal(answer.error);
    setSent("");
  }, [fetcher.state, fetcher.data, draftRevision, sent, setDraft, setSent, setRefusal]);
  const markSent = () => {
    if (fetcher.data) settledAnswers.add(fetcher.data);
    setSent(String(draftRevision()));
    setRefusal("");
  };
  return { fetcher, refusal, setRefusal, markSent };
}

function UnplacedLineDraft({
  path,
  text,
  refused,
  discardRef,
  onDiscard,
}: {
  path: string;
  text: string;
  refused: string | undefined;
  discardRef: (button: HTMLButtonElement | null) => void;
  onDiscard: () => void;
}) {
  useLineCommentSend(path);
  const [, setDraft] = useDraft(lineCommentKey(path));
  const [stored, setRefusal] = useDraft(lineCommentRefusalKey(path));
  const id = useId();
  const [hydrated, setHydrated] = useState(false);
  useEffect(() => setHydrated(true), []);
  const refusal = stored || refused;
  return (
    <Message tone={refusal ? "error" : "warning"} announce={refusal !== undefined}>
      {refusal && <p>{refusal}</p>}
      <p>
        {refusal ? "Your comment on " : "Your unsent comment on "}
        <code>{path}</code> is kept here: that file is not among the files shown now. Copy it to
        send it again.
      </p>
      <label htmlFor={`${id}-text`}>{`Your unsent comment on ${path}`}</label>
      <textarea id={`${id}-text`} className="short" readOnly value={text} />
      {hydrated && (
        <p>
          <button
            type="button"
            ref={discardRef}
            onClick={() => {
              onDiscard();
              setRefusal("");
              setDraft("");
            }}
          >
            Discard<span className="visually-hidden">{` the comment on ${path}`}</span>
          </button>
        </p>
      )}
    </Message>
  );
}

function KeepRefused({
  refused,
  onKept,
}: {
  refused: RefusedLineComment;
  onKept: (refused: RefusedLineComment) => void;
}) {
  const [draft, setDraft] = useDraft(lineCommentKey(refused.path));
  const [, setRefusal] = useDraft(lineCommentRefusalKey(refused.path));
  // biome-ignore lint/correctness/useExhaustiveDependencies: kept once, as the answer arrives.
  useEffect(() => {
    if (draft === "") {
      setDraft(refused.body);
      setRefusal(refused.error);
    }
    onKept(refused);
  }, [refused]);
  return null;
}

export function UnplacedLineDrafts({
  paths,
  refused,
}: {
  paths: readonly string[];
  /** Refused when sent without a script, on a file not among `paths`. */
  refused?: RefusedLineComment | undefined;
}) {
  const kept = useDraftsUnder(LINE_COMMENT);
  const shown = new Set(paths);
  const listed = kept.filter(([path]) => !shown.has(path));
  const [, setTaken] = useState<RefusedLineComment | null>(null);
  const pending = refused !== undefined && !keptRefusals.has(refused) ? refused : undefined;
  if (pending && !shown.has(pending.path) && !listed.some(([path]) => path === pending.path))
    listed.push([pending.path, pending.body]);
  const buttons = useRef(new Map<string, HTMLButtonElement>());
  const note = useRef<HTMLDivElement>(null);
  const [discarded, setDiscarded] = useState<string | null>(null);
  const focusNext = useRef<string | null>(null);
  useEffect(() => {
    if (focusNext.current === null) return;
    const next = focusNext.current;
    focusNext.current = null;
    (buttons.current.get(next) ?? note.current)?.focus();
  });
  const region = useRef<HTMLDivElement>(null);
  const focusedIn = useRef<string | null>(null);
  useEffect(() => {
    const track = (event: FocusEvent) => {
      const form =
        event.target instanceof Element
          ? event.target.closest<HTMLElement>("[data-line-comment]")
          : null;
      focusedIn.current = form?.dataset.lineComment ?? null;
    };
    const untrack = (event: FocusEvent) => {
      const left = event.target;
      if (event.relatedTarget !== null || !(left instanceof Element)) return;
      // Removing or disabling what has focus fires focusout too (measured in Chromium): only
      // an enabled control still in the page was left.
      queueMicrotask(() => {
        if (left.isConnected && !left.matches(":disabled")) focusedIn.current = null;
      });
    };
    document.addEventListener("focusin", track);
    document.addEventListener("focusout", untrack);
    return () => {
      document.removeEventListener("focusin", track);
      document.removeEventListener("focusout", untrack);
    };
  }, []);
  const wasListed = useRef<ReadonlySet<string>>(new Set());
  useEffect(() => {
    const now = new Set(listed.map(([path]) => path));
    const from = focusedIn.current;
    const lost = document.activeElement === null || document.activeElement === document.body;
    if (lost && from !== null && now.has(from) && !wasListed.current.has(from))
      region.current?.focus();
    wasListed.current = now;
  });
  return (
    <>
      {pending && (
        <KeepRefused
          refused={pending}
          onKept={(kept) => {
            keptRefusals.add(kept);
            setTaken(kept);
          }}
        />
      )}
      {discarded !== null && (
        <div ref={note} tabIndex={-1}>
          <Message tone="info">{`The comment on ${discarded} is discarded.`}</Message>
        </div>
      )}
      {listed.length > 0 && (
        <div ref={region} tabIndex={-1}>
          {listed.map(([path, text], at) => (
            <UnplacedLineDraft
              key={path}
              path={path}
              text={text}
              refused={pending?.path === path ? pending.error : undefined}
              discardRef={(button) => {
                if (button) buttons.current.set(path, button);
                else buttons.current.delete(path);
              }}
              onDiscard={() => {
                focusNext.current = (listed[at + 1] ?? listed[at - 1])?.[0] ?? "";
                setDiscarded(path);
              }}
            />
          ))}
        </div>
      )}
    </>
  );
}

/** The lines the fields name, as a phrase; null while they don't name any that could be sent. */
export function pickedLines({ side, start, line }: LineFields): string | null {
  if (!isLine(line) || (start !== "" && !isLine(start)) || Number(start) > Number(line))
    return null;
  return start === "" || start === line
    ? `${sideName(side)} line ${line}`
    : `${sideName(side)} lines ${start}–${line}`;
}

/**
 * A new comment on lines of a file: the lines picked in the diff fill it in,
 * and it can be filled in by hand (from the keyboard) as well. It is always
 * sent for the head whose changes are shown: when the head moves while a
 * comment is being written, its text is kept and its lines asked for again
 * (those picked were lines of the older head).
 */
export function LineCommentForm({
  path,
  previousPath,
  headSha,
  mergeBaseSha,
  pick,
  open,
  onToggle,
  refused,
}: {
  path: string;
  /** A renamed file's old path: comments on its old side name it. */
  previousPath?: string | undefined;
  headSha: string;
  mergeBaseSha: string;
  pick: LinePick | null;
  open: boolean;
  onToggle: (open: boolean) => void;
  /** Refused when sent without a script: its fields and error, shown again. */
  refused?: RefusedLineComment | undefined;
}) {
  const { fetcher, refusal, setRefusal, markSent } = useLineCommentSend(path);
  const [draft, setBody] = useDraft(lineCommentKey(path));
  const id = useId();
  const bodyField = useRef<HTMLTextAreaElement>(null);
  const [fresh] = useState(() =>
    refused !== undefined && !keptRefusals.has(refused) ? refused : undefined,
  );
  const [lines, setLines] = useState(() =>
    fresh ? { side: fresh.side, start: fresh.start, line: fresh.line } : fieldsOf(pick),
  );
  const [seed, setSeed] = useState(fresh?.body ?? "");
  const body = draft || seed;
  // biome-ignore lint/correctness/useExhaustiveDependencies: a refused comment is kept once, as the form mounts.
  useEffect(() => {
    if (fresh) keptRefusals.add(fresh);
    if (seed !== "" && draft === "") {
      setBody(seed);
      if (fresh) setRefusal(fresh.error);
    } else if (refusal !== "") onToggle(true);
    setSeed("");
  }, []);
  const [shown, setShown] = useState({
    pick,
    head: fresh?.head ?? headSha,
    base: fresh?.base ?? mergeBaseSha,
  });
  const [fieldsOpen, setFieldsOpen] = useState(pick === null);
  const [hydrated, setHydrated] = useState(false);
  const fields = useRef<HTMLDivElement>(null);
  // biome-ignore lint/correctness/useExhaustiveDependencies: read once, as the page hydrates: what was typed before then is kept.
  useEffect(() => {
    const typed = (name: string) =>
      (fields.current?.querySelector(`[name="${name}"]`) as HTMLInputElement | null)?.value;
    const early = { side: typed("side"), start: typed("start_line"), line: typed("line") };
    if (early.start !== lines.start || early.line !== lines.line || early.side !== lines.side)
      setLines({
        side: early.side === "LEFT" ? "LEFT" : "RIGHT",
        start: early.start ?? "",
        line: early.line ?? "",
      });
    const text = bodyField.current?.value;
    if (text !== undefined && text !== body) setBody(text);
    setHydrated(true);
  }, []);
  const picked = pickedLines(lines);
  const linesOpen = fieldsOpen || picked === null;
  /** What moved under a comment being written (to the one shown now). */
  const [moved, setMoved] = useState<"head" | "base" | null>(null);
  const next = { pick, head: headSha, base: mergeBaseSha };
  if (shown.head !== headSha) {
    setShown(next);
    setLines(fieldsOf(null));
    setFieldsOpen(true);
    setMoved(body.trim() !== "" ? "head" : null);
  } else if (shown.base !== mergeBaseSha && lines.side === "LEFT") {
    // Old-side lines are lines at the merge base; new-side ones stay those of the same head.
    setShown(next);
    setLines(fieldsOf(null));
    setFieldsOpen(true);
    setMoved(body.trim() !== "" ? "base" : null);
  } else if (shown.pick !== pick) {
    // Lines picked again fill the fields in afresh; the comment written so far stays.
    setShown(next);
    setLines(fieldsOf(pick));
    setFieldsOpen(pick === null);
    setMoved(null);
  } else if (shown.base !== mergeBaseSha) setShown(next);
  const edit = (change: Partial<LineFields>) => {
    setLines({ ...lines, ...change });
    setFieldsOpen(true);
    setMoved(null);
  };
  useEffect(() => {
    if (pick && open) bodyField.current?.focus();
  }, [pick, open]);
  const sending = useRef(false);
  useEffect(() => {
    if (fetcher.state !== "idle") sending.current = true;
    else if (sending.current) {
      sending.current = false;
      if (fetcher.data?.ok) setMoved(null);
    }
  }, [fetcher.state, fetcher.data]);
  return (
    <details
      className="line-comment"
      open={open}
      data-line-comment={path}
      onToggle={(e) => onToggle((e.currentTarget as HTMLDetailsElement).open)}
    >
      <summary>Comment on lines</summary>
      {moved === "head" && (
        <p className="error" role="alert">
          The pull request moved to <code>{headSha.slice(0, 7)}</code> since you started this
          comment: pick its lines again in these changes.
        </p>
      )}
      {moved === "base" && (
        <p className="error" role="alert">
          The merge base moved to <code>{mergeBaseSha.slice(0, 7)}</code> since you started this
          comment: pick its old file's lines again in these changes.
        </p>
      )}
      <fetcher.Form method="post" onSubmit={markSent}>
        <input type="hidden" name="intent" value="comment" />
        <ViewerField />
        <input type="hidden" name="path" value={path} />
        {previousPath !== undefined && (
          <input type="hidden" name="previous_path" value={previousPath} />
        )}
        <input type="hidden" name="commit_id" value={shown.head} />
        <input type="hidden" name="merge_base_sha" value={shown.base} />
        <fieldset className="line-fields">
          <legend id={`${id}-lines`}>
            {hydrated ? (
              <button
                type="button"
                className="line-fields-toggle"
                aria-expanded={linesOpen}
                aria-controls={`${id}-line-fields`}
                onClick={() => {
                  if (picked !== null) setFieldsOpen(!linesOpen);
                }}
              >
                {picked === null ? "Choose lines" : `Commenting on ${picked}`}
                {!linesOpen && " · Change"}
              </button>
            ) : (
              "Lines"
            )}
          </legend>
          <div
            ref={fields}
            className="row"
            id={`${id}-line-fields`}
            hidden={hydrated && !linesOpen}
          >
            <span>
              <label htmlFor={`${id}-side`}>Side</label>
              <select
                id={`${id}-side`}
                name="side"
                value={lines.side}
                onChange={(e) =>
                  edit({ side: e.currentTarget.value === "LEFT" ? "LEFT" : "RIGHT" })
                }
              >
                <option value="RIGHT">New file (head)</option>
                <option value="LEFT">Old file (base)</option>
              </select>
            </span>
            <span>
              <label htmlFor={`${id}-start`}>First line (for a range)</label>
              <input
                id={`${id}-start`}
                name="start_line"
                type="number"
                min={1}
                inputMode="numeric"
                value={lines.start}
                onChange={(e) => edit({ start: e.currentTarget.value })}
              />
            </span>
            <span>
              <label htmlFor={`${id}-line`}>Line</label>
              <input
                id={`${id}-line`}
                name="line"
                type="number"
                min={1}
                required
                inputMode="numeric"
                value={lines.line}
                onChange={(e) => edit({ line: e.currentTarget.value })}
              />
            </span>
          </div>
        </fieldset>
        <label htmlFor={`${id}-body`}>
          Comment (Markdown; a ```suggestion block suggests a change)
        </label>
        <textarea
          id={`${id}-body`}
          name="body"
          className="short"
          aria-describedby={`${id}-lines`}
          required
          ref={bodyField}
          value={body}
          onChange={(e) => {
            setBody(e.currentTarget.value);
            setRefusal("");
          }}
        />
        <p>
          <button type="submit" className="primary" disabled={fetcher.state !== "idle"}>
            Add comment
          </button>
        </p>
      </fetcher.Form>
      <Outcome
        answer={fetcher.data ?? (hydrated ? (refusal ? { error: refusal } : undefined) : fresh)}
        done="Comment added."
      />
    </details>
  );
}
