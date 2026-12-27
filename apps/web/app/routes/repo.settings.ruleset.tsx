import { MERGE_METHODS, PRINCIPAL_TYPES, REPO_ROLES, RULE_TYPES } from "@fyrden/domain";
import type { ReactNode } from "react";
import { data, Form, Link, redirect, useActionData } from "react-router";
import { SavedNotice } from "../components/ci-settings-ui.js";
import { Message } from "../components/message.js";
import { SettingsSection, SettingsShell } from "../components/settings-shell.js";
import {
  apiCall,
  apiGet,
  assertSameOrigin,
  bodyOf,
  type Problem,
  readForm,
} from "../lib/api.server.js";
import { positiveId } from "../lib/pages.js";
import {
  BYPASS_TEXT,
  bypassRole,
  ENFORCEMENT_TEXT,
  ENFORCEMENTS,
  NEW_RULESET,
  PRINCIPAL_TEXT,
  PULL_REQUEST_FLAGS,
  pullRequestParameters,
  RULE_TEXT,
  RULESET_FORM_MAX_BYTES,
  type Ruleset,
  type RulesetDraft,
  ruleOf,
  rulesetFromForm,
  rulesetsPath,
  rulesPagePath,
  SPARE_CHECK_ROWS,
} from "../lib/rulesets.js";
import type { Repo } from "../lib/types.js";
import type { Route } from "./+types/repo.settings.ruleset";
import "../components/identity.css";
import "./repo.settings.css";

export function meta({ params, loaderData }: Route.MetaArgs): Route.MetaDescriptors {
  const name = loaderData?.ruleset?.name ?? "New ruleset";
  return [{ title: `${name} · Rulesets · ${params.owner}/${params.repo} · Fyrden` }];
}

function rulesetId(params: { id?: string | undefined }): number | null {
  if (params.id === undefined) return null;
  const id = positiveId(params.id);
  if (id === null) throw data("Not found", { status: 404 });
  return id;
}

export async function loader({ request, context, params }: Route.LoaderArgs) {
  const id = rulesetId(params);
  const repoPath = `/repos/${encodeURIComponent(params.owner)}/${encodeURIComponent(params.repo)}`;
  if (id === null) {
    const repo = await apiGet<Repo>(context, request, repoPath);
    const admin = repo.permissions?.admin === true;
    if (!admin) throw data("Not found", { status: 404 });
    return { repo, admin, ruleset: null };
  }
  const [repoRes, rulesetRes] = await Promise.all([
    apiCall<Repo>(context, request, "GET", repoPath),
    apiCall<Ruleset>(context, request, "GET", `${rulesetsPath(params.owner, params.repo)}/${id}`),
  ]);
  const repo = bodyOf(repoRes, request);
  const admin = repo.permissions?.admin === true;
  const ruleset = bodyOf(rulesetRes, request);
  return { repo, admin, ruleset };
}

type Outcome = {
  readonly errors: readonly string[];
  readonly draft?: RulesetDraft;
  readonly editedAt?: string;
  readonly conflict?: true;
};

export async function action({ request, context, params }: Route.ActionArgs) {
  assertSameOrigin(request);
  const id = rulesetId(params);
  const form = await readForm(request, RULESET_FORM_MAX_BYTES);
  const list = rulesPagePath(params.owner, params.repo);
  const base = rulesetsPath(params.owner, params.repo);
  if (form.get("intent") === "delete") {
    if (id === null) throw data("Not found", { status: 404 });
    const removed = await apiCall<Problem | null>(context, request, "DELETE", `${base}/${id}`);
    if (removed.status !== 200)
      return {
        errors: [removed.body?.detail ?? "The ruleset was not deleted."],
      } satisfies Outcome;
    const name = String(form.get("name_shown") ?? "");
    return redirect(`${list}?deleted=${encodeURIComponent(name || String(id))}`);
  }
  const { body, draft, errors } = rulesetFromForm(form);
  const editedAt = String(form.get("updated_at") ?? "");
  if (errors.length > 0) return { errors, draft, editedAt } satisfies Outcome;
  if (id !== null) {
    const current = await apiCall<(Ruleset & Partial<Problem>) | null>(
      context,
      request,
      "GET",
      `${base}/${id}`,
    );
    if (current.status !== 200)
      return {
        errors: [current.body?.detail ?? "The ruleset could not be read to save it; try again."],
        draft,
        editedAt,
      } satisfies Outcome;
    if (String(current.body?.updated_at) !== editedAt)
      return {
        errors: [
          "Someone changed this ruleset after you opened it. Your edit is kept below but was not saved: load their version and make your change again.",
        ],
        draft,
        editedAt,
        conflict: true,
      } satisfies Outcome;
  }
  const saved = await apiCall<(Ruleset & Partial<Problem>) | null>(
    context,
    request,
    id === null ? "POST" : "PUT",
    id === null ? base : `${base}/${id}`,
    body,
  );
  if (saved.status !== (id === null ? 201 : 200) || !saved.body?.id)
    return {
      errors: [saved.body?.detail ?? "The ruleset was not saved."],
      draft,
      editedAt,
    } satisfies Outcome;
  const done = `${id === null ? "created" : "saved"}=${encodeURIComponent(saved.body.name)}`;
  return redirect(`${rulesPagePath(params.owner, params.repo, saved.body.id)}?${done}`);
}

function Choice({
  id,
  name,
  value,
  type = "checkbox",
  checked,
  label,
  hint,
}: {
  id: string;
  name: string;
  value?: string;
  type?: "checkbox" | "radio";
  checked: boolean;
  label: ReactNode;
  hint?: ReactNode;
}) {
  return (
    <div>
      <input
        id={id}
        type={type}
        name={name}
        value={value ?? "on"}
        defaultChecked={checked}
        aria-describedby={hint ? `${id}-hint` : undefined}
      />
      <label htmlFor={id}>{label}</label>
      {hint && (
        <p id={`${id}-hint`} className="muted">
          {hint}
        </p>
      )}
    </div>
  );
}

function AgentMark() {
  return (
    <span className="identity ruleset-agent-mark" data-kind="agent" aria-hidden="true">
      <span className="identity-mark" />
    </span>
  );
}

function RulesetForm({ draft, admin }: { draft: RulesetDraft; admin: boolean }) {
  const chosen = new Set(draft.rules.map((r) => r.type));
  const pr = pullRequestParameters(draft);
  const checks = ruleOf(draft, "required_status_checks")?.parameters;
  const checkRows = [
    ...(checks?.required_status_checks ?? []).map((c) => ({
      key: `${c.context}\u0000${c.integration_id ?? ""}`,
      context: c.context,
      integration_id: c.integration_id ?? "",
    })),
    ...Array.from({ length: SPARE_CHECK_ROWS }, (_, n) => ({
      key: `spare-${n}`,
      context: "",
      integration_id: "",
    })),
  ];
  const someTypes = Array.isArray(draft.actor_types);
  const bypass = bypassRole(draft);
  return (
    <fieldset className="ruleset-form" disabled={!admin}>
      <legend className="visually-hidden">Ruleset</legend>
      <div className="ruleset-group">
        <label htmlFor="name">Name</label>
        <input id="name" name="name" required maxLength={100} defaultValue={draft.name} />
      </div>

      <fieldset className="choice-list ruleset-group">
        <legend>Target</legend>
        <Choice
          id="target-branch"
          name="target"
          type="radio"
          value="branch"
          checked={draft.target === "branch"}
          label="Branches"
        />
        <Choice
          id="target-tag"
          name="target"
          type="radio"
          value="tag"
          checked={draft.target === "tag"}
          label="Tags"
          hint="Signed commits and status checks apply to branch rulesets only."
        />
      </fieldset>

      <fieldset className="choice-list ruleset-group">
        <legend>Enforcement</legend>
        {ENFORCEMENTS.map((e) => (
          <Choice
            key={e}
            id={`enforcement-${e}`}
            name="enforcement"
            type="radio"
            value={e}
            checked={draft.enforcement === e}
            label={ENFORCEMENT_TEXT[e]}
          />
        ))}
      </fieldset>

      <fieldset className="ruleset-group">
        <legend>Branches or tags</legend>
        <label htmlFor="include">Include (one pattern a line)</label>
        <textarea
          id="include"
          name="include"
          rows={3}
          spellCheck={false}
          defaultValue={draft.conditions.ref_name.include.join("\n")}
          aria-describedby="patterns-hint"
        />
        <label htmlFor="exclude">Exclude (one pattern a line)</label>
        <textarea
          id="exclude"
          name="exclude"
          rows={2}
          spellCheck={false}
          defaultValue={draft.conditions.ref_name.exclude.join("\n")}
          aria-describedby="patterns-hint"
        />
        <p id="patterns-hint" className="muted">
          <code>~DEFAULT_BRANCH</code> is the default branch, <code>~ALL</code> every branch or tag.
          Otherwise give full names: <code>refs/heads/main</code>, <code>refs/heads/release/*</code>{" "}
          (<code>*</code> stays within a segment, <code>**</code> crosses them),{" "}
          <code>refs/tags/v*</code>.
        </p>
      </fieldset>

      <fieldset className="choice-list ruleset-group">
        <legend>Applies to</legend>
        <p className="muted ruleset-group-about">Which kinds of principal the rules hold for.</p>
        <Choice
          id="applies-all"
          name="applies_to"
          type="radio"
          value="all"
          checked={!someTypes}
          label="Everyone"
        />
        <Choice
          id="applies-some"
          name="applies_to"
          type="radio"
          value="some"
          checked={someTypes}
          label="Only these kinds:"
          hint={
            <>
              Choosing only <strong>Agents</strong> holds agents to this ruleset and no one else.
              Agents then go through pull requests on the branches it matches when “
              {RULE_TEXT.pull_request.label}” is on and enforcement is Active, unless their role
              bypasses it.
            </>
          }
        />
        {PRINCIPAL_TYPES.map((t) => (
          <Choice
            key={t}
            id={`actor-${t}`}
            name="actor_types"
            value={t}
            checked={someTypes && (draft.actor_types ?? []).includes(t)}
            label={
              t === "agent" ? (
                <>
                  <AgentMark />
                  {PRINCIPAL_TEXT[t]}
                </>
              ) : (
                PRINCIPAL_TEXT[t]
              )
            }
          />
        ))}
      </fieldset>

      <div className="ruleset-group">
        <label htmlFor="bypass">Bypass list</label>
        <select
          id="bypass"
          name="bypass"
          defaultValue={bypass ?? ""}
          aria-describedby="bypass-hint"
        >
          <option value="">No one bypasses</option>
          {[...REPO_ROLES].reverse().map((role) => (
            <option key={role} value={role}>
              {BYPASS_TEXT[role]}
            </option>
          ))}
        </select>
        <p id="bypass-hint" className="muted">
          Callers with this repository role, or a stronger one, are not held to the ruleset.
          {draft.bypass_actors.length > 1 &&
            ` This ruleset lists ${draft.bypass_actors.length} roles; the weakest, shown here, is the one that counts. Left as shown, saving keeps the list.`}
        </p>
      </div>

      <fieldset className="choice-list ruleset-group">
        <legend>Rules</legend>
        {RULE_TYPES.map((type) => (
          <Choice
            key={type}
            id={`rule-${type}`}
            name="rule"
            value={type}
            checked={chosen.has(type)}
            label={RULE_TEXT[type].label}
            hint={RULE_TEXT[type].hint}
          />
        ))}
      </fieldset>

      <fieldset className="ruleset-group">
        <legend>Pull request requirements</legend>
        <p className="muted ruleset-group-about">
          Used when “{RULE_TEXT.pull_request.label}” is on.
        </p>
        <div className="ruleset-nested">
          <label htmlFor="pr-approvals">Required approvals</label>
          <input
            id="pr-approvals"
            name="pr_required_approving_review_count"
            type="number"
            inputMode="numeric"
            min={0}
            max={10}
            defaultValue={pr.required_approving_review_count}
            aria-describedby="pr-approvals-hint"
          />
          <p id="pr-approvals-hint" className="muted">
            From people with write access other than the author, 0 to 10.
          </p>
          <div className="choice-list">
            {PULL_REQUEST_FLAGS.map(([key, label]) => (
              <Choice
                key={key}
                id={`pr-${key}`}
                name={`pr_${key}`}
                checked={pr[key]}
                label={label}
              />
            ))}
          </div>
          <fieldset className="choice-list">
            <legend>Allowed merge methods</legend>
            {MERGE_METHODS.map((m) => (
              <Choice
                key={m}
                id={`pr-method-${m}`}
                name="pr_allowed_merge_methods"
                value={m}
                checked={pr.allowed_merge_methods.includes(m)}
                label={m}
              />
            ))}
          </fieldset>
          <fieldset className="choice-list ruleset-agents">
            <legend>Agent reviews</legend>
            <Choice
              id="pr-allow_agent_approvals"
              name="pr_allow_agent_approvals"
              checked={pr.allow_agent_approvals}
              label={
                <>
                  <AgentMark />
                  Count reviews by agents
                </>
              }
              hint={
                <>
                  Off (the default), only people's reviews count:{" "}
                  <strong>
                    an agent's approval does not count, and neither does an agent's request for
                    changes
                  </strong>
                  . On, an agent's review counts as its person's, so a person's own agents cannot
                  approve that person's pull request.
                </>
              }
            />
          </fieldset>
        </div>
      </fieldset>

      <fieldset className="ruleset-group">
        <legend>Required status checks</legend>
        <p className="muted ruleset-group-about">
          Used when “{RULE_TEXT.required_status_checks.label}” is on. Names compare without case; a
          publisher is <code>ci</code> for Fyrden's own runs or the id of the agent that posts the
          check (left empty, any).
        </p>
        <div className="ruleset-nested">
          <div className="ruleset-checks">
            {checkRows.map((c, i) => (
              <div className="ruleset-check" key={c.key}>
                <div>
                  <label htmlFor={`check-context-${i}`}>Check {i + 1} name</label>
                  <input
                    id={`check-context-${i}`}
                    name="check_context"
                    className="mono"
                    spellCheck={false}
                    defaultValue={c.context}
                  />
                </div>
                <div>
                  <label htmlFor={`check-source-${i}`}>Check {i + 1} publisher</label>
                  <input
                    id={`check-source-${i}`}
                    name="check_integration_id"
                    className="mono"
                    spellCheck={false}
                    defaultValue={c.integration_id}
                  />
                </div>
              </div>
            ))}
          </div>
          <p className="muted">Save to get more empty rows. A row with no name is left out.</p>
          <div className="choice-list">
            <Choice
              id="checks-strict"
              name="checks_strict"
              checked={checks?.strict_required_status_checks_policy ?? true}
              label="Require the branch to be up to date before merging"
            />
            <Choice
              id="checks-create"
              name="checks_do_not_enforce_on_create"
              checked={checks?.do_not_enforce_on_create ?? false}
              label="Skip these checks when a branch is created"
            />
          </div>
        </div>
      </fieldset>
    </fieldset>
  );
}

export default function RulesetPage({ loaderData }: Route.ComponentProps) {
  const result = useActionData<typeof action>();
  const { repo, admin, ruleset } = loaderData;
  const draft = result?.draft ?? ruleset ?? NEW_RULESET;
  return (
    <SettingsShell scope={{ kind: "repository", repo }} active="rulesets">
      <SettingsSection
        id="ruleset"
        title={ruleset ? `Ruleset: ${ruleset.name}` : "New ruleset"}
        actions={<Link to={rulesPagePath(repo.owner, repo.name)}>All rulesets</Link>}
      >
        <SavedNotice noun="ruleset" />
        {!admin && (
          <Message tone="info" announce={false}>
            Only the repository's administrators change rulesets; this is what it holds.
          </Message>
        )}
        {result && result.errors.length > 0 && (
          <Message tone="error">
            {result.errors.map((e) => (
              <p key={e}>{e}</p>
            ))}
            {result.conflict && ruleset && (
              <p>
                <Link reloadDocument to={rulesPagePath(repo.owner, repo.name, ruleset.id)}>
                  Load their version
                </Link>
              </p>
            )}
          </Message>
        )}
        <Form method="post" key={ruleset?.updated_at ?? "new"}>
          {ruleset && (
            <input
              type="hidden"
              name="updated_at"
              value={result?.editedAt ?? String(ruleset.updated_at)}
            />
          )}
          {ruleset &&
            Object.entries({
              name: ruleset.name,
              include: ruleset.conditions.ref_name.include,
              exclude: ruleset.conditions.ref_name.exclude,
              bypass: ruleset.bypass_actors,
            }).map(([field, value]) => (
              <input
                key={field}
                type="hidden"
                name={`${field}_shown`}
                value={JSON.stringify(value)}
              />
            ))}
          <RulesetForm draft={draft} admin={admin} />
          {admin && (
            <p className="settings-form-actions">
              <button className="primary" type="submit" name="intent" value="save">
                {ruleset ? "Save ruleset" : "Create ruleset"}
              </button>
            </p>
          )}
        </Form>
      </SettingsSection>
      {admin && ruleset && (
        <SettingsSection id="danger" title="Delete this ruleset" tone="danger">
          <Form method="post">
            <input type="hidden" name="name_shown" value={ruleset.name} />
            <p className="settings-form-actions">
              <button className="danger" type="submit" name="intent" value="delete">
                Delete ruleset
              </button>
            </p>
          </Form>
        </SettingsSection>
      )}
    </SettingsShell>
  );
}
