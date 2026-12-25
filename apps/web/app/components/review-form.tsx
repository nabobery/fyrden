import { type ReactNode, useEffect, useId, useState } from "react";
import { useFetcher } from "react-router";
import { ActionPanel } from "./action-panel.js";
import { Message } from "./message.js";
import "./review-form.css";

type Answer = { ok?: string; error?: string } | undefined;

type Verdict = "COMMENT" | "APPROVE" | "REQUEST_CHANGES";

/**
 * A review of the pull request at its current head: a comment, an approval
 * or a request for changes (its author may only comment). It counts for
 * that head only, and is always sent for the head it shows: when the head
 * moves while a review is being written, its text is kept and its verdict
 * asked for again.
 */
export function ReviewForm({
  headSha,
  isAuthor,
  hidden,
  framed = true,
}: {
  headSha: string;
  isAuthor: boolean;
  /** Fields the form sends besides its own (the viewer it was made for). */
  hidden?: ReactNode;
  /** In a panel of its own (else a section within another, under the same heading). */
  framed?: boolean;
}) {
  const fetcher = useFetcher<Answer>();
  const id = useId();
  const [verdict, setVerdict] = useState<Verdict>("COMMENT");
  const [body, setBody] = useState("");
  const [reviewing, setReviewing] = useState(headSha);
  const [moved, setMoved] = useState(false);
  if (reviewing !== headSha) {
    setReviewing(headSha);
    if (verdict !== "COMMENT" || body.trim()) {
      setVerdict("COMMENT");
      setMoved(true);
    }
  }
  useEffect(() => {
    if (fetcher.state === "idle" && fetcher.data?.ok) {
      setVerdict("COMMENT");
      setBody("");
      setMoved(false);
    }
  }, [fetcher.state, fetcher.data]);
  const choice = (value: Verdict, label: string) => (
    <p className="review-choice">
      <input
        id={`${id}-${value}`}
        type="radio"
        name="event"
        value={value}
        checked={verdict === value}
        onChange={() => setVerdict(value)}
        disabled={value !== "COMMENT" && isAuthor}
      />{" "}
      <label htmlFor={`${id}-${value}`} className="inline">
        {label}
      </label>
    </p>
  );
  const content = (
    <>
      {moved && (
        <Message tone="error">
          The pull request moved to <code>{headSha.slice(0, 7)}</code> since you started this
          review: your review is now of that head. Choose your verdict again.
        </Message>
      )}
      <fetcher.Form method="post">
        <input type="hidden" name="intent" value="review" />
        <input type="hidden" name="commit_id" value={reviewing} />
        {hidden}
        <fieldset>
          <legend>
            Your review of <code>{reviewing.slice(0, 7)}</code>
          </legend>
          {choice("COMMENT", "Comment")}
          {choice("APPROVE", "Approve")}
          {choice("REQUEST_CHANGES", "Request changes")}
          {isAuthor && <p className="muted">You opened this pull request: you may only comment.</p>}
        </fieldset>
        <label htmlFor={`${id}-body`}>Review comment (Markdown; needed unless approving)</label>
        <textarea
          id={`${id}-body`}
          name="body"
          className="short"
          value={body}
          onChange={(e) => setBody(e.currentTarget.value)}
        />
        <p className="action-panel-actions">
          <button type="submit" className="primary" disabled={fetcher.state !== "idle"}>
            Submit review
          </button>
        </p>
      </fetcher.Form>
      {fetcher.data?.error && <Message tone="error">{fetcher.data.error}</Message>}
      {fetcher.data?.ok && <Message tone="success">Review submitted.</Message>}
    </>
  );
  return framed ? (
    <ActionPanel titleId={`${id}-title`} title="Review" className="review-form">
      {content}
    </ActionPanel>
  ) : (
    <section className="review-form" aria-labelledby={`${id}-title`}>
      <h3 id={`${id}-title`} className="visually-hidden">
        Review
      </h3>
      {content}
    </section>
  );
}
