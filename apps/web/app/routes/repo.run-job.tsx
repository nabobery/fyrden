import { useEffect, useState } from "react";
import { data, Link } from "react-router";
import { LogViewer } from "../components/log-viewer.js";
import { Message } from "../components/message.js";
import { RepoHeader } from "../components/repo-header.js";
import { RuledRow } from "../components/ruled-list.js";
import { duration, RunState } from "../components/run-ui.js";
import { apiGet } from "../lib/api.server.js";
import {
  type Job,
  jobLogPath,
  jobRawPath,
  type Run,
  runPath,
  runsApi,
  runsPath,
  type Step,
  waitingWords,
} from "../lib/runs.js";
import type { Repo } from "../lib/types.js";
import { useRunRefresh } from "../lib/use-run-refresh.js";
import type { Route } from "./+types/repo.run-job";
import "./runs.css";

export function meta({ loaderData, params }: Route.MetaArgs): Route.MetaDescriptors {
  return [{ title: `${loaderData?.job.name ?? "Job"} · ${params.owner}/${params.repo} · Fyrden` }];
}

const JOB_ID = /^[1-9][0-9]{0,9}$/;

export async function loader({ request, context, params }: Route.LoaderArgs) {
  if (!JOB_ID.test(params.job_id)) throw data("No such job.", { status: 404 });
  const url = new URL(request.url);
  const api = runsApi(params.owner, params.repo);
  const runId = encodeURIComponent(params.run_id);
  const [repo, run, job] = await Promise.all([
    apiGet<Repo>(
      context,
      request,
      `/repos/${encodeURIComponent(params.owner)}/${encodeURIComponent(params.repo)}`,
    ),
    apiGet<Run>(context, request, `${api}/runs/${runId}`),
    apiGet<Job>(context, request, `${api}/runs/${runId}/jobs/${params.job_id}`),
  ]);
  const asked = url.searchParams.get("attempt");
  if (asked !== null && asked !== String(job.run_attempt))
    throw data("The job is not of that attempt.", { status: 404 });
  return { repo, run, job };
}

const STAGE_WORDS: Record<Step["stage"], string | null> = {
  setup: "setup",
  containers: "containers",
  pre: "pre",
  main: null,
  post: "post",
  cleanup: "cleanup",
};

function Steps({ steps }: { steps: readonly Step[] }) {
  if (steps.length === 0)
    return <p className="muted">No steps reported yet. A runner reports them as the job runs.</p>;
  return (
    // biome-ignore lint/a11y/noRedundantRoles: Safari drops a markerless list's semantics (verified: https://developer.mozilla.org/en-US/docs/Web/CSS/list-style#accessibility).
    <ol role="list" className="ruled-list run-steps" aria-label="Steps">
      {steps.map((step) => {
        const took = duration(step.started_at, step.completed_at);
        const stage = STAGE_WORDS[step.stage];
        return (
          <RuledRow
            key={step.number}
            icon={<RunState status={step.status} conclusion={step.conclusion} />}
            meta={
              (took !== null || step.log !== null) && (
                <span className="run-step-meta">
                  {step.log !== null && (
                    <span>
                      lines {step.log.from + 1} to {step.log.from + step.log.rows}
                    </span>
                  )}
                  {took !== null && <span className="run-took">{took}</span>}
                </span>
              )
            }
          >
            <span className="run-step-name">{step.name}</span>
            {stage !== null && <span className="run-stage">{stage}</span>}
          </RuledRow>
        );
      })}
    </ol>
  );
}

export default function JobPage({ loaderData }: Route.ComponentProps) {
  const { repo, run, job } = loaderData;
  const owner = repo.owner;
  const name = repo.name;
  const current = job.run_attempt === run.run_attempt;
  const took = duration(job.started_at, job.completed_at);
  const waits = waitingWords(job.waiting_for);
  const state = `${job.status}/${job.conclusion}/${job.steps.map((s) => s.status).join()}`;
  const [hydrated, setHydrated] = useState(false);
  useEffect(() => setHydrated(true), []);
  const { stopped } = useRunRefresh(
    `${run.id}:${job.id}`,
    current && job.status !== "completed",
    state,
    loaderData,
  );
  return (
    <main>
      <RepoHeader repo={repo} active="actions" />
      <header className="run-header">
        <p className="run-crumbs">
          <Link to={runsPath(owner, name)}>Actions</Link> /{" "}
          <Link to={runPath(owner, name, run.id, current ? undefined : job.run_attempt)}>
            {run.display_title}
          </Link>
        </p>
        <h2 className="run-heading">{job.name}</h2>
        <p className="run-byline">
          <RunState status={job.status} conclusion={job.conclusion} />
          {took !== null && <span>took {took}</span>}
          {waits !== null && <span>{waits}</span>}
          {job.log_complete === false && <span>Some of its log was lost.</span>}
        </p>
      </header>
      {!current && (
        <Message tone="warning">
          Attempt {job.run_attempt} of {run.run_attempt}.{" "}
          <Link to={runPath(owner, name, run.id)}>View the current attempt</Link>
        </Message>
      )}
      {job.error !== null && <Message tone="error">{job.error}</Message>}
      {stopped && (
        <p className="muted">
          This page stopped updating itself.{" "}
          <Link to="." reloadDocument>
            Reload
          </Link>
        </p>
      )}
      <section className="run-section" aria-labelledby="steps-title">
        <h3 id="steps-title">Steps</h3>
        <Steps steps={job.steps} />
      </section>
      <section className="run-section" aria-labelledby="log-title">
        <div className="run-section-head">
          <h3 id="log-title">Log</h3>
          <Link className="run-section-link" to={jobLogPath(owner, name, run.id, job.id)}>
            Read the log as text
          </Link>
          <a className="run-section-link" href={jobRawPath(owner, name, run.id, job.id)}>
            Raw text (one page)
          </a>
        </div>
        {hydrated ? (
          <LogViewer
            key={`${run.id}:${job.id}`}
            owner={owner}
            repo={name}
            runId={run.id}
            job={job}
          />
        ) : (
          <p className="muted">
            The log viewer needs JavaScript; the links above read the log without it.
          </p>
        )}
      </section>
    </main>
  );
}
