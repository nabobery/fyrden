import "./status-badge.css";

export type StatusTone =
  | "open"
  | "draft"
  | "merged"
  | "closed"
  | "done"
  | "active"
  | "inactive"
  | "passed"
  | "failed"
  | "running"
  | "cancelled"
  | "skipped";

export function StatusBadge({ tone, children }: { tone: StatusTone; children: string }) {
  return (
    <span className="status-badge" data-tone={tone}>
      {children}
    </span>
  );
}
