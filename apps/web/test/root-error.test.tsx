import { renderToString } from "react-dom/server";
import {
  createRequestHandler,
  createRoutesStub,
  UNSAFE_decodeViaTurboStream as decodeViaTurboStream,
  UNSAFE_ErrorResponseImpl as ErrorResponse,
  isRouteErrorResponse,
  type ServerBuild,
} from "react-router";
import { describe, expect, it } from "vitest";
import { ErrorBoundary, Layout } from "../app/root.js";

const SIGNED_IN = { user: { id: "usr_ada", handle: "ada" }, apiRpcVersion: 1, theme: "system" };

function errorPage(url: string, root: unknown, error?: unknown): string {
  const Stub = createRoutesStub([
    {
      id: "root",
      path: "/",
      ErrorBoundary,
      children: [{ id: "page", path: "ada/:repo", Component: () => null }],
    },
  ]);
  return renderToString(
    <Stub
      initialEntries={[url]}
      hydrationData={{
        loaderData: root === undefined ? {} : { root },
        ...(error !== undefined && { errors: { root: error } }),
      }}
    />,
  );
}

const nextLinks = (html: string) => {
  const nav = /<nav aria-label="Where to go next"[^>]*>([\s\S]*?)<\/nav>/.exec(html)?.[1] ?? "";
  return [...nav.matchAll(/<a [^>]*href="([^"]*)"[^>]*>([^<]*)<\/a>/g)].map(
    ([, href, name]) => `${name} ${href?.replaceAll("&amp;", "&")}`,
  );
};

function LayoutErrorBoundary(props: Parameters<typeof ErrorBoundary>[0]) {
  return (
    <Layout>
      <ErrorBoundary {...props} />
    </Layout>
  );
}

describe("the error page", () => {
  it("offers a signed-out visitor home and sign in only", () => {
    for (const root of [undefined, { ...SIGNED_IN, user: null }]) {
      const html = errorPage("/ada/demo", root, notFoundResponse());
      expect(html).toContain("<h1>Not found</h1>");
      expect(nextLinks(html)).toEqual(["Home /", "Sign in /auth/sign-in?return_to=%2F"]);
    }
  });

  it("offers a signed-in viewer their repositories, inbox and search", () => {
    const html = errorPage("/ada/demo", SIGNED_IN, notFoundResponse());
    expect(nextLinks(html)).toEqual([
      "Your repositories /",
      "Inbox /notifications",
      "Search /search",
    ]);
  });

  it("says not found for an address no route matches, without the router's words", () => {
    const html = errorPage("/no/such/page/here", undefined);
    expect(html).toContain("<h1>Not found</h1>");
    expect(html).toContain(">404</p>");
    expect(html).not.toContain("No route matches");
    expect(html).not.toContain("/no/such/page/here");
    expect(html).not.toContain('class="message"');
    expect(nextLinks(html)).toEqual(["Home /", "Sign in /auth/sign-in?return_to=%2F"]);
  });

  it("shows none of the router's words once the browser has decoded its error", async () => {
    const unmatched = await browserError(new Request("https://fyrden.test/no/such/page.data"));
    const unsupported = await browserError(
      new Request("https://fyrden.test/search.data", { method: "POST", body: new FormData() }),
    );
    for (const [error, status] of [
      [unmatched, 404],
      [unsupported, 405],
    ] as const) {
      const html = errorPage("/ada/demo", undefined, error);
      expect(html).toContain(`>${status}</p>`);
      expect(html).not.toContain('class="message"');
      expect(html).not.toContain("Error: ");
    }
  });

  it("keeps a loader's own words and status", () => {
    const html = errorPage(
      "/ada/demo",
      SIGNED_IN,
      routeError(400, "The cursor is not one this API returned."),
    );
    expect(html).toContain("<h1>Error 400</h1>");
    expect(html).toContain("The cursor is not one this API returned.");
  });

  it("declares cascade layers before stylesheets and keeps error-page header structure", () => {
    const Stub = createRoutesStub([
      {
        id: "root",
        path: "/",
        Component: () => null,
        ErrorBoundary: LayoutErrorBoundary,
        links: () => [{ rel: "stylesheet", href: "/assets/app.css" }],
        children: [{ id: "page", path: "ada/:repo", Component: () => null }],
      },
    ]);
    const html = renderToString(
      <Stub
        initialEntries={["/ada/demo"]}
        hydrationData={{
          loaderData: { root: { ...SIGNED_IN, user: null } },
          errors: { root: notFoundResponse() },
        }}
      />,
    );
    const layerIndex = html.indexOf("<style>@layer tokens, base, components, routes;</style>");
    const sheetIndex = html.indexOf('<link rel="stylesheet"');
    expect(layerIndex).toBeGreaterThan(-1);
    expect(sheetIndex).toBeGreaterThan(layerIndex);
    const fonts = html.match(/<link[^>]+as="font"[^>]*>/g);
    expect(fonts).toHaveLength(2);
    for (const font of fonts ?? []) {
      expect(font).toContain('rel="preload"');
      expect(font).toContain('type="font/woff2"');
      expect(font).toContain('crossorigin="anonymous"');
      expect(font).toContain("-latin-wght-normal.woff2");
    }
    expect(html).toContain('<header class="site">');
    expect(html).toContain('class="brand"');
    expect(html).toContain('class="site-sign-in"');
    expect(html).toContain('class="theme-control"');
    expect(html).toMatch(/<button[^>]*aria-pressed="true"/);
  });

  it("says only that something went wrong for an unexpected error, as a 500", () => {
    const html = errorPage(
      "/ada/demo",
      SIGNED_IN,
      new Error("D1_ERROR: no such table: repos at /srv/fyrden/api.ts:42"),
    );
    expect(html).toContain("<h1>Error 500</h1>");
    expect(html).toContain("Something went wrong.");
    expect(html).not.toContain("D1_ERROR");
    expect(html).not.toContain("api.ts");
  });
});

function notFoundResponse() {
  return routeError(404, "Not found");
}

function routeError(status: number, body: string) {
  return new ErrorResponse(status, "", body);
}

async function browserError(request: Request): Promise<unknown> {
  const build = {
    entry: { module: { default: () => new Response(null, { status: 500 }) } },
    routes: {
      root: { id: "root", path: "", module: { default: () => null } },
      search: { id: "search", parentId: "root", path: "search", module: { loader: () => null } },
    },
    assets: { routes: {}, entry: { module: "", imports: [] }, url: "", version: "1" },
    publicPath: "/",
    future: {},
    isSpaMode: false,
    ssr: true,
    prerender: [],
    basename: "/",
    routeDiscovery: { mode: "lazy", manifestPath: "/__manifest" },
  } as unknown as ServerBuild;
  const response = await createRequestHandler(build, "production")(request);
  if (!response.body) throw new Error("no body");
  const { value } = await decodeViaTurboStream(response.body, globalThis);
  const result = value as { error?: unknown; root?: { error?: unknown } };
  const error = result.error ?? result.root?.error;
  expect(isRouteErrorResponse(error) && error.data).toMatch(/^Error: .*route/);
  return error;
}
