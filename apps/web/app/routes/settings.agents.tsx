import type { createGrant, Output } from "@fyrden/api-contract";
import { Form, redirect, useActionData } from "react-router";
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
  agent: string;
  scopes: string[];
  expires_at: number;
  revoked_at: number | null;
  depth: number;
  repositories: string[] | null;
}

const REPOSITORY_NAME = /^[^/\s]+\/[^/\s]+$/;
const MAX_GRANT_REPOSITORIES = 100;

type GrantReach = { repositories?: string[] } | { error: string };

function grantReach(form: FormData): GrantReach {
  const reach = form.get("reach");
  if (reach === "all") return {};
  if (reach !== "selected") return { error: "Choose which repositories the grant covers." };
  const names = String(form.get("repositories") ?? "")
    .split(/\s+/)
    .filter(Boolean);
  if (names.length === 0) return { error: "Name at least one repository, as owner/name." };
  const malformed = names.find((name) => !REPOSITORY_NAME.test(name));
  if (malformed) return { error: `${malformed} is not a repository name: write owner/name.` };
  const repositories = [...new Set(names)];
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
    repositories: String(form.get("repositories") ?? ""),
    days: String(form.get("days") ?? ""),
  };
}

function reachOf(repositories: readonly string[] | null): string {
  if (repositories === null) return "every repository you can reach";
  return repositories.length === 1 ? "1 repository" : `${repositories.length} repositories`;
}

export async function loader({ request, context }: Route.LoaderArgs) {
  if (!(await signedInUser(context, request))) throw redirect(signInUrl(request));
  const url = new URL(request.url);
  type Page<K extends string, T> = Record<K, T[]> & { next_cursor: string | null };
  const [agentPage, grantPage] = await Promise.all([
    apiGet<Page<"agents", Agent>>(context, request, `/agents?${pageQuery(url, "agents")}`),
    apiGet<Page<"grants", Grant>>(context, request, `/grants?${pageQuery(url, "grants")}`),
  ]);
  return {
    agents: agentPage.agents,
    grants: grantPage.grants,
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
    const made = await apiCall<Output<typeof createGrant>>(context, request, "POST", "/grants", {
      agent: submitted.agent,
      scopes: submitted.scopes,
      ...reach,
      expires_in_days: Number(form.get("days") ?? 30),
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

export default function Agents({ loaderData }: Route.ComponentProps) {
  const result = useActionData<typeof action>();
  const { agents, grants, agentPages, grantPages } = loaderData;
  const submittedGrant = result && "submittedGrant" in result ? result.submittedGrant : undefined;
  return (
    <AccountSettings active="agents">
      <h1>Agents</h1>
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
                <Identity kind="agent" handle={g.agent} />
                <span className="settings-row-facts">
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
          <fieldset className="choice-list">
            <legend>With</legend>
            {["metadata:read", "contents:read", "contents:write"].map((s) => (
              <div key={s}>
                <input
                  id={`grant-${s}`}
                  type="checkbox"
                  name="scopes"
                  value={s}
                  defaultChecked={submittedGrant?.scopes.includes(s)}
                />{" "}
                <label htmlFor={`grant-${s}`}>
                  <code>{s}</code>
                </label>
              </div>
            ))}
          </fieldset>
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
            <label htmlFor="grant-repositories" className="visually-hidden">
              Repositories, as owner/name, one on each line
            </label>
            <textarea
              id="grant-repositories"
              name="repositories"
              className="short"
              rows={3}
              placeholder={"owner/name\nowner/another"}
              defaultValue={submittedGrant?.repositories}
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
          <label htmlFor="grant-days">For (days)</label>
          <input
            id="grant-days"
            name="days"
            type="number"
            min={1}
            max={365}
            defaultValue={submittedGrant?.days ?? 30}
          />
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
