import { Link } from "react-router";
import { SavedNotice, WhenIso } from "../components/ci-settings-ui.js";
import { Pager } from "../components/pager.js";
import { RuledList, RuledRow } from "../components/ruled-list.js";
import { SettingsSection, SettingsShell } from "../components/settings-shell.js";
import { apiCall } from "../lib/api.server.js";
import { editPath, environmentPath, listPath, scopeLabel, scopeOf } from "../lib/ci-settings.js";
import {
  apiBase,
  ciPath,
  loadShell,
  numberedPages,
  pageNumber,
  readList,
  scopeFor,
} from "../lib/ci-settings.server.js";
import type { Route } from "./+types/ci.secrets";

interface Secret {
  readonly name: string;
  readonly created_at: string;
  readonly updated_at: string;
  readonly unreadable?: boolean;
  readonly visibility?: "all" | "private" | "selected";
}
interface SecretList {
  readonly total_count: number;
  readonly secrets: readonly Secret[];
}

/** Secrets carry no values, so a page holds the API's most. */
const PER_PAGE = 100;

export function meta({ params, loaderData }: Route.MetaArgs): Route.MetaDescriptors {
  const scope = loaderData?.scope ?? scopeOf(params);
  const where = scopeLabel(scope);
  return [{ title: `Secrets · ${where} · Fyrden` }];
}

export async function loader({ request, context, params }: Route.LoaderArgs) {
  const scope = scopeFor(request, params);
  const shell = await loadShell(context, request, scope);
  const page = pageNumber(request, "page");
  const own = await readList<SecretList>(context, request, ciPath(scope, "secret"), PER_PAGE, page);
  let inherited: {
    secrets: readonly Secret[];
    total: number;
    pages: ReturnType<typeof numberedPages>;
  } | null = null;
  let manageOrg = false;
  if (
    scope.kind === "repository" &&
    shell.kind === "repository" &&
    shell.repo.owner_type === "Organization"
  ) {
    const orgPage = pageNumber(request, "org_page");
    const list = await readList<SecretList>(
      context,
      request,
      `${apiBase(scope)}/actions/organization-secrets`,
      PER_PAGE,
      orgPage,
    );
    inherited = {
      secrets: list.secrets,
      total: list.total_count,
      pages: numberedPages(request, "org_page", orgPage, PER_PAGE, list.total_count),
    };
    // Its owners alone may read the organization's own list: the link shows only for them.
    const probe = await apiCall(
      context,
      request,
      "GET",
      `/orgs/${encodeURIComponent(shell.repo.owner)}/actions/secrets?per_page=1`,
    );
    manageOrg = probe.status === 200;
  }
  return {
    shell,
    scope,
    secrets: own.secrets,
    total: own.total_count,
    pages: numberedPages(request, "page", page, PER_PAGE, own.total_count),
    inherited,
    manageOrg,
  };
}

export default function Secrets({ loaderData }: Route.ComponentProps) {
  const { shell, scope, secrets, total, pages, inherited, manageOrg } = loaderData;
  const org = shell.kind === "repository" ? shell.repo.owner : null;
  const orgScope = org === null ? null : ({ kind: "organization", org } as const);
  return (
    <SettingsShell scope={shell} active={scope.kind === "environment" ? "environments" : "secrets"}>
      <SettingsSection
        id="secrets"
        title={
          scope.kind === "environment"
            ? `Environment secrets: ${scope.environment}`
            : "Actions secrets"
        }
        actions={
          <>
            {scope.kind === "environment" && (
              <Link to={environmentPath(scope.owner, scope.repo, scope.environment)}>
                Back to the environment
              </Link>
            )}
            <Link className="button" to={`${listPath(scope, "secret")}/new`}>
              New secret
            </Link>
          </>
        }
      >
        <p className="muted">
          Workflows read them as <code>secrets.NAME</code>. A value cannot be shown again once
          saved; logs mask it.
        </p>
        <SavedNotice noun="secret" />
        {secrets.length === 0 ? (
          <p className="muted">No secrets.</p>
        ) : (
          <RuledList label="Secrets">
            {secrets.map((s) => (
              <RuledRow
                key={s.name}
                meta={
                  <>
                    Updated <WhenIso at={s.updated_at} />
                  </>
                }
              >
                <Link className="settings-row-name" to={editPath(scope, "secret", s.name)}>
                  <code>{s.name}</code>
                </Link>{" "}
                {s.unreadable && <span className="badge">Unreadable: set it again</span>}
                {scope.kind === "organization" && (
                  <span className="settings-row-facts">Repository access: {s.visibility}</span>
                )}
              </RuledRow>
            ))}
          </RuledList>
        )}
        <p className="muted">{total === 1 ? "1 secret" : `${total} secrets`}</p>
        <Pager links={pages} label="Secrets" />
      </SettingsSection>
      {inherited && orgScope && (
        <SettingsSection
          id="org-secrets"
          title="Organization secrets"
          actions={
            manageOrg && <Link to={listPath(orgScope, "secret")}>Manage organization secrets</Link>
          }
        >
          <p className="muted">
            The secrets of {orgScope.org} that reach this repository. A repository secret of the
            same name takes their place.
            {!manageOrg && " Only the organization's owners change them."}
          </p>
          {inherited.secrets.length === 0 ? (
            <p className="muted">None.</p>
          ) : (
            <RuledList label="Organization secrets">
              {inherited.secrets.map((s) => (
                <RuledRow
                  key={s.name}
                  meta={
                    <>
                      Updated <WhenIso at={s.updated_at} />
                    </>
                  }
                >
                  <code className="settings-row-name">{s.name}</code>{" "}
                  {s.unreadable &&
                    (manageOrg ? (
                      <Link className="badge" to={editPath(orgScope, "secret", s.name)}>
                        Unreadable: set it again
                      </Link>
                    ) : (
                      <span className="badge">
                        Unreadable: an organization owner has to set it again
                      </span>
                    ))}
                </RuledRow>
              ))}
            </RuledList>
          )}
          <Pager links={inherited.pages} label="Organization secrets" />
        </SettingsSection>
      )}
    </SettingsShell>
  );
}
