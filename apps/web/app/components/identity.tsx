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
