import {
  createContext,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { useNavigation, useRevalidator } from "react-router";
import type { LiveStream } from "./live.js";
import type { LiveHub, LiveStatus } from "./live-hub.js";

const HubContext = createContext<LiveHub | null>(null);

/**
 * The tab's live hints for `viewer`, kept across its pages (the root
 * layout holds it): nothing for a signed-out page, and a new one when
 * another viewer signs in.
 */
export function LiveHints({ viewer, children }: { viewer: string | null; children: ReactNode }) {
  const revalidator = useRevalidator();
  const navigation = useNavigation();
  const latest = useRef({ revalidator, idle: navigation.state === "idle" });
  latest.current = { revalidator, idle: navigation.state === "idle" };
  const [hub, setHub] = useState<LiveHub | null>(null);

  useEffect(() => {
    if (!viewer || typeof WebSocket === "undefined") return;
    let cancelled = false;
    let made: LiveHub | undefined;
    const visibility = () => made?.visibility();
    void import("./live-session.client.js")
      .then(({ createHub }) => {
        if (cancelled) return;
        made = createHub(viewer, {
          idle: () => latest.current.idle,
          revalidate: () => latest.current.revalidator.revalidate(),
        });
        document.addEventListener("visibilitychange", visibility);
        setHub(made);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
      document.removeEventListener("visibilitychange", visibility);
      made?.dispose();
      setHub(null);
    };
  }, [viewer]);

  // A read held for a navigation goes once it finishes.
  useEffect(() => {
    if (navigation.state === "idle") hub?.settled();
  }, [hub, navigation.state]);

  return <HubContext.Provider value={hub}>{children}</HubContext.Provider>;
}

const LIVE: LiveStatus = { kind: "live" };

/**
 * Reads the page again when a stream it shows (`wants`) changed, and once
 * on every (re)connect and renewal of the tab's socket. Unsent text is
 * kept across it. Returns what to tell the viewer (`LiveNote` shows it).
 */
export function useLiveHints(wants: (stream: LiveStream) => boolean): LiveStatus {
  const hub = useContext(HubContext);
  const current = useRef(wants);
  current.current = wants;
  useEffect(() => hub?.listen(current), [hub]);
  const watch = useCallback((changed: () => void) => hub?.watch(changed) ?? (() => {}), [hub]);
  return useSyncExternalStore(
    watch,
    () => hub?.status() ?? LIVE,
    () => LIVE,
  );
}

export function LiveNote({ status }: { status: LiveStatus }) {
  if (status.kind === "paused") {
    const until = new Date(status.retryAt);
    return (
      <p className="muted" role="status">
        Live updates are paused until{" "}
        <time dateTime={until.toISOString()}>
          {until.toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" })}
        </time>
        . You can still refresh this page.
      </p>
    );
  }
  if (status.kind === "temporary")
    return (
      <p className="muted" role="status">
        Live updates are temporarily unavailable. Retrying.
      </p>
    );
  return null;
}
