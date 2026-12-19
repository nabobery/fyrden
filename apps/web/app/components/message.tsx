import type { ReactNode } from "react";
import "./message.css";

export type MessageTone = "info" | "success" | "warning" | "error";

/** `announce` false: a standing state of the page, not an answer, so not a live region. */
export function Message({
  tone,
  announce = true,
  children,
}: {
  tone: MessageTone;
  announce?: boolean;
  children: ReactNode;
}) {
  const role = announce ? (tone === "error" ? "alert" : "status") : undefined;
  return (
    <div className="message" data-tone={tone} role={role}>
      {children}
    </div>
  );
}
