import type { ReactNode } from "react";
import "./ruled-list.css";

export function RuledList({ label, children }: { label: string; children: ReactNode }) {
  return (
    // biome-ignore lint/a11y/noRedundantRoles: Safari drops a markerless list's semantics (verified: https://developer.mozilla.org/en-US/docs/Web/CSS/list-style#accessibility).
    <ul role="list" className="ruled-list" aria-label={label}>
      {children}
    </ul>
  );
}

export function RuledRow({
  id,
  icon,
  meta,
  children,
}: {
  id?: string | undefined;
  icon?: ReactNode;
  meta?: ReactNode;
  children: ReactNode;
}) {
  return (
    <li className="ruled-row" id={id}>
      {icon && <span className="ruled-row-icon">{icon}</span>}
      <span className="ruled-row-main">{children}</span>
      {meta && <div className="ruled-row-meta">{meta}</div>}
    </li>
  );
}
