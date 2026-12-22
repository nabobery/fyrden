import { useId, useState } from "react";
import { Link } from "react-router";
import { AgentIcon, AlertTriangleIcon, CheckIcon, CopyIcon } from "./icons.js";
import "./connect-agent-sheet.css";

export const CONNECT_AGENT_PATH = "/settings/agents/connect";

const MCP_SERVER_NAME = "fyrden";
const TOKEN_VARIABLE = "FYRDEN_TOKEN";

export function mcpUrlOf(origin: string): string {
  return `${origin}/mcp`;
}

export function grantPathFor(repository: string | null): string {
  return repository
    ? `/settings/agents?repository=${encodeURIComponent(repository)}#new-grant`
    : "/settings/agents#new-grant";
}

export interface ConnectSnippet {
  readonly id: "claude-code" | "codex" | "generic";
  readonly client: string;
  readonly where: string;
  readonly text: string;
}

export function connectSnippets(origin: string): ConnectSnippet[] {
  const url = mcpUrlOf(origin);
  return [
    {
      id: "claude-code",
      client: "Claude Code",
      where: "Run in a terminal:",
      text: `claude mcp add --transport http ${MCP_SERVER_NAME} ${url} \\\n  --header "Authorization: Bearer $${TOKEN_VARIABLE}"`,
    },
    {
      id: "codex",
      client: "Codex",
      where: `Add to ~/.codex/config.toml, with the token in ${TOKEN_VARIABLE}:`,
      text: `[mcp_servers.${MCP_SERVER_NAME}]\nurl = "${url}"\nbearer_token_env_var = "${TOKEN_VARIABLE}"`,
    },
    {
      id: "generic",
      client: "Other MCP clients",
      where: "Streamable HTTP, with the token as a bearer token:",
      text: JSON.stringify(
        {
          mcpServers: {
            [MCP_SERVER_NAME]: {
              type: "http",
              url,
              headers: { Authorization: "Bearer <token>" },
            },
          },
        },
        null,
        2,
      ),
    },
  ];
}

export function exchangeSnippet(origin: string): string {
  return [
    `curl ${origin}/oauth/token \\`,
    "  -d grant_type=urn:ietf:params:oauth:grant-type:token-exchange \\",
    '  -d subject_token="$AGENT_TOKEN" \\',
    "  -d subject_token_type=urn:ietf:params:oauth:token-type:access_token \\",
    '  -d grant_id="$GRANT_ID" \\',
    `  -d resource=${mcpUrlOf(origin)}`,
  ].join("\n");
}

type CopyState = "idle" | "copied" | "failed";

export function CopyButton({ text, label }: { text: string; label: string }) {
  const [state, setState] = useState<CopyState>("idle");
  const copy = () => {
    if (!navigator.clipboard) {
      setState("failed");
      return;
    }
    navigator.clipboard.writeText(text).then(
      () => setState("copied"),
      () => setState("failed"),
    );
  };
  return (
    <span className="copy-control">
      <button type="button" className="copy-button" onClick={copy}>
        {state === "copied" ? <CheckIcon /> : <CopyIcon />}
        {state === "copied" ? "Copied" : state === "failed" ? "Not copied" : "Copy"}
        <span className="visually-hidden"> {label}</span>
      </button>
      {state === "failed" && (
        <span className="copy-failed" aria-hidden="true">
          Select the text and copy it.
        </span>
      )}
      <span role="status" className="visually-hidden">
        {state === "copied"
          ? `${label} copied.`
          : state === "failed"
            ? `${label} was not copied: select it and copy it.`
            : ""}
      </span>
    </span>
  );
}

function CopyableValue({ label, text }: { label: string; text: string }) {
  return (
    <div className="connect-copyable">
      <pre className="connect-snippet">
        <code>{text}</code>
      </pre>
      <CopyButton text={text} label={label} />
    </div>
  );
}

/** `origin` is the page's origin as the server saw it; `repository` is an owner/name. */
export function ConnectAgentGuide({
  origin,
  repository = null,
  headingLevel = 2,
}: {
  origin: string;
  repository?: string | null;
  headingLevel?: 2 | 3;
}) {
  const Heading = `h${headingLevel}` as const;
  const id = useId();
  const url = mcpUrlOf(origin);
  return (
    <div className="connect-agent">
      <section className="connect-step" aria-labelledby={`${id}-server`}>
        <Heading id={`${id}-server`}>MCP server</Heading>
        <CopyableValue label="MCP server URL" text={url} />
        <p className="muted">
          Agents sign in with a token: an agent's own (<Link to="/settings/agents">Agents</Link>,
          then <em>New token</em>) acts as the agent. To let it act for you, grant it access; it
          then trades its own token at <code>/oauth/token</code> for a delegated one, with{" "}
          <code>resource</code> set to <code>{url}</code> (without it the token is for the REST API,
          and the MCP server refuses it). The grant's id is listed with the grant under{" "}
          <Link to="/settings/agents">Agents</Link>.
        </p>
        <CopyableValue label="token exchange command" text={exchangeSnippet(origin)} />
        <p className="muted">
          The answer's <code>access_token</code> is the token for the setup below. It lasts at most
          an hour, and <code>expires_in</code> gives its remaining seconds. No refresh token comes
          with it, so run the command again for a new one when the agent's requests start being
          refused.
        </p>
        {repository && (
          <p className="connect-repository">
            For <code>{repository}</code>: tell the agent to work in <code>{repository}</code>, and{" "}
            <Link to={grantPathFor(repository)}>grant it only that repository</Link>.
          </p>
        )}
      </section>
      <section className="connect-step" aria-labelledby={`${id}-clients`}>
        <Heading id={`${id}-clients`}>Add it to your agent</Heading>
        {connectSnippets(origin).map((snippet) => (
          <div key={snippet.id} className="connect-client">
            <p className="connect-client-name">
              <strong>{snippet.client}</strong> <span className="muted">{snippet.where}</span>
            </p>
            <CopyableValue label={`${snippet.client} setup`} text={snippet.text} />
          </div>
        ))}
      </section>
      <section className="connect-step" aria-labelledby={`${id}-risk`}>
        <Heading id={`${id}-risk`}>Before you grant it</Heading>
        <div className="connect-warning">
          <AlertTriangleIcon />
          <p>
            <code>contents:write</code> includes merging pull requests: an agent granted it can
            merge wherever the branch rules let it, as well as push.
          </p>
        </div>
        <p>
          <Link to={grantPathFor(repository)}>Grant an agent access</Link>
        </p>
      </section>
      <section className="connect-step" aria-labelledby={`${id}-feed`}>
        <Heading id={`${id}-feed`}>Keeping up with the feed</Heading>
        <p>
          A delegated token cannot listen for live updates, so the agent polls its feed. It calls{" "}
          <code>sync_feed</code> and passes that answer's <code>head_cursor</code> as{" "}
          <code>since</code> to <code>get_feed</code>; each later <code>get_feed</code> passes the
          previous answer's <code>next_cursor</code>. It waits <code>poll_after_ms</code> between
          calls. On <code>cursor_expired</code>, it calls <code>sync_feed</code> again and goes on
          from its <code>head_cursor</code>.
        </p>
      </section>
    </div>
  );
}

export function ConnectAgentSheet({
  origin,
  repository = null,
}: {
  origin: string;
  repository?: string | null;
}) {
  return (
    <details className="connect-agent-sheet">
      <summary className="button">
        <AgentIcon />
        Connect agent
      </summary>
      <div className="connect-agent-sheet-panel">
        <ConnectAgentGuide origin={origin} repository={repository} headingLevel={3} />
        <p className="connect-agent-sheet-more">
          <Link
            to={
              repository
                ? `${CONNECT_AGENT_PATH}?repository=${encodeURIComponent(repository)}`
                : CONNECT_AGENT_PATH
            }
          >
            Open the full guide
          </Link>
        </p>
      </div>
    </details>
  );
}
