import { Link } from "react-router";
import { pullPage } from "../lib/pulls.js";
import { type AskedReadiness, landSummary, layerStatus, type StackSummary } from "../lib/stacks.js";
import { BranchName } from "./pull-header.js";
import "./stack-strip.css";

export function StackStrip({
  owner,
  repo,
  number,
  stack,
  readiness,
  readinessLink,
  signedOut,
  signIn,
}: {
  owner: string;
  repo: string;
  number: number;
  stack: StackSummary;
  readiness: AskedReadiness | null;
  /** This page asking for each layer's readiness. */
  readinessLink: string;
  signedOut?: boolean;
  signIn?: string;
}) {
  const land = landSummary(stack.land);
  const judged = readiness?.state === "read" ? readiness.body : null;
  return (
    <nav className="stack-strip" aria-label="Stack" id="stack">
      <span className="stack-strip-trunk">
        Stack on <BranchName name={stack.trunk ?? ""} />
      </span>
      <ol className="stack-strip-layers">
        {stack.layers.map((layer) => {
          const { status, label } = layerStatus(layer, judged);
          return (
            <li key={layer.number} data-status={status}>
              <Link
                to={pullPage(owner, repo, layer.number)}
                title={layer.title}
                aria-current={layer.number === number ? "page" : undefined}
              >
                {`#${layer.number}`}
              </Link>{" "}
              <span className="stack-strip-status">{label}</span>
            </li>
          );
        })}
      </ol>
      {land && (
        <span className="stack-strip-land" role="status">
          {land}
        </span>
      )}
      <span className="stack-strip-readiness">
        {readiness?.state === "sign-in" || (signedOut && readiness?.state !== "read") ? (
          <span role="status">
            {signIn ? (
              <>
                <a href={signIn}>Sign in</a> to check stack readiness.
              </>
            ) : (
              "Sign in to check stack readiness."
            )}
          </span>
        ) : (
          <>
            <span role="status">
              {readiness?.state === "read"
                ? "Readiness read with this page."
                : readiness?.state === "unread"
                  ? "Readiness could not be read."
                  : ""}
            </span>{" "}
            {readiness?.state === "read" ? (
              !signedOut && (
                <Link to={readinessLink} preventScrollReset>
                  Check again
                </Link>
              )
            ) : readiness?.state === "unread" ? (
              <Link to={readinessLink} preventScrollReset>
                Check again
              </Link>
            ) : (
              <Link to={`${readinessLink}#stack`}>Check readiness</Link>
            )}
          </>
        )}
      </span>
    </nav>
  );
}
