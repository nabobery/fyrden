import { useRouteLoaderData } from "react-router";
import type { SessionUser } from "../lib/api.server.js";
import { when } from "../lib/pulls.js";
import { runWords, type Tone } from "../lib/runs.js";
import { Principal } from "./identity.js";
import { StatusBadge, type StatusTone } from "./status-badge.js";

const TONE_OF_RUN = {
  ok: "passed",
  bad: "failed",
  busy: "running",
  idle: "inactive",
  stopped: "cancelled",
  skipped: "skipped",
} as const satisfies Record<Tone, StatusTone>;

export function RunState({ status, conclusion }: { status: string; conclusion: string | null }) {
  const state = runWords(status, conclusion);
  return <StatusBadge tone={TONE_OF_RUN[state.tone]}>{state.words}</StatusBadge>;
}

function useSessionUser(): SessionUser | null {
  const data = useRouteLoaderData("root") as { user: SessionUser | null } | undefined;
  return data?.user ?? null;
}

export function useViewer(): string | null {
  return useSessionUser()?.id ?? null;
}

export function Who({ id }: { id: string }) {
  const user = useSessionUser();
  return <Principal actor={id} viewer={user?.id ?? null} viewerHandle={user?.handle ?? null} />;
}

export function AtMs({ ms }: { ms: number }) {
  return <time dateTime={new Date(ms).toISOString()}>{when(ms)}</time>;
}

export function duration(from: number | null, to: number | null): string | null {
  if (from === null || to === null || to < from) return null;
  const s = Math.round((to - from) / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ${s % 60}s`;
  return `${Math.floor(m / 60)}h ${m % 60}m`;
}
