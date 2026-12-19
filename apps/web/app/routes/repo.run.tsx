import { type ReactNode, useEffect, useRef, useState } from "react";
import { data, Form, Link, redirect, useActionData, useNavigation } from "react-router";
import { Message, type MessageTone } from "../components/message.js";
import type { Read } from "../components/pull-checks.js";
import { RepoHeader } from "../components/repo-header.js";
import { JobGraph } from "../components/run-graph.js";
import { AtMs, duration, RunState, Who } from "../components/run-ui.js";
import {
  apiCall,
  apiCallBounded,
  apiFetch,
  apiGet,
  assertSameOrigin,
  bodyOf,
  type Problem,
  readForm,
  signInUrl,
} from "../lib/api.server.js";
import { optionalRead } from "../lib/checks.server.js";
import { formatBytes } from "../lib/releases.js";
import { type RunIntent, runActionError, runActions } from "../lib/run-actions.js";
import {
  ARTIFACTS_PER_PAGE,
  type ArtifactsPage,
  artifactPath,
  attemptOf,
  type Run,
  type RunGraph,
  runPath,
  runsApi,
  runsPath,
  waitingWords,
  workflowRunsPath,
} from "../lib/runs.js";
import type { Repo } from "../lib/types.js";
import { useRunRefresh } from "../lib/use-run-refresh.js";
import type { Route } from "./+types/repo.run";
import "./runs.css";

export function meta({ loaderData, params }: Route.MetaArgs): Route.MetaDescriptors {
  const title = loaderData?.run.display_title ?? "Run";
  return [{ title: `${title} · ${params.owner}/${params.repo} · Fyrden` }];
}

export async function loader({ request, context, params }: Route.LoaderArgs) {
  const url = new URL(request.url);
  const api = runsApi(params.owner, params.repo);
  const runId = encodeURIComponent(params.run_id);
  const [repo, run] = await Promise.all([
    apiGet<Repo>(
      context,
      request,
      `/repos/${encodeURIComponent(params.owner)}/${encodeURIComponent(params.repo)}`,
    ),
    apiGet<Run>(context, request, `${api}/runs/${runId}`),
  ]);
  const attempt = attemptOf(url.searchParams.get("attempt"), run.run_attempt);
  if (attempt === null) throw data("The run has no such attempt.", { status: 404 });
  const readGraph = async (): Promise<RunGraph | null> => {
    try {
      return bodyOf(
        await apiCallBounded<RunGraph>(
          context,
          request,
          `${api}/runs/${runId}/graph?attempt=${attempt}`,
        ),
        request,
      );
    } catch (error) {
      if (!isTooLarge(error)) throw error;
      return null;
    }
  };
  const [graph, artifacts] = await Promise.all([
    readGraph(),
    optionalRead(() =>
      apiCall<ArtifactsPage>(
        context,
        request,
        "GET",
        `${api}/runs/${runId}/artifacts?attempt=${attempt}&per_page=${ARTIFACTS_PER_PAGE}`,
      ),
    ),
  ]);
  return {
    repo,
    run,
    attempt,
    graph,
    artifacts,
    canAct: repo.permissions?.push === true,
    key: {
      rerun: runKeyFor(run.id, attempt, "rerun"),
      cancel: runKeyFor(run.id, attempt, "cancel"),
      approve: runKeyFor(run.id, attempt, "approve"),
    },
    notice: noticeOf(url.searchParams),
  };
}

function noticeOf(query: URLSearchParams): { tone: MessageTone; words: string } | null {
  if (query.has("cancelled"))
    return { tone: "success", words: "Cancel requested: jobs that are told to stop end shortly." };
  if (query.has("approved")) return { tone: "success", words: "Approved: the run starts." };
  if (query.has("rerun")) return { tone: "success", words: "Re-run started as a new attempt." };
  if (query.has("pending"))
    return {
      tone: "warning",
      words: "Your request is still being handled; reload in a few seconds to see its outcome.",
    };
  return null;
}

const INTENTS: readonly RunIntent[] = ["rerun", "cancel", "approve"];
function runKeyFor(runId: string, attempt: number, intent: RunIntent): string {
  return `run:${runId}:${attempt}:${intent}`;
}

const KEY = /^(?:[0-9a-f-]{36}|run:[0-9A-HJKMNP-TV-Z]{26}:[1-9][0-9]?:(?:rerun|cancel|approve))$/;

export async function action({ request, context, params }: Route.ActionArgs) {
  assertSameOrigin(request);
  const form = await readForm(request, 1024);
  const intent = String(form.get("intent") ?? "") as RunIntent;
  const key = String(form.get("key") ?? "");
  const attempt = Number(form.get("attempt"));
  if (!INTENTS.includes(intent) || !KEY.test(key) || !Number.isSafeInteger(attempt))
    return { error: "The form was not understood; reload the page." };
  if (intent === "cancel" && form.get("confirm") !== "yes")
    return { confirm: true as const, attempt };
  const path = `${runsApi(params.owner, params.repo)}/runs/${encodeURIComponent(params.run_id)}/${intent}`;
  const body = intent === "approve" ? "{}" : JSON.stringify({ attempt });
  const res = await apiFetch(context, request, "POST", path, body, key);
  if (res.status === 401) throw redirect(signInUrl(request));
  const answer = (await res.json().catch(() => null)) as
    | (Problem & { run_attempt?: number })
    | null;
  const page = runPath(params.owner, params.repo, params.run_id);
  if (res.status >= 200 && res.status < 300) {
    if (intent === "rerun") return redirect(`${page}?rerun=1`);
    return redirect(`${page}?${intent === "cancel" ? "cancelled" : "approved"}=1`);
  }
  if (answer?.code === "idempotency_key_in_use") return redirect(`${page}?pending=1`);
  return { error: runActionError(res.status, answer?.code, answer?.detail) };
}

function RunActions({
  run,
  attempt,
  runKey,
  owner,
  repo,
}: {
  run: Run;
  attempt: number;
  runKey: Record<RunIntent, string>;
  owner: string;
  repo: string;
}) {
  const answer = useActionData<typeof action>();
  const navigation = useNavigation();
  const confirmDialog = useRef<HTMLDialogElement>(null);
  const keep = useRef<HTMLButtonElement>(null);
  const [scripted, setScripted] = useState(false);
  useEffect(
    () =>
      setScripted(
        typeof HTMLDialogElement !== "undefined" && "showModal" in HTMLDialogElement.prototype,
      ),
    [],
  );
  const busy = navigation.state !== "idle";
  const allowed = runActions(run);
  const form = (
    intent: RunIntent,
    label: string,
    more?: Record<string, string>,
    onSubmit?: () => void,
    asked = attempt,
  ) => (
    <Form method="post" key={intent} onSubmit={onSubmit}>
      <input type="hidden" name="intent" value={intent} />
      <input
        type="hidden"
        name="key"
        value={asked === attempt ? runKey[intent] : runKeyFor(run.id, asked, intent)}
      />
      <input type="hidden" name="attempt" value={asked} />
      {more &&
        Object.entries(more).map(([name, value]) => (
          <input key={name} type="hidden" name={name} value={value} />
        ))}
      <button type="submit" disabled={busy} className={intent === "cancel" ? "danger" : undefined}>
        {label}
      </button>
    </Form>
  );
  const changes = run.pull_request
    ? `/${owner}/${repo}/pull/${run.pull_request.number}/files`
    : `/${owner}/${repo}/tree/${run.head_sha}`;
  return (
    <div className="run-actions">
      <div className="run-action-row">
        {allowed.approve && (
          <>
            {form("approve", "Approve and run")}
            <Link to={changes}>Review what it would run first</Link>
          </>
        )}
        {allowed.rerun && form("rerun", "Re-run all jobs")}
        {allowed.cancel &&
          !(answer && "confirm" in answer) &&
          (scripted ? (
            <button
              type="button"
              className="danger"
              disabled={busy}
              onClick={() => {
                confirmDialog.current?.showModal();
                keep.current?.focus();
              }}
            >
              Cancel run
            </button>
          ) : (
            form("cancel", "Cancel run")
          ))}
      </div>
      {allowed.cancel && scripted && (
        <dialog ref={confirmDialog} aria-labelledby="cancel-title" className="panel">
          <h3 id="cancel-title">Cancel this run?</h3>
          <p>
            Jobs that run whatever happens (<code>if: always()</code>) still run.
          </p>
          <div className="run-action-row">
            {form("cancel", "Yes, cancel the run", { confirm: "yes" }, () =>
              confirmDialog.current?.close(),
            )}

            <button type="button" ref={keep} onClick={() => confirmDialog.current?.close()}>
              Keep it running
            </button>
          </div>
        </dialog>
      )}
      {answer && "confirm" in answer && (
        <Message tone="warning" announce={false}>
          <p role="alert">
            Cancel this run? Jobs that run whatever happens (<code>if: always()</code>) still run.
          </p>
          <div className="run-action-row">
            {form("cancel", "Yes, cancel the run", { confirm: "yes" }, undefined, answer.attempt)}
            <Link to={runPath(owner, repo, run.id)}>Keep it running</Link>
          </div>
        </Message>
      )}
    </div>
  );
}

function isTooLarge(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "init" in error &&
    (error as { init?: { status?: number } }).init?.status === 502
  );
}

function Attempts({ run, attempt, path }: { run: Run; attempt: number; path: string }) {
  if (run.run_attempt === 1) return null;
  return (
    <Form method="get" action={path} className="run-attempts" key={`${run.id}:${attempt}`}>
      <label htmlFor="attempt">Attempt</label>
      <select id="attempt" name="attempt" defaultValue={String(attempt)}>
        {Array.from({ length: run.run_attempt }, (_, i) => run.run_attempt - i).map((n) => (
          <option key={n} value={n}>
            {n === run.run_attempt ? `${n} (current)` : String(n)}
          </option>
        ))}
      </select>
      <button type="submit">Show</button>
    </Form>
  );
}

function Fact({ name, children }: { name: string; children: ReactNode }) {
  return (
    <div>
      <dt>{name}</dt>
      <dd>{children}</dd>
    </div>
  );
}

function Header({
  run,
  owner,
  repo,
  children,
}: {
  run: Run;
  owner: string;
  repo: string;
  children: ReactNode;
}) {
  const took = duration(run.run_started_at, run.completed_at);
  return (
    <header className="run-header">
      <p className="run-crumbs">
        <Link to={runsPath(owner, repo)}>Actions</Link> /{" "}
        <Link to={workflowRunsPath(owner, repo, run.path.split("/").pop() ?? run.path)}>
          {run.name}
        </Link>
        {run.run_number !== null && <> / run #{run.run_number}</>}
      </p>
      <h2 className="run-heading">{run.display_title}</h2>
      <p className="run-byline">
        <RunState status={run.status} conclusion={run.conclusion} />
        <span>
          {run.event} by <Who id={run.actor.id} />
        </span>
        {run.triggering_actor.id !== run.actor.id && (
          <span>
            attempt {run.run_attempt} by <Who id={run.triggering_actor.id} />
          </span>
        )}
      </p>
      <dl className="run-facts">
        <Fact name={run.pull_request ? "Pull request" : "Branch"}>
          {run.pull_request ? (
            <Link to={`/${owner}/${repo}/pull/${run.pull_request.number}`}>
              #{run.pull_request.number}
            </Link>
          ) : run.head_branch !== null ? (
            <code className="branch">{run.head_branch}</code>
          ) : (
            "none (a tag)"
          )}
          {run.fork && " (from a fork)"}
        </Fact>
        <Fact name="Commit">
          <Link to={`/${owner}/${repo}/tree/${run.head_sha}`}>
            <code>{run.head_sha.slice(0, 7)}</code>
          </Link>
        </Fact>
        <Fact name="Workflow file">
          <code>{run.path}</code>
        </Fact>
        <Fact name="Created">
          <AtMs ms={run.created_at} />
        </Fact>
        {took !== null && <Fact name="Took">{took}</Fact>}
      </dl>
      {children}
    </header>
  );
}

function Notes({ run }: { run: Run }) {
  return (
    <>
      {run.approval?.state === "waiting" && (
        <Message tone="warning">
          This run waits for a maintainer's approval before it starts: it comes from a fork's
          first-time contributor.
        </Message>
      )}
      {run.faults.length > 0 && (
        <Message tone="warning" announce={false}>
          Background work for this run failed and is being retried.
        </Message>
      )}
      {run.errors.length > 0 && (
        <section className="run-errors" aria-labelledby="run-errors">
          <h3 id="run-errors">The workflow could not run</h3>
          {/* biome-ignore lint/a11y/noRedundantRoles: redundant while this list keeps its markers; kept so a marker reset cannot drop its semantics in Safari (verified: https://developer.mozilla.org/en-US/docs/Web/CSS/list-style#accessibility). */}
          <ul role="list">
            {run.errors.map((e) => (
              <li
                key={`${e.path}\u0000${e.line}\u0000${e.column}\u0000${e.code}`}
                className="run-wrap"
              >
                <code>
                  {run.path}
                  {e.line > 0 && `:${e.line}${e.column > 0 ? `:${e.column}` : ""}`}
                </code>{" "}
                {e.message}
              </li>
            ))}
          </ul>
        </section>
      )}
    </>
  );
}

function Digest({ digest }: { digest: string | null }) {
  if (digest === null) return <span className="muted">none</span>;
  const hex = digest.startsWith("sha256:") ? digest.slice("sha256:".length) : digest;
  return (
    <details>
      <summary>
        <code>{hex.slice(0, 12)}</code>
      </summary>
      <code className="run-wrap">{digest}</code>
    </details>
  );
}

function Artifacts({
  artifacts,
  owner,
  repo,
  runId,
  attempt,
}: {
  artifacts: Read<ArtifactsPage>;
  owner: string;
  repo: string;
  runId: string;
  attempt: number;
}) {
  if (artifacts.state === "unavailable")
    return <p className="muted">The run's artifacts could not be read.</p>;
  const { artifacts: list, total_count: total, next_cursor: next } = artifacts.body;
  if (list.length === 0) return null;
  return (
    <section className="run-section" aria-labelledby="run-artifacts">
      <h3 id="run-artifacts">Artifacts</h3>
      {(next !== null || total > list.length) && (
        <p className="muted run-wrap">
          {`Showing the first ${list.length} of ${total} artifacts.`} The API lists them all:{" "}
          <code>
            {`GET /api${runsApi(owner, repo)}/runs/${runId}/artifacts?attempt=${attempt}&per_page=${ARTIFACTS_PER_PAGE}`}
          </code>
        </p>
      )}
      <table className="run-artifacts">
        <thead>
          <tr>
            <th scope="col">Name</th>
            <th scope="col">Size</th>
            <th scope="col">Expires</th>
            <th scope="col">SHA-256</th>
          </tr>
        </thead>
        <tbody>
          {list.map((a) => {
            const readable = !a.expired && a.archive_download_url !== null;
            return (
              <tr key={a.id}>
                <td data-label="Name" className="run-wrap">
                  {readable ? (
                    <a href={artifactPath(owner, repo, runId, a.id)}>{a.name}</a>
                  ) : (
                    a.name
                  )}
                </td>
                <td data-label="Size" title={`${a.size_in_bytes} bytes`}>
                  {formatBytes(a.size_in_bytes)}
                </td>
                <td data-label="Expires">{readable ? <AtMs ms={a.expires_at} /> : "Expired"}</td>
                <td data-label="SHA-256">
                  <Digest digest={a.digest} />
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </section>
  );
}

export default function RunPage({ loaderData }: Route.ComponentProps) {
  const { repo, run, attempt, graph, artifacts, canAct, key, notice } = loaderData;
  const answer = useActionData<typeof action>();
  const refusal = answer && "error" in answer ? answer.error : null;
  const owner = repo.owner;
  const name = repo.name;
  const path = runPath(owner, name, run.id);
  const past = attempt !== run.run_attempt;
  const shownState = `${run.status}/${run.conclusion}/${run.run_attempt}/${graph?.jobs.map((j) => `${j.status}${j.jobs.map((i) => i.status).join()}`).join() ?? ""}`;
  const { stopped } = useRunRefresh(
    `${run.id}:${attempt}`,
    !past && (run.status !== "completed" || run.approval?.state === "waiting"),
    shownState,
    loaderData,
  );
  return (
    <main>
      <RepoHeader repo={repo} active="actions" />
      <Header run={run} owner={owner} repo={name}>
        {canAct && !past && (
          <RunActions
            key={`${run.id}:${attempt}`}
            run={run}
            attempt={attempt}
            runKey={key}
            owner={owner}
            repo={name}
          />
        )}
      </Header>
      <Attempts run={run} attempt={attempt} path={path} />
      {notice && <Message tone={notice.tone}>{notice.words}</Message>}
      {refusal && <Message tone="error">{refusal}</Message>}
      {past && (
        <Message tone="warning">
          Attempt {attempt} of {run.run_attempt}: the run's state above is the current attempt's.{" "}
          <Link to={path}>View the current attempt</Link>
        </Message>
      )}
      <Notes run={run} />
      {stopped && (
        <p className="muted">
          This page stopped updating itself.{" "}
          <Link to={`${path}?attempt=${attempt}`} reloadDocument>
            Reload
          </Link>
        </p>
      )}
      {graph === null ? (
        <Message tone="warning" announce={false}>
          This run has too much to draw here. Its jobs are listed by the API:{" "}
          <code className="run-api">
            GET /api{runsApi(owner, name)}/runs/{run.id}/jobs?attempt={attempt}
          </code>
        </Message>
      ) : (
        <JobGraph
          graph={graph}
          owner={owner}
          repo={name}
          runId={run.id}
          waitingWords={waitingWords}
        />
      )}
      <Artifacts artifacts={artifacts} owner={owner} repo={name} runId={run.id} attempt={attempt} />
    </main>
  );
}
