import type { createGrant, Output } from "@fyrden/api-contract";
import { PERMISSIONS, type Permission } from "@fyrden/domain";
import { useEffect, useState } from "react";
import { Form, Link, redirect, useActionData } from "react-router";
import { CONNECT_AGENT_PATH } from "../components/connect-agent-sheet.js";
import { AgentIcon, AlertTriangleIcon, ChevronRightIcon } from "../components/icons.js";
import { Identity } from "../components/identity.js";
import { Message } from "../components/message.js";
import { Pager } from "../components/pager.js";
import { RuledList, RuledRow } from "../components/ruled-list.js";
import { SecretValue } from "../components/secret-value.js";
import { AccountSettings, SettingsSection } from "../components/settings-shell.js";
import { StatusBadge } from "../components/status-badge.js";
import {
  apiCall,
  apiGet,
  assertSameOrigin,
  readForm,
  signedInUser,
  signInUrl,
} from "../lib/api.server.js";
import { pageLinks, pageQuery } from "../lib/pages.js";
import type { ReposPage } from "../lib/types.js";
import type { Route } from "./+types/settings.agents";
import "./settings.css";

export function meta(): Route.MetaDescriptors {
  return [{ title: "Agents · Fyrden" }];
}

interface Agent {
  id: string;
  handle: string;
  owner: string;
  disabled: boolean;
}
interface Grant {
  id: string;
  grantor: string;
  agent: string;
  parent_id: string | null;
  scopes: string[];
  expires_at: number;
  revoked_at: number | null;
  depth: number;
  repositories: string[] | null;
}

const REPOSITORY_NAME = /^[^/\s]+\/[^/\s]+$/;
const MAX_GRANT_REPOSITORIES = 100;
const MAX_GRANT_DAYS = 365;
const EXPIRY_PRESETS = ["7", "30", "90"] as const;
const DEFAULT_EXPIRY = "30";

interface ScopeGroup {
  readonly key: string;
  readonly title: string;
  readonly risk: string;
  readonly scopes: readonly Permission[];
}

const SCOPE_GROUPS: readonly ScopeGroup[] = [
  {
    key: "read",
    title: "Read",
    risk: "Reads code, pull requests, issues and CI runs. Changes nothing.",
    scopes: [
      "metadata:read",
      "contents:read",
      "pull_requests:read",
      "issues:read",
      "statuses:read",
      "actions:read",
    ],
  },
  {
    key: "write",
    title: "Write",
    risk: "Changes your repositories for you, within what branch rules allow.",
    scopes: [
      "contents:write",
      "pull_requests:write",
      "issues:write",
      "statuses:write",
      "actions:write",
      "repos:create",
    ],
  },
  {
    key: "admin",
    title: "Admin",
    risk: "Changes settings, access and webhooks, and can delete or transfer a repository.",
    scopes: [
      "administration:read",
      "administration:write",
      "repository_hooks:read",
      "repository_hooks:write",
    ],
  },
];

const SCOPE_WARNINGS: Partial<Record<Permission, string>> = {
  "contents:write": "Includes merging pull requests, as well as pushing.",
};

const SCOPE_NOTES: Partial<Record<Permission, string>> = {
  "repos:create":
    "Only with every repository you can reach: a grant limited to some cannot create one.",
};

function grantDays(form: FormData): { days: number } | { error: string } {
  const preset = String(form.get("expiry") ?? "");
  if ((EXPIRY_PRESETS as readonly string[]).includes(preset)) return { days: Number(preset) };
  const typed = String(form.get("days") ?? DEFAULT_EXPIRY).trim();
  const days = /^[0-9]{1,3}$/.test(typed) ? Number(typed) : Number.NaN;
  return days >= 1 && days <= MAX_GRANT_DAYS
    ? { days }
    : { error: `A grant lasts 1 to ${MAX_GRANT_DAYS} whole days: pick a length or write one.` };
}

type GrantReach = { repositories?: string[] } | { error: string };

function grantReach(form: FormData): GrantReach {
  const reach = form.get("reach");
  if (reach === "all") return {};
  if (reach !== "selected") return { error: "Choose which repositories the grant covers." };
  const names = [
    ...form.getAll("repository").map(String),
    ...String(form.get("repositories") ?? "").split(/\s+/),
  ].filter(Boolean);
  if (names.length === 0) return { error: "Name at least one repository, as owner/name." };
  const malformed = names.find((name) => !REPOSITORY_NAME.test(name));
  if (malformed) return { error: `${malformed} is not a repository name: write owner/name.` };
  const byKey = new Map<string, string>();
  for (const name of names) if (!byKey.has(name.toLowerCase())) byKey.set(name.toLowerCase(), name);
  const repositories = [...byKey.values()];
  if (repositories.length > MAX_GRANT_REPOSITORIES) {
    return {
      error: `A grant names ${MAX_GRANT_REPOSITORIES} repositories at most; this one names ${repositories.length}.`,
    };
  }
  return { repositories };
}

function typedGrant(form: FormData) {
  return {
    agent: String(form.get("agent") ?? ""),
    scopes: form.getAll("scopes").map(String),
    reach: String(form.get("reach") ?? ""),
    picked: form.getAll("repository").map(String),
    repositories: String(form.get("repositories") ?? ""),
    expiry: String(form.get("expiry") ?? ""),
    days: String(form.get("days") ?? ""),
  };
}

function reachOf(repositories: readonly string[] | null): string {
  if (repositories === null) return "every repository you can reach";
  return repositories.length === 1 ? "1 repository" : `${repositories.length} repositories`;
}

export async function loader({ request, context }: Route.LoaderArgs) {
  const viewer = await signedInUser(context, request);
  if (!viewer) throw redirect(signInUrl(request));
  const url = new URL(request.url);
  type Page<K extends string, T> = Record<K, T[]> & { next_cursor: string | null };
  const [agentPage, grantPage, repoAnswer] = await Promise.all([
    apiGet<Page<"agents", Agent>>(context, request, `/agents?${pageQuery(url, "agents")}`),
    apiGet<Page<"grants", Grant>>(context, request, `/grants?${pageQuery(url, "grants")}`),
    apiCall<ReposPage>(
      context,
      request,
      "GET",
      `/user/repos?per_page=${MAX_GRANT_REPOSITORIES}`,
    ).catch(() => null),
  ]);
  if (repoAnswer?.status === 401) throw redirect(signInUrl(request));
  const repoPage = repoAnswer?.status === 200 ? repoAnswer.body : null;
  const asked = url.searchParams.get("repository")?.trim() ?? "";
  return {
    viewer: viewer.handle,
    agents: agentPage.agents,
    grants: grantPage.grants,
    repositories: repoPage?.repos.map((r) => r.full_name) ?? [],
    moreRepositories: repoPage !== null && repoPage.next_cursor !== null,
    repositoriesUnlisted: repoPage === null,
    askedRepository: REPOSITORY_NAME.test(asked) ? asked : null,
    agentPages: pageLinks(url, "agents", agentPage.next_cursor),
    grantPages: pageLinks(url, "grants", grantPage.next_cursor),
  };
}

export async function action({ request, context }: Route.ActionArgs) {
  assertSameOrigin(request);
  const form = await readForm(request);
  const intent = form.get("intent");
  const fail = (body: unknown, fallback: string) => ({
    error: (body as { detail?: string } | null)?.detail ?? fallback,
  });
  if (intent === "create-agent") {
    const made = await apiCall(context, request, "POST", "/agents", {
      handle: String(form.get("handle") ?? ""),
    });
    return made.status === 201
      ? { done: "Agent created." }
      : fail(made.body, "The agent was not created.");
  }
  if (intent === "disable-agent") {
    const disabled = await apiCall(
      context,
      request,
      "DELETE",
      `/agents/${encodeURIComponent(String(form.get("agent")))}`,
    );
    return disabled.status === 200
      ? { done: "Agent disabled." }
      : fail(disabled.body, "The agent was not disabled.");
  }
  if (intent === "agent-token") {
    const made = await apiCall<{ token: string }>(
      context,
      request,
      "POST",
      `/agents/${encodeURIComponent(String(form.get("agent")))}/tokens`,
      { type: "pat" },
    );
    return made.status === 201
      ? { token: made.body.token }
      : fail(made.body, "The token was not created.");
  }
  if (intent === "grant") {
    const submitted = typedGrant(form);
    const reach = grantReach(form);
    if ("error" in reach) return { error: reach.error, submittedGrant: submitted };
    const lifetime = grantDays(form);
    if ("error" in lifetime) return { error: lifetime.error, submittedGrant: submitted };
    const made = await apiCall<Output<typeof createGrant>>(context, request, "POST", "/grants", {
      agent: submitted.agent,
      scopes: submitted.scopes,
      ...reach,
      expires_in_days: lifetime.days,
    });
    return made.status === 201
      ? { done: `Grant created for ${reachOf(made.body.repositories)}.` }
      : { ...fail(made.body, "The grant was not created."), submittedGrant: submitted };
  }
  if (intent === "revoke-grant") {
    const revoked = await apiCall(
      context,
      request,
      "DELETE",
      `/grants/${encodeURIComponent(String(form.get("grant")))}`,
    );
    return revoked.status === 200
      ? { done: "Grant revoked." }
      : fail(revoked.body, "The grant was not revoked.");
  }
  return { error: "Unknown request." };
}

type SubmittedGrant = ReturnType<typeof typedGrant>;

function DelegationChain({ grant, grants }: { grant: Grant; grants: readonly Grant[] }) {
  const parent =
    grant.parent_id === null ? undefined : grants.find((g) => g.id === grant.parent_id);
  return (
    <span className="grant-chain">
      <span className="visually-hidden">Acts for </span>
      <Identity kind="human" handle={grant.grantor} />
      <ChevronRightIcon className="grant-chain-arrow" />
      {grant.parent_id !== null && (
        <>
          {parent ? (
            <Identity kind="agent" handle={parent.agent} />
          ) : (
            <span className="muted">another agent</span>
          )}
          <ChevronRightIcon className="grant-chain-arrow" />
        </>
      )}
      <Identity kind="agent" handle={grant.agent} />
    </span>
  );
}

function ScopeCards({ submitted }: { submitted: SubmittedGrant | undefined }) {
  return (
    <fieldset className="grant-scopes">
      <legend>With</legend>
      {SCOPE_GROUPS.map((group) => (
        <div key={group.key} className="grant-scope-card" data-risk={group.key}>
          <p className="grant-scope-card-head">
            <strong>{group.title}</strong> <span className="muted">{group.risk}</span>
          </p>
          {group.scopes.map((scope) => {
            const id = `grant-${scope}`;
            const warning = SCOPE_WARNINGS[scope];
            const note = SCOPE_NOTES[scope];
            return (
              <div key={scope} className="grant-scope">
                <input
                  id={id}
                  type="checkbox"
                  name="scopes"
                  value={scope}
                  defaultChecked={submitted?.scopes.includes(scope)}
                  aria-describedby={`${id}-about`}
                />
                <label htmlFor={id}>
                  <code>{scope}</code>
                </label>
                <span id={`${id}-about`} className="grant-scope-about">
                  {PERMISSIONS[scope].summary}
                  {warning && (
                    <strong className="grant-scope-warning">
                      <AlertTriangleIcon /> {warning}
                    </strong>
                  )}
                  {note && <span className="grant-scope-note">{note}</span>}
                </span>
              </div>
            );
          })}
        </div>
      ))}
    </fieldset>
  );
}

function RepositoryPicker({
  repositories,
  more,
  chosen,
}: {
  repositories: readonly string[];
  more: boolean;
  chosen: ReadonlySet<string>;
}) {
  const [scripted, setScripted] = useState(false);
  const [filter, setFilter] = useState("");
  useEffect(() => setScripted(true), []);
  if (repositories.length === 0) return null;
  const wanted = filter.trim().toLowerCase();
  const shown = repositories.filter((name) => name.toLowerCase().includes(wanted));
  return (
    <div className="grant-repo-picker">
      {scripted && (
        <>
          <label htmlFor="grant-repo-filter" className="visually-hidden">
            Filter your repositories
          </label>
          <input
            id="grant-repo-filter"
            type="search"
            placeholder="Filter your repositories"
            value={filter}
            onChange={(event) => setFilter(event.currentTarget.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter") event.preventDefault();
            }}
          />
        </>
      )}
      <ul
        // biome-ignore lint/a11y/noRedundantRoles: Safari drops a markerless list's semantics (verified: https://developer.mozilla.org/en-US/docs/Web/CSS/list-style#accessibility).
        role="list"
        className="grant-repo-list"
        aria-label="Your repositories"
      >
        {repositories.map((name) => (
          <li key={name} hidden={!shown.includes(name)}>
            <input
              id={`grant-repo-${name}`}
              type="checkbox"
              name="repository"
              value={name}
              defaultChecked={chosen.has(name)}
            />{" "}
            <label htmlFor={`grant-repo-${name}`}>{name}</label>
          </li>
        ))}
      </ul>
      {shown.length === 0 && <p className="muted">No repository of yours matches.</p>}
      {more && (
        <p className="muted">
          These are your first {MAX_GRANT_REPOSITORIES} repositories: name any other below.
        </p>
      )}
    </div>
  );
}

function ExpiryChoice({ submitted }: { submitted: SubmittedGrant | undefined }) {
  const picked =
    submitted === undefined
      ? DEFAULT_EXPIRY
      : submitted.expiry || (submitted.days ? "custom" : DEFAULT_EXPIRY);
  return (
    <fieldset className="grant-expiry">
      <legend>For</legend>
      <div className="grant-expiry-presets">
        {[...EXPIRY_PRESETS, "custom"].map((value) => (
          <span key={value} className="grant-expiry-preset">
            <input
              id={`grant-expiry-${value}`}
              type="radio"
              name="expiry"
              value={value}
              defaultChecked={picked === value}
              onChange={(event) => {
                const days = event.currentTarget.form?.elements.namedItem("days");
                if (value !== "custom" && days instanceof HTMLInputElement) days.value = value;
              }}
            />{" "}
            <label htmlFor={`grant-expiry-${value}`}>
              {value === "custom" ? "Custom" : `${value} days`}
            </label>
          </span>
        ))}
      </div>
      <label htmlFor="grant-days">Custom length, in days</label>
      <input
        id="grant-days"
        name="days"
        inputMode="numeric"
        defaultValue={submitted ? submitted.days : DEFAULT_EXPIRY}
        aria-describedby="grant-days-hint"
        onInput={(event) => {
          const custom = event.currentTarget.form?.querySelector<HTMLInputElement>(
            'input[name="expiry"][value="custom"]',
          );
          if (custom) custom.checked = true;
        }}
      />
      <p id="grant-days-hint" className="muted">
        Used when Custom is picked, {MAX_GRANT_DAYS} at most.
      </p>
    </fieldset>
  );
}

export default function Agents({ loaderData }: Route.ComponentProps) {
  const result = useActionData<typeof action>();
  const {
    agents,
    grants,
    agentPages,
    grantPages,
    repositories,
    moreRepositories,
    askedRepository,
  } = loaderData;
  const submittedGrant = result && "submittedGrant" in result ? result.submittedGrant : undefined;
  const chosen = new Set(
    submittedGrant ? submittedGrant.picked : askedRepository ? [askedRepository] : [],
  );
  const unlistedPicks = submittedGrant?.picked.filter((name) => !repositories.includes(name)) ?? [];
  const typedRepositories = submittedGrant
    ? [...unlistedPicks, submittedGrant.repositories].filter(Boolean).join("\n")
    : askedRepository && !repositories.includes(askedRepository)
      ? askedRepository
      : undefined;
  return (
    <AccountSettings active="agents">
      <div className="agents-head">
        <h1>Agents</h1>
        <Link className="button primary agents-connect" to={CONNECT_AGENT_PATH}>
          <AgentIcon />
          Connect an agent
        </Link>
      </div>
      {result && "token" in result && (
        <Message tone="success">
          <h2>The agent's new token</h2>
          <p>
            Copy it now: it is not shown again. The agent trades it for delegated tokens at{" "}
            <code>/oauth/token</code>.
          </p>
          <SecretValue kind="token" value={result.token} />
        </Message>
      )}
      {result && "done" in result && <Message tone="success">{result.done}</Message>}
      {result && "error" in result && <Message tone="error">{result.error}</Message>}
      <SettingsSection id="your-agents" title="Your agents">
        {agents.length === 0 ? (
          <p className="muted">{agentPages.first ? "No more agents." : "No agents yet."}</p>
        ) : (
          <RuledList label="Agents">
            {agents.map((a) => (
              <RuledRow
                key={a.id}
                meta={
                  !a.disabled && (
                    <Form method="post" className="settings-row-actions">
                      <input type="hidden" name="agent" value={a.handle} />
                      <button type="submit" name="intent" value="agent-token">
                        New token
                      </button>
                      <button className="danger" type="submit" name="intent" value="disable-agent">
                        Disable
                      </button>
                    </Form>
                  )
                }
              >
                <span className="agent-line">
                  <Identity kind="agent" handle={a.handle} size="large" />
                  <StatusBadge tone={a.disabled ? "inactive" : "active"}>
                    {a.disabled ? "Disabled" : "Active"}
                  </StatusBadge>
                </span>
              </RuledRow>
            ))}
          </RuledList>
        )}
        <Pager links={agentPages} label="Agents" />
      </SettingsSection>
      <SettingsSection id="new-agent" title="New agent">
        <Form method="post" className="settings-inline-form">
          <label htmlFor="handle" className="visually-hidden">
            Handle
          </label>
          <input id="handle" name="handle" required placeholder="handle" />
          <button className="primary" type="submit" name="intent" value="create-agent">
            Create agent
          </button>
        </Form>
      </SettingsSection>
      <SettingsSection id="grants" title="Delegation grants">
        {grants.length === 0 ? (
          <p className="muted">
            {grantPages.first ? "No more grants." : "No grants: no agent acts for you."}
          </p>
        ) : (
          <RuledList label="Delegation grants">
            {grants.map((g) => (
              <RuledRow
                key={g.id}
                meta={
                  !g.revoked_at && (
                    <Form method="post" className="settings-row-actions">
                      <input type="hidden" name="grant" value={g.id} />
                      <button className="danger" type="submit" name="intent" value="revoke-grant">
                        Revoke
                      </button>
                    </Form>
                  )
                }
              >
                <DelegationChain grant={g} grants={grants} />
                <span className="settings-row-facts">
                  <span>
                    <span className="visually-hidden">Grant id: </span>
                    <code>{g.id}</code>
                  </span>
                  <span>
                    <span className="visually-hidden">Scopes: </span>
                    <code>{g.scopes.join(", ")}</code>
                  </span>
                  {g.repositories === null ? (
                    <span>{reachOf(null)}</span>
                  ) : (
                    <details className="grant-reach">
                      <summary>{reachOf(g.repositories)}</summary>
                      <ul
                        // biome-ignore lint/a11y/noRedundantRoles: Safari drops a markerless list's semantics (verified: https://developer.mozilla.org/en-US/docs/Web/CSS/list-style#accessibility).
                        role="list"
                        className="repository-ids"
                        aria-label="Repository ids"
                      >
                        {g.repositories.map((id) => (
                          <li key={id}>
                            <code>{id}</code>
                          </li>
                        ))}
                      </ul>
                    </details>
                  )}
                  {g.revoked_at ? (
                    <StatusBadge tone="inactive">Revoked</StatusBadge>
                  ) : (
                    <span>
                      Expires{" "}
                      <time dateTime={new Date(g.expires_at).toISOString()}>
                        {new Date(g.expires_at).toISOString().slice(0, 10)}
                      </time>
                    </span>
                  )}
                </span>
              </RuledRow>
            ))}
          </RuledList>
        )}
        <Pager links={grantPages} label="Grants" />
      </SettingsSection>
      <SettingsSection id="new-grant" title="Let an agent act for you">
        <Form method="post">
          <label htmlFor="grant-agent">Agent handle</label>
          <input id="grant-agent" name="agent" required defaultValue={submittedGrant?.agent} />
          <ScopeCards submitted={submittedGrant} />
          <fieldset className="choice-list">
            <legend>In</legend>
            <div>
              <input
                id="grant-reach-selected"
                type="radio"
                name="reach"
                value="selected"
                defaultChecked={submittedGrant?.reach !== "all"}
                required
              />{" "}
              <label htmlFor="grant-reach-selected">Only these repositories</label>
            </div>
            {loaderData.repositoriesUnlisted ? (
              <p className="muted">
                Your repositories could not be listed just now: name them below.
              </p>
            ) : (
              <RepositoryPicker
                repositories={repositories}
                more={moreRepositories}
                chosen={chosen}
              />
            )}
            <label htmlFor="grant-repositories" className="visually-hidden">
              Repositories, as owner/name, one on each line
            </label>
            <textarea
              key={typedRepositories ?? ""}
              id="grant-repositories"
              name="repositories"
              className="short"
              rows={3}
              placeholder={"owner/name\nowner/another"}
              defaultValue={typedRepositories}
              aria-describedby="grant-repositories-hint"
            />
            <p id="grant-repositories-hint" className="muted">
              One <code>owner/name</code> on each line, {MAX_GRANT_REPOSITORIES} at most.
            </p>
            <div>
              <input
                id="grant-reach-all"
                type="radio"
                name="reach"
                value="all"
                defaultChecked={submittedGrant?.reach === "all"}
              />{" "}
              <label htmlFor="grant-reach-all">Every repository I can reach, now and later</label>
            </div>
          </fieldset>
          <ExpiryChoice submitted={submittedGrant} />
          <p className="settings-form-actions">
            <button className="primary" type="submit" name="intent" value="grant">
              Create grant
            </button>
          </p>
        </Form>
      </SettingsSection>
    </AccountSettings>
  );
}
