import { Form, redirect, useActionData } from "react-router";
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
import type { Route } from "./+types/settings.tokens";
import "./settings.css";

export function meta(): Route.MetaDescriptors {
  return [{ title: "Tokens · Fyrden" }];
}

interface Token {
  id: string;
  type: "pat" | "git";
  scopes: string[];
  created_at: number;
  expires_at: number;
  last_used_at: number | null;
  revoked: boolean;
}

export async function loader({ request, context }: Route.LoaderArgs) {
  if (!(await signedInUser(context, request))) throw redirect(signInUrl(request));
  const url = new URL(request.url);
  const page = await apiGet<{ tokens: Token[]; next_cursor: string | null }>(
    context,
    request,
    `/user/tokens?${pageQuery(url, "cursor")}`,
  );
  return {
    tokens: page.tokens,
    pages: pageLinks(url, "cursor", page.next_cursor),
    host: url.host,
  };
}

export async function action({ request, context }: Route.ActionArgs) {
  assertSameOrigin(request);
  const form = await readForm(request);
  if (form.get("intent") === "revoke") {
    const revoked = await apiCall<{ detail?: string } | null>(
      context,
      request,
      "DELETE",
      `/user/tokens/${encodeURIComponent(String(form.get("id")))}`,
    );
    if (revoked.status !== 200)
      return { error: revoked.body?.detail ?? "The token was not revoked." };
    return { revoked: true };
  }
  const scopes = form.getAll("scopes").map(String);
  const made = await apiCall<{ token: string; type: string; detail?: string }>(
    context,
    request,
    "POST",
    "/user/tokens",
    {
      type: String(form.get("type") ?? "git"),
      scopes,
      expires_in_days: Number(form.get("days") ?? 30),
    },
  );
  if (made.status !== 201) return { error: made.body.detail ?? "The token was not created." };
  return { created: made.body.token, type: made.body.type };
}

const day = (ms: number) => new Date(ms).toISOString().slice(0, 10);

export default function Tokens({ loaderData }: Route.ComponentProps) {
  const result = useActionData<typeof action>();
  const { tokens, pages, host } = loaderData;
  return (
    <AccountSettings active="tokens">
      <h1>Tokens</h1>
      {result && "created" in result && (
        <Message tone="success">
          <h2>Your new {result.type} token</h2>
          <p>Copy it now: it is not shown again.</p>
          <SecretValue kind="token" value={result.created} />
          {result.type === "git" && (
            <p className="muted">
              Use it as git's password, for example in{" "}
              <code className="token-example">
                https://x-access-token:TOKEN@{host}/OWNER/REPO.git
              </code>
              .
            </p>
          )}
        </Message>
      )}
      <SettingsSection id="new-token" title="New token">
        <Form method="post">
          <label htmlFor="type">Kind</label>
          <select id="type" name="type" defaultValue="git">
            <option value="git">git (clone, fetch, push)</option>
            <option value="pat">personal access token (the API)</option>
          </select>
          <fieldset className="choice-list">
            <legend>Limited to (none: all your rights)</legend>
            {[
              "contents:read",
              "contents:write",
              "metadata:read",
              "issues:read",
              "issues:write",
              "pull_requests:read",
              "pull_requests:write",
              "administration:write",
            ].map((s) => (
              <div key={s}>
                <input id={`scope-${s}`} type="checkbox" name="scopes" value={s} />{" "}
                <label htmlFor={`scope-${s}`}>
                  <code>{s}</code>
                </label>
              </div>
            ))}
          </fieldset>
          <label htmlFor="days">Expires in (days)</label>
          <input id="days" name="days" type="number" min={1} max={365} defaultValue={30} />
          <p className="settings-form-actions">
            <button className="primary" type="submit" name="intent" value="create">
              Create token
            </button>
          </p>
        </Form>
        {result && "error" in result && <Message tone="error">{result.error}</Message>}
      </SettingsSection>
      <SettingsSection id="your-tokens" title="Your tokens">
        {tokens.length === 0 ? (
          <p className="muted">{pages.first ? "No more tokens." : "No tokens."}</p>
        ) : (
          <RuledList label="Your tokens">
            {tokens.map((t) => (
              <RuledRow
                key={t.id}
                meta={
                  !t.revoked && (
                    <Form method="post" className="settings-row-actions">
                      <input type="hidden" name="id" value={t.id} />
                      <button className="danger" type="submit" name="intent" value="revoke">
                        Revoke
                      </button>
                    </Form>
                  )
                }
              >
                <code className="settings-row-name">{t.id}</code>
                <span className="settings-row-facts">
                  <span>{t.type === "git" ? "git" : "personal access token"}</span>
                  <span>
                    <span className="visually-hidden">Scopes: </span>
                    {t.scopes.length ? t.scopes.join(", ") : "all your rights"}
                  </span>
                  {t.revoked ? (
                    <StatusBadge tone="inactive">Revoked</StatusBadge>
                  ) : (
                    <span>
                      Expires{" "}
                      <time dateTime={new Date(t.expires_at).toISOString()}>
                        {day(t.expires_at)}
                      </time>
                    </span>
                  )}
                </span>
              </RuledRow>
            ))}
          </RuledList>
        )}
        <Pager links={pages} label="Tokens" />
      </SettingsSection>
    </AccountSettings>
  );
}
