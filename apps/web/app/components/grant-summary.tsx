import type { listGrants, Output } from "@fyrden/api-contract";
import { Link } from "react-router";
import { ChevronRightIcon } from "./icons.js";
import { Identity } from "./identity.js";
import "./grant-summary.css";

export type ListedGrant = Output<typeof listGrants>["grants"][number];

export function reachOf(repositories: readonly unknown[] | null): string {
  if (repositories === null) return "every repository you can reach";
  return repositories.length === 1 ? "1 repository" : `${repositories.length} repositories`;
}

/** Whom an agent acts for: the person, then the agent that passed the grant down, if any. */
export function DelegationChain({
  grant,
  grants,
}: {
  grant: Pick<ListedGrant, "grantor" | "agent" | "parent_id">;
  grants: readonly Pick<ListedGrant, "id" | "agent">[];
}) {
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

const UNREADABLE_REPOSITORY = "a repository you can no longer read";

/** The repositories a grant reaches, by `owner/name` where the viewer can still read each. */
export function GrantRepositories({ grant }: { grant: Pick<ListedGrant, "repository_targets"> }) {
  const targets = grant.repository_targets;
  if (targets === null) return <span>{reachOf(null)}</span>;
  return (
    <details className="grant-reach">
      <summary>{reachOf(targets)}</summary>
      <ul
        // biome-ignore lint/a11y/noRedundantRoles: Safari drops a markerless list's semantics (verified: https://developer.mozilla.org/en-US/docs/Web/CSS/list-style#accessibility).
        role="list"
        className="grant-repositories"
        aria-label="Its repositories"
      >
        {targets.map((target) => (
          <li key={target.id}>
            {target.full_name === null ? (
              <span className="muted">{UNREADABLE_REPOSITORY}</span>
            ) : (
              <Link to={`/${target.full_name.split("/").map(encodeURIComponent).join("/")}`}>
                {target.full_name}
              </Link>
            )}
          </li>
        ))}
      </ul>
    </details>
  );
}
