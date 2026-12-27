import { Form, Link, useActionData, useSearchParams } from "react-router";
import { HookFields, NewSigningSecret } from "../components/hook-fields.js";
import { Message } from "../components/message.js";
import { RuledList, RuledRow } from "../components/ruled-list.js";
import { SettingsSection, SettingsShell } from "../components/settings-shell.js";
import { StatusBadge } from "../components/status-badge.js";
import { apiCall, assertSameOrigin, bodyOf, type Problem, readForm } from "../lib/api.server.js";
import {
  chosenEvents,
  type Hook,
  type HookFormError,
  hookErrorOf,
  hookPagePath,
  hooksPath,
  lastResponseText,
} from "../lib/hooks.js";
import { formKey, keyedCall } from "../lib/keyed-call.server.js";
import type { Repo } from "../lib/types.js";
import type { Route } from "./+types/repo.settings.hooks";
import "./repo.settings.css";

export function meta({ params }: Route.MetaArgs): Route.MetaDescriptors {
  return [{ title: `Webhooks · ${params.owner}/${params.repo} · Fyrden` }];
}

export async function loader({ request, context, params }: Route.LoaderArgs) {
  const [repoRes, listed] = await Promise.all([
    apiCall<Repo>(
      context,
      request,
      "GET",
      `/repos/${encodeURIComponent(params.owner)}/${encodeURIComponent(params.repo)}`,
    ),
    apiCall<Hook[]>(context, request, "GET", hooksPath(params.owner, params.repo)),
  ]);
  const repo = bodyOf(repoRes, request);
  const opKey = crypto.randomUUID();
  // The repository was read: a 404 here, as a 403, is the caller's want of the hook permissions.
  if (listed.status === 403 || listed.status === 404)
    return {
      repo,
      hooks: null,
      refusal:
        listed.status === 403 ? (listed.body as unknown as Problem | null)?.detail : undefined,
      opKey,
    };
  return { repo, hooks: bodyOf(listed, request), refusal: undefined, opKey };
}

type Draft = { url: string; events: string[]; active: boolean };
type Outcome =
  | { readonly created: { id: number; url: string; secret: string } }
  | { readonly error: HookFormError; readonly draft: Draft; readonly opKey?: string };

export async function action({ request, context, params }: Route.ActionArgs): Promise<Outcome> {
  assertSameOrigin(request);
  const form = await readForm(request);
  const url = String(form.get("url") ?? "").trim();
  const active = form.get("active") === "on";
  const events = chosenEvents(form);
  const draft = { url, events: form.getAll("events").map(String), active };
  // Unsent, the form keeps its key: it may be one a lost creation was sent with.
  const given = formKey(form);
  const kept = given ? { opKey: given } : {};
  if (!url)
    return { error: { field: "url", message: "Enter the URL to deliver to." }, draft, ...kept };
  if (!events)
    return { error: { field: "events", message: "Choose at least one event." }, draft, ...kept };
  const made = await keyedCall(
    context,
    request,
    form,
    "POST",
    hooksPath(params.owner, params.repo),
    { config: { url, content_type: "json" }, events, active },
    (status, answer) => {
      const hook = answer as Partial<Hook & { secret: string }> | null;
      return status === 201 &&
        typeof hook?.secret === "string" &&
        typeof hook.id === "number" &&
        typeof hook.config?.url === "string"
        ? { id: hook.id, url: hook.config.url, secret: hook.secret }
        : undefined;
    },
  );
  if (!made.ok)
    return {
      error: made.outcomeUnknown
        ? { field: "form", message: CREATION_UNKNOWN }
        : hookErrorOf(made.problem, "The webhook was not created."),
      draft,
      ...(made.retryWithKey && { opKey: made.key }),
    };
  return { created: made.value };
}

const CREATION_UNKNOWN =
  "The webhook may or may not have been created: its answer was lost. Submit the form again unchanged: if it was created, Fyrden says so instead of adding another.";

export default function Hooks({ loaderData }: Route.ComponentProps) {
  const result = useActionData<typeof action>();
  const [search] = useSearchParams();
  const { repo, hooks, refusal, opKey } = loaderData;
  const failed = result && "error" in result ? result : null;
  const deleted = search.has("deleted");
  return (
    <SettingsShell scope={{ kind: "repository", repo }} active="hooks">
      {result && "created" in result && (
        <>
          <NewSigningSecret
            title="Your new webhook's signing secret"
            secret={result.created.secret}
          />
          <p>
            <Link to={hookPagePath(repo.owner, repo.name, result.created.id)}>
              See the webhook and its deliveries
            </Link>
          </p>
        </>
      )}
      {deleted && <Message tone="success">Deleted the webhook.</Message>}
      <SettingsSection id="hooks" title="Webhooks">
        <p className="muted">
          Fyrden posts an event to each active webhook as it happens, and retries a failed delivery.
          A webhook carries issue, pull request, release, CI and status contents.
        </p>
        {hooks === null ? (
          <Message tone="warning" announce={false}>
            {refusal ?? "You cannot see this repository's webhooks."} Webhooks need the repository's
            admin role, and a token with issue, pull request, contents, Actions and status access.
          </Message>
        ) : hooks.length === 0 ? (
          <p className="muted">No webhooks.</p>
        ) : (
          <RuledList label="Webhooks">
            {hooks.map((h) => (
              <RuledRow
                key={h.id}
                meta={
                  <StatusBadge tone={h.active ? "active" : "inactive"}>
                    {h.active ? "Active" : "Disabled"}
                  </StatusBadge>
                }
              >
                <Link
                  className="settings-row-name hook-url"
                  to={hookPagePath(repo.owner, repo.name, h.id)}
                >
                  {h.config.url}
                </Link>
                <span className="settings-row-facts">
                  <span>
                    <span className="visually-hidden">Events: </span>
                    {h.events.includes("*") ? "every event" : h.events.join(", ")}
                  </span>
                  <span>{lastResponseText(h)}</span>
                  <span>
                    {h.secrets === 1 ? "1 signing secret" : `${h.secrets} signing secrets`}
                  </span>
                </span>
                {!h.active && h.disabled_reason && (
                  <span className="settings-row-facts">{`Turned off: ${h.disabled_reason}`}</span>
                )}
              </RuledRow>
            ))}
          </RuledList>
        )}
      </SettingsSection>
      {hooks !== null && (
        <SettingsSection id="new-hook" title="Add a webhook">
          <Form method="post" key={result && "created" in result ? result.created.id : "new"}>
            <input type="hidden" name="op_key" value={failed?.opKey ?? opKey} />
            <HookFields
              url={failed?.draft.url ?? ""}
              events={failed?.draft.events ?? ["push"]}
              active={failed?.draft.active ?? true}
              error={failed?.error}
            />
            <p className="muted">
              Fyrden makes the signing secret and shows it once, when the webhook is added. Adding
              one sends it a <code>ping</code>.
            </p>
            <p className="settings-form-actions">
              <button className="primary" type="submit">
                Add webhook
              </button>
            </p>
          </Form>
        </SettingsSection>
      )}
    </SettingsShell>
  );
}
