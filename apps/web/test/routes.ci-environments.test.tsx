import type { ComponentType } from "react";
import { renderToString } from "react-dom/server";
import { createRoutesStub, matchRoutes } from "react-router";
import { describe, expect, it } from "vitest";
import { environmentPath } from "../app/lib/ci-settings.js";
import EnvironmentPage, {
  action as environmentAction,
  loader as environmentLoader,
} from "../app/routes/ci.environment.js";
import Environments, {
  action as environmentsAction,
  loader as environmentsLoader,
} from "../app/routes/ci.environments.js";
import SecretForm, { action as secretAction } from "../app/routes/ci.secret.js";
import { loader as secretsLoader } from "../app/routes/ci.secrets.js";
import VariableForm, { action as variableAction } from "../app/routes/ci.variable.js";
import routes from "../app/routes.js";
import { isApiPath } from "../workers/app.js";
import { fakeApi, json, ORIGIN } from "./helpers/context.js";
import { repo as baseRepo } from "./helpers/pulls.js";
import { renderPage } from "./helpers/render.js";
import { fixture, fromBase64, open } from "./helpers/sealed-box.js";

const ADMIN = { admin: true, maintain: true, push: true, triage: true, pull: true };
const WRITER = { admin: false, maintain: false, push: true, triage: true, pull: true };
const repo = {
  ...baseRepo,
  id: "rep_1",
  owner_type: "Organization",
  owner: "acme",
  permissions: ADMIN,
};
const KEY = { key_id: "key-1", key: fixture.publicKey };
const T = "2030-01-01T00:00:00Z";
const ENV = "eu/prod";
const envParams = { owner: "acme", repo: "demo", environment: ENV };
const ENC = encodeURIComponent(ENV);

function post(path: string, fields: Record<string, string>): Request {
  const boundary = "----fyrden-test-boundary";
  let body = "";
  for (const [name, value] of Object.entries(fields))
    body += `--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`;
  body += `--${boundary}--\r\n`;
  return new Request(`${ORIGIN}${path}`, {
    method: "POST",
    headers: {
      Origin: ORIGIN,
      Cookie: "__Host-fyrden_session=s",
      "Content-Type": `multipart/form-data; boundary=${boundary}`,
    },
    body,
  });
}

type Reply = Response | ((request: Request) => Response | Promise<Response>);

function api(replies: Record<string, Reply>) {
  return fakeApi(async (request) => {
    const url = new URL(request.url);
    const reply = replies[`${request.method} ${url.pathname}`];
    if (reply === undefined) return json({ code: "not_found", detail: "Not found" }, 404);
    return typeof reply === "function" ? reply(request) : reply.clone();
  });
}

const lineOf = (call: Request) => `${call.method} ${new URL(call.url).pathname}`;
const location = (result: unknown) => (result as Response).headers.get("Location");
const environment = (policy: unknown = null) => ({
  id: 7,
  name: ENV,
  url: "",
  html_url: "",
  created_at: T,
  updated_at: T,
  protection_rules: [],
  deployment_branch_policy: policy,
});
const CUSTOM = { protected_branches: false, custom_branch_policies: true };

describe("an environment's secrets", () => {
  it("are sealed for the environment's own key and put at its path", async () => {
    const base = `/api/repos/acme/demo/environments/${ENC}/secrets`;
    const { context, calls } = api({
      [`GET ${base}/public-key`]: json(KEY),
      [`PUT ${base}/DEPLOY`]: new Response(null, { status: 201 }),
    });
    const result = await secretAction({
      request: post(`/acme/demo/settings/environments/${ENC}/secrets/new`, {
        intent: "save",
        name: "deploy",
        value: "v",
      }),
      context,
      params: envParams,
    } as never);
    expect(calls.map(lineOf)).toEqual([`GET ${base}/public-key`, `PUT ${base}/DEPLOY`]);
    const body = (await (calls[1] as Request).clone().json()) as Record<string, string>;
    const opened = await open(
      fromBase64(fixture.privateKey),
      fromBase64(fixture.publicKey),
      fromBase64(String(body.encrypted_value)),
    );
    expect(new TextDecoder().decode(opened)).toBe("v");
    expect(body).toEqual({ encrypted_value: expect.any(String), key_id: "key-1" });
    expect(location(result)).toBe(`/acme/demo/settings/environments/${ENC}/secrets?created=DEPLOY`);
  });

  it("list the environment's own, and read no organization secret for it", async () => {
    const { context, calls } = api({
      "GET /api/repos/acme/demo": json(repo),
      [`GET /api/repos/acme/demo/environments/${ENC}/secrets`]: json({
        total_count: 0,
        secrets: [],
      }),
    });
    const data = await secretsLoader({
      request: new Request(`${ORIGIN}/acme/demo/settings/environments/${ENC}/secrets`),
      context,
      params: envParams,
    } as never);
    expect(data.inherited).toBeNull();
    expect(calls.map(lineOf)).toEqual([
      "GET /api/repos/acme/demo",
      `GET /api/repos/acme/demo/environments/${ENC}/secrets`,
    ]);
  });
});

describe("an environment's variables", () => {
  it("are created at the environment's path", async () => {
    const path = `/api/repos/acme/demo/environments/${ENC}/variables`;
    const { context, calls } = api({ [`POST ${path}`]: new Response(null, { status: 201 }) });
    const result = await variableAction({
      request: post(`/acme/demo/settings/environments/${ENC}/variables/new`, {
        intent: "save",
        name: "region",
        value: "eu",
      }),
      context,
      params: envParams,
    } as never);
    expect(calls.map(lineOf)).toEqual([`POST ${path}`]);
    expect(await (calls[0] as Request).clone().json()).toEqual({ name: "REGION", value: "eu" });
    expect(location(result)).toBe(
      `/acme/demo/settings/environments/${ENC}/variables?created=REGION`,
    );
  });
});

describe("the environments page", () => {
  it("lists them with who may deploy, 100 a page", async () => {
    const { context, calls } = api({
      "GET /api/repos/acme/demo": json(repo),
      "GET /api/repos/acme/demo/environments": json({
        total_count: 1,
        environments: [environment(CUSTOM)],
      }),
    });
    const data = await environmentsLoader({
      request: new Request(`${ORIGIN}/acme/demo/settings/environments`),
      context,
      params: { owner: "acme", repo: "demo" },
    } as never);
    expect(calls.map((c) => new URL(c.url).search)).toContain("?per_page=100&page=1");
    const html = renderPage(Environments, "/acme/demo/settings/environments", data);
    expect(html).toContain(`href="/acme/demo/settings/environments/${ENC}"`);
    expect(html).toContain("Selected branches and tags");
  });

  it("makes one with PUT and opens it; a refused name is the form's", async () => {
    const { context, calls } = api({
      [`PUT /api/repos/acme/demo/environments/${ENC}`]: json(environment()),
    });
    const params = { owner: "acme", repo: "demo" };
    const made = await environmentsAction({
      request: post("/acme/demo/settings/environments", { name: ENV }),
      context,
      params,
    } as never);
    expect(calls.map(lineOf)).toEqual([`PUT /api/repos/acme/demo/environments/${ENC}`]);
    expect(location(made)).toBe(`/acme/demo/settings/environments/${ENC}?created=${ENC}`);
    const refused = await environmentsAction({
      request: post("/acme/demo/settings/environments", { name: ".." }),
      context,
      params,
    } as never);
    expect(refused).toMatchObject({ errors: { name: expect.any(String) } });
    // Refused before any call: `..` in the API's path would name the repository itself.
    expect(calls).toHaveLength(1);
  });
});

describe("an environment's page", () => {
  const base = `/api/repos/acme/demo/environments/${ENC}`;
  const pagePath = `/acme/demo/settings/environments/${ENC}`;
  const run = (fields: Record<string, string>, replies: Record<string, Reply>) => {
    const { context, calls } = api(replies);
    return environmentAction({
      request: post(pagePath, fields),
      context,
      params: envParams,
    } as never).then((result) => ({ result, calls }));
  };

  it("reads the patterns only for a custom policy", async () => {
    for (const [policy, reads] of [
      [null, false],
      [CUSTOM, true],
    ] as const) {
      const { context, calls } = api({
        "GET /api/repos/acme/demo": json(repo),
        [`GET ${base}`]: json(environment(policy)),
        [`GET ${base}/deployment-branch-policies`]: json({
          total_count: 1,
          branch_policies: [{ id: 3, name: "release/*", type: "branch" }],
        }),
      });
      const data = await environmentLoader({
        request: new Request(`${ORIGIN}${pagePath}`),
        context,
        params: envParams,
      } as never);
      expect(calls.some((c) => lineOf(c).endsWith("/deployment-branch-policies"))).toBe(reads);
      expect(data.patterns).toHaveLength(reads ? 1 : 0);
    }
  });

  it("saves the policy as GitHub's object", async () => {
    for (const [choice, body] of [
      ["all", null],
      ["protected", { protected_branches: true, custom_branch_policies: false }],
      ["custom", CUSTOM],
    ] as const) {
      const { result, calls } = await run(
        { intent: "policy", policy: choice },
        { [`PUT ${base}`]: json(environment()) },
      );
      expect(await (calls[0] as Request).clone().json()).toEqual({
        deployment_branch_policy: body,
      });
      expect(location(result)).toBe(`${pagePath}?saved=${ENC}`);
    }
  });

  it("adds and removes patterns, and says why one is refused", async () => {
    const added = await run(
      { intent: "add-pattern", pattern: "v*", type: "tag" },
      { [`POST ${base}/deployment-branch-policies`]: json({ id: 4, name: "v*", type: "tag" }) },
    );
    expect(await (added.calls[0] as Request).clone().json()).toEqual({ name: "v*", type: "tag" });
    const removed = await run(
      { intent: "remove-pattern", id: "4" },
      { [`DELETE ${base}/deployment-branch-policies/4`]: new Response(null, { status: 204 }) },
    );
    expect(removed.calls.map(lineOf)).toEqual([`DELETE ${base}/deployment-branch-policies/4`]);
    const duplicate = await run(
      { intent: "add-pattern", pattern: "v*", type: "tag" },
      {
        [`POST ${base}/deployment-branch-policies`]: json(
          { code: "branch_policy_exists", detail: "x" },
          409,
        ),
      },
    );
    expect(duplicate.result).toMatchObject({ errors: { pattern: expect.any(String) } });
  });

  it("deletes the environment only once its name is typed", async () => {
    const replies = { [`DELETE ${base}`]: new Response(null, { status: 204 }) };
    const unconfirmed = await run({ intent: "delete", confirm: "prod" }, replies);
    expect(unconfirmed.calls).toHaveLength(0);
    expect(unconfirmed.result).toMatchObject({ errors: { confirm: expect.any(String) } });
    const deleted = await run({ intent: "delete", confirm: ENV }, replies);
    expect(deleted.calls.map(lineOf)).toEqual([`DELETE ${base}`]);
    expect(location(deleted.result)).toBe(`/acme/demo/settings/environments?deleted=${ENC}`);
  });

  it("refuses a post from another origin", async () => {
    const { context, calls } = api({});
    const request = new Request(`${ORIGIN}${pagePath}`, {
      method: "POST",
      headers: { Origin: "https://elsewhere.example" },
      body: new URLSearchParams({ intent: "delete", confirm: ENV }),
    });
    await expect(
      environmentAction({ request, context, params: envParams } as never),
    ).rejects.toBeDefined();
    expect(calls).toHaveLength(0);
  });

  it("links to the environment's secrets and variables", () => {
    const html = renderPage(EnvironmentPage, pagePath, {
      shell: { kind: "repository", repo, origin: ORIGIN },
      owner: "acme",
      repo: "demo",
      environment: environment(),
      patterns: [],
    });
    expect(html).toContain(`href="${pagePath}/secrets"`);
    expect(html).toContain(`href="${pagePath}/variables"`);
  });
});

describe("environment page paths and navigation", () => {
  const routeOf = (path: string) =>
    matchRoutes(
      routes.map((r) => ({ path: r.path ?? "", id: r.id ?? r.file })),
      path,
    )?.at(-1)?.route.id;

  it("match their pages, a secret named NEW included", () => {
    const at = `/acme/demo/settings/environments/${ENC}`;
    expect(routeOf("/acme/demo/settings/environments")).toBe("routes/ci.environments.tsx");
    expect(routeOf(at)).toBe("routes/ci.environment.tsx");
    expect(routeOf(`${at}/secrets`)).toBe("env.secrets");
    expect(routeOf(`${at}/secrets/new`)).toBe("env.secret.new");
    expect(routeOf(`${at}/secrets/NEW/edit`)).toBe("env.secret.edit");
    expect(routeOf(`${at}/variables/new`)).toBe("env.variable.new");
    for (const path of [at, `${at}/secrets`, "/acme/demo/settings/environments"])
      expect(isApiPath(path), path).toBe(false);
  });

  it("show Environments in the settings nav to an administrator only", () => {
    const data = (permissions: typeof ADMIN) => ({
      shell: { kind: "repository", repo: { ...repo, permissions }, origin: ORIGIN },
      owner: "acme",
      repo: "demo",
      environments: [],
      total: 0,
      pages: { next: null, first: null },
    });
    expect(renderPage(Environments, "/acme/demo/settings/environments", data(ADMIN))).toContain(
      'href="/acme/demo/settings/environments"',
    );
    const writer = renderPage(Environments, "/acme/demo/settings/environments", data(WRITER));
    expect(writer).not.toContain(">Environments</a>");
  });
});

describe("an environment whose name holds a %", () => {
  // React Router decodes a segment twice: `a%252Fb` reaches params as `a/b`.
  const routed = { owner: "acme", repo: "demo", environment: "a/b" };
  const page = "/acme/demo/settings/environments/a%252Fb";

  it("is read at its own path, not at the twice-decoded name's", async () => {
    const { context, calls } = api({
      "GET /api/repos/acme/demo": json(repo),
      "GET /api/repos/acme/demo/environments/a%252Fb": json({ ...environment(), name: "a%2Fb" }),
    });
    await environmentLoader({
      request: new Request(`${ORIGIN}${page}`),
      context,
      params: routed,
    } as never);
    expect(calls.map(lineOf)).toContain("GET /api/repos/acme/demo/environments/a%252Fb");
  });

  it("has its secrets listed at its own path", async () => {
    const { context, calls } = api({
      "GET /api/repos/acme/demo": json(repo),
      "GET /api/repos/acme/demo/environments/a%252Fb/secrets": json({
        total_count: 0,
        secrets: [],
      }),
    });
    await secretsLoader({
      request: new Request(`${ORIGIN}${page}/secrets`),
      context,
      params: routed,
    } as never);
    expect(calls.map(lineOf)).toContain("GET /api/repos/acme/demo/environments/a%252Fb/secrets");
  });
});

describe("deleting an environment reached by another spelling", () => {
  it("takes its name typed in any case", async () => {
    const { context, calls } = api({
      "DELETE /api/repos/acme/demo/environments/prod": new Response(null, { status: 204 }),
    });
    const result = await environmentAction({
      request: post("/acme/demo/settings/environments/prod", { intent: "delete", confirm: "Prod" }),
      context,
      params: { owner: "acme", repo: "demo", environment: "prod" },
    } as never);
    expect(calls.map(lineOf)).toEqual(["DELETE /api/repos/acme/demo/environments/prod"]);
    expect(location(result)).toBe("/acme/demo/settings/environments?deleted=prod");
  });
});

describe("name and pattern fields", () => {
  it("leave the length to the server, which counts characters, not UTF-16 units", () => {
    const list = renderPage(Environments, "/acme/demo/settings/environments", {
      shell: { kind: "repository", repo, origin: ORIGIN },
      owner: "acme",
      repo: "demo",
      environments: [],
      total: 0,
      pages: { next: null, first: null },
    });
    expect(list).not.toContain("maxLength");
    expect(list).not.toContain("maxlength");
  });
});

describe("an environment route reached by an encoded or differently cased static segment", () => {
  it("reads the name from its own segment, never the twice-decoded params", async () => {
    const replies = {
      "GET /api/repos/acme/demo": json(repo),
      "GET /api/repos/acme/demo/environments/a%252Fb/secrets": json({
        total_count: 0,
        secrets: [],
      }),
    };
    for (const page of [
      "/acme/demo/settings/%65nvironments/a%252Fb/secrets",
      "/acme/demo/Settings/Environments/a%252Fb/secrets",
    ]) {
      const { context, calls } = api(replies);
      await secretsLoader({
        request: new Request(`${ORIGIN}${page}`),
        context,
        params: { owner: "acme", repo: "demo", environment: "a/b" },
      } as never);
      expect(calls.map(lineOf), page).toContain(
        "GET /api/repos/acme/demo/environments/a%252Fb/secrets",
      );
    }
  });

  it("answers 404 for a malformed escape, calling nothing", async () => {
    const { context, calls } = api({ "GET /api/repos/acme/demo": json(repo) });
    await expect(
      secretsLoader({
        request: new Request(`${ORIGIN}/acme/demo/settings/environments/%E0%A4%A/secrets`),
        context,
        params: { owner: "acme", repo: "demo", environment: "x" },
      } as never),
    ).rejects.toMatchObject({ status: 404 });
    expect(calls.filter((c) => lineOf(c).includes("/environments/"))).toHaveLength(0);
  });
});

describe("links to environments React Router's data requests could mistake", () => {
  it("escape a name that is _ or ends in .data", () => {
    expect(environmentPath("acme", "demo", "_")).toBe("/acme/demo/settings/environments/%5F");
    expect(environmentPath("acme", "demo", "release.data")).toBe(
      "/acme/demo/settings/environments/release%2Edata",
    );
    expect(environmentPath("acme", "demo", "release")).toBe(
      "/acme/demo/settings/environments/release",
    );
  });

  it("read back the name from the escaped page and its data request", async () => {
    for (const [path, name] of [
      ["/acme/demo/settings/environments/%5F", "_"],
      ["/acme/demo/settings/environments/%5F.data", "_"],
      ["/acme/demo/settings/environments/release%2Edata", "release.data"],
      ["/acme/demo/settings/environments/release%2Edata.data", "release.data"],
    ] as const) {
      const api_ = `/api/repos/acme/demo/environments/${encodeURIComponent(name)}`;
      const { context, calls } = api({
        "GET /api/repos/acme/demo": json(repo),
        [`GET ${api_}`]: json({ ...environment(), name }),
      });
      await environmentLoader({
        request: new Request(`${ORIGIN}${path}`),
        context,
        params: { owner: "acme", repo: "demo", environment: name },
      } as never);
      expect(calls.map(lineOf), path).toContain(`GET ${api_}`);
    }
  });
});

describe("the policy form of an environment with patterns", () => {
  it("says choosing another policy deletes them, and leaves the pattern length to the server", () => {
    const html = renderPage(EnvironmentPage, `/acme/demo/settings/environments/${ENC}`, {
      shell: { kind: "repository", repo, origin: ORIGIN },
      owner: "acme",
      repo: "demo",
      environment: environment(CUSTOM),
      patterns: [{ id: 1, name: "release/*", type: "branch" }],
    });
    expect(html.replaceAll("<!-- -->", "")).toContain("deletes its 1 pattern");
    expect(html).not.toMatch(/maxlength/i);
  });
});

describe("forms on the pages of an environment whose name holds /", () => {
  // biome-ignore lint/suspicious/noExplicitAny: each route's own props
  const actionsOf = (
    Component: ComponentType<any>,
    pattern: string,
    url: string,
    loaderData: unknown,
  ) => {
    const Stub = createRoutesStub([{ id: "page", path: pattern, Component }]);
    const html = renderToString(
      <Stub initialEntries={[url]} hydrationData={{ loaderData: { page: loaderData } }} />,
    );
    return [...html.matchAll(/<form[^>]*action="([^"]*)"/g)].map((m) => m[1]);
  };
  const shell = { kind: "repository", repo, origin: ORIGIN } as const;
  const at = "/acme/demo/settings/environments/eu%2Fprod";

  it("post to the environment's page, its name encoded once", () => {
    const actions = actionsOf(
      EnvironmentPage,
      "/:owner/:repo/settings/environments/:environment",
      at,
      {
        shell,
        owner: "acme",
        repo: "demo",
        environment: { ...environment(CUSTOM), name: "eu/prod" },
        patterns: [{ id: 1, name: "release/*", type: "branch" }],
      },
    );
    expect(actions.length).toBeGreaterThanOrEqual(4);
    for (const action of actions) expect(action).toBe(at);
  });

  it("post a secret or variable to its own page, its name encoded once", () => {
    const scope = { kind: "environment", owner: "acme", repo: "demo", environment: "eu/prod" };
    const secret = actionsOf(
      SecretForm,
      "/:owner/:repo/settings/environments/:environment/secrets/new",
      `${at}/secrets/new`,
      { shell, scope, secret: null, access: null },
    );
    expect(secret).toEqual([`${at}/secrets/new`]);
    const variable = actionsOf(
      VariableForm,
      "/:owner/:repo/settings/environments/:environment/variables/:name/edit",
      `${at}/variables/REGION/edit`,
      {
        shell,
        scope,
        variable: { name: "REGION", value: "eu", created_at: T, updated_at: T },
        access: null,
      },
    );
    expect(variable.length).toBeGreaterThan(0);
    for (const action of variable) expect(action).toBe(`${at}/variables/REGION/edit`);
  });
});
