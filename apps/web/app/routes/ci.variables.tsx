import { Link } from "react-router";
import { SavedNotice, WhenIso } from "../components/ci-settings-ui.js";
import { Pager } from "../components/pager.js";
import { RuledList, RuledRow } from "../components/ruled-list.js";
import { SettingsSection, SettingsShell } from "../components/settings-shell.js";
import { editPath, environmentPath, listPath, scopeLabel, scopeOf } from "../lib/ci-settings.js";
import {
  apiBase,
  ciPath,
  loadShell,
  numberedPages,
  pageNumber,
  readList,
  scopeFor,
  shortValue,
} from "../lib/ci-settings.server.js";
import type { Route } from "./+types/ci.variables";
import "./ci.variables.css";

interface Variable {
  readonly name: string;
  readonly value: string;
  readonly created_at: string;
  readonly updated_at: string;
  readonly visibility?: "all" | "private" | "selected";
}
interface VariableList {
  readonly total_count: number;
  readonly variables: readonly Variable[];
}

/**
 * Variables a page reads, so that what one page parses stays within the list
 * bound (`LIST_MAX_BYTES`, 2 MiB) even at worst: a 48 KiB value of control
 * characters is 294,912 bytes of JSON (each escaped as `\u00XX`), so six such
 * values fit, and a page that reads two lists reads three of each.
 */
const PER_PAGE_ONE_LIST = 6;
const PER_PAGE_TWO_LISTS = 3;

export function meta({ params, loaderData }: Route.MetaArgs): Route.MetaDescriptors {
  const scope = loaderData?.scope ?? scopeOf(params);
  const where = scopeLabel(scope);
  return [{ title: `Variables · ${where} · Fyrden` }];
}

const shown = (variables: readonly Variable[]) =>
  variables.map((v) => ({ ...v, value: shortValue(v.value) }));

export async function loader({ request, context, params }: Route.LoaderArgs) {
  const scope = scopeFor(request, params);
  const shell = await loadShell(context, request, scope);
  const inheritsFromOrg =
    scope.kind === "repository" &&
    shell.kind === "repository" &&
    shell.repo.owner_type === "Organization";
  const perPage = inheritsFromOrg ? PER_PAGE_TWO_LISTS : PER_PAGE_ONE_LIST;
  const page = pageNumber(request, "page");
  const own = await readList<VariableList>(
    context,
    request,
    ciPath(scope, "variable"),
    perPage,
    page,
  );
  let inherited: {
    variables: ReturnType<typeof shown>;
    total: number;
    pages: ReturnType<typeof numberedPages>;
  } | null = null;
  if (inheritsFromOrg) {
    const orgPage = pageNumber(request, "org_page");
    const list = await readList<VariableList>(
      context,
      request,
      `${apiBase(scope)}/actions/organization-variables`,
      perPage,
      orgPage,
    );
    inherited = {
      variables: shown(list.variables),
      total: list.total_count,
      pages: numberedPages(request, "org_page", orgPage, perPage, list.total_count),
    };
  }
  return {
    shell,
    scope,
    variables: shown(own.variables),
    total: own.total_count,
    pages: numberedPages(request, "page", page, perPage, own.total_count),
    inherited,
  };
}

function VariableList({
  label,
  variables,
  linkTo,
  visibility,
}: {
  label: string;
  variables: readonly Variable[];
  linkTo: ((name: string) => string) | null;
  visibility: boolean;
}) {
  return (
    <RuledList label={label}>
      {variables.map((v) => (
        <RuledRow
          key={v.name}
          meta={
            <>
              Updated <WhenIso at={v.updated_at} />
            </>
          }
        >
          {linkTo ? (
            <Link className="settings-row-name" to={linkTo(v.name)}>
              <code>{v.name}</code>
            </Link>
          ) : (
            <code className="settings-row-name">{v.name}</code>
          )}
          <span className="settings-row-facts">
            {v.value === "" ? (
              <span>Empty value</span>
            ) : (
              <span>
                Value: <code className="ci-value">{v.value}</code>
              </span>
            )}
            {visibility && <span>Repository access: {v.visibility}</span>}
          </span>
        </RuledRow>
      ))}
    </RuledList>
  );
}

export default function Variables({ loaderData }: Route.ComponentProps) {
  const { shell, scope, variables, total, pages, inherited } = loaderData;
  return (
    <SettingsShell
      scope={shell}
      active={scope.kind === "environment" ? "environments" : "variables"}
    >
      <SettingsSection
        id="variables"
        title={
          scope.kind === "environment"
            ? `Environment variables: ${scope.environment}`
            : "Actions variables"
        }
        actions={
          <>
            {scope.kind === "environment" && (
              <Link to={environmentPath(scope.owner, scope.repo, scope.environment)}>
                Back to the environment
              </Link>
            )}
            <Link className="button" to={`${listPath(scope, "variable")}/new`}>
              New variable
            </Link>
          </>
        }
      >
        <p className="muted">
          Workflows read them as <code>vars.NAME</code>. Values are readable and not masked in logs:
          keep credentials in secrets.
        </p>
        <SavedNotice noun="variable" />
        {variables.length === 0 ? (
          <p className="muted">No variables.</p>
        ) : (
          <VariableList
            label="Variables"
            variables={variables}
            linkTo={(name) => editPath(scope, "variable", name)}
            visibility={scope.kind === "organization"}
          />
        )}
        <p className="muted">{total === 1 ? "1 variable" : `${total} variables`}</p>
        <Pager links={pages} label="Variables" />
      </SettingsSection>
      {inherited && shell.kind === "repository" && (
        <SettingsSection id="org-variables" title="Organization variables">
          <p className="muted">
            The variables of {shell.repo.owner} that reach this repository. A repository variable of
            the same name takes their place.
          </p>
          {inherited.variables.length === 0 ? (
            <p className="muted">None.</p>
          ) : (
            <VariableList
              label="Organization variables"
              variables={inherited.variables}
              linkTo={null}
              visibility={false}
            />
          )}
          <Pager links={inherited.pages} label="Organization variables" />
        </SettingsSection>
      )}
    </SettingsShell>
  );
}
