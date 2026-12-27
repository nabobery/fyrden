import "./lib/zod-jitless.js";
import { useEffect, useRef, useState } from "react";
import {
  Form,
  isRouteErrorResponse,
  Link,
  Links,
  Meta,
  matchPath,
  NavLink,
  Outlet,
  Scripts,
  ScrollRestoration,
  type ShouldRevalidateFunctionArgs,
  useLocation,
  useNavigation,
  useRouteLoaderData,
} from "react-router";
import type { Route } from "./+types/root";
import "@fontsource-variable/schibsted-grotesk/wght.css";
import "@fontsource-variable/geist-mono/wght.css";
import monoUrl from "@fontsource-variable/geist-mono/files/geist-mono-latin-wght-normal.woff2?url";
import sansUrl from "@fontsource-variable/schibsted-grotesk/files/schibsted-grotesk-latin-wght-normal.woff2?url";
import "./app.css";
import { AccountMenu } from "./components/account-menu.js";
import { CommandPalette } from "./components/command-palette.js";
import { Message } from "./components/message.js";
import { checkSession, type SessionUser } from "./lib/api.server.js";
import { BRAND_MARK } from "./lib/brand-mark.js";
import { api } from "./lib/cloudflare.server.js";
import { logServerError } from "./lib/log-error.server.js";
import { type ThemeMode, themeModeOf, themePreference } from "./lib/theme.js";
import { LiveHints } from "./lib/use-live.js";
import { pickThemeMode, useServerThemeMode, useThemeMode } from "./lib/use-theme-mode.js";

/**
 * Who is signed in and the API's version, for the header and footer. A
 * failure to read either (the API briefly unreachable) leaves them blank,
 * logged, rather than replacing the page with an error: the page itself may
 * hold work, such as conflict edits.
 */
export async function loader({ request, context }: Route.LoaderArgs) {
  const logged = (error: unknown) => {
    logServerError(error, request);
    return null;
  };
  const [session, apiRpcVersion] = await Promise.all([
    checkSession(context, request, logged),
    new URL(request.url).pathname.endsWith(".data")
      ? null
      : api(context).rpcVersion().catch(logged),
  ]);
  return {
    user: session.state === "signed-in" ? session.user : null,
    signedOut: session.state === "signed-out",
    apiRpcVersion,
    theme: themePreference(request),
  };
}

export function shouldRevalidate({
  currentUrl,
  nextUrl,
  formMethod,
  defaultShouldRevalidate,
}: ShouldRevalidateFunctionArgs): boolean {
  const samePath = currentUrl.pathname === nextUrl.pathname;
  // A failed session refresh must not discard unsaved conflict edits after a refused resolution.
  if (samePath && matchPath("/:owner/:repo/pull/:number/conflicts", currentUrl.pathname))
    return false;
  if (!samePath) return defaultShouldRevalidate;
  if (formMethod) return formMethod !== "GET" && defaultShouldRevalidate;
  return currentUrl.search === nextUrl.search && defaultShouldRevalidate;
}

const NAV_PROGRESS_DELAY_MS = 180;

function NavigationProgress() {
  const busy = useNavigation().state !== "idle";
  const [visible, setVisible] = useState(false);
  useEffect(() => {
    if (!busy) {
      setVisible(false);
      return;
    }
    const timer = setTimeout(() => setVisible(true), NAV_PROGRESS_DELAY_MS);
    return () => clearTimeout(timer);
  }, [busy]);
  if (!visible) return null;
  return <div className="nav-progress" role="progressbar" aria-label="Loading page" />;
}

/** The API's version stays in the page, unseen, for the deployment smoke check (`tools/ci/src/smoke.ts`). */
function SiteFooter() {
  const data = useRouteLoaderData("root") as { apiRpcVersion: number | null } | undefined;
  return (
    <footer className="site">
      Fyrden<span hidden>API RPC version {data?.apiRpcVersion ?? "?"}</span>
    </footer>
  );
}

/** Asks the server to keep `mode`. A redirect means kept: following it would read a page nobody shows. */
async function keepThemeMode(action: string, mode: ThemeMode): Promise<void> {
  const body = new URLSearchParams({ mode, return: "/" });
  const res = await fetch(action, { method: "POST", body, redirect: "manual" });
  if (res.type !== "opaqueredirect" && !res.ok) throw new Error(`Status ${res.status}`);
}

/**
 * System, Light or Dark. With a script the page changes in place, so nothing being written
 * is lost, and goes back if the choice cannot be kept. Without one, the form posts natively
 * and the whole page draws again in the choice.
 */
function ThemeControl() {
  const mode = useThemeMode();
  const fromServer = useServerThemeMode();
  const { pathname, search } = useLocation();
  const shown = useRef(mode);
  useEffect(() => {
    if (shown.current === mode) return;
    shown.current = mode;
    // Diagrams are images: the page's colours cannot reach them.
    if (document.querySelector("figure.mermaid")) {
      void import("./lib/mermaid.client.js").then(({ redrawDiagrams }) => redrawDiagrams());
    }
  }, [mode]);
  const pick = (event: React.FormEvent<HTMLFormElement>) => {
    const { submitter } = event.nativeEvent as SubmitEvent;
    if (!submitter) return;
    event.preventDefault();
    const choice = themeModeOf(submitter.getAttribute("value"));
    if (!choice) return;
    const action = event.currentTarget.action;
    void pickThemeMode(choice, fromServer, (mode) => keepThemeMode(action, mode));
  };
  return (
    <form
      method="post"
      action="/appearance"
      className="theme-control"
      aria-label="Colour scheme"
      onSubmit={pick}
    >
      <input type="hidden" name="return" value={`${pathname}${search}`} />
      {(["system", "light", "dark"] as const).map((choice) => (
        <button
          key={choice}
          type="submit"
          name="mode"
          value={choice}
          aria-pressed={mode === choice}
        >
          {choice[0]?.toUpperCase()}
          {choice.slice(1)}
        </button>
      ))}
    </form>
  );
}

function BrandMark() {
  return (
    <svg
      className="brand-mark"
      width="28"
      height="28"
      viewBox={`0 0 ${BRAND_MARK.size} ${BRAND_MARK.size}`}
      aria-hidden="true"
    >
      <rect
        className="brand-mark-tile"
        width={BRAND_MARK.size}
        height={BRAND_MARK.size}
        rx={BRAND_MARK.tileRadius}
      />
      <path className="brand-mark-beam" d={BRAND_MARK.beam} />
      <circle className="brand-mark-lamp" {...BRAND_MARK.lamp} />
    </svg>
  );
}

function SiteHeader() {
  const data = useRouteLoaderData("root") as { user: SessionUser | null } | undefined;
  const user = data?.user ?? null;
  return (
    <header className="site">
      <div className="site-inner">
        <Link className="brand" to="/">
          <BrandMark />
          Fyrden
        </Link>
        {user ? (
          <>
            <nav aria-label="Site" className="site-nav">
              <NavLink to="/" end>
                Repositories
              </NavLink>
              <NavLink to="/notifications">Inbox</NavLink>
              <NavLink to="/settings/agents">Agents</NavLink>
            </nav>
            <Form method="get" action="/search" role="search" className="site-search">
              <label htmlFor="site-search" className="visually-hidden">
                Search issues, pull requests and repositories
              </label>
              <input
                id="site-search"
                name="q"
                type="search"
                placeholder="Search (repo:owner/name …)"
              />
            </Form>
            <CommandPalette />
            <AccountMenu handle={user.handle}>
              <ThemeControl />
            </AccountMenu>
          </>
        ) : (
          <>
            <ThemeControl />
            <a className="site-sign-in" href="/auth/sign-in?return_to=%2F">
              Sign in
            </a>
          </>
        )}
      </div>
    </header>
  );
}

export function Layout({ children }: { children: React.ReactNode }) {
  // Marks the page once React has taken it over (its forms send through the app from then on):
  // what a test waits for before it acts as a person with the page's scripts would.
  useEffect(() => {
    document.documentElement.dataset.hydrated = "";
  }, []);
  const data = useRouteLoaderData<typeof loader>("root");
  const viewer = useRef<string | null>(null);
  if (data?.user) viewer.current = data.user.id;
  else if (data?.signedOut) viewer.current = null;
  const mode = useThemeMode();
  return (
    <html lang="en" data-theme={mode === "system" ? undefined : mode}>
      <head>
        <style>{"@layer tokens, base, components, routes;"}</style>
        <meta charSet="utf-8" />
        <meta name="viewport" content="width=device-width, initial-scale=1" />
        <link rel="preload" href={sansUrl} as="font" type="font/woff2" crossOrigin="anonymous" />
        <link rel="preload" href={monoUrl} as="font" type="font/woff2" crossOrigin="anonymous" />
        <Meta />
        <Links />
      </head>
      <body>
        <NavigationProgress />
        <SiteHeader />
        <LiveHints viewer={viewer.current}>{children}</LiveHints>
        <SiteFooter />
        <ScrollRestoration />
        <Scripts />
      </body>
    </html>
  );
}

export default function App() {
  return <Outlet />;
}

/**
 * The router's own responses, such as unmatched paths or missing methods, name its routes, so
 * only a loader's or action's words are shown. On the server `getInternalRouterError` passes an
 * `Error` and `internal = true` to `ErrorResponseImpl`, which sets `data` with `data.toString()`.
 * `encodeViaTurboStream` keeps only `data`, `status`, and `statusText`, so `decodeViaTurboStream`
 * defaults `internal` to `false`. Verified in installed `react-router` 8.5.5:
 * `dist/{development,production}/lib/router/router.js`, `router/utils.js`,
 * `server-runtime/single-fetch.js`, and `dom/ssr/single-fetch.js`. Decoded `data` shape measured
 * in `apps/web/test/root-error.test.tsx`.
 */
function errorDetail(error: unknown): string | null {
  if (!isRouteErrorResponse(error)) return "Something went wrong.";
  if ("internal" in error && error.internal === true) return null;
  if (typeof error.data !== "string" || error.data === "Not found") return null;
  if (error.data.startsWith("Error: ")) return null;
  return error.data;
}

export function ErrorBoundary({ error }: Route.ErrorBoundaryProps) {
  const data = useRouteLoaderData("root") as { user: SessionUser | null } | undefined;
  const signedIn = Boolean(data?.user);
  const status = isRouteErrorResponse(error) ? error.status : 500;
  const detail = errorDetail(error);
  const notFound = status === 404;
  return (
    <main className="error-page">
      <title>{`${notFound ? "Not found" : `Error ${status}`} · Fyrden`}</title>
      <p className="error-page-code" aria-hidden="true">
        {status}
      </p>
      <h1>{notFound ? "Not found" : `Error ${status}`}</h1>
      {detail !== null && (
        <Message tone="error" announce={false}>
          {detail}
        </Message>
      )}
      <p className="error-page-hint">
        {notFound
          ? "The address may be mistyped, the page may have moved, or it may be one you are not allowed to see."
          : status >= 500
            ? "Fyrden could not finish this request. Reloading in a moment often works."
            : "Fyrden could not do what this address asked. Check it, then try again."}
      </p>
      <nav aria-label="Where to go next" className="error-page-links">
        {signedIn ? (
          <>
            <Link to="/">Your repositories</Link>
            <Link to="/notifications">Inbox</Link>
            <Link to="/search">Search</Link>
          </>
        ) : (
          <>
            <Link to="/">Home</Link>
            <a href="/auth/sign-in?return_to=%2F">Sign in</a>
          </>
        )}
      </nav>
    </main>
  );
}
