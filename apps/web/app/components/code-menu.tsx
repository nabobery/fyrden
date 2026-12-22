import { useState } from "react";
import { Link } from "react-router";
import { useMenuDetails } from "../lib/use-menu-details.js";
import { CheckIcon, ChevronDownIcon, CopyIcon } from "./icons.js";
import "./code-menu.css";

type Copied = "" | "copied" | "failed";

const SAID: Record<Copied, string> = {
  "": "",
  copied: "Copied.",
  failed: "Couldn't copy: select the text and copy it.",
};

/**
 * A button that puts `write`'s text on the clipboard, and says how that went in a live region
 * that is on the page before anything is said in it (one added with its text may go unheard).
 */
export function CopyButton({
  what,
  write,
  className,
}: {
  /** What is copied, for its accessible name: "clone URL" names it "Copy clone URL". */
  what: string;
  write: () => Promise<void>;
  className?: string;
}) {
  const [copied, setCopied] = useState<Copied>("");
  return (
    <span className={className ? `copy-button ${className}` : "copy-button"}>
      <button
        type="button"
        onClick={() => {
          setCopied("");
          write().then(
            () => setCopied("copied"),
            () => setCopied("failed"),
          );
        }}
      >
        {copied === "copied" ? <CheckIcon /> : <CopyIcon />}
        <span>
          Copy<span className="visually-hidden"> {what}</span>
        </span>
      </button>
      <span role="status" className={copied === "failed" ? "copy-said" : "visually-hidden"}>
        {SAID[copied]}
      </span>
    </span>
  );
}

export const copyText = (text: string) => () =>
  navigator.clipboard ? navigator.clipboard.writeText(text) : Promise.reject(new Error("none"));

function CopyField({
  id,
  label,
  what,
  value,
}: {
  id: string;
  label: string;
  what: string;
  value: string;
}) {
  return (
    <div className="code-menu-field">
      <label htmlFor={id}>{label}</label>
      <div className="code-menu-value">
        <input id={id} readOnly value={value} onFocus={(event) => event.currentTarget.select()} />
        <CopyButton what={what} write={copyText(value)} />
      </div>
    </div>
  );
}

/**
 * How to take a repository's code: its HTTPS clone URL, the MCP endpoint agents connect to and
 * archives of `gitRef`, behind one `Code` button (a native `<details>`, so it opens without a
 * script).
 */
export function CodeMenu({
  origin,
  owner,
  repo,
  gitRef,
}: {
  origin: string;
  owner: string;
  repo: string;
  gitRef: string;
}) {
  const menu = useMenuDetails();
  const base = `/${owner}/${repo}`;
  const ref = encodeURIComponent(gitRef);
  return (
    <details ref={menu} className="code-menu">
      <summary className="button">
        Code
        <ChevronDownIcon className="disclosure-chevron code-menu-chevron" />
      </summary>
      <div className="code-menu-panel">
        <CopyField
          id="clone-url"
          label="Clone with HTTPS"
          what="clone URL"
          value={`${origin}${base}.git`}
        />
        <p className="muted">
          git asks for a password: use a <Link to="/settings/tokens">git token</Link> (any user
          name).
        </p>
        <CopyField id="mcp-url" label="MCP endpoint" what="MCP endpoint" value={`${origin}/mcp`} />
        <p className="muted">For agents: connect an MCP client here to work in this repository.</p>
        <div className="code-menu-downloads">
          <a className="button" href={`${base}/archive/tar.gz?ref=${ref}`}>
            Download .tar.gz
          </a>
          <a className="button" href={`${base}/archive/zip?ref=${ref}`}>
            Download .zip
          </a>
        </div>
      </div>
    </details>
  );
}
