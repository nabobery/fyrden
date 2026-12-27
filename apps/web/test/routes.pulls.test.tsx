// Pull requests: the list and its filters, and a pull request's conversation: what each form sends the API, the
// timeline in the order things happened, and hostile titles, bodies,
// comments and branch names shown as text, never markup.

import { describe, expect, it } from "vitest";
import { NO_VERSION } from "../app/lib/edits.server.js";
import {
  default as Pull,
  action as pullAction,
  loader as pullLoader,
} from "../app/routes/repo.pull.js";
import { default as Pulls, loader as pullsLoader } from "../app/routes/repo.pulls.js";
import { fakeApi, formPost, json, ORIGIN } from "./helpers/context.js";
import { api, NO_REACTIONS, pathOf, pullRequest, repo, VIEWER } from "./helpers/pulls.js";
import { ACTIVE_TAG, escaped, HOSTILE, renderPage } from "./helpers/render.js";

const params = { owner: "ada", repo: "demo", number: "7" };

describe("the pull request list", () => {
  it("lists the state the page names, open by default, a page at a time", async () => {
    for (const [query, state] of [
      ["", "open"],
      ["?state=closed", "closed"],
      ["?state=all&cursor=c2", "all"],
      ["?state=bogus", "open"],
    ] as const) {
      const { context, calls } = api({
        "GET /api/repos/ada/demo": () => json(repo),
        "GET /api/repos/ada/demo/pulls": () => json({ pull_requests: [], next_cursor: null }),
      });
      const data = await pullsLoader({
        request: new Request(`${ORIGIN}/ada/demo/pulls${query}`),
        context,
        params: { owner: "ada", repo: "demo" },
      } as never);
      expect(data.state).toBe(state);
      const listed = calls.map(pathOf).find((p) => p.startsWith("GET /api/repos/ada/demo/pulls"));
      expect(listed).toContain(`state=${state}`);
      if (query.includes("cursor")) expect(listed).toContain("cursor=c2");
    }
  });

  it("sends an old link to a new pull request to the compare page, its branches kept", async () => {
    for (const [query, location] of [
      ["?new=1&base=release&head=topic%2Fnext", "/ada/demo/compare/release...topic%2Fnext"],
      ["?new=1&base=main&head=bob%3Atopic", "/ada/demo/compare/main...bob%3Atopic"],
      ["?new=1&head=topic", "/ada/demo/compare/topic"],
      ["?new=1&base=release%2F1", "/ada/demo/compare?base=release%2F1"],
      ["?new=1", "/ada/demo/compare"],
    ] as const) {
      const { context, calls } = fakeApi(() => json({}));
      const outcome = await pullsLoader({
        request: new Request(`${ORIGIN}/ada/demo/pulls${query}`),
        context,
        params: { owner: "ada", repo: "demo" },
      } as never).catch((e: unknown) => e);
      expect((outcome as Response).headers.get("Location"), query).toBe(location);
      expect(calls).toEqual([]);
    }
  });

  it("shows hostile titles and branch names as text", () => {
    const html = renderPage(Pulls, "/ada/demo/pulls", {
      repo,
      state: "open",
      pulls: [pullRequest({ title: HOSTILE, head: { ref: HOSTILE, sha: "b".repeat(40) } })],
      pages: { next: null, first: null },
      viewer: VIEWER,
    });
    expect(html).not.toMatch(ACTIVE_TAG);
    expect(html).toContain(escaped(HOSTILE));
  });

  it("leads to the compare page to open a new pull request", () => {
    const html = renderPage(Pulls, "/ada/demo/pulls", {
      repo,
      state: "open",
      pulls: [],
      pages: { next: null, first: null },
      viewer: VIEWER,
    });
    expect(html).toMatch(
      /<a class="button primary pulls-new" href="\/ada\/demo\/compare"[^>]*>New pull request<\/a>/,
    );
    expect(html).not.toContain("<form");
  });
});

describe("a pull request's conversation", () => {
  it("starts independent reads before the pull and head checks before the session and conversation finish", async () => {
    const pullGate = Promise.withResolvers<Response>();
    const sessionGate = Promise.withResolvers<Response>();
    const conversation = Promise.withResolvers<Response>();
    const headStarted = Promise.withResolvers<void>();
    const { context, calls } = fakeApi((request) => {
      const path = new URL(request.url).pathname;
      if (path === "/auth/session") return sessionGate.promise;
      if (path.endsWith("/pulls/7")) return pullGate.promise;
      if (path.endsWith("/comments")) return conversation.promise;
      if (path.endsWith("/reviews")) return json({ reviews: [], next_cursor: null });
      if (path.endsWith("/check-runs")) {
        headStarted.resolve();
        throw new Error("optional check unavailable");
      }
      if (path.endsWith("/status")) return json({}, 503);
      if (path.endsWith("/rulesets")) return json({ rulesets: [] });
      return json(repo);
    });
    const loading = pullLoader({
      request: new Request(`${ORIGIN}/ada/demo/pull/7`, {
        headers: { Cookie: "__Host-fyrden_session=s" },
      }),
      context,
      params,
    } as never);
    void loading.catch(() => undefined);
    try {
      expect(calls.map(pathOf)).toContain("GET /api/repos/ada/demo/issues/7/comments?per_page=25");
      expect(calls.map(pathOf)).toContain("GET /api/repos/ada/demo");
      pullGate.resolve(json(pullRequest()));
      await headStarted.promise;
      expect(calls.map(pathOf)).toContain(
        `GET /api/repos/ada/demo/commits/${"b".repeat(40)}/check-runs?per_page=100`,
      );
    } finally {
      pullGate.resolve(json(pullRequest()));
      sessionGate.resolve(json({ user: { id: VIEWER, handle: "ada" } }));
      conversation.resolve(json({ comments: [], next_cursor: null }));
    }
    const result = await loading;
    expect(result.checkRuns).toEqual({ state: "unavailable" });
    expect(result.statuses).toEqual({ state: "unavailable" });
  });

  it.each([401, 404])(
    "preserves the pull's %s response when an independent read fails first",
    async (status) => {
      const pullGate = Promise.withResolvers<Response>();
      const failed = Promise.withResolvers<void>();
      const { context } = fakeApi((request) => {
        if (new URL(request.url).pathname.endsWith("/pulls/7")) return pullGate.promise;
        failed.resolve();
        throw new Error("independent read failed");
      });
      const loading = pullLoader({
        request: new Request(`${ORIGIN}/ada/demo/pull/7`),
        context,
        params,
      } as never).catch((error: unknown) => error);
      await failed.promise;
      pullGate.resolve(json({ detail: "Not found" }, status));
      const error = await loading;
      if (status === 401) {
        expect(error).toBeInstanceOf(Response);
        expect((error as Response).status).toBe(302);
        expect((error as Response).headers.get("Location")).toContain("/sign-in");
      } else expect(error).toMatchObject({ init: { status: 404 } });
    },
  );

  it("is not found for a number that is not one, without asking the API", async () => {
    for (const number of ["0", "-1", "1e3", "abc", "07", "99999999999999999"]) {
      const { context, calls } = api({});
      const thrown = await Promise.resolve(
        pullLoader({
          request: new Request(`${ORIGIN}/ada/demo/pull/${number}`),
          context,
          params: { ...params, number },
        } as never),
      ).catch((e: unknown) => e);
      expect((thrown as { init: { status: number } }).init.status, number).toBe(404);
      expect(
        calls.filter((c) => new URL(c.url).pathname.startsWith("/api")),
        number,
      ).toEqual([]);
    }
  });

  it("orders comments and reviews as they happened, then the merge", async () => {
    const at = (h: number) => Date.parse(`2026-10-02T${String(h).padStart(2, "0")}:00:00Z`);
    const { context } = api({
      "GET /api/repos/ada/demo/pulls/7": () =>
        json(
          pullRequest({
            state: "closed",
            merged: true,
            merged_at: at(5),
            merged_by: { id: "usr_m" },
            merge_commit_sha: "c".repeat(40),
          }),
        ),
      "GET /api/repos/ada/demo/issues/7/comments": () =>
        json({
          comments: [
            {
              id: 1,
              user: { id: "usr_a", login: "a", type: "user" },
              performed_via_agents: [],
              performed_via_agent_actors: [],
              body: "first",
              created_at: at(1),
              updated_at: at(1),
              reactions: NO_REACTIONS,
            },
            {
              id: 2,
              user: { id: "usr_b", login: "b", type: "user" },
              performed_via_agents: ["agt_x"],
              performed_via_agent_actors: [{ id: "agt_x", login: "x", type: "agent" }],
              body: "third",
              created_at: at(3),
              updated_at: at(4),
              reactions: NO_REACTIONS,
            },
          ],
          next_cursor: "more",
        }),
      "GET /api/repos/ada/demo/pulls/7/reviews": () =>
        json({
          reviews: [
            {
              id: 9,
              user: { id: "usr_r", login: "r", type: "user" },
              performed_via_agents: [],
              performed_via_agent_actors: [],
              state: "APPROVED",
              body: null,
              commit_id: "b".repeat(40),
              submitted_at: at(2),
              dismissal: null,
            },
          ],
          next_cursor: null,
        }),
    });
    const data = await pullLoader({
      request: new Request(`${ORIGIN}/ada/demo/pull/7`),
      context,
      params,
    } as never);
    expect(data.timeline.map((i) => ("id" in i ? `${i.kind}${i.id}` : i.kind))).toEqual([
      "comment1",
      "review9",
      "comment2",
      "merged",
    ]);
    expect(data.timeline[2]).toMatchObject({
      edited: true,
      agents: [{ id: "agt_x", login: "x", type: "agent" }],
    });
    expect(data.commentPages.next).toBe("/ada/demo/pull/7?comments=%3Amore");
    expect(data.body).toBe("Some **words**");
    expect(JSON.stringify(data)).not.toContain("<strong>");
  });

  it("renders hostile titles, bodies, comments, reviews and branch names inert", async () => {
    const { context } = api({
      "GET /api/repos/ada/demo/pulls/7": () =>
        json(
          pullRequest({
            title: HOSTILE,
            body: `${HOSTILE}\n\n[x](javascript:alert(4))`,
            head: { ref: HOSTILE, sha: "b".repeat(40) },
            base: { ref: HOSTILE, sha: "a".repeat(40) },
          }),
        ),
      "GET /api/repos/ada/demo/issues/7/comments": () =>
        json({
          comments: [
            {
              id: 1,
              user: { id: HOSTILE, login: HOSTILE, type: "user" },
              performed_via_agents: [HOSTILE],
              performed_via_agent_actors: [{ id: HOSTILE, login: HOSTILE, type: "agent" }],
              body: HOSTILE,
              created_at: 1,
              updated_at: 1,
              reactions: NO_REACTIONS,
            },
          ],
          next_cursor: null,
        }),
      "GET /api/repos/ada/demo/pulls/7/reviews": () =>
        json({
          reviews: [
            {
              id: 2,
              user: { id: "usr_r", login: "r", type: "user" },
              performed_via_agents: [],
              performed_via_agent_actors: [],
              state: "DISMISSED",
              body: `<iframe src="javascript:alert(5)"></iframe>`,
              commit_id: "b".repeat(40),
              submitted_at: 2,
              dismissal: { by: "usr_d", message: HOSTILE, at: 3 },
            },
          ],
          next_cursor: null,
        }),
    });
    const data = await pullLoader({
      request: new Request(`${ORIGIN}/ada/demo/pull/7`),
      context,
      params,
    } as never);
    const html = renderPage(Pull, "/ada/demo/pull/7", data);
    expect(html).not.toMatch(ACTIVE_TAG);
    expect(html).not.toMatch(/href="javascript:/i);
    expect(html).toContain(escaped(HOSTILE));
    expect(html).toContain("&lt;script&gt;");
  });

  it("shows the maintainers' setting only to the author of a pull request from a fork", () => {
    const base = {
      owner: "ada",
      repo: "demo",
      body: null,
      timeline: [],
      commentPages: { next: null, first: null },
      reviewPages: { next: null, first: null },
      checkRuns: { state: "read", body: { total_count: 0, check_runs: [], next_cursor: null } },
      statuses: { state: "read", body: { total_count: 0, statuses: [], next_cursor: null } },
    };
    const page = (pull: Record<string, unknown>, viewer: string | null) =>
      renderPage(Pull, "/ada/demo/pull/7", { ...base, pull: pullRequest(pull), viewer });
    expect(page({ head_repo_id: null, head_is_fork: true }, VIEWER)).toContain(
      "Allow edits by maintainers",
    );
    expect(page({ head_is_fork: true }, "usr_other")).not.toContain("Allow edits by maintainers");
    expect(page({ head_is_fork: false }, VIEWER)).not.toContain("Allow edits by maintainers");
    expect(page({ draft: true }, VIEWER)).toContain("Ready for review");
    expect(page({}, VIEWER)).toContain("Convert to draft");
    expect(page({ state: "closed" }, VIEWER)).toContain("Reopen pull request");
    expect(page({ state: "closed", merged: true }, VIEWER)).not.toContain("Reopen pull request");
    const mergedFork = page({ state: "closed", merged: true, head_is_fork: true }, VIEWER);
    expect(mergedFork).not.toContain("Allow edits by maintainers");
    expect(mergedFork).not.toContain("Reopen pull request");
    expect(mergedFork).not.toContain("formNoValidate");
    for (const fork of [
      { head_is_fork: true },
      { state: "closed", closed_at: 5, head_is_fork: true },
    ]) {
      const panel = page(fork, VIEWER).match(
        /<section[^>]*aria-labelledby="composer-title"[\s\S]*?<\/section>/,
      )?.[0];
      expect(panel).toContain("Allow edits by maintainers");
      for (const form of panel?.match(/<form[\s\S]*?<\/form>/g) ?? [])
        expect(form).toMatch(/<button type="submit"/);
    }
    const html = page(
      { head_is_fork: true, user: { id: VIEWER, login: "ada", type: "user" } },
      VIEWER,
    );
    const forms = html.match(/<form[\s\S]*?<\/form>/g) ?? [];
    expect(forms.length).toBeGreaterThan(5);
    for (const form of forms)
      expect(form).toContain(`<input type="hidden" name="viewer" value="${VIEWER}"/>`);
  });

  it("offers each State action to the author and to the roles the API lets take it", () => {
    const page = (
      viewer: string,
      permissions: Record<string, boolean> | null,
      pull: Record<string, unknown>,
    ) =>
      renderPage(Pull, "/ada/demo/pull/7", {
        owner: "ada",
        repo: "demo",
        pull: pullRequest(pull),
        viewer,
        viewerKnown: true,
        permissions,
        body: null,
        timeline: [],
        commentPages: { next: null, first: null },
        reviewPages: { next: null, first: null },
        checkRuns: { state: "read", body: { total_count: 0, check_runs: [], next_cursor: null } },
        statuses: { state: "read", body: { total_count: 0, statuses: [], next_cursor: null } },
      });
    const OTHER = "usr_other";
    const roles = {
      reader: [OTHER, { pull: true }],
      triager: [OTHER, { pull: true, triage: true }],
      writer: [OTHER, { pull: true, triage: true, push: true }],
      author: [VIEWER, { pull: true }],
      unread: [OTHER, null],
    } as const;
    const pulls = {
      open: [{}, ["Close pull request", "Convert to draft"]],
      draft: [{ draft: true }, ["Close pull request", "Ready for review"]],
      closed: [{ state: "closed", closed_at: 5 }, ["Reopen pull request"]],
    } as const;
    const offered: Record<keyof typeof roles, readonly string[]> = {
      reader: [],
      triager: ["Close pull request", "Reopen pull request"],
      writer: ["Close pull request", "Convert to draft", "Ready for review", "Reopen pull request"],
      author: ["Close pull request", "Convert to draft", "Ready for review", "Reopen pull request"],
      unread: ["Close pull request", "Convert to draft", "Ready for review", "Reopen pull request"],
    };
    for (const [role, [viewer, permissions]] of Object.entries(roles)) {
      for (const [state, [pull, actions]] of Object.entries(pulls)) {
        const html = page(viewer, permissions, pull);
        const shown = actions.filter((action) =>
          offered[role as keyof typeof roles].includes(action),
        );
        for (const action of actions)
          expect(html.includes(action), `${role} on ${state}: ${action}`).toBe(
            shown.includes(action),
          );
        expect(html.match(/formNoValidate/g)?.length ?? 0, `${role} on ${state}`).toBe(
          shown.length,
        );
      }
    }
  });
});

describe("changing a pull request", () => {
  async function act(fields: Record<string, string>, status = 200) {
    const { context, calls } = api({
      "PATCH /api/repos/ada/demo/pulls/7": () =>
        status === 200
          ? json(pullRequest())
          : json({ code: "forbidden", detail: "Not yours." }, status),
      "POST /api/repos/ada/demo/issues/7/comments": () => json({ id: 1 }, 201),
    });
    const outcome = await pullAction({
      request: formPost("/ada/demo/pull/7", { viewer: VIEWER, ...fields }),
      context,
      params,
    } as never);
    const sent = calls.find((c) => c.method !== "GET");
    return { outcome, call: sent && pathOf(sent), body: sent ? await sent.json() : undefined };
  }

  it("sends each change as the API takes it", async () => {
    expect(await act({ intent: "close" })).toMatchObject({
      outcome: { ok: "close" },
      call: "PATCH /api/repos/ada/demo/pulls/7",
      body: { state: "closed" },
    });
    expect((await act({ intent: "reopen" })).body).toEqual({ state: "open" });
    expect((await act({ intent: "draft" })).body).toEqual({ draft: true });
    expect((await act({ intent: "ready" })).body).toEqual({ draft: false });
    expect((await act({ intent: "maintainer", maintainer_can_modify: "on" })).body).toEqual({
      maintainer_can_modify: true,
    });
    expect((await act({ intent: "maintainer" })).body).toEqual({ maintainer_can_modify: false });
    expect(
      (await act({ intent: "edit", title: " New ", body: "  code", version: "3" })).body,
    ).toEqual({ title: "New", body: "  code", expected_version: 3 });
    expect((await act({ intent: "edit", title: "New", body: "  ", version: "3" })).body).toEqual({
      title: "New",
      body: null,
      expected_version: 3,
    });
    expect(await act({ intent: "comment", body: "  indented" })).toMatchObject({
      outcome: { ok: "comment" },
      call: "POST /api/repos/ada/demo/issues/7/comments",
      body: { body: "  indented" },
    });
  });

  it("refuses a blank comment without asking the API, and says why the API refused a change", async () => {
    expect(await act({ intent: "comment", body: " \n" })).toEqual({
      outcome: { error: "Write a comment first." },
      call: undefined,
      body: undefined,
    });
    expect((await act({ intent: "close" }, 403)).outcome).toEqual({ error: "Not yours." });
  });

  it("edits only at the version the form was opened at, keeping the text it refuses", async () => {
    expect(await act({ intent: "edit", title: "New", body: "mine" })).toEqual({
      outcome: {
        error: NO_VERSION,
        kept: { title: "New", body: "mine", version: undefined, viewer: VIEWER },
      },
      call: undefined,
      body: undefined,
    });
    const { context } = api({
      "PATCH /api/repos/ada/demo/pulls/7": () =>
        json({ code: "stale", detail: "It changed since the version given." }, 409),
    });
    const outcome = await pullAction({
      request: formPost("/ada/demo/pull/7", {
        viewer: VIEWER,
        intent: "edit",
        title: "New",
        body: "mine",
        version: "3",
      }),
      context,
      params,
    } as never);
    expect(outcome).toEqual({
      error: expect.stringContaining("changed since you opened it"),
      kept: { title: "New", body: "mine", version: 3, viewer: VIEWER },
    });
  });

  it("shows the text an edit could not save, kept at the version it was written from", () => {
    const page = (viewer: string) =>
      renderPage(
        Pull,
        "/ada/demo/pull/7",
        {
          owner: "ada",
          repo: "demo",
          pull: pullRequest({ version: 5 }),
          viewer,
          viewerKnown: true,
          body: null,
          timeline: [],
          commentPages: { next: null, first: null },
          reviewPages: { next: null, first: null },
          checkRuns: { state: "read", body: { total_count: 0, check_runs: [], next_cursor: null } },
          statuses: { state: "read", body: { total_count: 0, statuses: [], next_cursor: null } },
        },
        {
          error: "changed",
          kept: { title: "Mine", body: "my <text>", version: 4, viewer: VIEWER },
        },
      );
    const other = page("usr_other");
    expect(other).not.toContain("my &lt;text&gt;");
    expect(other).toContain('<input type="hidden" name="version" value="5"/>');
    const html = page(VIEWER);
    expect(html).toContain('<input type="hidden" name="version" value="4"/>');
    expect(html).toContain("my &lt;text&gt;");
  });
});

describe("reactions on a pull request", () => {
  const base = {
    owner: "ada",
    repo: "demo",
    body: "b",
    commentPages: { next: null, first: null },
    reviewPages: { next: null, first: null },
    checkRuns: { state: "read", body: { total_count: 0, check_runs: [], next_cursor: null } },
    statuses: { state: "read", body: { total_count: 0, statuses: [], next_cursor: null } },
    rules: null,
    permissions: null,
  };
  const comment = {
    kind: "comment",
    id: 5,
    at: 1,
    author: "usr_other",
    agents: [],
    body: "c",
    edited: false,
    reactions: { ...NO_REACTIONS, total_count: 1, eyes: 1, viewer: [{ id: 8, content: "eyes" }] },
  };
  const reacted = pullRequest({
    reactions: { ...NO_REACTIONS, total_count: 1, rocket: 1, viewer: [] },
  });

  it("toggles on the description and on each comment, by the viewer's own ids", () => {
    const html = renderPage(Pull, "/ada/demo/pull/7", {
      ...base,
      pull: reacted,
      viewer: VIEWER,
      timeline: [comment],
    });
    expect(html).toMatch(
      /value="react"\/><input type="hidden" name="target" value="issue"\/><input type="hidden" name="content" value="rocket"/,
    );
    expect(html).toMatch(
      /value="unreact"\/><input type="hidden" name="target" value="5"\/><input type="hidden" name="content" value="eyes"\/><input type="hidden" name="reaction_id" value="8"/,
    );
  });

  it("shows counts only when signed out, or locked without write access", () => {
    for (const [viewer, pull, push] of [
      [null, reacted, false],
      [VIEWER, { ...reacted, locked: true }, false],
    ] as const) {
      const html = renderPage(Pull, "/ada/demo/pull/7", {
        ...base,
        pull,
        viewer,
        permissions: { push },
        timeline: [comment],
      });
      expect(html).toContain('<span class="visually-hidden">Rocket</span> <!-- -->1');
      expect(html).not.toMatch(/value="(un)?react"/);
    }
    const writer = renderPage(Pull, "/ada/demo/pull/7", {
      ...base,
      pull: { ...reacted, locked: true },
      viewer: VIEWER,
      permissions: { push: true },
      timeline: [],
    });
    expect(writer).toMatch(/value="react"/);
  });

  it("offers a locked conversation's comment and review forms to write access only, telling the rest why", () => {
    const OTHER = "usr_other";
    expect(reacted.user.id).toBe(VIEWER);
    const page = (
      viewer: string | null,
      permissions: Record<string, boolean>,
      pull: Record<string, unknown> = {},
    ) =>
      renderPage(Pull, "/ada/demo/pull/7", {
        ...base,
        pull: { ...reacted, locked: true, ...pull },
        viewer,
        viewerKnown: true,
        permissions: { pull: true, ...permissions },
        timeline: [],
      });
    const LOCKED = "This conversation is locked";
    const readOnlyAuthor = page(VIEWER, { push: false });
    const triager = page(OTHER, { push: false, triage: true });
    const reader = page(OTHER, { push: false });
    const signedOut = page(null, { push: false });
    for (const html of [readOnlyAuthor, triager, reader, signedOut]) {
      expect(html).toContain(LOCKED);
      expect(html).toMatch(
        /<div class="message" data-tone="warning">This conversation is locked: only those with write access may comment or review\.</,
      );
      expect(html).not.toMatch(/value="comment"/);
      expect(html).not.toContain("Submit review");
      expect(html).not.toMatch(/value="(un)?react"/);
    }
    for (const html of [
      page(VIEWER, { push: true }),
      page(OTHER, { push: true }),
      page(VIEWER, { push: false }, { locked: false }),
    ]) {
      expect(html).not.toContain(LOCKED);
      expect(html).toMatch(/value="comment"/);
      expect(html).toContain("Submit review");
    }
    for (const closed of [
      { state: "closed", closed_at: 5 },
      { state: "closed", closed_at: 5, merged: true, merged_at: 5 },
    ]) {
      const html = page(OTHER, { push: false, triage: true }, closed);
      expect(html).toMatch(
        /<div class="message" data-tone="warning">This conversation is locked: only those with write access may comment\.</,
      );
      expect(html).not.toContain("review.");
    }
  });

  it("keeps a locked conversation's editors while the viewer's role cannot be read", () => {
    const page = (permissions: Record<string, boolean> | null) =>
      renderPage(Pull, "/ada/demo/pull/7", {
        ...base,
        pull: { ...reacted, locked: true, user: { id: "usr_other", login: "other", type: "user" } },
        viewer: VIEWER,
        viewerKnown: true,
        permissions,
        timeline: [],
      });
    const writer = { pull: true, triage: true, push: true };
    for (const html of [page(writer), page(null), page(writer)]) {
      expect(html).toMatch(/value="comment"/);
      expect(html).toContain("Submit review");
      expect(html).not.toContain("This conversation is locked");
    }
    const reader = page({ pull: true });
    expect(reader).not.toMatch(/value="comment"/);
    expect(reader).not.toContain("Submit review");
    expect(reader).toContain("This conversation is locked");
  });

  it("asks a closed, locked pull request's repository whether the viewer still reacts", async () => {
    const page = async (permissions: Record<string, boolean>) => {
      const { context, calls } = api({
        "GET /api/repos/ada/demo/pulls/7": () =>
          json({ ...reacted, state: "closed", closed_at: 5, locked: true }),
        "GET /api/repos/ada/demo/issues/7/comments": () =>
          json({ comments: [], next_cursor: null }),
        "GET /api/repos/ada/demo/pulls/7/reviews": () => json({ reviews: [], next_cursor: null }),
        "GET /api/repos/ada/demo": () => json({ ...repo, permissions }),
      });
      const data = await pullLoader({
        request: new Request(`${ORIGIN}/ada/demo/pull/7`, {
          headers: { Cookie: "__Host-fyrden_session=s" },
        }),
        context,
        params,
      } as never);
      expect(calls.map(pathOf)).not.toContain("GET /api/repos/ada/demo/rulesets");
      return renderPage(Pull, "/ada/demo/pull/7", data);
    };
    expect(await page({ push: true, pull: true })).toMatch(/value="react"/);
    expect(await page({ push: false, pull: true })).not.toMatch(/value="(un)?react"/);
  });

  it("adds to the pull request by its number, takes back a comment's", async () => {
    const { context, calls } = api({
      "POST /api/repos/ada/demo/issues/7/reactions": () => json({ id: 3 }, 201),
      "DELETE /api/repos/ada/demo/issues/comments/5/reactions/8": () =>
        json({ id: 8, state: "deleted" }),
    });
    const send = (fields: Record<string, string>) =>
      pullAction({
        request: formPost("/ada/demo/pull/7", { viewer: VIEWER, ...fields }),
        context,
        params,
      } as never);
    expect(await send({ intent: "react", target: "issue", content: "rocket" })).toMatchObject({
      ok: "react",
    });
    expect(
      await send({ intent: "unreact", target: "5", content: "eyes", reaction_id: "8" }),
    ).toMatchObject({ ok: "unreact" });
    expect(await send({ intent: "react", target: "issue", content: "nope" })).toMatchObject({
      error: "No such reaction.",
    });
    expect(calls.filter((c) => c.method !== "GET").map(pathOf)).toEqual([
      "POST /api/repos/ada/demo/issues/7/reactions",
      "DELETE /api/repos/ada/demo/issues/comments/5/reactions/8",
    ]);
  });
});

describe("a pull request comment's permalink", () => {
  const comment = (id: number, body = `comment ${id}`) => ({
    id,
    user: { id: "usr_a", login: "a", type: "user" },
    performed_via_agents: [],
    performed_via_agent_actors: [],
    body,
    created_at: id,
    updated_at: id,
    reactions: NO_REACTIONS,
  });
  async function load(search: string, comments: unknown[] = [], next: string | null = null) {
    const { context, calls } = api({
      "GET /api/repos/ada/demo/pulls/7": () => json(pullRequest()),
      "GET /api/repos/ada/demo/issues/7/comments": () => json({ comments, next_cursor: next }),
      "GET /api/repos/ada/demo/pulls/7/reviews": () => json({ reviews: [], next_cursor: null }),
      "GET /api/repos/ada/demo": () => json(repo),
    });
    const data = await pullLoader({
      request: new Request(`${ORIGIN}/ada/demo/pull/7${search}`),
      context,
      params,
    } as never);
    return {
      data,
      listed: calls.map(pathOf).find((p) => p.includes("/comments")),
      reviewed: calls.map(pathOf).find((p) => p.includes("/reviews")),
    };
  }

  it("loads the page that starts with it, and says when it is not there", async () => {
    const found = await load("?comment=9", [comment(9), comment(10)]);
    expect(found.listed).toBe("GET /api/repos/ada/demo/issues/7/comments?per_page=25&after=8");
    expect(found.data).toMatchObject({
      linked: { id: 9, missing: false },
      commentPages: { first: "/ada/demo/pull/7" },
    });
    expect((await load("?comment=9", [comment(10)])).data).toMatchObject({
      linked: { id: 9, missing: true },
    });
  });

  it("gives way to a named page of comments, with a cursor or without", async () => {
    for (const [search, asked] of [
      ["?comment=9&comments=%3AC2", "cursor=C2"],
      ["?comment=30&comments=3%3A", "after=3"],
    ] as const) {
      const { data, listed } = await load(search);
      expect(listed, search).toBe(`GET /api/repos/ada/demo/issues/7/comments?per_page=25&${asked}`);
      expect(data).toMatchObject({ linked: null });
    }
  });

  it("goes on after the last item shown, never back through an API page that grew", async () => {
    // Shown up to 29 of the page C25 begins: the comments after 29, whatever C25 holds now.
    const { listed, reviewed } = await load("?comments=29%3AC25&reviews=4%3AR2");
    expect(listed).toBe("GET /api/repos/ada/demo/issues/7/comments?per_page=25&after=29");
    expect(reviewed).toBe("GET /api/repos/ada/demo/pulls/7/reviews?per_page=25&after=4");
    expect((await load("?reviews=%3AR2")).reviewed).toBe(
      "GET /api/repos/ada/demo/pulls/7/reviews?per_page=25&cursor=R2",
    );
  });

  it("goes on from it, its next pages never the permalink again, their first the start", async () => {
    // Cut by its source: three comments of 192 KiB, one a page.
    const big = (id: number) => comment(id, "€".repeat(65_536));
    const linked = await load("?comment=30", [big(30), big(31), big(32)]);
    const next = linked.data.commentPages.next ?? "";
    expect(next).toBe("/ada/demo/pull/7?comments=30%3A");
    // That page asks the API after the last comment shown, and is a page of comments, not 30's.
    const following = await load(next.replace("/ada/demo/pull/7", ""), [big(31), big(32)]);
    expect(following.listed).toBe("GET /api/repos/ada/demo/issues/7/comments?per_page=25&after=30");
    expect(following.data).toMatchObject({
      linked: null,
      commentPages: { first: "/ada/demo/pull/7" },
    });
    // An API page after it: its cursor, and back to the start.
    const paged = await load("?comment=30", [comment(30)], "C2");
    expect(paged.data.commentPages.next).toBe("/ada/demo/pull/7?comments=%3AC2");
  });
});

describe("a pull request page whose session could not be checked", () => {
  it("says so, rather than sign the viewer out (and draw its editors anew)", async () => {
    const { context } = fakeApi((request) => {
      const url = new URL(request.url);
      if (url.pathname === "/auth/session") return new Response("down", { status: 503 });
      if (url.pathname.endsWith("/comments")) return json({ comments: [], next_cursor: null });
      if (url.pathname.endsWith("/reviews")) return json({ reviews: [], next_cursor: null });
      if (url.pathname.endsWith("/rulesets")) return json({ rulesets: [] });
      if (url.pathname === "/api/repos/ada/demo") return json(repo);
      return json(pullRequest());
    });
    const data = await pullLoader({
      request: new Request(`${ORIGIN}/ada/demo/pull/7`, {
        headers: { Cookie: "__Host-fyrden_session=s" },
      }),
      context,
      params,
    } as never);
    expect(data).toMatchObject({ viewer: null, viewerKnown: false });
  });

  it("offers no editor until the viewer is known, so none is drawn anew once it is", () => {
    const html = renderPage(Pull, "/ada/demo/pull/7", {
      owner: "ada",
      repo: "demo",
      pull: pullRequest(),
      viewer: null,
      viewerKnown: false,
      body: null,
      timeline: [],
      commentPages: { next: null, first: null },
      reviewPages: { next: null, first: null },
      checkRuns: { state: "read", body: { total_count: 0, check_runs: [], next_cursor: null } },
      statuses: { state: "read", body: { total_count: 0, statuses: [], next_cursor: null } },
    });
    expect(html).toContain("reload the page to write here");
    expect(html).not.toContain("Edit title and description");
    expect(html).not.toContain('name="intent" value="comment"');
    expect(html).not.toContain("Close pull request");
    expect(html).toContain("Merging and updating the branch need you signed in");
    expect(html).not.toContain('name="intent" value="merge"');
    expect(html).not.toContain('name="intent" value="update-branch"');
  });
});

describe("the conversation's composer", () => {
  async function send(
    fields: Record<string, string>,
    comment: number | "thrown" | "unreadable" = 201,
    patch: number | "thrown" = 200,
  ) {
    const { context, calls } = api({
      "PATCH /api/repos/ada/demo/pulls/7": () => {
        if (patch === "thrown") throw new TypeError("fetch failed");
        return patch === 200
          ? json(pullRequest())
          : json({ code: "forbidden", detail: "Not yours." }, patch);
      },
      "POST /api/repos/ada/demo/issues/7/comments": () => {
        if (comment === "thrown") throw new TypeError("fetch failed");
        if (comment === "unreadable") return new Response("<html>", { status: 502 });
        return comment === 201
          ? json({ id: 1 }, 201)
          : json({ code: "locked", detail: "Locked." }, comment);
      },
    });
    const outcome = await pullAction({
      request: formPost("/ada/demo/pull/7", { viewer: VIEWER, ...fields }),
      context,
      params,
    } as never);
    return { outcome, sent: calls.filter((c) => c.method !== "GET").map(pathOf) };
  }

  it("adds the text written as a comment, then closes or reopens", async () => {
    expect(await send({ intent: "close", body: "Done here." })).toEqual({
      outcome: { ok: "close-comment" },
      sent: ["POST /api/repos/ada/demo/issues/7/comments", "PATCH /api/repos/ada/demo/pulls/7"],
    });
    expect((await send({ intent: "reopen", body: "Again." })).outcome).toEqual({
      ok: "reopen-comment",
    });
    expect(await send({ intent: "close", body: "  " })).toEqual({
      outcome: { ok: "close" },
      sent: ["PATCH /api/repos/ada/demo/pulls/7"],
    });
  });

  it("changes nothing when the comment is refused, and says the comment went when the state is", async () => {
    expect(await send({ intent: "close", body: "x" }, 403)).toEqual({
      outcome: { error: "Locked.", unsent: { body: "x", viewer: VIEWER } },
      sent: ["POST /api/repos/ada/demo/issues/7/comments"],
    });
    expect((await send({ intent: "close", body: "x" }, 201, 403)).outcome).toEqual({
      error: "Your comment was added. Not yours.",
      commented: true,
    });
    expect((await send({ intent: "reopen", body: "x" }, 201, "thrown")).outcome).toEqual({
      error:
        "Your comment was added. Fyrden could not be reached, or its answer read: reload to see whether the pull request was reopened.",
      commented: true,
    });
  });

  it("gives a refused comment's text back to the viewer who wrote it", async () => {
    expect(await send({ intent: "comment", body: "Refused text" }, 403)).toEqual({
      outcome: { error: "Locked.", unsent: { body: "Refused text", viewer: VIEWER } },
      sent: ["POST /api/repos/ada/demo/issues/7/comments"],
    });
  });

  it("keeps the text when the comment's answer is not read, saying to look before sending it again", async () => {
    const unknown = {
      error:
        "Fyrden could not be reached, or its answer read: check whether your comment was added before sending it again.",
      unsent: { body: "Maybe sent", viewer: VIEWER },
    };
    for (const failure of ["thrown", "unreadable"] as const) {
      expect((await send({ intent: "comment", body: "Maybe sent" }, failure)).outcome).toEqual(
        unknown,
      );
      expect(await send({ intent: "close", body: "Maybe sent" }, failure)).toEqual({
        outcome: unknown,
        sent: ["POST /api/repos/ada/demo/issues/7/comments"],
      });
    }
    expect((await send({ intent: "reopen", body: "Maybe sent" }, "thrown")).outcome).toEqual(
      unknown,
    );
  });

  it("leaves the text alone when marking a draft or ready, and gives it back to a page drawn without a script", async () => {
    expect(await send({ intent: "draft", body: "kept" })).toEqual({
      outcome: { ok: "draft", unsent: { body: "kept", viewer: VIEWER } },
      sent: ["PATCH /api/repos/ada/demo/pulls/7"],
    });
    expect((await send({ intent: "ready", body: "" })).outcome).toEqual({ ok: "ready" });
  });
});

describe("a pull request's stack", () => {
  const summaryLayer = (number: number, over: Record<string, unknown> = {}) => ({
    number,
    title: `Layer ${number}`,
    state: "open",
    draft: false,
    ...over,
  });
  const summaryOf = (layers: unknown[], land: unknown = null) => ({
    kind: "stack",
    trunk: "main",
    layers,
    land,
  });
  const readinessOf = (
    statuses: Record<number, string>,
    checks = true,
    self: Record<string, unknown> = {},
  ) => ({
    kind: "stack",
    trunk: "main",
    layers: Object.entries(statuses).map(([number, status]) => ({
      number: Number(number),
      title: `Layer ${number}`,
      base_ref: number === "7" ? "main" : `l${Number(number) - 1}`,
      head_ref: `l${number}`,
      head_sha: "b".repeat(40),
      draft: status === "draft",
      status,
      ...(number === "7" ? self : {}),
    })),
    landable_up_to: null,
    blocking_layer: null,
    can_land_all: false,
    checks_included: checks,
    diagnostics: [],
    land: null,
  });
  const load = async (
    pull: Record<string, unknown>,
    summary: () => Response,
    { readiness, query = "" }: { readiness?: () => Response; query?: string } = {},
  ) => {
    const { context, calls } = api({
      "GET /api/repos/ada/demo/pulls/7": () => json(pullRequest(pull)),
      "GET /api/repos/ada/demo/pulls/7/stack/summary": summary,
      ...(readiness && { "GET /api/repos/ada/demo/pulls/7/stack": readiness }),
      "GET /api/repos/ada/demo/issues/7/comments": () => json({ comments: [], next_cursor: null }),
      "GET /api/repos/ada/demo/pulls/7/reviews": () => json({ reviews: [], next_cursor: null }),
    });
    const data = await pullLoader({
      request: new Request(`${ORIGIN}/ada/demo/pull/7${query}`, {
        headers: { Cookie: "__Host-fyrden_session=s" },
      }),
      context,
      params,
    } as never);
    const html = renderPage(Pull, `/ada/demo/pull/7${query}`, data);
    return {
      html,
      strip: html.slice(html.indexOf('aria-label="Stack"')),
      calls: calls.map(pathOf),
    };
  };
  const three = () =>
    json(
      summaryOf([
        summaryLayer(6, { state: "merged" }),
        summaryLayer(7, { title: HOSTILE }),
        summaryLayer(8, { draft: true }),
      ]),
    );

  it("shows the layers bottom first, this one marked, by state alone, judging none", async () => {
    const { html, strip, calls } = await load({}, three);
    expect(html).toContain('aria-label="Stack"');
    expect(strip.indexOf("#6")).toBeLessThan(strip.indexOf("#7"));
    expect(strip.indexOf("#7")).toBeLessThan(strip.indexOf("#8"));
    expect(strip).toMatch(/<a [^>]*aria-current="page" href="\/ada\/demo\/pull\/7"/);
    expect(strip).toContain('href="/ada/demo/pull/8"');
    for (const label of ["Merged", "Open", "Draft"]) expect(strip).toContain(label);
    expect(strip).not.toContain("Ready");
    expect(strip).toContain('href="/ada/demo/pull/7?stack=readiness#stack"');
    expect(calls).not.toContain("GET /api/repos/ada/demo/pulls/7/stack");
    expect(html).not.toMatch(ACTIVE_TAG);
    expect(html).toContain(escaped(HOSTILE));
  });

  it("judges each layer's readiness only when asked, never ready unless its checks were read", async () => {
    const asked = await load({}, three, {
      query: "?stack=readiness",
      readiness: () => json(readinessOf({ 6: "already_merged", 7: "ready", 8: "draft" })),
    });
    expect(asked.calls).toContain("GET /api/repos/ada/demo/pulls/7/stack");
    for (const label of ["Merged", "Ready", "Draft"]) expect(asked.strip).toContain(label);
    expect(asked.strip).toContain("Readiness read with this page.");
    // The same address with the same fragment is a hash change to the router, which reads nothing.
    expect(asked.strip).toMatch(/href="\/ada\/demo\/pull\/7\?stack=readiness"[^>]*>Check again/);
    const unchecked = await load({}, three, {
      query: "?stack=readiness",
      readiness: () => json(readinessOf({ 6: "already_merged", 7: "ready", 8: "draft" }, false)),
    });
    expect(unchecked.strip).toContain("Checks not read");
    expect(unchecked.strip).not.toContain("Ready");
    const unread = await load({}, three, {
      query: "?stack=readiness",
      readiness: () => json({}, 503),
    });
    expect(unread.strip).toContain("Open");
    expect(unread.strip).toContain("Readiness could not be read.");
    expect(unread.strip).toMatch(/href="\/ada\/demo\/pull\/7\?stack=readiness"[^>]*>Check again/);
  });

  it("shows no readiness judged of another stack or head than the page shows", async () => {
    for (const readiness of [
      // #7 retargeted between the reads: judged standalone.
      { ...readinessOf({ 7: "ready" }), layers: readinessOf({ 7: "ready" }).layers },
      // #7 pushed to between the reads.
      readinessOf({ 6: "already_merged", 7: "ready", 8: "draft" }, true, {
        head_sha: "c".repeat(40),
      }),
      readinessOf({ 6: "already_merged", 7: "ready", 8: "draft" }, true, { base_ref: "l6" }),
    ]) {
      const { strip } = await load({}, three, {
        query: "?stack=readiness",
        readiness: () => json(readiness),
      });
      expect(strip).not.toContain("Ready");
      expect(strip).toContain("Readiness could not be read.");
    }
  });

  it("asks for readiness from the page as it is, and pages the timeline without asking again", async () => {
    const { strip, html } = await load({}, three, { query: "?reviews=r1" });
    expect(strip).toContain('href="/ada/demo/pull/7?reviews=r1&amp;stack=readiness#stack"');
    const asked = await load({}, three, {
      query: "?reviews=r1&stack=readiness",
      readiness: () => json(readinessOf({ 6: "already_merged", 7: "ready", 8: "draft" })),
    });
    expect(asked.html.replace(asked.strip, "")).not.toMatch(/href="[^"]*stack=readiness/);
    expect(html).not.toContain("stack=readiness&amp;");
  });

  it("says how a land under way stands", async () => {
    const land = (state: string, pause_reason: string | null) =>
      load({}, () =>
        json(
          summaryOf([summaryLayer(7), summaryLayer(8)], {
            land_id: "l1",
            state,
            current: { number: 8, step: "verify_head" },
            merged: [7],
            pause_reason,
          }),
        ),
      );
    expect((await land("paused", "layer_not_ready")).html).toContain(
      "Land paused at #8: not ready",
    );
    expect((await land("running", null)).html).toContain("Land under way at #8");
  });

  it("shows nothing for a stack of one, an unreadable stack, or a closed pull request", async () => {
    expect((await load({}, () => json(summaryOf([summaryLayer(7)])))).html).not.toContain(
      'aria-label="Stack"',
    );
    expect((await load({}, () => json({}, 503))).html).not.toContain('aria-label="Stack"');
    const closed = await load({ state: "closed" }, three, { query: "?stack=readiness" });
    expect(closed.html).not.toContain('aria-label="Stack"');
    expect(closed.calls).not.toContain("GET /api/repos/ada/demo/pulls/7/stack/summary");
    expect(closed.calls).not.toContain("GET /api/repos/ada/demo/pulls/7/stack");
  });
});
