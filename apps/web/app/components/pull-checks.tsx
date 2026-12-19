import { Link } from "react-router";
import {
  type CheckRunItem,
  CI_SOURCE,
  checkCounts,
  checkPassed,
  checkTarget,
  isRequired,
  type StatusItem,
  statusTarget,
} from "../lib/checks.js";
import type { RequiredChecks } from "../lib/merge.js";
import { runWords } from "../lib/runs.js";
import { ActionPanel } from "./action-panel.js";
import { Message } from "./message.js";
import { RuledList, RuledRow } from "./ruled-list.js";
import { StatusBadge, type StatusTone } from "./status-badge.js";
import "./pull-checks.css";

export type Read<T> =
  { readonly state: "read"; readonly body: T } | { readonly state: "unavailable" };

type Required = RequiredChecks["checks"] | null;

const STATUS_WORDS: Record<string, { status: string; conclusion: string | null }> = {
  success: { status: "completed", conclusion: "success" },
  failure: { status: "completed", conclusion: "failure" },
  error: { status: "completed", conclusion: "failure" },
  pending: { status: "in_progress", conclusion: null },
};

const TONE_OF_RUN = {
  ok: "passed",
  bad: "failed",
  busy: "running",
  idle: "inactive",
} as const satisfies Record<ReturnType<typeof runWords>["tone"], StatusTone>;

export function CheckState({ status, conclusion }: { status: string; conclusion: string | null }) {
  const state = runWords(status, conclusion);
  return <StatusBadge tone={TONE_OF_RUN[state.tone]}>{state.words}</StatusBadge>;
}

function RequiredBadge() {
  return <span className="badge">Required</span>;
}

export function CheckRow({
  check,
  owner,
  repo,
  required,
}: {
  check: CheckRunItem;
  owner: string;
  repo: string;
  required: Required;
}) {
  const target = checkTarget(owner, repo, check);
  return (
    <RuledRow icon={<CheckState status={check.status} conclusion={check.conclusion} />}>
      <span className="check-row">
        {target ? (
          <Link className="check-name" to={target}>
            {check.name}
          </Link>
        ) : (
          <span className="check-name">{check.name}</span>
        )}
        {required && isRequired(check.name, CI_SOURCE, required) && <RequiredBadge />}
        {check.run !== null && check.run.run_attempt > 1 && (
          <span className="muted">attempt {check.run.run_attempt}</span>
        )}
      </span>
    </RuledRow>
  );
}

export function StatusRow({ status, required }: { status: StatusItem; required: Required }) {
  const words = STATUS_WORDS[status.state] ?? { status: "completed", conclusion: null };
  const target = statusTarget(status.target_url);
  return (
    <RuledRow icon={<CheckState status={words.status} conclusion={words.conclusion} />}>
      <span className="check-row">
        {target ? (
          <a className="check-name" href={target} rel="noreferrer nofollow">
            {status.context}
          </a>
        ) : (
          <span className="check-name">{status.context}</span>
        )}
        {required && isRequired(status.context, status.creator.id, required) && <RequiredBadge />}
      </span>
      {status.description && <span className="ruled-row-detail">{status.description}</span>}
    </RuledRow>
  );
}

const SUMMARY_LISTED = 10;

export function ChecksSummary({
  checks,
  statuses,
  required,
  owner,
  repo,
  tab,
}: {
  checks: Read<{ check_runs: CheckRunItem[]; next_cursor: string | null; total_count: number }>;
  statuses: Read<{ statuses: StatusItem[]; next_cursor: string | null; total_count: number }>;
  required: Required;
  owner: string;
  repo: string;
  tab: string;
}) {
  const runs = checks.state === "read" ? checks.body.check_runs : [];
  const posted = statuses.state === "read" ? statuses.body.statuses : [];
  if (checks.state === "read" && statuses.state === "read" && runs.length + posted.length === 0)
    return null;
  const counts = checkCounts(runs, posted);
  const partial =
    (checks.state === "read" && checks.body.next_cursor !== null) ||
    (statuses.state === "read" && statuses.body.next_cursor !== null);
  const notPassed = runs.filter((c) => !checkPassed(c));
  const statusesNotPassed = posted.filter((s) => s.state !== "success");
  const listedStatuses = statusesNotPassed.slice(0, Math.max(0, SUMMARY_LISTED - notPassed.length));
  return (
    <ActionPanel titleId="checks-title" title="Checks" className="checks-summary">
      <p className="checks-counts">
        <span>
          {counts.failing} failing, {counts.running} running, {counts.passed} passed
          {partial && " (of the first 100 of each)"}.
        </span>{" "}
        <Link to={tab}>View all checks</Link>
      </p>
      {(checks.state === "unavailable" || statuses.state === "unavailable") && (
        <Message tone="warning" announce={false}>
          Some checks could not be read; reload to try again.
        </Message>
      )}
      {notPassed.length + statusesNotPassed.length > 0 && (
        <RuledList label="Checks that have not passed">
          {notPassed.slice(0, SUMMARY_LISTED).map((c) => (
            <CheckRow key={c.name} check={c} owner={owner} repo={repo} required={required} />
          ))}
          {listedStatuses.map((s) => (
            <StatusRow key={s.id} status={s} required={required} />
          ))}
        </RuledList>
      )}
    </ActionPanel>
  );
}
