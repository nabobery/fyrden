import { LiveClient, type LiveTicket } from "./live.js";
import { LiveHub, type LiveHubDeps } from "./live-hub.js";
import { readPause, writePause } from "./live-pause.js";

const OFF_KEY = "fyrden.live.off";
const TICKET_MS = 10_000;

export function createHub(viewer: string, navigation: Pick<LiveHubDeps, "idle" | "revalidate">) {
  return new LiveHub({
    client: ({ changed, stopped, paused, temporary }) =>
      new LiveClient({
        ticket: async (): Promise<LiveTicket> => {
          const res = await fetch("/notifications/live-ticket", {
            method: "POST",
            body: new URLSearchParams({ viewer }),
            credentials: "same-origin",
            signal: AbortSignal.timeout(TICKET_MS),
          });
          return res.ok ? ((await res.json()) as LiveTicket) : { kind: "retry" };
        },
        open: (url, events) => {
          const ws = new WebSocket(url);
          ws.onopen = () => events.open();
          ws.onmessage = (event) => {
            if (typeof event.data === "string") events.message(event.data);
          };
          ws.onclose = (event) => events.close(event.code);
          return ws;
        },
        changed,
        stopped,
        paused,
        temporary,
        now: () => Date.now(),
        random: () => Math.random(),
        setTimer: (fn, ms) => setTimeout(fn, ms),
        clearTimer: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
      }),
    hidden: () => document.hidden,
    ...navigation,
    offSince: () => {
      try {
        return Number(sessionStorage.getItem(OFF_KEY) ?? 0);
      } catch {
        return 0;
      }
    },
    markOff: (at) => {
      try {
        sessionStorage.setItem(OFF_KEY, String(at));
      } catch {}
    },
    pausedUntil: () => readPause(viewer, Date.now()),
    markPaused: (pause) => writePause(viewer, pause),
    now: () => Date.now(),
    random: () => Math.random(),
    setTimer: (fn, ms) => setTimeout(fn, ms),
    clearTimer: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
  });
}
