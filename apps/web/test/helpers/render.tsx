// A route's page rendered to HTML as the server would, with the loader data
// (and action data) given, so a test reads what a person is shown.

import type { ComponentType } from "react";
import { renderToString } from "react-dom/server";
import { createRoutesStub, Outlet } from "react-router";

/** Who the site's root says is signed in, as its loader answers. */
export const SIGNED_IN = { id: "usr_viewer", handle: "viewer" } as const;

/**
 * `signedIn`: the site's root route, its loader's user that one (pages
 * reading who is signed in from the root, `useViewer`); without it, no root.
 */
export function renderTab(
  outletContext: unknown,
  // biome-ignore lint/suspicious/noExplicitAny: each route's own props
  Component: ComponentType<any>,
  path: string,
  loaderData: unknown,
  actionData?: unknown,
  signedIn?: { id: string; handle: string } | null,
): string {
  const page = { id: "page", path: path.split("?")[0] ?? path, Component };
  const route =
    outletContext === undefined
      ? page
      : {
          id: "layout",
          Component: () => <Outlet context={outletContext} />,
          children: [page],
        };
  const Stub = createRoutesStub(
    signedIn === undefined ? [route] : [{ id: "root", Component: Outlet, children: [route] }],
  );
  return renderToString(
    <Stub
      initialEntries={[path]}
      hydrationData={{
        loaderData: {
          page: loaderData,
          ...(signedIn !== undefined && { root: { user: signedIn } }),
        },
        ...(actionData !== undefined && { actionData: { page: actionData } }),
      }}
    />,
  );
}

export const renderPage = renderTab.bind(null, undefined);

/** A tag a hostile string must never become: one that runs script or loads anything. */
export const ACTIVE_TAG = /<(script|img|svg|iframe|object|embed|style|link|meta|base)\b/i;

export const HOSTILE = `<script>alert(1)</script><img src=x onerror="alert(2)">"' onmouseover="alert(3)`;

/** `text` as React writes it into HTML (text or an attribute value). */
export const escaped = (text: string): string =>
  text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#x27;");
