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
    <>
      <button type="button" className="copy-button" onClick={copy}>
        {state === "copied" ? <CheckIcon /> : <CopyIcon />}
        {state === "copied" ? "Copied" : "Copy"}
        <span className="visually-hidden"> {label}</span>
      </button>
      <span role="status" className="visually-hidden">
        {state === "copied"
          ? `${label} copied.`
          : state === "failed"
            ? `${label} was not copied: select it and copy it.`
            : ""}
      </span>
    </>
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

/**
 * How to point an MCP client at this instance, with the risks of what to grant it. `origin` is the
 * page's own origin as the server saw it; `repository` (owner/name) narrows the advice to one.
 */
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
          then trades its own token at <code>/oauth/token</code> for a delegated one.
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
          A delegated token cannot listen for live updates, so the agent polls its feed: call{" "}
          <code>sync_feed</code> once, then <code>get_feed</code> with <code>since</code> set to the
          last answer's <code>next_cursor</code>, waiting <code>poll_after_ms</code> between calls.
          On <code>cursor_expired</code>, call <code>sync_feed</code> again.
        </p>
      </section>
    </div>
  );
}

/**
 * A "Connect agent" disclosure holding the guide, for a page header. A native `<details>`, so it
 * opens without a script.
 */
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
