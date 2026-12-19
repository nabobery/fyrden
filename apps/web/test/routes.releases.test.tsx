// Releases: the list and page show what a viewer may see, hostile text as
// text, and what became of a tag; forms create, save, publish and delete, a
// refusal keeping what was written; a slashed tag survives every link.

import { describe, expect, it } from "vitest";
import {
  isLatestRelease,
  latestRelease,
  releaseBadge,
  releasePage,
  sourceArchive,
  tagNotice,
} from "../app/lib/releases.js";
import {
  action as pageAction,
  loader as pageLoader,
  default as ReleasePage,
} from "../app/routes/repo.release.js";
import { default as EditRelease, action as editAction } from "../app/routes/repo.release-edit.js";
import { action as newAction } from "../app/routes/repo.release-new.js";
import { loader, default as Releases } from "../app/routes/repo.releases.js";
import { formPost, json, ORIGIN } from "./helpers/context.js";
import { api, pathOf, repo, VIEWER } from "./helpers/pulls.js";
import { ACTIVE_TAG, escaped, HOSTILE, renderPage } from "./helpers/render.js";

const params = { owner: "ada", repo: "demo" };
const ALL = { admin: true, maintain: true, push: true, triage: true, pull: true };
const READ_ONLY = { admin: false, maintain: false, push: false, triage: false, pull: true };
const SHA = "a".repeat(40);

function release(overrides: Record<string, unknown> = {}) {
  return {
    id: 1,
    tag_name: "v1/rc",
    name: "One",
    body: "Notes",
    draft: false,
    prerelease: false,
    author: { id: VIEWER },
    tag_sha: SHA,
    commit_sha: SHA,
    current_tag_sha: null,
    tag_state: "current",
    published_at: 5,
    created_at: 1,
    updated_at: 5,
    version: 2,
    assets: [],
    ...overrides,
  };
}

const bodyOfChange = (calls: Request[]) => {
  const sent = calls.find((c) => c.method !== "GET" && !c.url.includes("/auth/"));
  return sent?.clone().json() as Promise<Record<string, unknown>>;
};

describe("how a release reads", () => {
  it("says its kind in words", () => {
    expect(releaseBadge({ draft: true, prerelease: true })).toEqual({
      label: "Draft",
      tone: "draft",
    });
    expect(releaseBadge({ draft: false, prerelease: true })).toEqual({
      label: "Prerelease",
      tone: "prerelease",
    });
    expect(releaseBadge({ draft: false, prerelease: false })).toEqual({
      label: "Published",
      tone: "active",
    });
  });

  it("says what became of a tag only when it changed, and where the archives stay", () => {
    expect(tagNotice({ tag_state: "current", commit_sha: SHA })).toBeNull();
    expect(tagNotice({ tag_state: null, commit_sha: null })).toBeNull();
    expect(tagNotice({ tag_state: "moved", commit_sha: SHA })).toContain("aaaaaaa");
    expect(tagNotice({ tag_state: "deleted", commit_sha: SHA })).toContain("deleted");
  });

  it("links a slashed or odd tag by segments, and archives by the recorded commit", () => {
    expect(releasePage("ada", "demo", "v1/r c#")).toBe("/ada/demo/releases/tag/v1/r%20c%23");
    expect(sourceArchive("ada", "demo", "zip", SHA)).toBe(`/ada/demo/archive/zip?ref=${SHA}`);
  });
});

describe("the releases list", () => {
  it("asks for a page, and links the next", async () => {
    const { context, calls } = api({
      "GET /api/repos/ada/demo": () => json({ ...repo, permissions: ALL }),
      "GET /api/repos/ada/demo/releases": () => json({ releases: [release()], next_cursor: "N" }),
    });
    const data = await loader({
      request: new Request(`${ORIGIN}/ada/demo/releases?cursor=C`),
      context,
      params,
    } as never);
    expect(calls.map(pathOf)).toContain("GET /api/repos/ada/demo/releases?per_page=30&cursor=C");
    expect(data.pages.next).toBe("/ada/demo/releases?cursor=N");
  });

  const page = (overrides: Record<string, unknown> = {}) => ({
    repo: { ...repo, permissions: ALL },
    releases: [release()],
    latest: null,
    pages: { next: null, first: null },
    ...overrides,
  });

  it("shows hostile text as text, and the state in words", () => {
    const html = renderPage(
      Releases,
      "/ada/demo/releases",
      page({ releases: [release({ name: HOSTILE, tag_state: "moved" })] }),
    );
    expect(html).toContain(escaped(HOSTILE));
    expect(html).not.toMatch(ACTIVE_TAG);
    expect(html).toContain("Published");
    expect(html).toContain("has moved");
    expect(html).toContain('href="/ada/demo/releases/tag/v1/rc"');
  });

  it("marks the release the API calls latest, and none when it names none", async () => {
    const { context, calls } = api({
      "GET /api/repos/ada/demo": () => json({ ...repo, permissions: ALL }),
      "GET /api/repos/ada/demo/releases": () =>
        json({
          releases: [
            release({ id: 5, tag_name: "v5", draft: true, published_at: null }),
            release({ id: 4, tag_name: "v4" }),
            release({ id: 3, tag_name: "v3" }),
          ],
          next_cursor: null,
        }),
      "GET /api/repos/ada/demo/releases/latest": () => json(release({ id: 4, tag_name: "v4" })),
    });
    const data = await loader({
      request: new Request(`${ORIGIN}/ada/demo/releases`),
      context,
      params,
    } as never);
    expect(calls.map(pathOf)).toContain("GET /api/repos/ada/demo/releases/latest");
    expect(data.latest).toEqual({ id: 4, version: 2 });
    const html = renderPage(Releases, "/ada/demo/releases", page({ ...data }));
    const rows = html.split("<li").slice(1);
    const latestRows = rows.filter((row) => row.includes('data-tone="latest">Latest<'));
    expect(latestRows).toHaveLength(1);
    expect(latestRows[0]).toContain('<code class="record-tag">v4</code>');
    const none = renderPage(Releases, "/ada/demo/releases", page({ latest: null }));
    expect(none).not.toContain("Latest");
  });

  it("marks no row latest when the list and the latest read disagree about it", () => {
    const latest = { id: 4, version: 2 };
    const listed = (overrides: Record<string, unknown>) =>
      renderPage(
        Releases,
        "/ada/demo/releases",
        page({ releases: [release({ id: 4, ...overrides })], latest }),
      );
    expect(listed({ draft: true, version: 1, published_at: null })).not.toContain("Latest");
    expect(listed({ prerelease: true, version: 2 })).not.toContain("Latest");
    expect(listed({ version: 1 })).not.toContain("Latest");
    expect(listed({ version: 2 })).toContain('data-tone="latest">Latest<');
  });

  it("names no latest release unless the API answers with one", () => {
    const answer = (status: number, body: unknown) => latestRelease({ status, body });
    expect(answer(200, release({ id: 4, version: 7 }))).toEqual({ id: 4, version: 7 });
    expect(answer(404, { code: "release_not_found" })).toBeNull();
    expect(answer(403, { code: "forbidden" })).toBeNull();
    expect(answer(429, { code: "rate_limited" })).toBeNull();
    expect(answer(500, null)).toBeNull();
    expect(answer(200, null)).toBeNull();
    expect(answer(200, { id: "4", version: 7 })).toBeNull();
    expect(answer(200, { id: 4 })).toBeNull();
  });

  it("calls only a published, non-prerelease release at the latest id and version latest", () => {
    const latest = { id: 4, version: 2 };
    const candidate = { id: 4, version: 2, draft: false, prerelease: false };
    expect(isLatestRelease(candidate, latest)).toBe(true);
    expect(isLatestRelease(candidate, null)).toBe(false);
    expect(isLatestRelease({ ...candidate, id: 3 }, latest)).toBe(false);
    expect(isLatestRelease({ ...candidate, version: 1 }, latest)).toBe(false);
    expect(isLatestRelease({ ...candidate, draft: true }, latest)).toBe(false);
    expect(isLatestRelease({ ...candidate, prerelease: true }, latest)).toBe(false);
  });

  it("offers a new release to those who can write", () => {
    expect(renderPage(Releases, "/ada/demo/releases", page())).toContain("New release");
    expect(
      renderPage(
        Releases,
        "/ada/demo/releases",
        page({ repo: { ...repo, permissions: READ_ONLY } }),
      ),
    ).not.toContain("New release");
  });
});

describe("a release's page", () => {
  it("reads a slashed tag by segments", async () => {
    const { context, calls } = api({
      "GET /api/repos/ada/demo": () => json({ ...repo, permissions: ALL }),
      "GET /api/repos/ada/demo/releases/tags/v1/rc": () => json(release()),
    });
    await pageLoader({
      request: new Request(`${ORIGIN}/ada/demo/releases/tag/v1/rc`, {
        headers: { Cookie: "__Host-fyrden_session=s" },
      }),
      context,
      params: { ...params, "*": "v1/rc" },
    } as never);
    expect(calls.map(pathOf)).toContain("GET /api/repos/ada/demo/releases/tags/v1/rc");
  });

  it("reads a tag holding a literal %2F as itself, not as a slash", async () => {
    const { context, calls } = api({
      "GET /api/repos/ada/demo": () => json({ ...repo, permissions: ALL }),
      "GET /api/repos/ada/demo/releases/tags/v%252Frc": () => json(release()),
    });
    await pageLoader({
      request: new Request(`${ORIGIN}/ada/demo/releases/tag/v%252Frc`, {
        headers: { Cookie: "__Host-fyrden_session=s" },
      }),
      context,
      params: { ...params, "*": "v/rc" },
    } as never);
    expect(calls.map(pathOf)).toContain("GET /api/repos/ada/demo/releases/tags/v%252Frc");
  });

  const data = (overrides: Record<string, unknown> = {}) => ({
    repo: { ...repo, permissions: ALL },
    release: release(),
    latest: null,
    viewer: VIEWER,
    ...overrides,
  });

  it("links source archives at the recorded commit, with the tag's fate said", () => {
    const html = renderPage(
      ReleasePage,
      "/ada/demo/releases/tag/v1/rc",
      data({ release: release({ tag_state: "deleted" }) }),
    );
    expect(html).toContain(`/ada/demo/archive/tar.gz?ref=${SHA}`);
    expect(html).toContain("has been deleted");
  });

  it("says a release's kind and whether it is the latest, each as a word with a shape", () => {
    const latest = renderPage(
      ReleasePage,
      "/ada/demo/releases/tag/v1/rc",
      data({ latest: { id: 1, version: 2 } }),
    );
    expect(latest).toContain('<span class="status-badge" data-tone="active">Published</span>');
    expect(latest).toContain('<span class="status-badge" data-tone="latest">Latest</span>');
    const older = renderPage(
      ReleasePage,
      "/ada/demo/releases/tag/v1/rc",
      data({ latest: { id: 9, version: 2 } }),
    );
    expect(older).not.toContain("Latest");
    const prerelease = renderPage(
      ReleasePage,
      "/ada/demo/releases/tag/v1/rc",
      data({ release: release({ prerelease: true }), latest: null }),
    );
    expect(prerelease).toContain('data-tone="prerelease">Prerelease</span>');
  });

  it("calls a draft no latest when it was published between the page's two reads", async () => {
    const { context } = api({
      "GET /api/repos/ada/demo": () => json({ ...repo, permissions: ALL }),
      "GET /api/repos/ada/demo/releases/tags/v1/rc": () =>
        json(release({ id: 4, draft: true, version: 1, published_at: null })),
      "GET /api/repos/ada/demo/releases/latest": () => json(release({ id: 4, version: 2 })),
    });
    const loaded = await pageLoader({
      request: new Request(`${ORIGIN}/ada/demo/releases/tag/v1/rc`, {
        headers: { Cookie: "__Host-fyrden_session=s" },
      }),
      context,
      params: { ...params, "*": "v1/rc" },
    } as never);
    const html = renderPage(ReleasePage, "/ada/demo/releases/tag/v1/rc", loaded);
    expect(html).toContain('data-tone="draft">Draft</span>');
    expect(html).not.toContain("Latest");
  });

  it("has no source archives for a draft, and offers changes only to a writer", () => {
    const draft = renderPage(
      ReleasePage,
      "/ada/demo/releases/tag/v1/rc",
      data({ release: release({ draft: true, tag_sha: null, commit_sha: null, tag_state: null }) }),
    );
    expect(draft).not.toContain("archive/");
    expect(draft).toContain("Edit release");
    const reader = renderPage(
      ReleasePage,
      "/ada/demo/releases/tag/v1/rc",
      data({ repo: { ...repo, permissions: READ_ONLY } }),
    );
    expect(reader).not.toContain("Edit release");
    expect(reader).not.toContain("Delete release");
  });

  it("deletes by id, then goes back to the list", async () => {
    const { context, calls } = api({
      "DELETE /api/repos/ada/demo/releases/1": () => json({ id: 1, state: "deleted" }),
    });
    const answer = await pageAction({
      request: formPost("/ada/demo/releases/tag/v1/rc", { id: "1", viewer: VIEWER }),
      context,
      params: { ...params, "*": "v1/rc" },
    } as never).catch((thrown: unknown) => thrown);
    expect(calls.map(pathOf)).toContain("DELETE /api/repos/ada/demo/releases/1");
    expect((answer as Response).headers.get("Location")).toBe("/ada/demo/releases");
  });
});

describe("the release forms", () => {
  const fields = { tag_name: "v1", name: "One", body: "  kept\n", viewer: VIEWER };

  it("publishes with the named button, and saves a draft with the other", async () => {
    for (const [intent, draft] of [
      ["publish", false],
      ["draft", true],
    ] as const) {
      const { context, calls } = api({
        "POST /api/repos/ada/demo/releases": () => json(release({ tag_name: "v1" }), 201),
      });
      const answer = await newAction({
        request: formPost("/ada/demo/releases/new", { ...fields, intent }),
        context,
        params,
      } as never).catch((thrown: unknown) => thrown);
      expect(await bodyOfChange(calls)).toMatchObject({
        tag_name: "v1",
        draft,
        prerelease: false,
        name: "One",
      });
      expect((answer as Response).headers.get("Location")).toBe("/ada/demo/releases/tag/v1");
    }
  });

  it("sends a tag exactly as written: git takes names a trim would change", async () => {
    const { context, calls } = api({
      "POST /api/repos/ada/demo/releases": () => json(release(), 201),
    });
    await newAction({
      request: formPost("/ada/demo/releases/new", {
        ...fields,
        tag_name: "\u00a0v1\u00a0",
        intent: "publish",
      }),
      context,
      params,
    } as never).catch((thrown: unknown) => thrown);
    expect((await bodyOfChange(calls)).tag_name).toBe("\u00a0v1\u00a0");
  });

  it("keeps what was written when the tag doesn't exist", async () => {
    const { context } = api({
      "POST /api/repos/ada/demo/releases": () =>
        json({ code: "tag_not_found", detail: "The tag doesn't exist. Push it first." }, 422),
    });
    const answer = await newAction({
      request: formPost("/ada/demo/releases/new", { ...fields, intent: "publish" }),
      context,
      params,
    } as never);
    expect(answer.error).toContain("Push it first");
    expect(answer.draft?.fields).toMatchObject({ tag_name: "v1", name: "One", body: "  kept\n" });
  });

  it("edits from the version it opened, sending no tag for a published release", async () => {
    const { context, calls } = api({
      "PATCH /api/repos/ada/demo/releases/1": () => json(release()),
    });
    await editAction({
      request: formPost("/ada/demo/releases/edit/v1/rc", {
        ...fields,
        tag_name: "v1/rc",
        id: "1",
        version: "2",
        published: "1",
        intent: "edit",
      }),
      context,
      params: { ...params, "*": "v1/rc" },
    } as never).catch((thrown: unknown) => thrown);
    const sent = await bodyOfChange(calls);
    expect(sent).toMatchObject({ expected_version: 2, name: "One" });
    expect(sent).not.toHaveProperty("tag_name");
    expect(sent).not.toHaveProperty("draft");
  });

  it("scopes a refused edit to its release, so another under the same tag takes none of it", async () => {
    const { context } = api({
      "PATCH /api/repos/ada/demo/releases/1": () =>
        json({ code: "release_not_found", detail: "No such release." }, 404),
    });
    const answer = await editAction({
      request: formPost("/ada/demo/releases/edit/v1", {
        ...fields,
        id: "1",
        version: "1",
        intent: "edit",
      }),
      context,
      params: { ...params, "*": "v1" },
    } as never);
    expect(answer.scope).toMatchObject({ release: "1" });
    expect(answer.draft?.fields.body).toBe("  kept\n");
  });

  it("shows publish only on a draft, and fixes a published release's tag", () => {
    const data = (r: unknown) => ({
      repo: { ...repo, permissions: ALL },
      at: { owner: "ada", repo: "demo" },
      release: r,
      viewer: VIEWER,
    });
    const published = renderPage(EditRelease, "/ada/demo/releases/edit/v1/rc", data(release()));
    expect(published).not.toContain("Publish release");
    expect(published).toContain("readOnly");
    const draft = renderPage(
      EditRelease,
      "/ada/demo/releases/edit/v1/rc",
      data(release({ draft: true })),
    );
    expect(draft).toContain("Publish release");
  });
});
