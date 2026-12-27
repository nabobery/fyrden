import { Form, Link, redirect, useActionData } from "react-router";
import { Message } from "../components/message.js";
import { RuledList, RuledRow } from "../components/ruled-list.js";
import { SettingsSection, SettingsShell } from "../components/settings-shell.js";
import { StatusBadge } from "../components/status-badge.js";
import { apiCall, assertSameOrigin, bodyOf, readForm } from "../lib/api.server.js";
import { ENFORCEMENT_TONE, type Ruleset } from "../lib/rulesets.js";
import type { Repo } from "../lib/types.js";
import type { Route } from "./+types/repo.settings";

export function meta({ params }: Route.MetaArgs): Route.MetaDescriptors {
  return [{ title: `Settings · ${params.owner}/${params.repo} · Fyrden` }];
}

const repoPath = (owner: string, repo: string) =>
  `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`;

export async function loader({ request, context, params }: Route.LoaderArgs) {
  const path = repoPath(params.owner, params.repo);
  const [repoRes, rulesets] = await Promise.all([
    apiCall<Repo>(context, request, "GET", path),
    apiCall<{ rulesets: Ruleset[] }>(context, request, "GET", `${path}/rulesets`),
  ]);
  const repo = bodyOf(repoRes, request);
  return {
    repo,
    rulesets: rulesets.status === 200 ? rulesets.body.rulesets : [],
  };
}

export async function action({ request, context, params }: Route.ActionArgs) {
  assertSameOrigin(request);
  const form = await readForm(request);
  const path = repoPath(params.owner, params.repo);
  if (form.get("intent") === "delete") {
    if (form.get("confirm") !== params.repo)
      return { failed: "confirm", error: "Type the repository's name to delete it." } as const;
    const removed = await apiCall<{ detail?: string }>(context, request, "DELETE", path);
    if (removed.status >= 400)
      return {
        failed: "delete",
        error: removed.body?.detail ?? "The repository was not deleted.",
      } as const;
    return redirect("/");
  }
  // The expiry changes only when its date does (the form shows a date, the
  // repository keeps a moment): a date chosen is the end of that day, UTC.
  const expires = String(form.get("expires_at") ?? "");
  const unchanged = expires === String(form.get("expires_shown") ?? "");
  const updated = await apiCall<Repo & { detail?: string }>(context, request, "PATCH", path, {
    description: String(form.get("description") ?? ""),
    default_branch: String(form.get("default_branch") ?? ""),
    is_template: form.get("is_template") === "on",
    ...(!unchanged && { expires_at: expires ? Date.parse(`${expires}T23:59:59.999Z`) : null }),
  });
  if (updated.status !== 200)
    return {
      failed: "save",
      error: updated.body.detail ?? "The settings were not saved.",
    } as const;
  return { saved: true };
}

export default function Settings({ loaderData }: Route.ComponentProps) {
  const result = useActionData<typeof action>();
  const { repo, rulesets } = loaderData;
  const expires = repo.expires_at ? new Date(repo.expires_at).toISOString().slice(0, 10) : "";
  const failed = result && "failed" in result ? result : null;
  const mistyped = failed?.failed === "confirm";
  return (
    <SettingsShell scope={{ kind: "repository", repo }} active="general">
      <SettingsSection id="general" title="General">
        <Form method="post">
          <div className="settings-field">
            <label htmlFor="description">Description</label>
            <input
              id="description"
              name="description"
              defaultValue={repo.description ?? ""}
              size={60}
            />
          </div>
          <div className="settings-field short">
            <label htmlFor="default_branch">Default branch</label>
            <input
              id="default_branch"
              name="default_branch"
              className="mono"
              defaultValue={repo.default_branch}
              required
              spellCheck={false}
            />
          </div>
          <div className="settings-field short">
            <label htmlFor="expires_at">Delete after</label>
            <input
              id="expires_at"
              name="expires_at"
              type="date"
              defaultValue={expires}
              aria-describedby="expires_at-hint"
            />
            <p id="expires_at-hint" className="settings-hint">
              Optional; the end of that day, UTC.
            </p>
          </div>
          <input type="hidden" name="expires_shown" value={expires} />
          <p className="settings-check">
            <input
              id="is_template"
              name="is_template"
              type="checkbox"
              defaultChecked={repo.is_template}
            />
            <label htmlFor="is_template">Template repository</label>
          </p>
          <p className="settings-form-actions">
            <button className="primary" type="submit" name="intent" value="save">
              Save
            </button>
          </p>
        </Form>
        {result && "saved" in result && <Message tone="success">Saved.</Message>}
        {failed?.failed === "save" && <Message tone="error">{failed.error}</Message>}
      </SettingsSection>
      <SettingsSection
        id="rulesets"
        title="Rulesets"
        actions={
          <Link to={`/${repo.owner}/${repo.name}/settings/rules`} className="button">
            Manage rulesets
          </Link>
        }
      >
        {rulesets.length === 0 ? (
          <p className="muted">No rulesets.</p>
        ) : (
          <RuledList label="Rulesets">
            {rulesets.map((r) => (
              <RuledRow
                key={r.id}
                meta={
                  <StatusBadge tone={ENFORCEMENT_TONE[r.enforcement]}>{r.enforcement}</StatusBadge>
                }
              >
                <Link
                  className="settings-row-name"
                  to={`/${repo.owner}/${repo.name}/settings/rules/${r.id}`}
                >
                  {r.name}
                </Link>
              </RuledRow>
            ))}
          </RuledList>
        )}
      </SettingsSection>
      <SettingsSection id="danger" title="Delete this repository" tone="danger">
        <Form method="post">
          <div className="settings-field short">
            <label htmlFor="confirm">Type {repo.name} to confirm</label>
            <input
              id="confirm"
              name="confirm"
              className="mono"
              autoComplete="off"
              spellCheck={false}
              aria-invalid={mistyped || undefined}
              aria-describedby={mistyped ? "confirm-error" : undefined}
            />
            {failed && failed.failed !== "save" && (
              <p id="confirm-error" className="error" role="alert">
                {failed.error}
              </p>
            )}
          </div>
          <p className="settings-form-actions">
            <button className="danger" type="submit" name="intent" value="delete">
              Delete repository
            </button>
          </p>
        </Form>
      </SettingsSection>
    </SettingsShell>
  );
}
