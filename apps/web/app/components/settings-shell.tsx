import type { ReactNode } from "react";
import { Link } from "react-router";
import type { Repo } from "../lib/types.js";
import { RepoHeader } from "./repo-header.js";
import "./settings-shell.css";

export type SettingsScope =
  | { readonly kind: "repository"; readonly repo: Repo }
  | { readonly kind: "organization"; readonly org: string };

interface SettingsEntry<S> {
  readonly key: string;
  readonly label: string;
  readonly path: (scope: S) => string;
  readonly visible: (scope: S) => boolean;
}

type RepositoryScope = Extract<SettingsScope, { kind: "repository" }>;
type OrganizationScope = Extract<SettingsScope, { kind: "organization" }>;

const repoBase = (s: RepositoryScope) => `/${s.repo.owner}/${s.repo.name}/settings`;
const orgBase = (s: OrganizationScope) => `/settings/orgs/${s.org}`;
const isAdmin = (s: RepositoryScope) => s.repo.permissions?.admin === true;

/**
 * A repository's settings pages; the API decides who may use each (rulesets and collaborators:
 * readers see them, admins change them; webhooks, Actions, secrets and variables: admins).
 */
export const REPO_SETTINGS: readonly SettingsEntry<RepositoryScope>[] = [
  { key: "general", label: "General", path: repoBase, visible: () => true },
  {
    key: "actions",
    label: "Actions",
    path: (s) => `${repoBase(s)}/actions`,
    visible: isAdmin,
  },
  {
    key: "secrets",
    label: "Secrets",
    path: (s) => `${repoBase(s)}/secrets/actions`,
    visible: isAdmin,
  },
  {
    key: "variables",
    label: "Variables",
    path: (s) => `${repoBase(s)}/variables/actions`,
    visible: isAdmin,
  },
  {
    key: "environments",
    label: "Environments",
    path: (s) => `${repoBase(s)}/environments`,
    visible: isAdmin,
  },
  {
    key: "rulesets",
    label: "Rulesets",
    path: (s) => `${repoBase(s)}/rules`,
    visible: () => true,
  },
  {
    key: "access",
    label: "Access",
    path: (s) => `${repoBase(s)}/access`,
    visible: () => true,
  },
  {
    key: "hooks",
    label: "Webhooks",
    path: (s) => `${repoBase(s)}/hooks`,
    visible: isAdmin,
  },
];

/** An organization's settings pages; only its owners reach them (the API answers 403 otherwise). */
export const ORG_SETTINGS: readonly SettingsEntry<OrganizationScope>[] = [
  {
    key: "actions",
    label: "Actions",
    path: (s) => `${orgBase(s)}/actions`,
    visible: () => true,
  },
  {
    key: "secrets",
    label: "Secrets",
    path: (s) => `${orgBase(s)}/secrets/actions`,
    visible: () => true,
  },
  {
    key: "variables",
    label: "Variables",
    path: (s) => `${orgBase(s)}/variables/actions`,
    visible: () => true,
  },
  {
    key: "runners",
    label: "Runners",
    path: (s) => `${orgBase(s)}/runners`,
    visible: () => true,
  },
];

export const ACCOUNT_SETTINGS = [
  { key: "agents", label: "Agents", path: "/settings/agents" },
  { key: "tokens", label: "Tokens", path: "/settings/tokens" },
  { key: "notifications", label: "Notifications", path: "/settings/notifications" },
  { key: "organizations", label: "Organizations", path: "/settings/organizations" },
] as const;

export type AccountPage = (typeof ACCOUNT_SETTINGS)[number]["key"];

function SettingsNav({
  label,
  links,
  active,
}: {
  label: string;
  links: readonly { key: string; label: string; to: string }[];
  active: string | null;
}) {
  return (
    <nav aria-label={label} className="settings-nav">
      {links.map((l) => (
        <Link key={l.key} to={l.to} aria-current={active === l.key ? "page" : undefined}>
          {l.label}
        </Link>
      ))}
    </nav>
  );
}

function entriesOf<S>(entries: readonly SettingsEntry<S>[], scope: S) {
  return entries
    .filter((e) => e.visible(scope))
    .map((e) => ({ key: e.key, label: e.label, to: e.path(scope) }));
}

export function SettingsShell({
  scope,
  active,
  children,
}: {
  scope: SettingsScope;
  active: string;
  children: ReactNode;
}) {
  return (
    <main>
      {scope.kind === "repository" ? (
        <RepoHeader repo={scope.repo} active="settings" />
      ) : (
        <div className="settings-org-head">
          <h1>{scope.org}</h1>
          <p className="muted">Organization settings</p>
        </div>
      )}
      <div className="settings-frame">
        {scope.kind === "repository" ? (
          <SettingsNav
            label="Repository settings"
            links={entriesOf(REPO_SETTINGS, scope)}
            active={active}
          />
        ) : (
          <SettingsNav
            label="Organization settings"
            links={entriesOf(ORG_SETTINGS, scope)}
            active={active}
          />
        )}
        <div className="settings-content">{children}</div>
      </div>
    </main>
  );
}

export function AccountSettings({
  active,
  children,
}: {
  active: AccountPage | null;
  children: ReactNode;
}) {
  return (
    <div className="settings-frame settings-account">
      <SettingsNav
        label="Account settings"
        links={ACCOUNT_SETTINGS.map((s) => ({ key: s.key, label: s.label, to: s.path }))}
        active={active}
      />
      <main className="settings-content">{children}</main>
    </div>
  );
}

export function SettingsSection({
  id,
  title,
  actions,
  tone,
  children,
}: {
  id: string;
  title: ReactNode;
  actions?: ReactNode;
  tone?: "danger";
  children: ReactNode;
}) {
  return (
    <section className="settings-section" data-tone={tone} aria-labelledby={id}>
      <div className="settings-section-head">
        <h2 id={id}>{title}</h2>
        {actions && <div className="settings-section-actions">{actions}</div>}
      </div>
      {children}
    </section>
  );
}
