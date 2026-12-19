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
 * A principal the API names by id only: the viewer by their handle (and
 * "you"), anyone else by their id. `agent` marks an id the API's field
 * names as an agent's.
 */
export function Principal({
  id,
  viewer,
  viewerHandle = null,
  agent = false,
}: {
  id: string;
  viewer: string | null;
  viewerHandle?: string | null | undefined;
  agent?: boolean;
}) {
  if (id === viewer)
    return viewerHandle === null ? (
      <span className="principal-you">you</span>
    ) : (
      <span className="principal">
        <Identity kind="human" handle={viewerHandle} />
        <span className="principal-you">(you)</span>
      </span>
    );
  return (
    <span className="principal">
      <code className="principal-id" title={id}>
        {id}
      </code>
      {agent && <span className="identity-tag">agent</span>}
    </span>
  );
}
