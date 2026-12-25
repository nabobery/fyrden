// A repository's settings form: saving other settings leaves its expiry as
// it was, to the millisecond; a date chosen means the end of that day, UTC.

import { describe, expect, it } from "vitest";
import Settings, { action } from "../app/routes/repo.settings.js";
import { fakeApi, formPost, json } from "./helpers/context.js";
import { repo } from "./helpers/pulls.js";
import { renderPage } from "./helpers/render.js";

async function save(fields: Record<string, string>): Promise<Record<string, unknown>> {
  const { context, calls } = fakeApi(() => json({}));
  const args = {
    request: formPost("/ada/demo/settings", {
      intent: "save",
      description: "d",
      default_branch: "main",
      ...fields,
    }),
    context,
    params: { owner: "ada", repo: "demo" },
  };
  expect(await action(args as never)).toEqual({ saved: true });
  const call = calls[0] as Request;
  expect(`${call.method} ${new URL(call.url).pathname}`).toBe("PATCH /api/repos/ada/demo");
  return call.json();
}

describe("saving a repository's settings", () => {
  it("leaves its expiry alone when its date is not changed", async () => {
    const body = await save({ expires_at: "2030-01-02", expires_shown: "2030-01-02" });
    expect(body).not.toHaveProperty("expires_at");
    expect(body).toMatchObject({ description: "d", default_branch: "main" });
  });

  it("sets a new date's end of day (UTC), or clears it", async () => {
    expect(await save({ expires_at: "2030-01-03", expires_shown: "2030-01-02" })).toMatchObject({
      expires_at: Date.parse("2030-01-03T23:59:59.999Z"),
    });
    expect(await save({ expires_at: "", expires_shown: "2030-01-02" })).toMatchObject({
      expires_at: null,
    });
    expect(await save({ expires_at: "2030-01-03", expires_shown: "" })).toMatchObject({
      expires_at: Date.parse("2030-01-03T23:59:59.999Z"),
    });
  });
});

describe("the general page's rulesets", () => {
  it("lists each by name, linked to its editor, and links to manage them", () => {
    const html = renderPage(Settings, "/ada/demo/settings", {
      repo: { ...repo, permissions: { admin: true } },
      rulesets: [{ id: 4, name: "main", enforcement: "evaluate" }],
    });
    expect(html).toContain('href="/ada/demo/settings/rules/4"');
    expect(html).toMatch(/data-tone="running"[^>]*>evaluate</);
    expect(html).toMatch(
      /<a class="button" href="\/ada\/demo\/settings\/rules"[^>]*>Manage rulesets<\/a>/,
    );
    expect(html).not.toContain("managed through the API");
  });
});

describe("a refused change, on the page", () => {
  const ADMIN = { admin: true, maintain: true, push: true, triage: true, pull: true };
  const answer = async (fields: Record<string, string>, reply: () => Response) => {
    const { context, calls } = fakeApi(reply);
    const result = await action({
      request: formPost("/ada/demo/settings", fields),
      context,
      params: { owner: "ada", repo: "demo" },
    } as never);
    const html = renderPage(
      Settings,
      "/ada/demo/settings",
      { repo: { ...repo, permissions: ADMIN }, rulesets: [] },
      result,
    );
    return { html, calls };
  };
  const sectionOf = (html: string, id: string) => {
    const start = html.indexOf(`aria-labelledby="${id}"`);
    return html.slice(start, html.indexOf("</section>", start));
  };
  const refused = () => json({ detail: "Not now." }, 409);

  it("says a mistyped name by the confirmation field, which names the error", async () => {
    const { html, calls } = await answer({ intent: "delete", confirm: "dem" }, refused);
    expect(calls).toHaveLength(0);
    expect(html.match(/role="alert"/g)).toHaveLength(1);
    const danger = sectionOf(html, "danger");
    expect(danger).toMatch(
      /<input(?=[^>]*\bid="confirm")(?=[^>]*\bname="confirm")(?=[^>]*aria-invalid="true")(?=[^>]*aria-describedby="confirm-error")[^>]*>/,
    );
    expect(danger).toMatch(
      /<p(?=[^>]*\bid="confirm-error")(?=[^>]*role="alert")[^>]*>Type the repository/,
    );
  });

  it("says an API's refusal to delete by the deletion, and a refused save by its form", async () => {
    const deleting = await answer({ intent: "delete", confirm: "demo" }, refused);
    expect(deleting.html.match(/role="alert"/g)).toHaveLength(1);
    expect(sectionOf(deleting.html, "danger")).toMatch(/role="alert"[^>]*>Not now\./);
    expect(sectionOf(deleting.html, "danger")).not.toContain("aria-invalid");
    const saving = await answer(
      { intent: "save", description: "d", default_branch: "main" },
      refused,
    );
    expect(saving.html.match(/role="alert"/g)).toHaveLength(1);
    expect(sectionOf(saving.html, "general")).toMatch(/role="alert"[^>]*>Not now\./);
  });
});
