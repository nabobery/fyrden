import { environmentName } from "@fyrden/domain";
import { Form, Link, redirect, useActionData } from "react-router";
import { ErrorSummary, FieldError, SavedNotice, WhenIso } from "../components/ci-settings-ui.js";
import { Pager } from "../components/pager.js";
import { SettingsShell } from "../components/settings-shell.js";
import { assertSameOrigin, readForm } from "../lib/api.server.js";
import { environmentPath } from "../lib/ci-settings.js";
import {
  apiBase,
  loadShell,
  numberedPages,
  pageNumber,
  problemOf,
  readList,
  write,
} from "../lib/ci-settings.server.js";
import { type Environment, POLICIES, policyOf } from "../lib/environments.js";
import type { Route } from "./+types/ci.environments";

const PER_PAGE = 100;
const NAME_RULE =
  "Use 1 to 255 characters, no control characters, no spaces at either end, and not . or ..";

interface EnvironmentList {
  readonly total_count: number;
  readonly environments: readonly Environment[];
}

export function meta({ params }: Route.MetaArgs): Route.MetaDescriptors {
  return [{ title: `Environments · ${params.owner}/${params.repo} · Fyrden` }];
}

export async function loader({ request, context, params }: Route.LoaderArgs) {
  const scope = { kind: "repository", owner: params.owner, repo: params.repo } as const;
  const shell = await loadShell(context, request, scope);
  const page = pageNumber(request, "page");
  const list = await readList<EnvironmentList>(
    context,
    request,
    `${apiBase(scope)}/environments`,
    PER_PAGE,
    page,
  );
  return {
    shell,
    owner: params.owner,
    repo: params.repo,
    environments: list.environments,
    total: list.total_count,
    pages: numberedPages(request, "page", page, PER_PAGE, list.total_count),
  };
}

type Result = { readonly errors: { readonly name?: string; readonly form?: string } };

export async function action({ request, context, params }: Route.ActionArgs) {
  assertSameOrigin(request);
  const scope = { kind: "repository", owner: params.owner, repo: params.repo } as const;
  const form = await readForm(request);
  const given = String(form.get("name") ?? "");
  if (given.trim() === "") return { errors: { name: "Name the environment." } } satisfies Result;
  // Checked before any call: `.` or `..` in the API's path would name another resource.
  const name = environmentName(given)?.name;
  if (name === undefined) return { errors: { name: NAME_RULE } } satisfies Result;
  const problem = problemOf(
    await write(
      context,
      request,
      "PUT",
      `${apiBase(scope)}/environments/${encodeURIComponent(name)}`,
      {},
    ),
    request,
  );
  if (problem?.code === "invalid_environment_name")
    return { errors: { name: NAME_RULE } } satisfies Result;
  if (problem?.code === "too_many_environments")
    return { errors: { form: "A repository has at most 100 environments." } } satisfies Result;
  if (problem)
    return {
      errors: { form: problem.detail ?? "The environment could not be made." },
    } satisfies Result;
  return redirect(
    `${environmentPath(params.owner, params.repo, name)}?created=${encodeURIComponent(name)}`,
  );
}

export default function Environments({ loaderData }: Route.ComponentProps) {
  const result: Result | undefined = useActionData<typeof action>();
  const errors = result?.errors ?? {};
  const { shell, owner, repo, environments, total, pages } = loaderData;
  return (
    <SettingsShell scope={shell} active="environments">
      <section className="panel" aria-labelledby="environments">
        <h2 id="environments">Environments</h2>
        <p className="muted">
          A job names one with <code>environment:</code>. An environment has its own secrets and
          variables, and decides which branches and tags may deploy to it. A workflow that names one
          that does not exist makes it, letting every ref deploy.
        </p>
        <SavedNotice noun="environment" />
        {environments.length === 0 ? (
          <p className="muted">No environments.</p>
        ) : (
          <table>
            <thead>
              <tr>
                <th scope="col">Name</th>
                <th scope="col">Who may deploy</th>
                <th scope="col">Updated</th>
              </tr>
            </thead>
            <tbody>
              {environments.map((e) => (
                <tr key={e.id}>
                  <td>
                    <Link to={environmentPath(owner, repo, e.name)}>{e.name}</Link>
                  </td>
                  <td>{POLICIES.find((p) => p.value === policyOf(e))?.label}</td>
                  <td>
                    <WhenIso at={e.updated_at} />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
        <p className="muted">{total === 1 ? "1 environment" : `${total} environments`}</p>
        <Pager links={pages} label="Environments" />
      </section>
      <section className="panel" aria-labelledby="new-environment">
        <h2 id="new-environment">New environment</h2>
        <ErrorSummary errors={errors} />
        <Form method="post">
          <label htmlFor="name">Name</label>
          <input
            id="name"
            name="name"
            required
            aria-invalid={errors.name ? true : undefined}
            aria-describedby={errors.name ? "name-error" : undefined}
          />
          <FieldError id="name-error" message={errors.name} />
          <button type="submit">Create environment</button>
        </Form>
      </section>
    </SettingsShell>
  );
}
