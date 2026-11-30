import { Form, redirect, useActionData, useSearchParams } from "react-router";
import { describedBy, ErrorSummary, FieldError } from "../components/ci-settings-ui.js";
import { SettingsShell } from "../components/settings-shell.js";
import { apiGet, assertSameOrigin, readForm } from "../lib/api.server.js";
import { type CiScope, retentionPath, scopeOf } from "../lib/ci-settings.js";
import { apiBase, loadShell, problemOf, write } from "../lib/ci-settings.server.js";
import type { Route } from "./+types/ci.retention";

interface Retention {
  readonly days: number;
  readonly maximum_allowed_days: number;
  readonly inherited: boolean;
}

const MIN_DAYS = 7;

export function meta({ params }: Route.MetaArgs): Route.MetaDescriptors {
  const scope = scopeOf(params);
  const where = scope.kind === "repository" ? `${scope.owner}/${scope.repo}` : scope.org;
  return [{ title: `Actions · ${where} · Fyrden` }];
}

const apiPath = (scope: CiScope) =>
  `${apiBase(scope)}/actions/permissions/artifact-and-log-retention`;

export async function loader({ request, context, params }: Route.LoaderArgs) {
  const scope = scopeOf(params);
  const shell = await loadShell(context, request, scope);
  const retention = await apiGet<Retention>(context, request, apiPath(scope));
  return { shell, scope, retention };
}

type Result = { readonly error: string; readonly days?: string };

export async function action({ request, context, params }: Route.ActionArgs) {
  assertSameOrigin(request);
  const scope = scopeOf(params);
  const form = await readForm(request);
  if (form.get("intent") === "inherit") {
    const problem = problemOf(await write(context, request, "DELETE", apiPath(scope)), request);
    if (problem)
      return { error: problem.detail ?? "The setting was not cleared." } satisfies Result;
    return redirect(`${retentionPath(scope)}?saved=inherit`);
  }
  const field = String(form.get("days") ?? "").trim();
  if (!/^\d+$/.test(field))
    return { error: "Enter a whole number of days.", days: field } satisfies Result;
  const problem = problemOf(
    await write(context, request, "PUT", apiPath(scope), { days: Number(field) }),
    request,
  );
  if (problem)
    return {
      error: problem.detail ?? "The retention was not saved.",
      days: field,
    } satisfies Result;
  return redirect(`${retentionPath(scope)}?saved=${encodeURIComponent(field)}`);
}

function SavedRetention() {
  const [search] = useSearchParams();
  const saved = search.get("saved");
  if (!saved) return null;
  return (
    <p role="status">
      {saved === "inherit"
        ? "Cleared: new runs take the inherited retention."
        : `Saved: new runs are kept ${saved} days.`}
    </p>
  );
}

export default function RetentionSettings({ loaderData }: Route.ComponentProps) {
  const result: Result | undefined = useActionData<typeof action>();
  const { shell, scope, retention } = loaderData;
  const above =
    shell.kind === "repository" && shell.repo.owner_type === "Organization"
      ? "the organization's"
      : "the deployment's";
  const error = result?.error;
  return (
    <SettingsShell scope={shell} active="actions">
      <section className="panel" aria-labelledby="retention">
        <h2 id="retention">Artifact and log retention</h2>
        <p>
          New runs are kept <strong>{retention.days} days</strong> after their latest attempt
          completes, with their logs; their artifacts are kept no longer, and may expire sooner
          under their own retention. {retention.inherited ? `This is ${above} value.` : `Set here.`}
        </p>
        <SavedRetention />
        <ErrorSummary errors={error ? { value: error } : {}} />
        <Form method="post">
          <label htmlFor="days">Days</label>
          <input
            id="days"
            key={`${retentionPath(scope)}:${retention.inherited}:${retention.days}`}
            name="days"
            type="number"
            inputMode="numeric"
            required
            min={MIN_DAYS}
            max={retention.maximum_allowed_days}
            step={1}
            defaultValue={result?.days ?? String(retention.days)}
            {...describedBy("days", error)}
          />
          <p id="days-hint" className="muted">
            From {MIN_DAYS} to {retention.maximum_allowed_days} days. A change applies to runs
            created after it; runs already made keep the retention they were created under, and the
            deployment's value caps every run.
          </p>
          <FieldError id="days-error" message={error} />
          <p>
            <button className="primary" type="submit" name="intent" value="save">
              Save retention
            </button>{" "}
            {!retention.inherited && (
              <button type="submit" name="intent" value="inherit" formNoValidate>
                Use {above} value
              </button>
            )}
          </p>
        </Form>
      </section>
    </SettingsShell>
  );
}
