import type { ActorSummary } from "@fyrden/api-contract";
import { type ActorRef, UNAVAILABLE_ACTOR } from "../lib/pulls.js";
import "./identity.css";

export type PrincipalKind = "human" | "agent";

export function initialsOf(handle: string, kind: PrincipalKind): string {
  const parts = handle.split(/[-_.]+/).filter(Boolean);
  const letters =
    parts.length >= 2 ? `${parts[0]?.[0] ?? ""}${parts[1]?.[0] ?? ""}` : handle.slice(0, 2);
  return kind === "agent" ? letters.toLowerCase() : letters.toUpperCase();
}

export function Identity({
  kind,
  handle,
  size = "small",
}: {
  kind: PrincipalKind;
  handle: string;
  size?: "small" | "large";
}) {
  return (
    <span className="identity" data-kind={kind} data-size={size}>
      <span className="identity-mark" aria-hidden="true">
        {initialsOf(handle, kind)}
      </span>
      <span className="identity-handle" title={handle}>
        {handle}
      </span>
      {kind === "agent" && <span className="identity-tag">agent</span>}
    </span>
  );
}

/**
 * A principal: the viewer by their handle and "(you)"; anyone else an answer
 * names inline by their handle; an unavailable one (deleted, or not found) as
 * such, never by its id; one named by id alone, by its id. `agent` marks an
 * id-only principal that the field naming it says is an agent.
 */
export function Principal({
  actor,
  viewer,
  viewerHandle = null,
  agent = false,
}: {
  actor: ActorRef;
  viewer: string | null;
  viewerHandle?: string | null | undefined;
  agent?: boolean;
}) {
  const summary = typeof actor === "string" ? null : actor;
  const id = typeof actor === "string" ? actor : actor.id;
  if (summary !== null && summary.login === null)
    return <span className="principal principal-unavailable">{UNAVAILABLE_ACTOR}</span>;
  const handle = summary?.login ?? (id === viewer ? viewerHandle : null);
  const kind: PrincipalKind = summary ? kindOf(summary) : agent ? "agent" : "human";
  if (handle === null || handle === undefined)
    return id === viewer ? (
      <span className="principal-you">you</span>
    ) : (
      <span className="principal">
        <code className="principal-id" title={id}>
          {id}
        </code>
        {agent && <span className="identity-tag">agent</span>}
      </span>
    );
  return (
    <span className="principal">
      <Identity kind={kind} handle={handle} />
      {id === viewer && <span className="principal-you">(you)</span>}
    </span>
  );
}

export function kindOf(actor: ActorSummary): PrincipalKind {
  return actor.type === "agent" ? "agent" : "human";
}
