import type { createGrant, Output } from "@fyrden/api-contract";
import { Form, redirect, useActionData } from "react-router";
import { Identity } from "../components/identity.js";
import { Message } from "../components/message.js";
import { Pager } from "../components/pager.js";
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
    <main>
      <h1>Agents</h1>
      {result && "token" in result && (
        <Message tone="success">
          <h2>The agent's new token</h2>
          <p>
            Copy it now: it is not shown again. The agent trades it for delegated tokens at{" "}
            <code>/oauth/token</code>.
          </p>
          <pre className="secret">{result.token}</pre>
        </Message>
      )}
      {result && "done" in result && <Message tone="success">{result.done}</Message>}
      {result && "error" in result && <Message tone="error">{result.error}</Message>}
      <section
        className="table-scroll"
        aria-label="Agents table"
        // biome-ignore lint/a11y/noNoninteractiveTabindex: a scrolling region must take focus, so the keyboard can scroll a wide table.
        tabIndex={0}
      >
        <table>
          <thead>
            <tr>
              <th scope="col">Agent</th>
              <th scope="col">State</th>
              <th scope="col">
                <span className="visually-hidden">Actions</span>
              </th>
            </tr>
          </thead>
          <tbody>
            {agents.map((a) => (
              <tr key={a.id}>
                <td>
                  <Identity kind="agent" handle={a.handle} size="large" />
                </td>
                <td>
                  <StatusBadge tone={a.disabled ? "inactive" : "active"}>
                    {a.disabled ? "Disabled" : "Active"}
                  </StatusBadge>
                </td>
                <td>
                  {!a.disabled && (
                    <Form method="post" className="row">
                      <input type="hidden" name="agent" value={a.handle} />
                      <button type="submit" name="intent" value="agent-token">
                        New token
                      </button>
                      <button className="danger" type="submit" name="intent" value="disable-agent">
                        Disable
                      </button>
                    </Form>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </section>
      <Pager links={agentPages} label="Agents" />
      <section className="panel" aria-labelledby="new-agent">
        <h2 id="new-agent">New agent</h2>
        <Form method="post" className="row">
          <label htmlFor="handle" className="visually-hidden">
            Handle
          </label>
          <input id="handle" name="handle" required placeholder="handle" />
          <button className="primary" type="submit" name="intent" value="create-agent">
            Create agent
          </button>
        </Form>
      </section>
      <h2>Delegation grants</h2>
      <section
        className="table-scroll"
        aria-label="Delegation grants table"
        // biome-ignore lint/a11y/noNoninteractiveTabindex: a scrolling region must take focus, so the keyboard can scroll a wide table.
        tabIndex={0}
      >
        <table>
          <thead>
            <tr>
              <th scope="col">Agent</th>
              <th scope="col">Scopes</th>
              <th scope="col">Repositories</th>
              <th scope="col">Expires</th>
              <th scope="col">
                <span className="visually-hidden">Actions</span>
              </th>
            </tr>
          </thead>
          <tbody>
            {grants.map((g) => (
              <tr key={g.id}>
                <td>
                  <Identity kind="agent" handle={g.agent} />
                </td>
                <td>{g.scopes.join(", ")}</td>
                <td>
                  {g.repositories === null ? (
                    reachOf(null)
                  ) : (
                    <details>
                      <summary>{reachOf(g.repositories)}</summary>
                      <ul className="repository-ids" aria-label="Repository ids">
                        {g.repositories.map((id) => (
                          <li key={id}>
                            <code>{id}</code>
                          </li>
                        ))}
                      </ul>
                    </details>
                  )}
                </td>
                <td>
                  {g.revoked_at ? "revoked" : new Date(g.expires_at).toISOString().slice(0, 10)}
                </td>
                <td>
                  {!g.revoked_at && (
                    <Form method="post">
                      <input type="hidden" name="grant" value={g.id} />
                      <button className="danger" type="submit" name="intent" value="revoke-grant">
                        Revoke
                      </button>
                    </Form>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </section>
      <Pager links={grantPages} label="Grants" />
      <section className="panel" aria-labelledby="new-grant">
        <h2 id="new-grant">Let an agent act for you</h2>
        <Form method="post">
          <label htmlFor="grant-agent">Agent handle</label>
          <input id="grant-agent" name="agent" required defaultValue={submittedGrant?.agent} />
          <fieldset>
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
                <label htmlFor={`grant-${s}`} style={{ display: "inline", fontWeight: "normal" }}>
                  <code>{s}</code>
                </label>
              </div>
            ))}
          </fieldset>
          <fieldset>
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
              <label htmlFor="grant-reach-selected" className="choice">
                Only these repositories
              </label>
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
              <label htmlFor="grant-reach-all" className="choice">
                Every repository I can reach, now and later
              </label>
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
          <p>
            <button className="primary" type="submit" name="intent" value="grant">
              Create grant
            </button>
          </p>
        </Form>
      </section>
    </main>
  );
}
