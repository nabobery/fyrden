import { STACK_LAND_PLAN_DIGEST } from "@fyrden/domain";
import { type RouterContextProvider, redirect } from "react-router";
import { apiCall } from "./api.server.js";
import { formKey, keyedCall } from "./keyed-call.server.js";
import { MERGE_METHODS } from "./merge.js";
import { positiveId } from "./pages.js";
import { field, problemCode, problemDetail, pullPage } from "./pulls.js";
import { type PullParams, pullApiOf } from "./pulls.server.js";
import type { LandAnswer, LandKeys, StackLand, StackResult } from "./stacks.js";

const UNCERTAIN = "The outcome is uncertain. Check progress or retry the same request.";
const changed = "The stack changed. Preview it again before landing.";
const reload = "Reload the page to check the latest land before trying again.";

export function freshLandKeys(): LandKeys {
  return { resume: crypto.randomUUID(), abort: crypto.randomUUID() };
}

function refusal(problem: unknown): StackResult {
  return {
    error: problemCode(problem) === "plan_changed" ? changed : problemDetail(problem, reload),
  };
}

export async function stackAction(
  context: Readonly<RouterContextProvider>,
  request: Request,
  params: PullParams,
  form: FormData,
): Promise<StackResult> {
  const path = `${pullApiOf(params)}/stack/land`;
  const intent = field(form, "intent");
  const id = field(form, "expected_land_id");
  const abort = intent === "stack-abort";
  let body: Record<string, string | number | boolean>;
  if (abort || intent === "stack-resume") {
    if (!/^[a-f0-9]{32}$/.test(id)) return { error: reload };
    body = { expected_land_id: id };
    if (!abort) {
      const revision = field(form, "expected_revision");
      if (!/^(0|[1-9]\d*)$/.test(revision) || !Number.isSafeInteger(Number(revision)))
        return { error: reload };
      body.resume = true;
      body.expected_revision = Number(revision);
      if (form.has("observed_head_sha")) {
        const observed = field(form, "observed_head_sha");
        if (!/^[a-f0-9]{40}$/.test(observed) || field(form, "accept_head_sha") !== observed)
          return { error: "Confirm the observed head before resuming." };
        body.accept_head_sha = observed;
      }
    }
  } else {
    const method = MERGE_METHODS.find((m) => m === field(form, "merge_method"));
    const last = field(form, "up_to_pull");
    const upTo = positiveId(last);
    if (!method || (last && !upTo)) return { error: "Choose a merge method and last layer." };
    const options = { merge_method: method, ...(upTo && { up_to_pull: upTo }) };
    if (intent === "stack-preview") {
      const read = await apiCall<LandAnswer>(context, request, "POST", path, {
        ...options,
        dry_run: true,
      }).catch(() => null);
      if (!read) return { error: "Could not read the preview. Try again." };
      const { status, body: answer } = read;
      if (status !== 200) return refusal(answer);
      if (!answer?.dry_run) return { error: "Could not read the preview. Try again." };
      const { plan_digest, plan, preview, readiness, reapproval } = answer;
      if (
        !plan_digest ||
        !STACK_LAND_PLAN_DIGEST.test(plan_digest) ||
        !plan ||
        !preview ||
        !readiness ||
        !reapproval
      )
        return { error: "The preview was incomplete. Try again." };
      return {
        preview: {
          ...options,
          plan_digest,
          plan,
          preview,
          readiness,
          reapproval,
          opKey: crypto.randomUUID(),
          viewer: field(form, "viewer"),
        },
      };
    }
    const digest = field(form, "expected_plan_digest");
    if (intent !== "stack-start" || !STACK_LAND_PLAN_DIGEST.test(digest))
      return { error: "Preview the stack before landing." };
    body = { ...options, expected_plan_digest: digest };
  }
  if (!formKey(form)) return { error: reload };
  const sent = await keyedCall(
    context,
    request,
    form,
    "POST",
    abort ? `${path}/abort` : path,
    body,
    (_, answer) => {
      const land = abort ? (answer as StackLand) : (answer as LandAnswer | null)?.land;
      return land?.land_id && Array.isArray(land.pulls) ? land : undefined;
    },
  );
  if (!sent.ok) {
    if (!sent.retryWithKey || problemCode(sent.problem) === "idempotent_outcome_unknown")
      return refusal(sent.problem);
    return {
      error: sent.outcomeUnknown ? UNCERTAIN : problemDetail(sent.problem, UNCERTAIN),
      retry: {
        ...body,
        intent,
        viewer: field(form, "viewer"),
        op_key: sent.key,
        ...(body.accept_head_sha && { observed_head_sha: body.accept_head_sha }),
      },
    };
  }
  const land = sent.value;
  const first = land.layers[0];
  if (first && !land.pulls.includes(Number(params.number)))
    throw redirect(`${pullPage(params.owner, params.repo, first)}?stack=readiness#stack`);
  return { land, landKeys: freshLandKeys() };
}
