import type { listHookDeliveries, Output } from "@fyrden/api-contract";
import { data, Form, Link, redirect, useActionData } from "react-router";
import { HookFields, NewSigningSecret } from "../components/hook-fields.js";
import { Message } from "../components/message.js";
import { Pager } from "../components/pager.js";
import { RuledList, RuledRow } from "../components/ruled-list.js";
import { SettingsSection, SettingsShell } from "../components/settings-shell.js";
import { StatusBadge } from "../components/status-badge.js";
import {
  apiCall,
  apiGet,
  assertSameOrigin,
  bodyOf,
  type Problem,
  readForm,
} from "../lib/api.server.js";
import {
  chosenEvents,
  DELIVERY_ID,
  DELIVERY_TONE,
  type Delivery,
  type Hook,
  type HookBaseline,
  type HookFormError,
  hookChanges,
  hookErrorOf,
  hookPagePath,
  hooksPath,
  lastResponseText,
  shownOf,
} from "../lib/hooks.js";
import { formKey, keyedCall } from "../lib/keyed-call.server.js";
import { pageLinks, pageQuery, positiveId } from "../lib/pages.js";
import { relativeWhen } from "../lib/pulls.js";
import type { Repo } from "../lib/types.js";
import type { Route } from "./+types/repo.settings.hook";
import "./repo.settings.css";

const PER_PAGE = 30;

export function meta({ params }: Route.MetaArgs): Route.MetaDescriptors {
  return [{ title: `Webhook · ${params.owner}/${params.repo} · Fyrden` }];
}

function hookId(params: { hook_id: string }): number {
  const id = positiveId(params.hook_id);
  if (id === null) throw data("Not found", { status: 404 });
  return id;
}

export async function loader({ request, context, params }: Route.LoaderArgs) {
  const id = hookId(params);
  const repo = await apiGet<Repo>(
    context,
    request,
    `/repos/${encodeURIComponent(params.owner)}/${encodeURIComponent(params.repo)}`,
  );
  const path = `${hooksPath(params.owner, params.repo)}/${id}`;
  const got = await apiCall<Hook>(context, request, "GET", path);
  const problem = got.body as unknown as Problem | null;
  // The repository was read: its 404 here is the caller's want of the hook permissions.
  if (got.status === 403 || (got.status === 404 && problem?.code === "repo_not_found"))
    return {
      repo,
      refusal: got.status === 403 ? (problem?.detail ?? null) : null,
      hook: null,
      deliveries: [],
      pages: { next: null, first: null },
      now: Date.now(),
      opKey: "",
    };
  const hook = bodyOf(got, request);
  const url = new URL(request.url);
  const page = bodyOf(
    await apiCall<Output<typeof listHookDeliveries>>(
      context,
      request,
      "GET",
      `${path}/deliveries?${pageQuery(url, "cursor", PER_PAGE)}`,
    ),
    request,
  );
  return {
    repo,
    refusal: null,
    hook,
    deliveries: page.deliveries,
    pages: pageLinks(url, "cursor", page.next_cursor),
    now: Date.now(),
    opKey: crypto.randomUUID(),
  };
}

type Draft = { url: string; events: string[]; active: boolean };
type Answer =
  | { readonly done: string; readonly secret?: string }
  | { readonly error: string; readonly at: "secret" | "deliveries" | "danger" }
  | { readonly saveError: HookFormError; readonly draft: Draft; readonly shown: HookBaseline };
/**
 * `opKey`: the key every form on the page sends next, so a rotation whose answer was lost
 * is sent again with its key whatever was submitted in between. Without it, the loader's.
 */
type Outcome = Answer & { readonly opKey?: string };

const ROTATION_UNKNOWN =
  "The secret may or may not have been rotated: its answer was lost. Rotate again: if the first rotation was made, Fyrden says so instead of rotating twice.";

const detailOf = (body: unknown, fallback: string): string =>
  (body as Problem | null)?.detail ?? fallback;

export async function action({
  request,
  context,
  params,
}: Route.ActionArgs): Promise<Outcome | Response> {
  assertSameOrigin(request);
  const id = hookId(params);
  const form = await readForm(request);
  const intent = String(form.get("intent") ?? "");
  const path = `${hooksPath(params.owner, params.repo)}/${id}`;
  if (intent === "rotate") return rotate(context, request, form, path);
  const answer = await perform(context, request, form, intent, path, params);
  const given = formKey(form);
  return answer instanceof Response || !given ? answer : { ...answer, opKey: given };
}

/** Rotates the secret; its key is kept until an answer to the rotation is read. */
async function rotate(
  context: Route.ActionArgs["context"],
  request: Request,
  form: FormData,
  path: string,
): Promise<Outcome> {
  const rotated = await keyedCall(
    context,
    request,
    form,
    "POST",
    `${path}/secret`,
    undefined,
    (status, answer) => {
      const secret = (answer as { secret?: unknown } | null)?.secret;
      return status === 200 && typeof secret === "string" ? secret : undefined;
    },
  );
  if (!rotated.ok)
    return {
      error: rotated.outcomeUnknown
        ? ROTATION_UNKNOWN
        : detailOf(rotated.problem, "The secret was not rotated."),
      at: "secret",
      ...(rotated.retryWithKey && { opKey: rotated.key }),
    };
  return {
    done: "Rotated the signing secret: deliveries are signed with the new and the previous secret for a week, or until you drop the previous one.",
    secret: rotated.value,
  };
}

async function perform(
  context: Route.ActionArgs["context"],
  request: Request,
  form: FormData,
  intent: string,
  path: string,
  params: Route.ActionArgs["params"],
): Promise<Answer | Response> {
  switch (intent) {
    case "save": {
      const url = String(form.get("url") ?? "").trim();
      const active = form.get("active") === "on";
      const events = chosenEvents(form);
      const draft = { url, events: form.getAll("events").map(String), active };
      if (!url)
        return {
          saveError: { field: "url", message: "Enter the URL to deliver to." },
          draft,
          shown: shownOf(form),
        };
      if (!events)
        return {
          saveError: { field: "events", message: "Choose at least one event." },
          draft,
          shown: shownOf(form),
        };
      const changes = hookChanges(form, url, events, active);
      if (Object.keys(changes).length === 0) return { done: "Nothing to save: nothing changed." };
      const saved = await apiCall(context, request, "PATCH", path, changes);
      if (saved.status !== 200)
        return {
          saveError: hookErrorOf(saved.body, "The webhook was not saved."),
          draft,
          shown: shownOf(form),
        };
      return { done: "Saved the webhook." };
    }
    case "ping": {
      const pinged = await apiCall(context, request, "POST", `${path}/pings`);
      if (pinged.status !== 200)
        return { error: detailOf(pinged.body, "The ping was not sent."), at: "deliveries" };
      return { done: "Sent a ping: its delivery is listed below once it is made." };
    }
    case "drop": {
      const dropped = await apiCall(context, request, "DELETE", `${path}/secret/previous`);
      if (dropped.status !== 200)
        return {
          error: detailOf(dropped.body, "The previous secret was not dropped."),
          at: "secret",
        };
      return {
        done: "Dropped the previous secret: deliveries are signed with the current one only.",
      };
    }
    case "redeliver": {
      const delivery = String(form.get("delivery_id") ?? "");
      if (!DELIVERY_ID.test(delivery))
        return { error: "That delivery does not exist.", at: "deliveries" };
      const sent = await apiCall(
        context,
        request,
        "POST",
        `${path}/deliveries/${delivery}/attempts`,
      );
      if (sent.status !== 202)
        return { error: detailOf(sent.body, "The delivery was not sent again."), at: "deliveries" };
      return { done: `Queued ${delivery} to be delivered again.` };
    }
    case "delete": {
      const removed = await apiCall(context, request, "DELETE", path);
      if (removed.status !== 200)
        return { error: detailOf(removed.body, "The webhook was not deleted."), at: "danger" };
      return redirect(`${hookPagePath(params.owner, params.repo)}?deleted=1`);
    }
    default:
      return { error: "Choose what to do.", at: "danger" };
  }
}

const isoMs = (iso: string) => Date.parse(iso);

function DeliveryRow({
  d,
  now,
  redeliver,
  opKey,
}: {
  d: Delivery;
  now: number;
  redeliver: boolean;
  opKey: string;
}) {
  const at = isoMs(d.delivered_at);
  return (
    <RuledRow
      meta={
        <>
          <StatusBadge tone={DELIVERY_TONE[d.state]}>{d.state}</StatusBadge>
          {redeliver && (d.state === "done" || d.state === "failed") && (
            <Form method="post" className="settings-row-actions">
              <input type="hidden" name="op_key" value={opKey} />
              <input type="hidden" name="delivery_id" value={d.id} />
              <button type="submit" name="intent" value="redeliver">
                Redeliver<span className="visually-hidden">{` ${d.id}`}</span>
              </button>
            </Form>
          )}
        </>
      }
    >
      <span className="settings-row-name">{d.action ? `${d.event}.${d.action}` : d.event}</span>
      <span className="settings-row-facts">
        <code>{d.id}</code>
        <span>{d.status_code === null ? "No response" : `Answered ${d.status_code}`}</span>
        <span>{d.attempts === 1 ? "1 attempt" : `${d.attempts} attempts`}</span>
        {Number.isFinite(at) && <time dateTime={d.delivered_at}>{relativeWhen(at, now)}</time>}
        {d.next_attempt_at && Number.isFinite(isoMs(d.next_attempt_at)) && (
          <span>
            Next attempt{" "}
            <time dateTime={d.next_attempt_at}>
              {d.next_attempt_at.slice(0, 16).replace("T", " ")} UTC
            </time>
          </span>
        )}
      </span>
      {d.reason && <span className="settings-row-facts">{d.reason}</span>}
    </RuledRow>
  );
}

export default function HookPage({ loaderData }: Route.ComponentProps) {
  const result = useActionData<typeof action>();
  const { repo, refusal, hook, deliveries, pages, now } = loaderData;
  const opKey = result?.opKey ?? loaderData.opKey;
  const keyField = <input type="hidden" name="op_key" value={opKey} />;
  const failed = result && "error" in result ? result : null;
  const refusedSave = result && "saveError" in result ? result : null;
  const done = result && "done" in result ? result : null;
  const errorAt = (at: string) =>
    failed?.at === at ? <Message tone="error">{failed.error}</Message> : null;
  const back = <Link to={hookPagePath(repo.owner, repo.name)}>All webhooks</Link>;
  if (!hook)
    return (
      <SettingsShell scope={{ kind: "repository", repo }} active="hooks">
        <SettingsSection id="hook" title="Webhook" actions={back}>
          <Message tone="warning" announce={false}>
            {refusal ?? "You cannot see this webhook."} Webhooks need the repository's admin role.
          </Message>
        </SettingsSection>
      </SettingsShell>
    );
  const baseline: HookBaseline = refusedSave?.shown ?? {
    url: hook.config.url,
    events: hook.events,
    active: hook.active,
  };
  return (
    <SettingsShell scope={{ kind: "repository", repo }} active="hooks">
      {done?.secret && <NewSigningSecret title="Your new signing secret" secret={done.secret} />}
      {done && !done.secret && <Message tone="success">{done.done}</Message>}
      {done?.secret && <p className="muted">{done.done}</p>}
      <SettingsSection id="hook" title="Webhook" actions={back}>
        <p className="hook-url settings-row-name">{hook.config.url}</p>
        <p className="settings-row-facts">
          <StatusBadge tone={hook.active ? "active" : "inactive"}>
            {hook.active ? "Active" : "Disabled"}
          </StatusBadge>
          <span>{lastResponseText(hook)}</span>
        </p>
        {!hook.active && hook.disabled_reason && (
          <Message tone="warning" announce={false}>
            The server turned this webhook off: {hook.disabled_reason}. Turn it on again to resume
            deliveries.
          </Message>
        )}
        <Form method="post" key={JSON.stringify(baseline)}>
          {keyField}
          <HookFields
            url={refusedSave?.draft.url ?? hook.config.url}
            events={refusedSave?.draft.events ?? hook.events}
            active={refusedSave?.draft.active ?? hook.active}
            error={refusedSave?.saveError}
            shown={baseline}
          />
          <p className="settings-form-actions">
            <button className="primary" type="submit" name="intent" value="save">
              Save webhook
            </button>
          </p>
        </Form>
      </SettingsSection>
      <SettingsSection id="signing" title="Signing secret">
        <p className="muted">
          {hook.secrets > 1
            ? "Deliveries are signed with two secrets while the previous one is being replaced. Drop it once every receiver verifies with the new one."
            : "Deliveries are signed with one secret. Rotating makes a new one, shown once; the previous one keeps signing for a week, or until you drop it."}
        </p>
        {errorAt("secret")}
        <Form method="post" className="settings-form-actions">
          {keyField}
          <button type="submit" name="intent" value="rotate">
            Rotate secret
          </button>
          {hook.secrets > 1 && (
            <button className="danger" type="submit" name="intent" value="drop">
              Drop previous secret
            </button>
          )}
        </Form>
      </SettingsSection>
      <SettingsSection
        id="deliveries"
        title="Recent deliveries"
        actions={
          <Form method="post">
            {keyField}
            <button type="submit" name="intent" value="ping">
              Send ping
            </button>
          </Form>
        }
      >
        <p className="muted">The last 30 days, newest first.</p>
        {errorAt("deliveries")}
        {deliveries.length === 0 ? (
          <p className="muted">{pages.first ? "No more deliveries." : "No deliveries yet."}</p>
        ) : (
          <RuledList label="Deliveries">
            {deliveries.map((d) => (
              <DeliveryRow key={d.id} d={d} now={now} redeliver={hook.active} opKey={opKey} />
            ))}
          </RuledList>
        )}
        <Pager links={pages} label="Deliveries" />
      </SettingsSection>
      <SettingsSection id="danger" title="Delete this webhook" tone="danger">
        <p className="muted">Its waiting deliveries are cancelled.</p>
        {errorAt("danger")}
        <Form method="post">
          {keyField}
          <p className="settings-form-actions">
            <button className="danger" type="submit" name="intent" value="delete">
              Delete webhook
            </button>
          </p>
        </Form>
      </SettingsSection>
    </SettingsShell>
  );
}
