import { describe, expect, it } from "vitest";
import Access, { action, loader } from "../app/routes/repo.settings.access.js";
import { formPost, json, ORIGIN } from "./helpers/context.js";
import { api, repo as baseRepo, pathOf } from "./helpers/pulls.js";
import { escaped, HOSTILE, renderPage } from "./helpers/render.js";

const ADMIN = { admin: true, maintain: true, push: true, triage: true, pull: true };
const READER = { admin: false, maintain: false, push: false, triage: false, pull: true };
const params = { owner: "ada", repo: "demo" };
const PATH = "/ada/demo/settings/access";
const repoOf = (permissions: typeof ADMIN, owner_type = "User") => ({
  ...baseRepo,
  owner_type,
  permissions,
});
const collaborators = [
  { id: "usr_1", login: "bo", permission: "push" },
  { id: "usr_2", login: "cy", permission: "pull" },
];

const page = (permissions = ADMIN, extra: Record<string, unknown> = {}) => ({
  repo: repoOf(permissions),
  collaborators,
  pages: { next: null, first: null },
  ...extra,
});

async function act(fields: Record<string, string>, reply = () => json({}, 200)) {
  const { context, calls } = api({
    "PUT /api/repos/ada/demo/collaborators/bo": reply,
    "DELETE /api/repos/ada/demo/collaborators/bo": reply,
    "DELETE /api/repos/ada/demo/collaborators/add": reply,
  });
  const result = await action({ request: formPost(PATH, fields), context, params } as never);
  return { result, calls };
}

describe("the collaborators list", () => {
  it("asks for one page by its cursor and links the next", async () => {
    const { context, calls } = api({
      "GET /api/repos/ada/demo": () => json(repoOf(ADMIN)),
      "GET /api/repos/ada/demo/collaborators": () => json({ collaborators, next_cursor: "c2" }),
    });
    const data = await loader({
      request: new Request(`${ORIGIN}${PATH}?cursor=c1`),
      context,
      params,
    } as never);
    expect(calls.map(pathOf)).toContain(
      "GET /api/repos/ada/demo/collaborators?per_page=30&cursor=c1",
    );
    expect(data.pages).toEqual({ next: `${PATH}?cursor=c2`, first: PATH });
  });

  it("gives an administrator a role picker and removal per row, and the add form", () => {
    const html = renderPage(Access, PATH, page());
    expect(html).toContain('aria-label="Role for bo"');
    expect(html).toMatch(/Remove<span class="visually-hidden"> bo<\/span>/);
    expect(html).toContain("Add collaborator");
    expect(html).toContain(
      '<input id="add-role-push" type="radio" name="permission" checked="" value="push"/>',
    );
  });

  it("shows a reader the roles, with no form", () => {
    const html = renderPage(Access, PATH, page(READER));
    expect(html).not.toContain("<form");
    expect(html).toContain("Write");
    expect(html).toContain("Only the repository&#x27;s administrators change who has access.");
  });

  it("says organization members and teams are managed in the organization", () => {
    const html = renderPage(Access, PATH, {
      ...page(),
      repo: repoOf(ADMIN, "Organization"),
    });
    expect(html).toContain("its teams get access through the organization");
  });

  it("gives a deleted account's placeholder row no controls, so they never reach a user named ghost", () => {
    const html = renderPage(Access, PATH, {
      ...page(),
      collaborators: [{ id: "usr_9", login: "ghost", permission: "admin" }],
    });
    expect(html).not.toContain('aria-label="Role for ghost"');
    expect(html).not.toContain('name="username" value="ghost"');
    expect(html).toContain("Listed as ghost, as an account being deleted is");
    expect(html).toContain("Remove a collaborator by handle");
  });

  it("writes a hostile login as text", () => {
    const html = renderPage(Access, PATH, {
      ...page(),
      collaborators: [{ id: "usr_3", login: HOSTILE, permission: "pull" }],
    });
    expect(html).not.toContain(HOSTILE);
    expect(html).toContain(escaped(HOSTILE));
  });
});

describe("changing access", () => {
  it("adds a collaborator with the role chosen", async () => {
    const { result, calls } = await act({
      intent: "add",
      username: " bo ",
      permission: "maintain",
    });
    expect(calls.map(pathOf)).toEqual(["PUT /api/repos/ada/demo/collaborators/bo"]);
    expect(await calls[0]?.json()).toEqual({ permission: "maintain" });
    expect(result).toEqual({ done: "Gave bo the Maintain role." });
  });

  it("changes a role and removes a collaborator", async () => {
    expect((await act({ intent: "set", username: "bo", permission: "pull" })).result).toEqual({
      done: "Changed bo's role to Read.",
    });
    const removed = await act({ intent: "remove", username: "bo" });
    expect(removed.calls.map(pathOf)).toEqual(["DELETE /api/repos/ada/demo/collaborators/bo"]);
    expect(removed.result).toEqual({ done: "Removed bo's direct access." });
  });

  it("refuses a malformed handle or role without calling the API", async () => {
    for (const fields of [
      { intent: "add", username: "../x", permission: "push" },
      { intent: "add", username: "bo", permission: "owner" },
    ]) {
      const { result, calls } = await act(fields);
      expect(calls).toHaveLength(0);
      expect(result).toHaveProperty("error");
    }
  });

  it("shows the API's refusal by the add form, keeping the handle and role chosen", async () => {
    const { result } = await act({ intent: "add", username: "bo", permission: "triage" }, () =>
      json({ detail: "No such user." }, 404),
    );
    expect(result).toEqual({
      error: "No such user.",
      at: "add",
      username: "bo",
      permission: "triage",
    });
    const html = renderPage(Access, PATH, page(), result);
    expect(html).toMatch(/<input[^>]*id="username"[^>]*aria-invalid="true"[^>]*value="bo"/);
    expect(html).toContain('id="username-error"');
    expect(html).toMatch(/<input[^>]*id="add-role-triage"[^>]*checked=""/);
    expect(html).not.toMatch(/<input[^>]*id="add-role-push"[^>]*checked=""/);
  });

  it("keeps the role chosen when the handle is malformed", async () => {
    const { result } = await act({ intent: "add", username: "../x", permission: "pull" });
    expect(result).toMatchObject({ at: "add", permission: "pull" });
    expect(renderPage(Access, PATH, page(), result)).toMatch(
      /<input[^>]*id="add-role-pull"[^>]*checked=""/,
    );
  });

  it("shows a remove-by-handle refusal by that field, even for the handle add", async () => {
    const { result } = await act({ intent: "remove", username: "add", form: "by-handle" }, () =>
      json({ detail: "add has no direct access." }, 404),
    );
    expect(result).toEqual({
      error: "add has no direct access.",
      at: "by-handle",
      username: "add",
    });
    const html = renderPage(Access, PATH, page(), result);
    expect(html).toMatch(/<input[^>]*id="remove-username"[^>]*aria-invalid="true"[^>]*value="add"/);
    expect(html).not.toMatch(/<input[^>]*id="username"[^>]*aria-invalid/);
  });

  it("refuses a post from another origin", async () => {
    const { context, calls } = api({});
    const request = new Request(`${ORIGIN}${PATH}`, {
      method: "POST",
      headers: { Origin: "https://elsewhere.test" },
      body: new URLSearchParams({ intent: "remove", username: "bo" }),
    });
    await expect(action({ request, context, params } as never)).rejects.toMatchObject({
      init: { status: 403 },
    });
    expect(calls).toHaveLength(0);
  });
});
