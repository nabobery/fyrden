import { useState } from "react";
import { Form, Link } from "react-router";
import { METHOD_LABEL } from "../lib/merge.js";
import {
  type AskedReadiness,
  PAUSE,
  READINESS,
  type StackLand,
  type StackPreview,
  type StackResult,
  type StackSummary,
} from "../lib/stacks.js";
import { ActionPanel } from "./action-panel.js";
import { Message } from "./message.js";
import { BranchName } from "./pull-header.js";
import "./stack-landing.css";

const steps = {
  verify_head: "Verify head",
  merge_layer: "Merge",
  retarget_next: "Retarget",
  rebase_next: "Rebase",
  await_checks: "Wait for checks",
};

function Preview({ value, busy, checks }: { value: StackPreview; busy: boolean; checks: boolean }) {
  const { plan, readiness, reapproval, preview, merge_method, up_to_pull } = value;
  const [changed, setChanged] = useState(false);
  const allowed = plan.allowed_methods.includes(merge_method);
  if (!plan.allowed_methods.length)
    return <Message tone="warning">No merge method is allowed on this trunk.</Message>;
  return (
    <Form method="post" preventScrollReset>
      <input type="hidden" name="viewer" value={value.viewer} />
      <div className="action-panel-actions">
        <label>
          Merge method
          <select
            name="merge_method"
            defaultValue={allowed ? merge_method : plan.allowed_methods[0]}
            onChange={() => setChanged(true)}
            disabled={busy}
          >
            {plan.allowed_methods.map((m) => (
              <option key={m} value={m}>
                {METHOD_LABEL[m]}
              </option>
            ))}
          </select>
        </label>
        <label>
          Last layer to merge
          <select
            name="up_to_pull"
            defaultValue={up_to_pull ?? ""}
            onChange={() => setChanged(true)}
            disabled={busy}
          >
            <option value="">All open layers</option>
            {readiness.layers
              .filter((layer) => layer.status !== "already_merged" && layer.status !== "closed")
              .map((layer) => (
                <option key={layer.number} value={layer.number}>
                  #{layer.number}
                </option>
              ))}
          </select>
        </label>
        <button type="submit" name="intent" value="stack-preview" disabled={busy}>
          Update preview
        </button>
      </div>
      {changed || !allowed ? (
        <p role="status">Update the preview to review these options before landing.</p>
      ) : (
        <>
          <p role="status">
            Planned merges into <BranchName name={plan.trunk} />, bottom first
          </p>
          <ol className="land-layers">
            {plan.layers.map((layer) => {
              const status = readiness.layers.find((l) => l.number === layer.number)?.status;
              return (
                <li key={layer.number}>
                  <strong>#{layer.number}</strong> <code>{layer.head_sha}</code>{" "}
                  {status === "ready" && !checks ? "Checks not read" : status && READINESS[status]}
                </li>
              );
            })}
          </ol>
          {plan.above && (
            <p>
              #{plan.above.number} at <code>{plan.above.head_sha}</code> will be retargeted and
              rebased only.
            </p>
          )}
          <p>
            {reapproval.length
              ? `May need re-approval after rebase: ${reapproval.map((n) => `#${n}`).join(", ")}.`
              : "No re-approvals expected."}
          </p>
          <details className="disclosure">
            <summary>Planned steps ({preview.length})</summary>
            <ol>
              {preview.map(({ step, number }) => (
                <li key={`${step}-${number}`}>
                  {steps[step]} #{number}
                </li>
              ))}
            </ol>
          </details>
          <input type="hidden" name="expected_plan_digest" value={value.plan_digest} />
          <input type="hidden" name="op_key" value={value.opKey} />
          <p className="action-panel-actions">
            <button
              type="submit"
              className="primary"
              name="intent"
              value="stack-start"
              disabled={busy}
            >
              Land stack
            </button>
            <span className="muted">Landing pauses if a layer is not ready.</span>
          </p>
        </>
      )}
    </Form>
  );
}

type Keys = { resume: string; abort: string };

function Progress({
  land,
  writer,
  keys,
  busy,
  link,
}: {
  land: StackLand;
  writer: string | null;
  keys: Keys | null;
  busy: boolean;
  link: string;
}) {
  const { state, current, pause, merged, land_id } = land;
  const drift = pause?.reason === "head_drift";
  const observed = drift ? pause.observed_head_sha : null;
  const active = state === "running" || state === "paused";
  const fields = (
    <>
      <input type="hidden" name="viewer" value={writer ?? ""} />
      <input type="hidden" name="expected_land_id" value={land_id} />
    </>
  );
  return (
    <>
      <p role="status">
        <strong>Land {state}</strong> on <BranchName name={land.trunk} />
        {current && ` · ${steps[current.step]} #${current.number}`}
        {pause && ` · ${PAUSE[pause.reason]}`}
        {land.abort && ` · ${land.abort.reason.replaceAll("_", " ")}`}
      </p>
      <p className="muted">
        {METHOD_LABEL[land.merge_method]} · Land ID <code>{land_id}</code>
      </p>
      <p>
        Merged {merged.length} of {land.layers.length}
        {merged.length > 0 && ` · ${merged.map((l) => `#${l.number}`).join(", ")}`}
      </p>
      {land.detail && <Message tone="warning">{land.detail.message}</Message>}
      {observed && (
        <p>
          Observed head of #{pause?.number} <code>{observed}</code>
        </p>
      )}
      {active && (
        <Link to={link} preventScrollReset>
          Refresh progress
        </Link>
      )}
      {active && writer && keys && (
        <>
          {state === "paused" && (!drift || observed) && (
            <Form
              method="post"
              key={`${land_id}-${land.revision}`}
              preventScrollReset
              className="action-panel-actions"
            >
              {fields}
              <input type="hidden" name="op_key" value={keys.resume} />
              <input type="hidden" name="expected_revision" value={land.revision} />
              {observed && (
                <>
                  <input type="hidden" name="observed_head_sha" value={observed} />
                  <label className="inline">
                    <input type="checkbox" required name="accept_head_sha" value={observed} /> I
                    reviewed and accept this head
                  </label>
                </>
              )}
              <button type="submit" name="intent" value="stack-resume" disabled={busy}>
                Resume
              </button>
            </Form>
          )}
          <Form method="post" preventScrollReset className="action-panel-actions">
            {fields}
            <input type="hidden" name="op_key" value={keys.abort} />
            <button type="submit" name="intent" value="stack-abort" disabled={busy}>
              Abort
            </button>
            <span className="muted">Already merged layers stay merged.</span>
          </Form>
        </>
      )}
    </>
  );
}

export function StackLanding({
  stack,
  readiness,
  link,
  land,
  keys,
  writer,
  result,
  busy,
}: {
  stack: StackSummary | null;
  readiness: AskedReadiness | null;
  link: string;
  land: StackLand | null;
  keys: Keys | null;
  writer: string | null;
  result: StackResult | undefined;
  busy: boolean;
}) {
  const shown = land ?? (result && "land" in result ? result.land : null);
  const error = result && "error" in result ? result : null;
  const preview =
    result && "preview" in result && result.preview.viewer === writer ? result.preview : null;
  const canPreview =
    writer &&
    readiness?.state === "read" &&
    !stack?.land &&
    shown?.state !== "running" &&
    shown?.state !== "paused";
  if (!shown && !error && !canPreview) return null;
  return (
    <div id={stack ? undefined : "stack"}>
      <ActionPanel title="Stack landing" titleId="stack-landing" className="stack-landing">
        {error && <Message tone="error">{error.error}</Message>}
        {shown && (
          <Progress
            land={shown}
            writer={error?.retry ? null : writer}
            keys={keys}
            busy={busy}
            link={link}
          />
        )}
        {error?.retry && writer && writer === error.retry.viewer && (
          <Form method="post" preventScrollReset>
            {Object.entries(error.retry).map(([name, value]) => (
              <input type="hidden" name={name} value={String(value)} key={name} />
            ))}
            <button type="submit" disabled={busy}>
              Retry same request
            </button>
          </Form>
        )}
        {!error?.retry &&
          canPreview &&
          (preview ? (
            <Preview
              key={preview.opKey}
              value={preview}
              busy={busy}
              checks={readiness.body.checks_included}
            />
          ) : (
            <Form method="post" preventScrollReset className="action-panel-actions">
              <input type="hidden" name="viewer" value={writer} />
              <input type="hidden" name="merge_method" value="merge" />
              <button type="submit" name="intent" value="stack-preview" disabled={busy}>
                Preview stack
              </button>
              <span className="muted">Review the plan and choose how many layers to merge.</span>
            </Form>
          ))}
      </ActionPanel>
    </div>
  );
}
