import type { ReactNode, Ref } from "react";
import "./action-panel.css";

export function ActionPanel({
  focusRef,
  titleId,
  title,
  className,
  children,
}: {
  focusRef?: Ref<HTMLElement>;
  titleId: string;
  title: ReactNode;
  className?: string;
  children: ReactNode;
}) {
  return (
    <section
      ref={focusRef}
      tabIndex={focusRef ? -1 : undefined}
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
