import { useEffect, useState } from "react";
import type { Commit } from "../lib/commits.js";
import { relativeWhen, when } from "../lib/pulls.js";
import { StatusBadge } from "./status-badge.js";

export function VerificationBadge({
  verification,
}: {
  verification: Pick<Commit["commit"]["verification"], "verified" | "reason">;
}) {
  if (verification.verified) return <StatusBadge tone="active">Verified</StatusBadge>;
  return (
    <span title={verification.reason}>
      <StatusBadge tone="inactive">
        {verification.reason === "unsigned" ? "Unsigned" : "Unverified"}
      </StatusBadge>
    </span>
  );
}

/** A commit's date as how long before `now` it was, with the exact moment on hover. */
export function CommitTime({ iso, now }: { iso: string; now: number }) {
  const at = Date.parse(iso);
  if (Number.isNaN(at)) return <time dateTime={iso}>{iso}</time>;
  return (
    <time dateTime={iso} title={when(at)}>
      {relativeWhen(at, now)}
    </time>
  );
}

/** A button copying `text`, drawn once the page runs script (without it the text is selectable). */
export function CopyButton({ text, label }: { text: string; label: string }) {
  const [ready, setReady] = useState(false);
  const [copied, setCopied] = useState<boolean | null>(null);
  useEffect(() => setReady(true), []);
  if (!ready) return null;
  return (
    <>
      <button
        type="button"
        onClick={() => {
          if (!navigator.clipboard) return setCopied(false);
          navigator.clipboard.writeText(text).then(
            () => setCopied(true),
            () => setCopied(false),
          );
        }}
      >
        {label}
      </button>
      {copied === false && <span className="muted"> Not copied: select it and copy it.</span>}
      <span role="status" className="visually-hidden">
        {copied ? "Copied" : copied === false ? "Not copied: select it and copy it." : ""}
      </span>
    </>
  );
}
