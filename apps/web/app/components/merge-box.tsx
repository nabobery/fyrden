import { type ReactNode, useEffect, useId, useRef, useState } from "react";
import { Form, Link, useFetcher, useRevalidator } from "react-router";
import {
  MERGE_METHODS,
  METHOD_LABEL,
  type MergeMethod,
  type PullStatus,
  type RequiredChecks as RequiredChecksView,
} from "../lib/merge.js";
import type { PullRequest } from "../lib/pulls.js";
import { jobPath, runPath } from "../lib/runs.js";
import { ActionPanel } from "./action-panel.js";
import { Message } from "./message.js";
import "./merge-box.css";

/** A merge's answer: done, still rebasing in the background, or refused (with the reason). */
export type MergeAnswer =
  | {
      ok?: string | undefined;
      pending?: boolean | undefined;
      method?: MergeMethod | undefined;
      sha?: string | null | undefined;
      error?: string | undefined;
    }
  | undefined;

const REBASE_RECHECK_MS = 3000;
/** Time between looks while mergeability is worked out (milliseconds), and looks at most. */
const MERGEABILITY_RECHECK_MS = 5000;
const MERGEABILITY_LOOKS = 12;

/** A required check's state in words, with a mark that is not its only signal. */
const CHECK_STATE = {
  passed: { words: "Passed", mark: "✓" },
  pending: { words: "Pending", mark: "●" },
  failing: { words: "Failing", mark: "✗" },
  expected: { words: "Expected", mark: "○" },
} as const;

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

function Row({
  tone,
  title,
  children,
}: {
  tone: "ok" | "warn" | "bad" | "muted";
  title: string;
  children?: ReactNode;
}) {
  const mark = { ok: "✓", warn: "●", bad: "✗", muted: "○" }[tone];
  return (
    <li className="readiness-row" data-tone={tone}>
      <span className="readiness-mark" aria-hidden="true">
        {mark}
      </span>
      <div className="readiness-text">
        <strong>{title}</strong>
        {children && <div className="readiness-detail">{children}</div>}
      </div>
    </li>
  );
}

function missing(permission: string, what: string) {
  return (
    <Row tone="muted" title={`${what} not shown`}>
      Your token lacks <code>{permission}</code>: the merge still checks them.
    </Row>
  );
}

function RequiredChecksRow({
  checks,
  signedOut,
  signIn,
}: {
  checks: PullStatus["required_checks"];
  signedOut?: boolean | undefined;
  signIn?: string | undefined;
}) {
  const id = useId();
  if (checks.status === "unavailable") {
    if (signedOut) {
      return (
        <Row tone="muted" title="Required checks not shown">
          {signIn ? (
            <>
              <a href={signIn}>Sign in</a> to view required checks.
            </>
          ) : (
            "Sign in to view required checks."
          )}
        </Row>
      );
    }
    return missing("statuses:read", "Required checks");
  }
  if (checks.checks.length === 0) return null;
  const waiting = checks.checks.filter((c) => c.state !== "passed").length;
  return (
    <Row
      tone={checks.status === "failing" ? "bad" : checks.status === "pending" ? "warn" : "ok"}
      title={
        waiting > 0
          ? `${plural(waiting, "required check has", "required checks have")} not passed`
          : "All required checks passed"
      }
    >
      {waiting > 0 && <p>Merging needs them to pass, or permission to bypass the ruleset.</p>}
      {checks.stale && (
        <p className="muted">
          Judged on <code>{checks.head_sha.slice(0, 7)}</code>, not the head shown.
        </p>
      )}
      <RequiredCheckList checks={checks.checks} id={id} />
    </Row>
  );
}

function RequiredCheckList({ checks, id }: { checks: RequiredChecksView["checks"]; id: string }) {
  return (
    <div className="required-checks">
      <h3 id={`${id}-title`} className="visually-hidden">
        Required checks
      </h3>
      {/* biome-ignore lint/a11y/noRedundantRoles: without markers, WebKit reads a list as a group unless told. */}
      <ul role="list" aria-labelledby={`${id}-title`}>
        {checks.map((check) => {
          const state = CHECK_STATE[check.state];
          const links = check.deciding.filter((d) => d.details_url !== null);
          return (
            <li key={`${check.context}\u0000${check.integration_id ?? ""}`}>
              <span className={`badge check-${check.state}`}>
                <span aria-hidden="true">{state.mark}</span> {state.words}
              </span>{" "}
              <code>{check.context}</code>
              {check.integration_id !== null && (
                <>
                  {" "}
                  from <code>{check.integration_id}</code>
                </>
              )}
              {links.map((d) => (
                <span key={`${d.kind}\u0000${d.source}`}>
                  {" "}
                  <a href={d.details_url ?? undefined} rel="noreferrer nofollow">
                    Details
                    <span className="visually-hidden">
                      {" "}
                      of {check.context} ({d.kind === "check" ? "check" : "status"} from {d.source})
                    </span>
                  </a>
                </span>
              ))}
            </li>
          );
        })}
      </ul>
    </div>
  );
}

const CONCLUSION: Record<string, string> = {
  failure: "Failed",
  error: "Errored",
  timed_out: "Timed out",
  cancelled: "Cancelled",
  action_required: "Action required",
};

function FailingJobsRow({
  jobs,
  owner,
  repo,
  signedOut,
  signIn,
}: {
  jobs: PullStatus["failing_jobs"];
  owner: string;
  repo: string;
  signedOut?: boolean | undefined;
  signIn?: string | undefined;
}) {
  if (jobs.status === "unavailable") {
    if (signedOut) {
      return (
        <Row tone="muted" title="Failing CI jobs not shown">
          {signIn ? (
            <>
              <a href={signIn}>Sign in</a> to view CI job status.
            </>
          ) : (
            "Sign in to view CI job status."
          )}
        </Row>
      );
    }
    return missing("actions:read", "Failing CI jobs");
  }
  if (jobs.jobs.length === 0) return null;
  return (
    <Row tone="bad" title={`${plural(jobs.jobs.length, "CI job", "CI jobs")} failed on the head`}>
      {/* biome-ignore lint/a11y/noRedundantRoles: without markers, WebKit reads a list as a group unless told. */}
      <ul role="list" className="failing-jobs">
        {jobs.jobs.map((job) => (
          <li key={`${job.run_id}\u0000${job.job_id ?? job.name}`}>
            <span className="badge check-failing">
              <span aria-hidden="true">✗</span>{" "}
              {(job.conclusion && CONCLUSION[job.conclusion]) ?? "Failed"}
            </span>{" "}
            <Link
              to={
                job.job_id === null
                  ? runPath(owner, repo, job.run_id)
                  : jobPath(owner, repo, job.run_id, job.job_id)
              }
            >
              {job.name}
            </Link>
          </li>
        ))}
      </ul>
      {jobs.truncated && <p className="muted">More failed: the first 50 by name are listed.</p>}
    </Row>
  );
}

function ReviewsRow({ status }: { status: PullStatus }) {
  const r = status.reviews;
  if (r.status === "unavailable")
    return (
      <Row tone="muted" title="Reviews not counted">
        Too many reviewers to read, or the pull request changed while they were read.
      </Row>
    );
  const counts = [
    r.required_approvals > 0
      ? `${r.approvals} of ${plural(r.required_approvals, "required approval", "required approvals")}`
      : plural(r.approvals, "approval", "approvals"),
    r.changes_requested > 0 &&
      plural(r.changes_requested, "request for changes", "requests for changes"),
    r.commented > 0 && plural(r.commented, "person commented", "people commented"),
  ].filter(Boolean);
  const tone =
    r.changes_requested > 0 ? "bad" : r.satisfied === false ? "warn" : r.satisfied ? "ok" : "warn";
  return (
    <Row
      tone={tone}
      title={
        r.changes_requested > 0
          ? "Changes requested"
          : r.satisfied === false
            ? "Review required"
            : r.satisfied
              ? "Reviews meet the rules"
              : "Reviews pending"
      }
    >
      <p>{counts.join(", ")}.</p>
      {r.require_last_push_approval && <p>An approval after the last push, by someone else.</p>}
      {r.required_approvals > 0 && !r.allow_agent_approvals && (
        <p>Approvals by agents do not count.</p>
      )}
      {r.status === "pending" && <p>A code owners' review is asked for: the merge judges it.</p>}
    </Row>
  );
}

function MergeabilityRow({
  pull,
  status,
  conflictsPage,
}: {
  pull: PullRequest;
  status: PullStatus | null;
  conflictsPage: string;
}) {
  const revalidator = useRevalidator();
  const looks = useRef(0);
  const m = status?.mergeability;
  const reason = m ? m.reason : pull.mergeable_reason;
  const deferred = reason === "too_expensive" || reason === "unreadable";
  const state = m
    ? m.status === "draft"
      ? "draft"
      : m.status === "pending" || m.stale
        ? "pending"
        : m.status
    : pull.mergeable_state === "unknown"
      ? deferred
        ? "unavailable"
        : "pending"
      : pull.mergeable_state;
  const working = state === "pending";
  // Worked out in the background after each push: look again for a while.
  useEffect(() => {
    if (!working || looks.current >= MERGEABILITY_LOOKS) return;
    const timer = setTimeout(() => {
      looks.current++;
      void revalidator.revalidate();
    }, MERGEABILITY_RECHECK_MS);
    return () => clearTimeout(timer);
  }, [working, revalidator]);
  // Reloading shows the latest result; a deferred check is not started again by it.
  const checkAgain = (
    <button
      type="button"
      onClick={() => void revalidator.revalidate()}
      disabled={revalidator.state !== "idle"}
    >
      {deferred ? "Refresh" : "Check again"}
    </button>
  );
  switch (state) {
    case "clean":
      return <Row tone="ok" title="No conflicts with the base branch." />;
    case "dirty":
      if (status && status.conflicts.status !== "conflicts")
        return (
          <Row tone="bad" title="This branch cannot be merged into the base branch here.">
            <p>
              Its history cannot be combined with the base branch's here (unrelated histories, or
              merge bases that cannot be combined): merge it locally and push the result.
            </p>
          </Row>
        );
      return (
        <Row tone="bad" title="This branch has conflicts with the base branch.">
          <Link to={conflictsPage}>Resolve conflicts</Link>
        </Row>
      );
    case "draft":
      return <Row tone="warn" title="This pull request is a draft: mark it ready to merge it." />;
    case "pending":
      return (
        <Row tone="warn" title="Checking whether it merges cleanly…">
          {m?.stale && <p>The last check was of another base or head; this pair waits its turn.</p>}
          {checkAgain}
        </Row>
      );
    case "closed":
      return null;
    default:
      if (reason === "too_expensive")
        return (
          <Row tone="warn" title="Checking whether it merges cleanly went past its budget.">
            <p>
              It will be checked again later, and merging may still succeed. If this persists, merge
              it locally.
            </p>
            {checkAgain}
          </Row>
        );
      if (reason === "unreadable")
        return (
          <Row tone="bad" title="Could not check whether it merges cleanly.">
            <p>An object it needs could not be read. It will be checked again later.</p>
            {checkAgain}
          </Row>
        );
      return (
        <Row tone="muted" title="Whether it merges cleanly is not known.">
          <p>The base branch could not be read.</p>
          {checkAgain}
        </Row>
      );
  }
}

function UpToDateRow({ rules }: { rules: PullStatus["rules"] }) {
  if (!rules.require_up_to_date) return null;
  if (rules.up_to_date === true) return <Row tone="ok" title="Up to date with the base branch." />;
  if (rules.up_to_date === false)
    return (
      <Row tone="bad" title="Behind the base branch.">
        A rule asks the head to contain the base branch's latest commit: update the branch.
      </Row>
    );
  return (
    <Row tone="muted" title="Not known whether the head is up to date.">
      A rule asks for it; the merge checks it.
    </Row>
  );
}

function ThreadsRow({ threads }: { threads: PullStatus["threads"] }) {
  if (threads.unresolved === 0)
    return threads.require_resolved ? (
      <Row tone="ok" title="Every review thread resolved." />
    ) : null;
  return (
    <Row
      tone={threads.satisfied ? "warn" : "bad"}
      title={`${plural(threads.unresolved, "unresolved review thread", "unresolved review threads")}`}
    >
      {threads.require_resolved && "A rule asks every review thread resolved."}
    </Row>
  );
}

function PendingRebase({ answer, hidden }: { answer: MergeAnswer; hidden?: ReactNode }) {
  if (!answer?.pending) return null;
  return (
    <Message tone="info">
      Rebasing the commits onto the base branch in the background.{" "}
      {answer.sha && (
        <Form method="post" className="inline-form">
          <input type="hidden" name="intent" value="merge" />
          <input type="hidden" name="merge_method" value={answer.method ?? "rebase"} />
          <input type="hidden" name="sha" value={answer.sha} />
          {hidden}
          <button type="submit">Check again</button>
        </Form>
      )}
    </Message>
  );
}

/**
 * An open pull request's merge readiness, keyed to the base tip and head
 * it was judged on (from `pulls.status.get`; null when it could not be
 * read, and the pull request's own mergeability stands in), and merging
 * it: the methods the base branch's rules allow, its commit message, and
 * a long rebase asked again until it finishes. Also brings the head up
 * to date with the base branch. `answer` is the route's own action answer,
 * for forms sent without a script.
 */
export function MergeBox({
  pull,
  status,
  owner,
  repo,
  conflicts,
  hidden,
  canAct = true,
  signedOut,
  signIn,
  answer,
  review,
}: {
  pull: PullRequest;
  status: PullStatus | null;
  owner: string;
  repo: string;
  conflicts: string;
  /** Fields its forms send besides their own (the viewer they were made for). */
  hidden?: ReactNode;
  /**
   * Whether its forms are offered (a viewer known to be signed in): what
   * stands in the way of a merge is shown either way.
   */
  canAct?: boolean;
  signedOut?: boolean;
  signIn?: string;
  answer?: MergeAnswer;
  review?: ReactNode;
}) {
  const id = useId();
  const merge = useFetcher<MergeAnswer>();
  const update = useFetcher<MergeAnswer>();
  const sent = useRef<FormData | null>(null);
  const [stopped, setStopped] = useState(false);
  const [asks, setAsks] = useState(0);
  const methods: readonly MergeMethod[] = status?.rules.allowed_methods ?? MERGE_METHODS;
  const [method, setMethod] = useState<MergeMethod | undefined>(methods[0]);
  const chosen = method !== undefined && methods.includes(method) ? method : methods[0];
  const pending = merge.state === "idle" && merge.data?.pending === true;
  const updating = update.state !== "idle";
  const submit = merge.submit;
  useEffect(() => {
    if (!pending || stopped || !sent.current) return;
    const form = sent.current;
    const timer = setTimeout(() => {
      setAsks((n) => n + 1);
      void submit(form, { method: "post" });
    }, REBASE_RECHECK_MS);
    return () => clearTimeout(timer);
  }, [pending, stopped, submit]);
  const draft = pull.draft;
  const blocked = draft || methods.length === 0 || chosen === undefined;
  return (
    <ActionPanel titleId={`${id}-title`} title="Merge readiness" className="merge-box">
      {status ? (
        <p className="readiness-key muted">
          Base <code>{status.base_sha.slice(0, 7)}</code> and head{" "}
          <code>{status.head_sha.slice(0, 7)}</code>
        </p>
      ) : (
        <p className="muted">
          The merge readiness could not be read just now; every method is offered and the merge
          checks the rules.
        </p>
      )}
      {/* biome-ignore lint/a11y/noRedundantRoles: without markers, WebKit reads a list as a group unless told. */}
      <ul role="list" className="readiness" aria-label="Merge readiness">
        <MergeabilityRow pull={pull} status={status} conflictsPage={conflicts} />
        {status && (
          <>
            <UpToDateRow rules={status.rules} />
            <ReviewsRow status={status} />
            <ThreadsRow threads={status.threads} />
            <RequiredChecksRow
              checks={status.required_checks}
              signedOut={signedOut}
              signIn={signIn}
            />
            <FailingJobsRow
              jobs={status.failing_jobs}
              owner={owner}
              repo={repo}
              signedOut={signedOut}
              signIn={signIn}
            />
            {status.rules.require_signatures && (
              <Row tone="muted" title="Signed commits required." />
            )}
          </>
        )}
      </ul>
      {review}
      <PendingRebase answer={answer} hidden={hidden} />
      {!canAct ? (
        <p className="muted">Merging and updating the branch need you signed in.</p>
      ) : methods.length === 0 ? (
        <Message tone="error" announce={false}>
          The rulesets on the base branch allow no merge method in common.
        </Message>
      ) : (
        <merge.Form
          method="post"
          className="merge-form"
          onSubmit={(e) => {
            sent.current = new FormData(e.currentTarget);
            setStopped(false);
            setAsks(0);
          }}
        >
          <input type="hidden" name="intent" value="merge" />
          <input type="hidden" name="sha" value={pull.head.sha} />
          {hidden}
          <fieldset>
            <legend>Merge method</legend>
            {methods.map((m) => (
              <p key={m}>
                <input
                  id={`${id}-${m}`}
                  type="radio"
                  name="merge_method"
                  value={m}
                  checked={chosen === m}
                  onChange={() => setMethod(m)}
                />{" "}
                <label htmlFor={`${id}-${m}`} className="inline">
                  {METHOD_LABEL[m]}
                </label>
              </p>
            ))}
          </fieldset>
          {chosen !== "rebase" && (
            <details className="disclosure">
              <summary>Commit message</summary>
              <label htmlFor={`${id}-title-input`}>Commit title (optional)</label>
              <input id={`${id}-title-input`} name="commit_title" maxLength={1024} size={60} />
              <label htmlFor={`${id}-message`}>Commit message (optional)</label>
              <textarea id={`${id}-message`} name="commit_message" className="short" />
            </details>
          )}
          <p className="action-panel-actions">
            <button
              type="submit"
              className="primary"
              disabled={blocked || updating || merge.state !== "idle" || (pending && !stopped)}
              aria-describedby={draft ? `${id}-draft` : undefined}
            >
              Merge pull request
            </button>
            {draft && (
              <span id={`${id}-draft`} className="muted">
                A draft cannot be merged.
              </span>
            )}
          </p>
        </merge.Form>
      )}
      <div aria-live="polite">
        {(merge.state !== "idle" || pending) && !stopped && (
          <p role="status">
            {pending
              ? `Rebasing the commits onto the base branch; asked ${asks + 1} time${asks === 0 ? "" : "s"}…`
              : "Merging…"}
          </p>
        )}
      </div>
      {pending && !stopped && (
        <button type="button" onClick={() => setStopped(true)}>
          Stop checking
        </button>
      )}
      {pending && stopped && (
        <p>
          The rebase goes on in the background.{" "}
          <button
            type="button"
            onClick={() => {
              setStopped(false);
              if (sent.current) void merge.submit(sent.current, { method: "post" });
            }}
          >
            Check again
          </button>
        </p>
      )}
      {merge.data?.error && merge.state === "idle" && (
        <Message tone="error">{merge.data.error}</Message>
      )}
      {canAct && (
        <update.Form method="post" className="action-panel-actions">
          <input type="hidden" name="intent" value="update-branch" />
          <input type="hidden" name="expected_head_sha" value={pull.head.sha} />
          {hidden}
          <button type="submit" disabled={updating}>
            Update branch
          </button>
          <span className="muted">Merge the base branch's latest commit into this one.</span>
        </update.Form>
      )}
      {update.data?.error && <Message tone="error">{update.data.error}</Message>}
      {!updating && update.data?.ok && (
        <Message tone="success">The branch is up to date with the base branch.</Message>
      )}
    </ActionPanel>
  );
}

export function MergeOutcome({
  pull,
}: {
  pull: Pick<PullRequest, "merged" | "merge_commit_sha" | "base">;
}) {
  const id = useId();
  return (
    <ActionPanel titleId={`${id}-title`} title="Merge">
      {pull.merged ? (
        <Message tone="success" announce={false}>
          Merged into <code className="branch">{pull.base.ref}</code>
          {pull.merge_commit_sha && (
            <>
              {" "}
              as <code>{pull.merge_commit_sha.slice(0, 7)}</code>
            </>
          )}
          .
        </Message>
      ) : (
        <Message tone="warning" announce={false}>
          Closed without merging.
        </Message>
      )}
    </ActionPanel>
  );
}

export function mergedWords(pull: Pick<PullRequest, "merge_commit_sha" | "base">): string {
  return `Merged into ${pull.base.ref}${pull.merge_commit_sha ? ` as ${pull.merge_commit_sha.slice(0, 7)}` : ""}.`;
}

/**
 * A named live region, drawn empty before anything is merged and kept
 * across the card's change from merging to merged: the merge is announced
 * when the pull request read again is merged, however it was merged.
 */
export function MergeAnnouncer({
  pull,
}: {
  pull: Pick<PullRequest, "merged" | "merge_commit_sha" | "base" | "number">;
}) {
  const [words, setWords] = useState("");
  const was = useRef({ number: pull.number, merged: pull.merged });
  useEffect(() => {
    const before = was.current;
    was.current = { number: pull.number, merged: pull.merged };
    if (before.number === pull.number && !before.merged && pull.merged) setWords(mergedWords(pull));
  }, [pull]);
  return (
    <div role="log" aria-label="Merge status" aria-live="polite" className="visually-hidden">
      {words}
    </div>
  );
}
