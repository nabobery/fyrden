import { environmentName, MAX_ENVIRONMENT_BRANCH_POLICIES } from "@fyrden/domain";
import { Form, Link, redirect, useActionData } from "react-router";
import { ErrorSummary, FieldError, SavedNotice } from "../components/ci-settings-ui.js";
import { SettingsShell } from "../components/settings-shell.js";
import { apiGet, assertSameOrigin, readForm } from "../lib/api.server.js";
import { environmentPath, environmentsPath, listPath } from "../lib/ci-settings.js";
import {
  apiBase,
  environmentOf,
  loadShell,
  problemOf,
  readList,
  write,
} from "../lib/ci-settings.server.js";
import {
  type Environment,
  POLICIES,
  type PolicyChoice,
  policyBody,
  policyOf,
} from "../lib/environments.js";
import type { Route } from "./+types/ci.environment";

interface BranchPolicy {
  readonly id: number;
  readonly name: string;
  readonly type: "branch" | "tag";
}

export function meta({ params, loaderData }: Route.MetaArgs): Route.MetaDescriptors {
  const name = loaderData?.environment.name ?? params.environment;
  return [{ title: `${name} · ${params.owner}/${params.repo} · Fyrden` }];
}

const envApi = (owner: string, repo: string, name: string) =>
  `${apiBase({ kind: "repository", owner, repo })}/environments/${encodeURIComponent(name)}`;

export async function loader({ request, context, params }: Route.LoaderArgs) {
  const shell = await loadShell(context, request, {
    kind: "repository",
    owner: params.owner,
    repo: params.repo,
  });
  const base = envApi(params.owner, params.repo, environmentOf(request));
  const environment = await apiGet<Environment>(context, request, base);
  const patterns =
    policyOf(environment) === "custom"
      ? (
          await readList<{ branch_policies: readonly BranchPolicy[] }>(
            context,
            request,
            `${base}/deployment-branch-policies`,
            MAX_ENVIRONMENT_BRANCH_POLICIES,
            1,
          )
        ).branch_policies
      : [];
  return { shell, owner: params.owner, repo: params.repo, environment, patterns };
}

type Errors = {
  readonly policy?: string;
  readonly pattern?: string;
  readonly confirm?: string;
  readonly form?: string;
};
type Result = { readonly errors: Errors };

const MESSAGES: Readonly<Record<string, Errors>> = {
  branch_policy_exists: { pattern: "The environment has that pattern for that type already." },
  too_many_branch_policies: { pattern: "An environment has at most 100 patterns." },
  invalid_branch_policy_name: {
    pattern: "Use 1 to 255 characters and no control characters.",
  },
  branch_policies_not_custom: {
    form: 'Choose "Selected branches and tags" first.',
  },
  repo_transferring: { form: "The repository is being transferred. Try again when it ends." },
};

const isPolicy = (v: unknown): v is PolicyChoice =>
  v === "all" || v === "protected" || v === "custom";

export async function action({ request, context, params }: Route.ActionArgs) {
  assertSameOrigin(request);
  const form = await readForm(request);
  const name = environmentOf(request);
  const base = envApi(params.owner, params.repo, name);
  const here = environmentPath(params.owner, params.repo, name);
  const failed = (problem: { code?: string; detail?: string }): Result => ({
    errors: (problem.code && MESSAGES[problem.code]) || {
      form: problem.detail ?? "The change was not made.",
    },
  });
  switch (form.get("intent")) {
    case "policy": {
      const choice = form.get("policy");
      if (!isPolicy(choice))
        return { errors: { policy: "Choose who may deploy." } } satisfies Result;
      const problem = problemOf(
        await write(context, request, "PUT", base, {
          deployment_branch_policy: policyBody(choice),
        }),
        request,
      );
      if (problem) return failed(problem);
      return redirect(`${here}?saved=${encodeURIComponent(name)}`);
    }
    case "add-pattern": {
      const pattern = String(form.get("pattern") ?? "");
      const type = form.get("type") === "tag" ? "tag" : "branch";
      if (pattern === "") return { errors: { pattern: "Write a name pattern." } } satisfies Result;
      const problem = problemOf(
        await write(context, request, "POST", `${base}/deployment-branch-policies`, {
          name: pattern,
          type,
        }),
        request,
      );
      if (problem) return failed(problem);
      return redirect(`${here}?saved=${encodeURIComponent(name)}`);
    }
    case "remove-pattern": {
      const id = Number(form.get("id"));
      if (!Number.isSafeInteger(id) || id < 1)
        return { errors: { form: "That pattern no longer exists." } } satisfies Result;
      const problem = problemOf(
        await write(context, request, "DELETE", `${base}/deployment-branch-policies/${id}`),
        request,
      );
      if (problem) return failed(problem);
      return redirect(`${here}?saved=${encodeURIComponent(name)}`);
    }
    case "delete": {
      // Names are one environment whatever their case, as the API keys them.
      const typed = environmentName(String(form.get("confirm") ?? ""));
      if (typed === undefined || typed.key !== environmentName(name)?.key)
        return { errors: { confirm: `Type ${name} to delete it.` } } satisfies Result;
      const problem = problemOf(await write(context, request, "DELETE", base), request);
      if (problem) return failed(problem);
      return redirect(
        `${environmentsPath(params.owner, params.repo)}?deleted=${encodeURIComponent(name)}`,
      );
    }
  }
  return { errors: { form: "Choose what to change." } } satisfies Result;
}

export default function EnvironmentPage({ loaderData }: Route.ComponentProps) {
  const result: Result | undefined = useActionData<typeof action>();
  const errors: Errors = result?.errors ?? {};
  const { shell, owner, repo, environment, patterns } = loaderData;
  const policy = policyOf(environment);
  // Explicit: a form's default action is built from the route's params, which a name holding `/`
  // reaches decoded twice and is encoded twice again (`eu%252Fprod`).
  const here = environmentPath(owner, repo, environment.name);
  const scope = { kind: "environment", owner, repo, environment: environment.name } as const;
  return (
    <SettingsShell scope={shell} active="environments">
      <section className="panel" aria-labelledby="environment">
        <h2 id="environment">Environment {environment.name}</h2>
        <p>
          <Link to={environmentsPath(owner, repo)}>All environments</Link>
        </p>
        <SavedNotice noun="environment" />
        <ErrorSummary errors={errors} />
        <p>
          <Link to={listPath(scope, "secret")}>Secrets</Link> ·{" "}
          <Link to={listPath(scope, "variable")}>Variables</Link>
        </p>
        <p className="muted">
          Its secrets and variables take the place of the repository's and the organization's of the
          same name, in jobs that name it. A job whose branch or tag may not deploy here fails
          before any runner is given it. Anyone who can push a branch or tag allowed here gets these
          secrets in a job of their workflow: protect those refs with rulesets.
        </p>
      </section>
      <section className="panel" aria-labelledby="policy">
        <h2 id="policy">Who may deploy</h2>
        <Form method="post" action={here}>
          <input type="hidden" name="intent" value="policy" />
          <fieldset aria-describedby={errors.policy ? "policy-error" : undefined}>
            <legend>Deployment branches and tags</legend>
            {POLICIES.map((p) => (
              <div key={p.value}>
                <input
                  type="radio"
                  id={`policy-${p.value}`}
                  name="policy"
                  value={p.value}
                  defaultChecked={p.value === policy}
                  aria-describedby={`policy-${p.value}-hint`}
                />
                <label htmlFor={`policy-${p.value}`}>{p.label}</label>
                <p className="muted" id={`policy-${p.value}-hint`}>
                  {p.hint}
                </p>
              </div>
            ))}
          </fieldset>
          <FieldError id="policy-error" message={errors.policy} />
          {policy === "custom" && patterns.length > 0 && (
            <p className="muted" id="policy-loses-patterns">
              Choosing another policy deletes its{" "}
              {patterns.length === 1 ? "1 pattern" : `${patterns.length} patterns`}: choosing
              selected branches and tags again starts with none, and no ref may deploy until some
              are added.
            </p>
          )}
          <button type="submit">Save</button>
        </Form>
      </section>
      {policy === "custom" && (
        <section className="panel" aria-labelledby="patterns">
          <h2 id="patterns">Name patterns</h2>
          <p className="muted">
            Over the branch or tag name: <code>*</code> and <code>?</code> never match{" "}
            <code>/</code>; <code>**/</code> matches whole segments. With none, no ref may deploy.
          </p>
          {patterns.length === 0 ? (
            <p className="muted">No patterns.</p>
          ) : (
            <table>
              <thead>
                <tr>
                  <th scope="col">Pattern</th>
                  <th scope="col">Type</th>
                  <th scope="col">
                    <span className="visually-hidden">Remove</span>
                  </th>
                </tr>
              </thead>
              <tbody>
                {patterns.map((p) => (
                  <tr key={p.id}>
                    <td>
                      <code>{p.name}</code>
                    </td>
                    <td>{p.type}</td>
                    <td>
                      <Form method="post" action={here}>
                        <input type="hidden" name="intent" value="remove-pattern" />
                        <input type="hidden" name="id" value={p.id} />
                        <button type="submit" aria-label={`Remove ${p.type} pattern ${p.name}`}>
                          Remove
                        </button>
                      </Form>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
          <Form method="post" action={here}>
            <input type="hidden" name="intent" value="add-pattern" />
            <label htmlFor="pattern">Pattern</label>
            <input
              id="pattern"
              name="pattern"
              required
              aria-invalid={errors.pattern ? true : undefined}
              aria-describedby={errors.pattern ? "pattern-error" : undefined}
            />
            <FieldError id="pattern-error" message={errors.pattern} />
            <label htmlFor="type">Type</label>
            <select id="type" name="type" defaultValue="branch">
              <option value="branch">Branch</option>
              <option value="tag">Tag</option>
            </select>
            <button type="submit">Add pattern</button>
          </Form>
        </section>
      )}
      <section className="panel" aria-labelledby="delete">
        <h2 id="delete">Delete the environment</h2>
        <p className="muted">
          Deletes its secrets, variables and patterns at once. A job already admitted to it fails
          before a runner is given it; a job of a trusted run admitted later, a waiting one
          included, makes it again, empty, letting every ref deploy.
        </p>
        <Form method="post" action={here}>
          <input type="hidden" name="intent" value="delete" />
          <label htmlFor="confirm">Type {environment.name} to confirm</label>
          <input
            id="confirm"
            name="confirm"
            autoComplete="off"
            aria-invalid={errors.confirm ? true : undefined}
            aria-describedby={errors.confirm ? "confirm-error" : undefined}
          />
          <FieldError id="confirm-error" message={errors.confirm} />
          <button type="submit" className="danger">
            Delete environment
          </button>
        </Form>
      </section>
    </SettingsShell>
  );
}
