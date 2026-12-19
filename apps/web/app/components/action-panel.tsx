import type { ReactNode } from "react";
import "./action-panel.css";

export function ActionPanel({
  titleId,
  title,
  className,
  children,
}: {
  titleId: string;
  title: ReactNode;
  className?: string;
  children: ReactNode;
}) {
  return (
    <section
      className={className ? `action-panel ${className}` : "action-panel"}
      aria-labelledby={titleId}
    >
      <h2 id={titleId} className="action-panel-title">
        {title}
      </h2>
      <div className="action-panel-body">{children}</div>
    </section>
  );
}
