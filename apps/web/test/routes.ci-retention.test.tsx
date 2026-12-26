import { describe, expect, it } from "vitest";
import RetentionSettings, {
  action as retentionAction,
  loader as retentionLoader,
} from "../app/routes/ci.retention.js";
import { isApiPath } from "../workers/app.js";
import { fakeApi, json, ORIGIN } from "./helpers/context.js";
import { repo as baseRepo } from "./helpers/pulls.js";
import { renderPage } from "./helpers/render.js";

const ADMIN = { admin: true, maintain: true, push: true, triage: true, pull: true };
const WRITER = { admin: false, maintain: false, push: true, triage: true, pull: true };
const repo = { ...baseRepo, id: "rep_1", owner_type: "User", permissions: ADMIN };
const params = { owner: "ada", repo: "demo" };
const REPO_API = "/api/repos/ada/demo/actions/permissions/artifact-and-log-retention";
const ORG_API = "/api/orgs/acme/actions/permissions/artifact-and-log-retention";

function api(routes: Record<string, Response | ((r: Request) => Response)>) {
  return fakeApi(async (request) => {
    const url = new URL(request.url);
    const reply = routes[`${request.method} ${url.pathname}`];
    if (reply === undefined) return json({ code: "not_found", detail: "Not found" }, 404);
    return typeof reply === "function" ? reply(request) : reply.clone();
  });
}

const post = (path: string, fields: Record<string, string>, origin = ORIGIN) =>
  new Request(`${ORIGIN}${path}`, {
    method: "POST",
    headers: {
      Origin: origin,
      Cookie: "__Host-fyrden_session=s",
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: new URLSearchParams(fields).toString(),
  });

const lineOf = (call: Request) => `${call.method} ${new URL(call.url).pathname}`;

describe("a repository's Actions settings", () => {
  const path = "/ada/demo/settings/actions";

  it("read the retention with the repository", async () => {
    const retention = { days: 30, maximum_allowed_days: 60, inherited: true };
    const { context } = api({
      "GET /api/repos/ada/demo": json(repo),
      [`GET ${REPO_API}`]: json(retention),
    });
    const data = await retentionLoader({
      request: new Request(`${ORIGIN}${path}`),
      context,
      params,
    } as never);
    expect(data).toMatchObject({ retention, scope: { kind: "repository" } });
  });

  it("answer the API's refusal to read as the page's", async () => {
    const { context } = api({
      "GET /api/repos/ada/demo": json({ ...repo, permissions: WRITER }),
      [`GET ${REPO_API}`]: json({ status: 404, code: "repo_not_found" }, 404),
    });
    const request = new Request(`${ORIGIN}${path}`, {
      headers: { Cookie: "__Host-fyrden_session=s" },
    });
    await expect(retentionLoader({ request, context, params } as never)).rejects.toMatchObject({
      init: { status: 404 },
    });
  });

  it("save the days with PUT and say so", async () => {
    const { context, calls } = api({ [`PUT ${REPO_API}`]: new Response(null, { status: 204 }) });
    const result = (await retentionAction({
      request: post(path, { intent: "save", days: "14" }),
      context,
      params,
    } as never)) as Response;
    expect(calls.map(lineOf)).toEqual([`PUT ${REPO_API}`]);
    expect(await (calls[0] as Request).clone().json()).toEqual({ days: 14 });
    expect(result.headers.get("Location")).toBe(`${path}?saved=14`);
  });

  it("show the API's refusal, naming the maximum, and keep what was typed", async () => {
    const detail = "The retention must be a whole number of days from 7 to 30.";
    const { context } = api({
      [`PUT ${REPO_API}`]: json({ status: 422, code: "invalid_retention", detail }, 422),
    });
    const result = await retentionAction({
      request: post(path, { intent: "save", days: "31" }),
      context,
      params,
    } as never);
    expect(result).toEqual({ error: detail, days: "31" });
  });

  it("refuse what is not a whole number without calling the API", async () => {
    const { context, calls } = api({});
    for (const days of ["", "7.5", "-1", "abc"])
      expect(
        await retentionAction({
          request: post(path, { intent: "save", days }),
          context,
          params,
        } as never),
      ).toMatchObject({ error: "Enter a whole number of days." });
    expect(calls).toHaveLength(0);
  });

  it("refuse a form past the size bound with 413, unread by the API", async () => {
    const { context, calls } = api({});
    await expect(
      retentionAction({
        request: post(path, { intent: "save", days: "1".repeat(2 * 1024 * 1024) }),
        context,
        params,
      } as never),
    ).rejects.toMatchObject({ init: { status: 413 } });
    expect(calls).toHaveLength(0);
  });

  it("go back to inheriting with DELETE", async () => {
    const { context, calls } = api({ [`DELETE ${REPO_API}`]: new Response(null, { status: 204 }) });
    const result = (await retentionAction({
      request: post(path, { intent: "inherit" }),
      context,
      params,
    } as never)) as Response;
    expect(calls.map(lineOf)).toEqual([`DELETE ${REPO_API}`]);
    expect(result.headers.get("Location")).toBe(`${path}?saved=inherit`);
  });

  it("refuse a post from another origin", async () => {
    const { context, calls } = api({});
    await expect(
      retentionAction({
        request: post(path, { intent: "save", days: "14" }, "https://evil.example"),
        context,
        params,
      } as never),
    ).rejects.toBeDefined();
    expect(calls).toHaveLength(0);
  });

  it("render the field within the range, and offer to inherit only when set", () => {
    const page = (inherited: boolean) =>
      renderPage(RetentionSettings, path, {
        shell: { kind: "repository", repo },
        scope: { kind: "repository", owner: "ada", repo: "demo" },
        retention: { days: 20, maximum_allowed_days: 45, inherited },
      });
    const set = page(false);
    const input = set.match(/<input[^>]*name="days"[^>]*>/)?.[0] ?? "";
    expect(input).toContain('min="7"');
    expect(input).toContain('max="45"');
    expect(set).toContain('value="20"');
    expect(set).toContain('value="inherit"');
    expect(page(true)).not.toContain('value="inherit"');
  });

  it("are in the settings nav for an administrator only", () => {
    const page = (permissions: typeof ADMIN) =>
      renderPage(RetentionSettings, path, {
        shell: { kind: "repository", repo: { ...repo, permissions } },
        scope: { kind: "repository", owner: "ada", repo: "demo" },
        retention: { days: 20, maximum_allowed_days: 45, inherited: true },
      });
    expect(page(ADMIN)).toContain(`href="${path}"`);
    expect(page(WRITER)).not.toContain(`href="${path}"`);
  });

  it("stay the web Worker's own page", () => {
    expect(isApiPath(path)).toBe(false);
    expect(isApiPath("/settings/orgs/acme/actions")).toBe(false);
  });
});

describe("an organization's Actions settings", () => {
  it("read and save the organization's retention", async () => {
    const retention = { days: 90, maximum_allowed_days: 90, inherited: true };
    const read = api({ [`GET ${ORG_API}`]: json(retention) });
    expect(
      await retentionLoader({
        request: new Request(`${ORIGIN}/settings/orgs/acme/actions`),
        context: read.context,
        params: { org: "acme" },
      } as never),
    ).toMatchObject({ retention, scope: { kind: "organization", org: "acme" } });
    const saved = api({ [`PUT ${ORG_API}`]: new Response(null, { status: 204 }) });
    const result = (await retentionAction({
      request: post("/settings/orgs/acme/actions", { intent: "save", days: "60" }),
      context: saved.context,
      params: { org: "acme" },
    } as never)) as Response;
    expect(saved.calls.map(lineOf)).toEqual([`PUT ${ORG_API}`]);
    expect(result.headers.get("Location")).toBe("/settings/orgs/acme/actions?saved=60");
  });
});
