// A page that holds work (conflict edits) is never replaced by an error
// page while it reads itself again: the site's data (who is signed in, the
// API's version) is not read again for the same page, and a failure to read
// it leaves it blank instead of failing. Run over the whole route tree, the
// root's loader and the conflicts page's, in React Router's own router.

import { createElement } from "react";
import { renderToString } from "react-dom/server";
import { createMemoryRouter, Outlet, RouterContextProvider, RouterProvider } from "react-router";
import { describe, expect, it } from "vitest";
import { cloudflareContext } from "../app/lib/cloudflare.server.js";
import { useThemeMode } from "../app/lib/use-theme-mode.js";
import { loader as rootLoader, shouldRevalidate } from "../app/root.js";
import { loader as conflictsLoader } from "../app/routes/repo.pull.conflicts.js";
import { json } from "./helpers/context.js";
import { pullRequest, VIEWER } from "./helpers/pulls.js";

const PAGE = "/ada/demo/pull/7/conflicts";
const SNAPSHOT = "e".repeat(80);

/** fyrden-api behind the binding, healthy until `failing` is set. */
function stack() {
  const state = { failing: false, rpcCalls: 0 };
  const context = new RouterContextProvider();
  const API = {
    fetch: async (request: Request) => {
      const path = new URL(request.url).pathname;
      if (path === "/auth/session") {
        if (state.failing) throw new TypeError("The service binding refused the request.");
        return json({ user: { id: VIEWER, handle: "ada" } });
      }
      if (path.endsWith("/conflicts"))
        return state.failing
          ? json({ code: "unavailable", detail: "Try again." }, 503)
          : json({
              base_sha: "a".repeat(40),
              head_sha: "b".repeat(40),
              conflict_snapshot: SNAPSHOT,
              files: [
                { path: "a.txt", kind: "content", editable: true, content: "x\n", conflicts: 1 },
              ],
            });
      return json(pullRequest());
    },
    rpcVersion: async () => {
      state.rpcCalls++;
      if (state.failing) throw new TypeError("The service binding refused the call.");
      return 1;
    },
  };
  context.set(cloudflareContext, { env: { API } as unknown as Env, ctx: {} as ExecutionContext });
  // The browser's session rides along on every request, as a page's would.
  const signedIn = (request: Request) =>
    new Request(request.url, { headers: { Cookie: "__Host-fyrden_session=s" } });
  // biome-ignore lint/suspicious/noExplicitAny: the loaders' own argument types
  const run = (loader: (args: any) => unknown) => (args: { request: Request; params: unknown }) =>
    loader({ ...args, request: signedIn(args.request), context });
  const router = createMemoryRouter(
    [
      {
        id: "root",
        path: "/",
        loader: run(rootLoader),
        shouldRevalidate,
        children: [
          {
            id: "conflicts",
            path: ":owner/:repo/pull/:number/conflicts",
            loader: run(conflictsLoader),
            action: () => ({ error: "The base moved.", stale: true, snapshot: SNAPSHOT }),
          },
        ],
      },
    ],
    { initialEntries: [PAGE] },
  );
  return { router, state };
}

/** Resolves once the router has nothing in flight. */
function settled(router: ReturnType<typeof createMemoryRouter>): Promise<void> {
  return new Promise((done) => {
    const check = () =>
      router.state.initialized &&
      router.state.navigation.state === "idle" &&
      router.state.revalidation === "idle";
    if (check()) return done();
    const stop = router.subscribe(() => {
      if (!check()) return;
      stop();
      done();
    });
  });
}

describe("a page holding conflict edits, read again", () => {
  it("keeps the page (no error boundary) when the API fails mid-way, re-read or after a refusal", async () => {
    const { router, state } = stack();
    await settled(router);
    expect(router.state.errors).toBeNull();
    expect(router.state.loaderData.root).toEqual({
      user: { id: VIEWER, handle: "ada" },
      signedOut: false,
      apiRpcVersion: 1,
      theme: "system",
    });
    const rootRuns = state.rpcCalls;

    state.failing = true;
    void router.revalidate();
    await settled(router);
    expect(router.state.errors).toBeNull();
    expect(router.state.loaderData.conflicts).toMatchObject({ conflicts: null });
    expect((router.state.loaderData.conflicts as { failure: string | null }).failure).toBeTruthy();
    // A resolution sent and refused: the page reads itself again after it.
    const form = new FormData();
    form.set("conflict_snapshot", SNAPSHOT);
    void router.navigate(PAGE, { formMethod: "post", formData: form });
    await settled(router);
    expect(router.state.errors).toBeNull();
    expect(router.state.actionData?.conflicts).toMatchObject({ stale: true });
    expect(state.rpcCalls).toBe(rootRuns);
    expect(router.state.loaderData.root).toEqual({
      user: { id: VIEWER, handle: "ada" },
      signedOut: false,
      apiRpcVersion: 1,
      theme: "system",
    });
    router.dispose();
  });

  it("rechecks the session on data requests without repeating the document version check", async () => {
    const context = new RouterContextProvider();
    let active = true;
    let versions = 0;
    context.set(cloudflareContext, {
      env: {
        API: {
          fetch: async () =>
            active ? json({ user: { id: VIEWER, handle: "ada" } }) : json({}, 401),
          rpcVersion: async () => ++versions,
        },
      } as unknown as Env,
      ctx: {} as ExecutionContext,
    });
    const read = (path: string) =>
      rootLoader({
        context,
        request: new Request(`https://fyrden.test/${path}`, {
          headers: { Cookie: "__Host-fyrden_session=s" },
        }),
      } as never);
    expect((await read("ada/demo")).apiRpcVersion).toBe(1);
    active = false;
    expect(await read("ada/demo/issues.data")).toMatchObject({ user: null, signedOut: true });
    active = true;
    expect((await read("ada/demo/pulls.data")).user?.id).toBe(VIEWER);
    expect(versions).toBe(1);
  });

  it("refreshes the viewer on pathname changes, revalidates on submissions and reloads outside conflict edits, and fails blank instead of with an error page", async () => {
    const { state } = stack();
    state.failing = true;
    const context = new RouterContextProvider();
    context.set(cloudflareContext, {
      env: {
        API: {
          fetch: async () => {
            throw new TypeError("refused");
          },
          rpcVersion: async () => {
            throw new TypeError("refused");
          },
        },
      } as unknown as Env,
      ctx: {} as ExecutionContext,
    });
    const data = await rootLoader({
      request: new Request("https://fyrden.test/", {
        headers: { Cookie: "__Host-fyrden_session=s" },
      }),
      context,
      params: {},
    } as never);
    expect(data).toEqual({ user: null, signedOut: false, apiRpcVersion: null, theme: "system" });
    const at = (path: string) => new URL(`https://fyrden.test${path}`);
    const args = (from: string, to: string, formMethod?: "GET" | "POST") => ({
      currentUrl: at(from),
      nextUrl: at(to),
      ...(formMethod !== undefined && { formMethod }),
      currentParams: {},
      nextParams: {},
      defaultShouldRevalidate: true,
    });
    expect(shouldRevalidate(args(PAGE, PAGE))).toBe(false);
    expect(shouldRevalidate(args(PAGE, PAGE, "GET"))).toBe(false);
    expect(shouldRevalidate(args(PAGE, PAGE, "POST"))).toBe(false);
    expect(shouldRevalidate(args(PAGE, "/ada/demo"))).toBe(true);
    expect(shouldRevalidate(args(PAGE, "/ada/demo", "GET"))).toBe(true);
    expect(shouldRevalidate(args("/sign-out", "/", "POST"))).toBe(true);
    const list = "/ada/demo/issues";
    expect(shouldRevalidate(args(list, list, "POST"))).toBe(true);
    expect(shouldRevalidate(args(list, list))).toBe(true);
    expect(shouldRevalidate(args(list, list, "GET"))).toBe(false);
    expect(shouldRevalidate(args(list, `${list}?state=closed`))).toBe(false);
  });
});

function ThemeMode() {
  return createElement("p", null, useThemeMode());
}

function themeModePage(hydrationData: Parameters<typeof createMemoryRouter>[1]) {
  const router = createMemoryRouter(
    [
      {
        id: "root",
        path: "/",
        element: createElement(Outlet),
        errorElement: createElement(ThemeMode),
        children: [{ index: true, element: createElement(ThemeMode) }],
      },
    ],
    hydrationData,
  );
  const html = renderToString(createElement(RouterProvider, { router }));
  router.dispose();
  return html;
}

describe("the visitor's colour scheme", () => {
  it("comes from the root's data", () => {
    expect(themeModePage({ hydrationData: { loaderData: { root: { theme: "dark" } } } })).toContain(
      ">dark<",
    );
  });

  it("is System when the root's loader threw", () => {
    expect(
      themeModePage({ hydrationData: { loaderData: {}, errors: { root: new Error("refused") } } }),
    ).toContain(">system<");
  });
});
