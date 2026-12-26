import { useEffect, useRef, useState } from "react";
import { Form, Link } from "react-router";
import { METHOD_LABEL } from "../lib/merge.js";
import {
  type AskedReadiness,
  type LandKeys,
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
    return (
      <Message tone="warning" announce={false}>
        No merge method is allowed on this trunk.
      </Message>
    );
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
        <p>Update the preview to review these options before landing.</p>
      ) : (
        <>
          <p>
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

function Progress({
  land,
  writer,
  keys,
  busy,
  link,
}: {
  land: StackLand;
  writer: string | null;
  keys: LandKeys | null;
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
      <p>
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
      {land.detail && (
        <Message tone="warning" announce={false}>
          {land.detail.message}
        </Message>
      )}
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
          {state === "paused" && (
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

function previewAnnouncement({ plan, merge_method }: StackPreview): string {
  if (!plan.allowed_methods.length) return "No merge method is allowed on this trunk.";
  if (!plan.allowed_methods.includes(merge_method))
    return "Choose an allowed method and update the preview.";
  return `Preview updated for ${plan.trunk}. ${plan.layers.length} to merge.`;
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
  keys: LandKeys | null;
  writer: string | null;
  result: StackResult | undefined;
  busy: boolean;
}) {
  const panel = useRef<HTMLElement>(null);
  useEffect(() => {
    if (result) panel.current?.focus();
  }, [result]);
  const written = result && "land" in result ? result : null;
  const shown = land ?? written?.land;
  const error = result && "error" in result ? result : null;
  const preview =
    result && "preview" in result && result.preview.viewer === writer ? result.preview : null;
  const idle = writer && !stack?.land && shown?.state !== "running" && shown?.state !== "paused";
  const canPreview = idle && readiness?.state === "read";
  const previewShown = idle ? preview : null;
  if (!shown && !error && !canPreview && !previewShown) return null;
  let announcement = error?.error ?? "";
  if (previewShown) announcement = previewAnnouncement(previewShown);
  if (written && shown)
    announcement = `Land ${shown.state}. Merged ${shown.merged.length} of ${shown.layers.length}.`;
  return (
    <div id={stack ? undefined : "stack"}>
      <ActionPanel
        focusRef={panel}
        title="Stack landing"
        titleId="stack-landing"
        className="stack-landing"
      >
        <div
          role="status"
          aria-live="polite"
          aria-label="Stack landing status"
          className="visually-hidden"
        >
          {!busy && announcement}
        </div>
        {error && (
          <Message tone="error" announce={false}>
            {error.error}
          </Message>
        )}
        {shown && (
          <Progress
            land={shown}
            writer={error?.retry ? null : writer}
            keys={keys ?? written?.landKeys ?? null}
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
          (previewShown ? (
            <Preview
              key={previewShown.opKey}
              value={previewShown}
              busy={busy}
              checks={readiness?.state === "read" && readiness.body.checks_included}
            />
          ) : (
            canPreview && (
              <Form method="post" preventScrollReset className="action-panel-actions">
                <input type="hidden" name="viewer" value={writer} />
                <input type="hidden" name="merge_method" value="merge" />
                <button type="submit" name="intent" value="stack-preview" disabled={busy}>
                  Preview stack
                </button>
                <span className="muted">Review the plan and choose how many layers to merge.</span>
              </Form>
            )
          ))}
      </ActionPanel>
    </div>
  );
}
