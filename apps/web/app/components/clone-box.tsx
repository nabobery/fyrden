import { useState } from "react";
import { Link } from "react-router";

export function CloneBox({ cloneUrl }: { cloneUrl: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <div className="clone-box">
      <label htmlFor="clone-url">Clone with HTTPS</label>
      <div className="clone-field">
        <input id="clone-url" readOnly value={cloneUrl} />
        <button
          type="button"
          onClick={() => {
            void navigator.clipboard.writeText(cloneUrl).then(() => setCopied(true));
          }}
        >
          {copied ? "Copied" : "Copy"}
        </button>
      </div>
      <p className="muted">
        git asks for a password: use a <Link to="/settings/tokens">git token</Link> (any user name).
      </p>
    </div>
  );
}
