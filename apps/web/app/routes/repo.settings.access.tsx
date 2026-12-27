import type { listCollaborators, Output } from "@fyrden/api-contract";
import { HANDLE_SHAPE, MAX_HANDLE_LENGTH } from "@fyrden/domain";
import { Form, useActionData } from "react-router";
import { Message } from "../components/message.js";
import { Pager } from "../components/pager.js";
import { RuledList, RuledRow } from "../components/ruled-list.js";
import { SettingsSection, SettingsShell } from "../components/settings-shell.js";
import { apiCall, assertSameOrigin, bodyOf, type Problem, readForm } from "../lib/api.server.js";
import { pageLinks, pageQuery } from "../lib/pages.js";
import type { Repo } from "../lib/types.js";
import type { Route } from "./+types/repo.settings.access";
import "./repo.settings.css";

type CollaboratorPage = Output<typeof listCollaborators>;
type Role = CollaboratorPage["collaborators"][number]["permission"];

export const COLLABORATOR_ROLES: readonly { value: Role; label: string; hint: string }[] = [
  { value: "pull", label: "Read", hint: "reads and clones" },
  { value: "triage", label: "Triage", hint: "also manages issues and pull requests" },
  { value: "push", label: "Write", hint: "also pushes" },
  { value: "maintain", label: "Maintain", hint: "also manages the repository, not its access" },
  { value: "admin", label: "Admin", hint: "everything, settings and access included" },
];
const roleLabel = (role: Role) => COLLABORATOR_ROLES.find((r) => r.value === role)?.label ?? role;
const isRole = (value: unknown): value is Role => COLLABORATOR_ROLES.some((r) => r.value === value);
const isHandle = (value: string) => value.length <= MAX_HANDLE_LENGTH && HANDLE_SHAPE.test(value);

const PER_PAGE = 30;

/**
 * The login the API lists for an account being deleted (`GHOST_LOGIN`, apps/api): the
 * name may also be a real user's, so a row showing it must not target that user.
 */
const DELETED_ACCOUNT_LOGIN = "ghost";

export function meta({ params }: Route.MetaArgs): Route.MetaDescriptors {
  return [{ title: `Access · ${params.owner}/${params.repo} · Fyrden` }];
}

const repoPath = (owner: string, repo: string) =>
  `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`;

export async function loader({ request, context, params }: Route.LoaderArgs) {
  const base = repoPath(params.owner, params.repo);
  const url = new URL(request.url);
  const [repoRes, pageRes] = await Promise.all([
    apiCall<Repo>(context, request, "GET", base),
    apiCall<CollaboratorPage>(
      context,
      request,
      "GET",
      `${base}/collaborators?${pageQuery(url, "cursor", PER_PAGE)}`,
    ),
  ]);
  const repo = bodyOf(repoRes, request);
  const page = bodyOf(pageRes, request);
  return {
    repo,
    collaborators: page.collaborators,
    pages: pageLinks(url, "cursor", page.next_cursor),
  };
}

type Outcome =
  | { readonly done: string }
  | {
      readonly error: string;
      readonly at: FormAt;
      readonly username?: string;
      readonly permission?: Role;
    };

type FormAt = "add" | "by-handle" | "row";

export async function action({ request, context, params }: Route.ActionArgs): Promise<Outcome> {
  assertSameOrigin(request);
  const form = await readForm(request);
  const intent = String(form.get("intent") ?? "");
  const username = String(form.get("username") ?? "").trim();
  const at: FormAt =
    intent === "add" ? "add" : form.get("form") === "by-handle" ? "by-handle" : "row";
  const permission = form.get("permission");
  const typed = { username, ...(isRole(permission) && { permission }) };
  if (!isHandle(username))
    return { error: "Enter a user's handle (letters, digits and single hyphens).", at, ...typed };
  const path = `${repoPath(params.owner, params.repo)}/collaborators/${encodeURIComponent(username)}`;
  if (intent === "remove") {
    const removed = await apiCall<Problem | null>(context, request, "DELETE", path);
    if (removed.status !== 200)
      return { error: removed.body?.detail ?? `${username} was not removed.`, at, ...typed };
    return { done: `Removed ${username}'s direct access.` };
  }
  if (!isRole(permission)) return { error: "Choose a role.", at, username };
  const set = await apiCall<Problem | null>(context, request, "PUT", path, { permission });
  if (set.status !== 200)
    return {
      error: set.body?.detail ?? `${username}'s role was not saved.`,
      at,
      ...typed,
    };
  return {
    done:
      intent === "add"
        ? `Gave ${username} the ${roleLabel(permission)} role.`
        : `Changed ${username}'s role to ${roleLabel(permission)}.`,
  };
}

function RoleSelect({ id, chosen, label }: { id: string; chosen: Role; label?: string }) {
  return (
    <select id={id} name="permission" defaultValue={chosen} aria-label={label}>
      {COLLABORATOR_ROLES.map((r) => (
        <option key={r.value} value={r.value}>
          {r.label}
        </option>
      ))}
    </select>
  );
}

export default function Access({ loaderData }: Route.ComponentProps) {
  const result = useActionData<typeof action>();
  const { repo, collaborators, pages } = loaderData;
  const admin = repo.permissions?.admin === true;
  const failed = result && "error" in result ? result : null;
  const addFailed = failed?.at === "add" ? failed : null;
  const byHandleFailed = failed?.at === "by-handle" ? failed : null;
  return (
    <SettingsShell scope={{ kind: "repository", repo }} active="access">
      {result && "done" in result && <Message tone="success">{result.done}</Message>}
      <SettingsSection id="collaborators" title="Collaborators">
        <p className="muted">
          People given a role on this repository directly.{" "}
          {repo.owner_type === "Organization"
            ? `Members of ${repo.owner} and its teams get access through the organization, managed in its own settings, and are not listed here.`
            : "The owner always has full access and is not listed."}
        </p>
        {failed?.at === "row" && <Message tone="error">{failed.error}</Message>}
        {collaborators.length === 0 ? (
          <p className="muted">
            {pages.first ? "No more collaborators." : "No one has been given direct access."}
          </p>
        ) : (
          <RuledList label="Collaborators">
            {collaborators.map((c) => (
              <RuledRow
                key={c.id}
                meta={
                  admin && c.login !== DELETED_ACCOUNT_LOGIN ? (
                    <Form method="post" className="settings-row-actions">
                      <input type="hidden" name="username" value={c.login} />
                      <RoleSelect
                        id={`role-${c.login}`}
                        chosen={c.permission}
                        label={`Role for ${c.login}`}
                      />
                      <button type="submit" name="intent" value="set">
                        Change role<span className="visually-hidden">{` of ${c.login}`}</span>
                      </button>
                      <button className="danger" type="submit" name="intent" value="remove">
                        Remove<span className="visually-hidden">{` ${c.login}`}</span>
                      </button>
                    </Form>
                  ) : (
                    <span>{roleLabel(c.permission)}</span>
                  )
                }
              >
                <span className="settings-row-name">{c.login}</span>
                {c.login === DELETED_ACCOUNT_LOGIN && (
                  <span className="settings-row-facts">
                    Listed as ghost, as an account being deleted is: change a user who has this
                    handle with the forms below.
                  </span>
                )}
              </RuledRow>
            ))}
          </RuledList>
        )}
        <Pager links={pages} label="Collaborators" />
      </SettingsSection>
      {admin ? (
        <SettingsSection id="add-collaborator" title="Add a collaborator">
          <Form method="post">
            <label htmlFor="username">Username</label>
            <input
              id="username"
              name="username"
              required
              autoComplete="off"
              spellCheck={false}
              maxLength={MAX_HANDLE_LENGTH}
              defaultValue={addFailed?.username ?? ""}
              aria-invalid={addFailed ? true : undefined}
              aria-describedby={addFailed ? "username-error" : undefined}
            />
            {addFailed && (
              <p id="username-error" className="error">
                {addFailed.error}
              </p>
            )}
            <fieldset className="choice-list">
              <legend>Role</legend>
              {COLLABORATOR_ROLES.map((r) => (
                <div key={r.value}>
                  <input
                    id={`add-role-${r.value}`}
                    type="radio"
                    name="permission"
                    value={r.value}
                    defaultChecked={r.value === (addFailed?.permission ?? "push")}
                  />
                  <label htmlFor={`add-role-${r.value}`}>{r.label}</label>
                  <p className="muted">{r.hint}</p>
                </div>
              ))}
            </fieldset>
            <p className="muted">The role applies at once; no invitation is sent.</p>
            <p className="settings-form-actions">
              <button className="primary" type="submit" name="intent" value="add">
                Add collaborator
              </button>
            </p>
          </Form>
        </SettingsSection>
      ) : null}
      {admin ? (
        <SettingsSection id="remove-collaborator" title="Remove a collaborator by handle">
          {byHandleFailed && (
            <p id="remove-username-error" className="error" role="alert">
              {byHandleFailed.error}
            </p>
          )}
          <Form method="post" className="settings-inline-form">
            <input type="hidden" name="form" value="by-handle" />
            <label htmlFor="remove-username">Username to remove</label>
            <input
              id="remove-username"
              name="username"
              defaultValue={byHandleFailed?.username}
              aria-invalid={byHandleFailed ? true : undefined}
              aria-describedby={byHandleFailed ? "remove-username-error" : undefined}
              required
              autoComplete="off"
              spellCheck={false}
              maxLength={MAX_HANDLE_LENGTH}
            />
            <button className="danger" type="submit" name="intent" value="remove">
              Remove access
            </button>
          </Form>
        </SettingsSection>
      ) : (
        <p className="muted">Only the repository's administrators change who has access.</p>
      )}
    </SettingsShell>
  );
}
