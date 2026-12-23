import { isReservedHandle } from "@fyrden/domain";
import { matchRoutes } from "react-router";
import { describe, expect, it } from "vitest";
import routes from "../app/routes.js";
import * as entry from "../workers/app.js";
import worker, {
  API_PATHS,
  API_PREFIXES,
  actionArchiveMiss,
  dataSuffixRedirect,
  isApiPath,
} from "../workers/app.js";

describe("the web Worker's routing", () => {
  it("hands the API's paths to fyrden-api and keeps its own pages", () => {
    for (const path of [
      "/api/user",
      "/api/v3/user",
      "/mcp",
      "/oauth/token",
      "/auth/sign-in",
      "/.well-known/oauth-authorization-server",
      "/v0/admin/bootstrap",
      "/alice/repo.git/info/refs",
      "/alice/repo/info/refs",
      "/alice/repo.git/git-upload-pack",
      "/alice/repo/git-receive-pack",
      "/alice/repo/uploads/01ARZ3NDEKTSV4RRFFQ69G5FAV/parts/1",
      "/unsubscribe",
      "/auth/email/events",
      "/twirp/github.actions.results.api.v1.ArtifactService/CreateArtifact",
      "/twirp/github.actions.results.api.v1.ArtifactService/GetSignedArtifactURL",
    ])
      expect(isApiPath(path), path).toBe(true);
    for (const path of [
      "/",
      "/settings/tokens",
      "/alice/repo",
      "/alice/repo/tree/main/src",
      "/alice/repo/blob/main/info/refs",
      "/alice/repo/commits",
      "/alice/repo/preview/main/info/refs/",
      "/apis",
      "/authors/x",
      // Handles that start like an API path: their pages are the web's.
      "/mcperson/demo",
      "/mcp-tools/demo/tree/main",
      "/mcpx",
      "/unsubscribe/demo",
      // Only the artifact service's exact prefix: an account named twirp keeps its pages.
      "/twirp",
      "/twirp/",
      "/twirp/demo",
      "/twirp/demo/tree/main",
      "/twirp/github.actions.results.api.v1.ArtifactService",
      "/twirp/github.actions.results.api.v1.ArtifactServiceX/CreateArtifact",
      "/twirp/github.actions.results.api.v1.CacheService/GetCacheEntryDownloadURL",
    ])
      expect(isApiPath(path), path).toBe(false);
  });

  it("forwards an artifact service call to fyrden-api unchanged", async () => {
    const forwarded: Request[] = [];
    const env = {
      API: {
        fetch: async (request: Request) => {
          forwarded.push(request);
          return new Response("{}", { headers: { "Content-Type": "application/json" } });
        },
      },
    } as unknown as Env;
    const url =
      "https://fyrden.test/twirp/github.actions.results.api.v1.ArtifactService/ListArtifacts";
    const request = new Request(url, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bearer a.b.c" },
      body: "{}",
    });
    const res = await worker.fetch(
      request as Parameters<typeof worker.fetch>[0],
      env,
      {} as ExecutionContext,
    );
    expect(res.status).toBe(200);
    expect(forwarded).toHaveLength(1);
    expect(forwarded[0]?.url).toBe(url);
    expect(forwarded[0]?.headers.get("Authorization")).toBe("Bearer a.b.c");
  });

  it("answers a runner's action archive with 404 itself, never reaching the pages or the API", async () => {
    const env = {
      API: {
        fetch: () => {
          throw new Error("an action archive reached fyrden-api");
        },
      },
    } as unknown as Env;
    for (const path of [
      "/acct/tools/archive/v1.tar.gz",
      "/acct/tools/archive/refs/heads/main.tar.gz",
      `/acct/tools/archive/${"a".repeat(40)}.tar.gz`,
    ]) {
      const res = await worker.fetch(
        new Request(`https://fyrden.test${path}`, {
          headers: { Authorization: "Basic dG9rZW46eA==" },
        }) as Parameters<typeof worker.fetch>[0],
        env,
        {} as ExecutionContext,
      );
      expect(res.status, path).toBe(404);
    }
    expect(actionArchiveMiss(new Request("https://fyrden.test/acct/tools/archive/tar.gz"))).toBe(
      undefined,
    );
  });

  it("opens a page whose path ends in .data with a trailing slash, leaving data requests alone", () => {
    const navigate = (path: string, mode = "navigate") =>
      dataSuffixRedirect(
        new Request(`https://fyrden.test${path}?x=1`, { headers: { "Sec-Fetch-Mode": mode } }),
      );
    const moved = navigate("/ada/demo/blob/main/notes.data");
    expect(moved?.status).toBe(308);
    expect(moved?.headers.get("Location")).toBe(
      "https://fyrden.test/ada/demo/blob/main/notes.data/?x=1",
    );
    expect(navigate("/ada/demo.data")?.headers.get("Location")).toBe(
      "https://fyrden.test/ada/demo.data/?x=1",
    );
    expect(navigate("/ada/demo/blob/main/notes.data", "cors")).toBeUndefined();
    expect(navigate("/ada/demo")).toBeUndefined();
  });

  it("opens a release's download ending in .data by any GET or HEAD, since no data request targets it", () => {
    const ask = (path: string, method = "GET", mode?: string) =>
      dataSuffixRedirect(
        new Request(`https://fyrden.test${path}?x=1`, {
          method,
          ...(mode && { headers: { "Sec-Fetch-Mode": mode } }),
        }),
      );
    const download = "/ada/demo/releases/download/v1/rc/notes.data";
    for (const [method, mode] of [
      ["GET", "navigate"],
      ["GET", "cors"],
      ["GET", "no-cors"],
      ["GET", undefined],
      ["HEAD", "navigate"],
      ["HEAD", undefined],
    ] as const) {
      const moved = ask(download, method, mode);
      expect(moved?.status, `${method} ${mode}`).toBe(308);
      expect(moved?.headers.get("Location")).toBe(`https://fyrden.test${download}/?x=1`);
    }
    // Unverified React Router behavior, exercised here: matching any case or
    // percent-encoded segments.
    for (const spelled of [
      "/ada/demo/Releases/Download/v1/notes.data",
      "/ada/demo/%72eleases/download/v1/notes.data",
      "/ada/demo/releases/%64ownload/v1/notes.data",
    ]) {
      expect(ask(spelled, "GET", "cors")?.headers.get("Location"), spelled).toBe(
        `https://fyrden.test${spelled}/?x=1`,
      );
    }
    expect(ask("/ada%2Fdemo/releases/download/notes.data", "GET", "cors")).toBeUndefined();
    expect(ask("/ada/demo/releases/download/v1/notes%zz.data", "GET", "cors")?.status).toBe(308);
    expect(ask("/ada/demo/%zzeleases/download/notes.data", "GET", "cors")).toBeUndefined();
    expect(ask("/ada/demo/%72eleases/download/notes%zz.data", "GET", "cors")).toBeUndefined();
    expect(ask(download, "POST", "cors")).toBeUndefined();
    expect(ask("/ada/demo/releases/download/v1/notes.zip", "HEAD")).toBeUndefined();
    expect(ask(`${download}/`, "GET", "cors")).toBeUndefined();
    // Anywhere else a data request can be real, or the path only looks alike.
    for (const elsewhere of [
      "/ada/demo/blob/main/releases/download/v1/notes.data",
      "/ada/demo/releases/tag/v1.data",
      "/releases/download/notes.data",
      "/ada/demo/releases/download.data",
    ]) {
      expect(ask(elsewhere, "GET", "cors"), elsewhere).toBeUndefined();
      expect(ask(elsewhere, "HEAD"), elsewhere).toBeUndefined();
    }
  });

  it("reserves, as handles, every name an API path or a page takes at the top", () => {
    const names = [
      ...API_PREFIXES.map((p) => p.replace(/^\/|\/$/g, "")),
      ...API_PATHS.map((p) => p.slice(1)),
      ...routes.flatMap((r) => (r.path && !r.path.startsWith(":") ? [r.path.split("/")[0]] : [])),
    ].filter((name): name is string => name !== undefined && !name.startsWith("."));
    names.push("assets");
    expect(names).toContain("settings");
    for (const name of names) expect(isReservedHandle(name), name).toBe(true);
  });

  it("serves the repository's rulesets, access and webhooks settings as pages", () => {
    const routeOf = (path: string) =>
      matchRoutes(
        routes.map((r) => ({ path: r.path ?? "", id: r.id ?? r.file })),
        path,
      )?.at(-1)?.route.id;
    expect(routeOf("/ada/demo/settings/rules")).toBe("routes/repo.settings.rules.tsx");
    expect(routeOf("/ada/demo/settings/rules/new")).toBe("repo.ruleset.new");
    expect(routeOf("/ada/demo/settings/rules/4")).toBe("repo.ruleset.edit");
    expect(routeOf("/ada/demo/settings/access")).toBe("routes/repo.settings.access.tsx");
    expect(routeOf("/ada/demo/settings/hooks")).toBe("routes/repo.settings.hooks.tsx");
    expect(routeOf("/ada/demo/settings/hooks/7")).toBe("routes/repo.settings.hook.tsx");
    for (const path of [
      "/ada/demo/settings/rules/new",
      "/ada/demo/settings/access",
      "/ada/demo/settings/hooks/7",
    ])
      expect(isApiPath(path), path).toBe(false);
  });

  it("serves a repository's branches and tags, and an organization, as pages", () => {
    const routeOf = (path: string) =>
      matchRoutes(
        routes.map((r) => ({ path: r.path ?? "", id: r.id ?? r.file })),
        path,
      )?.at(-1)?.route.id;
    expect(routeOf("/ada/demo/branches")).toBe("routes/repo.branches.tsx");
    expect(routeOf("/ada/demo/tags")).toBe("routes/repo.tags.tsx");
    expect(routeOf("/acme")).toBe("routes/org.tsx");
    expect(routeOf("/search")).toBe("routes/search.tsx");
    expect(routeOf("/notifications")).toBe("routes/notifications.tsx");
    expect(routes.at(-1)?.path).toBe(":org");
    for (const path of ["/ada/demo/branches", "/ada/demo/tags", "/acme"])
      expect(isApiPath(path), path).toBe(false);
  });

  it("exports only what workerd takes as an entrypoint: a function or an object", () => {
    for (const [name, value] of Object.entries(entry))
      expect(["function", "object"], name).toContain(typeof value);
  });
});
