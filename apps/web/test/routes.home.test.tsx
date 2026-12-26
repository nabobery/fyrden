// The home page: a signed-out visitor's landing keeps its points a list.

import { describe, expect, it } from "vitest";
import Index, { action, loader } from "../app/routes/_index.js";
import { fakeApi, formPost, json, ORIGIN } from "./helpers/context.js";
import { renderPage } from "./helpers/render.js";

describe("the signed-out landing", () => {
  it("keeps its markerless points a list of three items", () => {
    const html = renderPage(Index, "/", { user: null });
    const list = /<ul role="list" class="landing-points">([\s\S]*?)<\/ul>/.exec(html);
    expect(list?.[1]?.match(/<li>/g)).toHaveLength(3);
  });
});

const signedIn = (extra: Record<string, unknown> = {}) => ({
  user: { id: "usr_1", handle: "ada" },
  repos: [],
  pages: { next: null, first: null },
  newRepository: false,
  ...extra,
});

const nameFields = (html: string) => html.match(/<input[^>]*id="name"[^>]*>/g) ?? [];

describe("a new repository", () => {
  it("opens from a header link that works without scripts", () => {
    const html = renderPage(Index, "/", signedIn());
    expect(html).toMatch(/<a class="button primary home-new-repository" href="\/\?new=1">/);
    expect(html).toMatch(/<dialog[^>]*class="panel new-repository"[^>]*aria-labelledby="new-repo"/);
    expect(html).not.toMatch(/<dialog[^>]*\bopen\b/);
    expect(html).not.toContain('class="action-panel"');
    expect(nameFields(html)).toHaveLength(1);
  });

  it("is a form on the page at ?new=1, with no dialog", () => {
    const html = renderPage(Index, "/?new=1", signedIn({ newRepository: true }));
    expect(html).toContain('class="action-panel"');
    expect(html).not.toContain("<dialog");
    expect(nameFields(html)).toHaveLength(1);
  });

  it("is a form on the page after a refusal sent without scripts, keeping what was typed", () => {
    const refused = { error: "The name is taken.", name: "demo", description: "A demo" };
    const html = renderPage(Index, "/", signedIn(), refused);
    expect(html).toContain('class="action-panel"');
    expect(html).not.toContain("<dialog");
    expect(nameFields(html)[0]).toContain('value="demo"');
    expect(html).toMatch(/<input[^>]*id="description"[^>]*value="A demo"/);
    expect(html).toContain("The name is taken.");
  });

  it("gives back what was typed with the API's refusal", async () => {
    const { context } = fakeApi(() =>
      json({ status: 422, code: "name_taken", detail: "The name is taken." }, 422),
    );
    const request = formPost("/", { name: " demo ", description: "A demo" });
    expect(await action({ request, context, params: {} } as never)).toEqual({
      error: "The name is taken.",
      name: "demo",
      description: "A demo",
    });
  });

  it("creates the repository with its description in one request", async () => {
    const { context, calls } = fakeApi(() =>
      json({ owner: "ada", name: "demo", description: "A demo" }, 201),
    );
    const request = formPost("/", { name: " demo ", description: " A demo " });
    const answer = (await action({ request, context, params: {} } as never)) as Response;
    expect(answer.headers.get("Location")).toBe("/ada/demo");
    const sent = await Promise.all(
      calls.map(async (call) => [call.method, new URL(call.url).pathname, await call.json()]),
    );
    expect(sent).toEqual([["POST", "/api/user/repos", { name: "demo", description: "A demo" }]]);
  });

  it("asks for repositories without ?new=1, and keeps it out of the page links", async () => {
    const { context, calls } = fakeApi((request) => {
      const path = new URL(request.url).pathname;
      if (path === "/auth/session") return json({ user: { id: "usr_1", handle: "ada" } });
      return json({ repos: [], next_cursor: "C2" });
    });
    const request = new Request(`${ORIGIN}/?new=1&cursor=C1`, {
      headers: { Cookie: "__Host-fyrden_session=s" },
    });
    const data = await loader({ request, context, params: {} } as never);
    expect(data).toMatchObject({
      newRepository: true,
      pages: { next: "/?cursor=C2", first: "/" },
    });
    const asked = calls
      .map((c) => new URL(c.url))
      .filter((u) => u.pathname === "/api/user/repos")
      .map((u) => u.search);
    expect(asked).toEqual(["?per_page=100&cursor=C1"]);
  });
});
