import type { ReactNode } from "react";
import "./message.css";

export type MessageTone = "success" | "warning" | "error";

export function Message({ tone, children }: { tone: MessageTone; children: ReactNode }) {
  return (
    <div className="message" data-tone={tone} role={tone === "error" ? "alert" : "status"}>
      {children}
    </div>
  );
}
