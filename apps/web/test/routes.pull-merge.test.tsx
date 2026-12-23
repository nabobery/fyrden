// Reviewing and merging: the merge readiness card read from
// `pulls.status.get` (keyed to the base tip and head, each section degrading
// alone when the token lacks its permission), what the review, merge and
// update-branch forms send, a long rebase answered as still going on (with
// and without a script), refusals shown with their reason, and a draft that
// cannot be merged.

import { describe, expect, it } from "vitest";
import type { PullStatus } from "../app/lib/merge.js";
import { action, loader, default as Pull } from "../app/routes/repo.pull.js";
import { formPost, json, ORIGIN } from "./helpers/context.js";
import { api, pathOf, pullRequest, repo, VIEWER } from "./helpers/pulls.js";
import { renderPage } from "./helpers/render.js";

const params = { owner: "ada", repo: "demo", number: "7" };
const HEAD = "b".repeat(40);
const BASE = "a".repeat(40);

function readiness(overrides: Partial<PullStatus> = {}): PullStatus {
  return {
    number: 7,
    state: "open",
    draft: false,
    merged: false,
    base_ref: "main",
    base_sha: BASE,
    head_ref: "topic",
    head_sha: HEAD,
    head_ref_deleted: false,
    mergeability: { status: "clean", reason: null, stale: false },
    conflicts: { status: "none", count: 0, snapshot: null },
    reviews: {
      approvals: 0,
      changes_requested: 0,
      commented: 0,
      allow_agent_approvals: true,
      required_approvals: 0,
      require_last_push_approval: false,
      require_code_owner_review: false,
      satisfied: true,
      status: "ready",
    },
    threads: { unresolved: 0, require_resolved: false, satisfied: true },
    rules: {
      require_up_to_date: false,
      up_to_date: null,
      require_signatures: false,
      allowed_methods: ["merge", "squash", "rebase"],
    },
    required_checks: {
      status: "ready",
      head_sha: HEAD,
      strict: false,
      blocking: false,
      stale: false,
      checks: [],
    },
    failing_jobs: { status: "ready", truncated: false, jobs: [] },
    ...overrides,
  };
}

const conversation = (extra: Record<string, () => Response> = {}, pull = {}) =>
  api({
    "GET /api/repos/ada/demo/pulls/7": () => json(pullRequest(pull)),
    "GET /api/repos/ada/demo/issues/7/comments": () => json({ comments: [], next_cursor: null }),
    "GET /api/repos/ada/demo/pulls/7/reviews": () => json({ reviews: [], next_cursor: null }),
    "GET /api/repos/ada/demo": () => json(repo),
    ...extra,
  });

async function load(extra: Record<string, () => Response> = {}, pull = {}) {
  const { context, calls } = conversation(extra, pull);
  const data = await loader({
    request: new Request(`${ORIGIN}/ada/demo/pull/7`, {
      headers: { Cookie: "__Host-fyrden_session=s" },
    }),
    context,
    params,
  } as never);
  const html = () => renderPage(Pull, "/ada/demo/pull/7", data).replaceAll("<!-- -->", "");
  return { data, calls, html };
}

describe("the conversation's merge readiness card", () => {
  it("reads the readiness for an open pull request only, never the rulesets or required checks apart", async () => {
    for (const state of ["open", "closed"] as const) {
      const { data, calls } = await load(
        { "GET /api/repos/ada/demo/pulls/7/status": () => json(readiness()) },
        { state },
      );
      expect(data.status !== null, state).toBe(state === "open");
      expect(
        calls.some((c) => pathOf(c).endsWith("/pulls/7/status")),
        state,
      ).toBe(state === "open");
      expect(calls.some((c) => /\/rulesets|\/required-checks/.test(pathOf(c)))).toBe(false);
    }
  });

  it("is keyed to the base tip and head it was judged on, and left out for another head", async () => {
    const { html } = await load({
      "GET /api/repos/ada/demo/pulls/7/status": () => json(readiness()),
    });
    expect(html()).toContain(
      `Base <code>${BASE.slice(0, 7)}</code> and head <code>${HEAD.slice(0, 7)}</code>`,
    );
    const moved = await load({
      "GET /api/repos/ada/demo/pulls/7/status": () => json(readiness({ head_sha: "c".repeat(40) })),
    });
    expect(moved.data.status).toBeNull();
    expect(moved.html()).toContain("The merge readiness could not be read just now");
  });

  it("is left out when it is of another base, state or draft, or its read fails or cannot be parsed", async () => {
    for (const other of [
      readiness({ base_ref: "release" }),
      readiness({ state: "closed" }),
      readiness({ draft: true }),
    ]) {
      const { data } = await load({ "GET /api/repos/ada/demo/pulls/7/status": () => json(other) });
      expect(data.status).toBeNull();
    }
    for (const reply of [
      () => {
        throw new TypeError("fetch failed");
      },
      () => new Response("<html>busy</html>", { status: 200 }),
    ]) {
      const { data, html } = await load({ "GET /api/repos/ada/demo/pulls/7/status": reply });
      expect(data.status).toBeNull();
      expect(html()).toContain("The merge readiness could not be read just now");
    }
  });

  it("gives the composer's unsent text back to the viewer who wrote it only", async () => {
    const { data } = await load({
      "GET /api/repos/ada/demo/pulls/7/status": () => json(readiness()),
    });
    const composer = (viewer: string) =>
      /<textarea[^>]*id="comment-body"[^>]*>([^<]*)<\/textarea>/.exec(
        renderPage(Pull, "/ada/demo/pull/7", data, {
          ok: "draft",
          unsent: { body: "kept text", viewer },
        }),
      )?.[1];
    expect(composer(VIEWER)).toBe("kept text");
    expect(composer("someone-else")).toBe("");
  });

  it("offers every method, saying so, when the readiness cannot be read", async () => {
    const { data, html } = await load({
      "GET /api/repos/ada/demo/pulls/7/status": () => json({ code: "oops", detail: "No." }, 500),
    });
    expect(data.status).toBeNull();
    const page = html();
    expect(page).toContain("every method is offered");
    for (const label of ["Create a merge commit", "Squash and merge", "Rebase and merge"])
      expect(page).toContain(label);
    expect(page).toContain("No conflicts with the base branch.");
  });

  it("links a pull request the API calls dirty to its conflicts when the readiness cannot be read", async () => {
    const { html } = await load(
      {
        "GET /api/repos/ada/demo/pulls/7/status": () => json({ code: "oops", detail: "No." }, 500),
      },
      { mergeable: false, mergeable_state: "dirty" },
    );
    expect(html()).toContain("This branch has conflicts with the base branch.");
    expect(html()).toContain('href="/ada/demo/pull/7/conflicts"');
  });

  it("offers only the methods the rules allow, and says when none is", async () => {
    const squash = await load({
      "GET /api/repos/ada/demo/pulls/7/status": () =>
        json(readiness({ rules: { ...readiness().rules, allowed_methods: ["squash"] } })),
    });
    expect(squash.html()).toContain("Squash and merge");
    expect(squash.html()).not.toContain("Create a merge commit");
    const none = await load({
      "GET /api/repos/ada/demo/pulls/7/status": () =>
        json(readiness({ rules: { ...readiness().rules, allowed_methods: [] } })),
    });
    expect(none.html()).toContain("allow no merge method in common");
  });

  it("says each mergeability: conflicts with a link, draft, pending, stale and unavailable", async () => {
    const at = async (status: Partial<PullStatus>, pull = {}) =>
      (
        await load(
          { "GET /api/repos/ada/demo/pulls/7/status": () => json(readiness(status)) },
          pull,
        )
      ).html();
    const dirty = await at({
      mergeability: { status: "dirty", reason: null, stale: false },
      conflicts: { status: "conflicts", count: null, snapshot: "x" },
    });
    expect(dirty).toContain("This branch has conflicts with the base branch.");
    expect(dirty).toContain('href="/ada/demo/pull/7/conflicts"');
    // Unrelated histories, or merge bases that cannot be combined: nothing to resolve here.
    const manual = await at({
      mergeability: { status: "dirty", reason: null, stale: false },
      conflicts: { status: "unavailable", count: null, snapshot: null },
    });
    expect(manual).toContain("This branch cannot be merged into the base branch here.");
    expect(manual).toContain("merge it locally");
    expect(manual).not.toContain("This branch has conflicts with the base branch.");
    expect(manual).not.toContain('href="/ada/demo/pull/7/conflicts"');
    const draft = await at(
      { draft: true, mergeability: { status: "draft", reason: null, stale: false } },
      { draft: true },
    );
    expect(draft).toContain("A draft cannot be merged.");
    expect(draft).toMatch(
      /<button type="submit" class="primary" disabled=""[^>]*>Merge pull request/,
    );
    const pending = await at({
      mergeability: { status: "pending", reason: "pending", stale: false },
      conflicts: { status: "pending", count: null, snapshot: null },
    });
    expect(pending).toContain("Checking whether it merges cleanly…");
    expect(pending).toMatch(/<button type="button"[^>]*>Check again<\/button>/);
    const stale = await at({ mergeability: { status: "clean", reason: null, stale: true } });
    expect(stale).toContain("this pair waits its turn");
    expect(stale).not.toContain("No conflicts with the base branch.");
    const expensive = await at({
      mergeability: { status: "unavailable", reason: "too_expensive", stale: false },
    });
    expect(expensive).toContain("Checking whether it merges cleanly went past its budget.");
    expect(expensive).toContain("If this persists, merge it locally.");
    expect(expensive).toMatch(/<button type="button"[^>]*>Refresh<\/button>/);
    const unreadable = await at({
      mergeability: { status: "unavailable", reason: "unreadable", stale: false },
    });
    expect(unreadable).toContain("An object it needs could not be read.");
    const gone = await at({ mergeability: { status: "unavailable", reason: null, stale: false } });
    expect(gone).toContain("The base branch could not be read.");
  });

  it("says why it is not known from the pull request's own state when the readiness is not read", async () => {
    const unknown = { mergeable: null, mergeable_state: "unknown" };
    const expensive = (await load({}, { ...unknown, mergeable_reason: "too_expensive" })).html();
    expect(expensive).toContain("went past its budget");
    expect(expensive).toContain("Merge pull request");
    const unreadable = (await load({}, { ...unknown, mergeable_reason: "unreadable" })).html();
    expect(unreadable).toContain("An object it needs could not be read.");
    const pending = (await load({}, { ...unknown, mergeable_reason: "pending" })).html();
    expect(pending).toContain("Checking whether it merges cleanly…");
  });

  it("counts reviews against the rules, leaving a code owners' review to the merge", async () => {
    const reviews = (r: Partial<PullStatus["reviews"]>) =>
      load({
        "GET /api/repos/ada/demo/pulls/7/status": () =>
          json(readiness({ reviews: { ...readiness().reviews, ...r } })),
      });
    const short = (
      await reviews({ approvals: 1, required_approvals: 2, satisfied: false, commented: 2 })
    ).html();
    expect(short).toContain("Review required");
    expect(short).toContain("1 of 2 required approvals, 2 people commented.");
    const changes = (await reviews({ changes_requested: 1, satisfied: false })).html();
    expect(changes).toContain("Changes requested");
    expect(changes).toContain("1 request for changes");
    const owners = (
      await reviews({ require_code_owner_review: true, satisfied: null, status: "pending" })
    ).html();
    expect(owners).toContain("A code owners&#x27; review is asked for: the merge judges it.");
    const unread = (await reviews({ status: "unavailable", satisfied: null })).html();
    expect(unread).toContain("Reviews not counted");
  });

  it("shows unresolved threads, whether the head is up to date, and signed commits", async () => {
    const { html } = await load({
      "GET /api/repos/ada/demo/pulls/7/status": () =>
        json(
          readiness({
            threads: { unresolved: 2, require_resolved: true, satisfied: false },
            rules: {
              require_up_to_date: true,
              up_to_date: false,
              require_signatures: true,
              allowed_methods: ["merge"],
            },
          }),
        ),
    });
    const page = html();
    expect(page).toContain("2 unresolved review threads");
    expect(page).toContain("A rule asks every review thread resolved.");
    expect(page).toContain("Behind the base branch.");
    expect(page).toContain("Signed commits required.");
    const unknown = await load({
      "GET /api/repos/ada/demo/pulls/7/status": () =>
        json(readiness({ rules: { ...readiness().rules, require_up_to_date: true } })),
    });
    expect(unknown.html()).toContain("Not known whether the head is up to date.");
  });

  it("lists failing CI jobs by name, linked to their job or run, with no log", async () => {
    const { html } = await load({
      "GET /api/repos/ada/demo/pulls/7/status": () =>
        json(
          readiness({
            failing_jobs: {
              status: "ready",
              truncated: true,
              jobs: [
                {
                  run_id: "run_1",
                  job_id: 3,
                  name: "test <script>",
                  status: "completed",
                  conclusion: "timed_out",
                  details_url: null,
                },
                {
                  run_id: "run_2",
                  job_id: null,
                  name: "broken workflow",
                  status: "completed",
                  conclusion: "failure",
                  details_url: null,
                },
              ],
            },
          }),
        ),
    });
    const page = html();
    expect(page).toContain("2 CI jobs failed on the head");
    expect(page).toContain('href="/ada/demo/actions/runs/run_1/job/3"');
    expect(page).toContain('href="/ada/demo/actions/runs/run_2"');
    expect(page).toContain("Timed out");
    expect(page).toContain("test &lt;script&gt;");
    expect(page).toContain("the first 50 by name are listed");
  });

  it("leaves the failing jobs shown without statuses:read, and the required checks without actions:read", async () => {
    const job = {
      run_id: "run_1",
      job_id: 3,
      name: "lint job",
      status: "completed" as const,
      conclusion: "failure" as const,
      details_url: null,
    };
    const noStatuses = await load({
      "GET /api/repos/ada/demo/pulls/7/status": () =>
        json(
          readiness({
            required_checks: { status: "unavailable", reason: "missing_permission", checks: [] },
            failing_jobs: { status: "ready", truncated: false, jobs: [job] },
          }),
        ),
    });
    expect(noStatuses.html()).toContain("Required checks not shown");
    expect(noStatuses.html()).toContain("lint job");
    expect(noStatuses.html()).not.toContain("Failing CI jobs not shown");
    const noActions = await load({
      "GET /api/repos/ada/demo/pulls/7/status": () =>
        json(
          readiness({
            required_checks: {
              status: "ready",
              head_sha: HEAD,
              strict: false,
              blocking: false,
              stale: false,
              checks: [
                {
                  context: "ci/lint",
                  integration_id: null,
                  state: "passed",
                  rulesets: [],
                  deciding: [],
                },
              ],
            },
            failing_jobs: { status: "unavailable", reason: "missing_permission", jobs: [] },
          }),
        ),
    });
    expect(noActions.html()).toContain("Failing CI jobs not shown");
    expect(noActions.html()).toContain("All required checks passed");
    expect(noActions.html()).toContain("ci/lint");
    expect(noActions.html()).not.toContain("Required checks not shown");
  });

  it("degrades each section alone for a token without statuses:read or actions:read", async () => {
    const { data, html } = await load({
      "GET /api/repos/ada/demo/pulls/7/status": () =>
        json(
          readiness({
            required_checks: { status: "unavailable", reason: "missing_permission", checks: [] },
            failing_jobs: { status: "unavailable", reason: "missing_permission", jobs: [] },
          }),
        ),
    });
    expect(data.status).not.toBeNull();
    const page = html();
    expect(page).toContain("Required checks not shown");
    expect(page).toContain("<code>statuses:read</code>");
    expect(page).toContain("Failing CI jobs not shown");
    expect(page).toContain("<code>actions:read</code>");
    const card =
      /<section class="action-panel merge-box"[\s\S]*?<\/section><section class="composer"/.exec(
        page,
      )?.[0] ?? "";
    expect(card).toContain("Required checks not shown");
    expect(card).not.toContain("reload");
    expect(page).toContain("No conflicts with the base branch.");
    expect(page).toMatch(/<button type="submit" class="primary">Merge pull request/);
  });

  it("keeps a named live region for the merge's announcement, empty until a merge", async () => {
    const { html } = await load({
      "GET /api/repos/ada/demo/pulls/7/status": () => json(readiness()),
    });
    expect(html()).toMatch(
      /<div role="log" aria-label="Merge status" aria-live="polite"[^>]*><\/div>/,
    );
    const merged = await load(
      {},
      { state: "closed", merged: true, merge_commit_sha: "c".repeat(40) },
    );
    expect(merged.html()).toMatch(
      /<div role="log" aria-label="Merge status" aria-live="polite"[^>]*><\/div>/,
    );
  });

  it("offers the review from the card, the author's only as a comment", async () => {
    const { html } = await load({
      "GET /api/repos/ada/demo/pulls/7/status": () => json(readiness()),
    });
    expect(html()).toContain("<summary>Review changes</summary>");
    expect(html()).toContain("you may only comment");
  });
});

describe("reviewing, merging and updating the branch", () => {
  async function act(fields: Record<string, string>, reply: () => Response = () => json({}, 200)) {
    const { context, calls } = api({
      "POST /api/repos/ada/demo/pulls/7/reviews": reply,
      "PUT /api/repos/ada/demo/pulls/7/merge": reply,
      "PUT /api/repos/ada/demo/pulls/7/update-branch": reply,
    });
    const outcome = await action({
      request: formPost("/ada/demo/pull/7", { viewer: VIEWER, ...fields }),
      context,
      params,
    } as never);
    const sent = calls.find((c) => c.method !== "GET");
    return { outcome, call: sent && pathOf(sent), body: sent ? await sent.json() : undefined };
  }

  it("submits a review of the head it showed", async () => {
    expect(await act({ intent: "review", event: "APPROVE", commit_id: HEAD, body: "" })).toEqual({
      outcome: { ok: "review" },
      call: "POST /api/repos/ada/demo/pulls/7/reviews",
      body: { commit_id: HEAD, event: "APPROVE" },
    });
    expect(
      (await act({ intent: "review", event: "REQUEST_CHANGES", commit_id: HEAD, body: "  fix" }))
        .body,
    ).toEqual({ commit_id: HEAD, event: "REQUEST_CHANGES", body: "  fix" });
  });

  it("refuses a review without asking the API when it lacks what it needs", async () => {
    for (const fields of [
      { event: "COMMENT", body: " " },
      { event: "REQUEST_CHANGES", body: "" },
      { event: "DISMISS", body: "x" },
    ])
      expect((await act({ intent: "review", commit_id: HEAD, ...fields })).call).toBeUndefined();
  });

  it("merges with the method chosen, at the head shown", async () => {
    expect(
      await act({
        intent: "merge",
        merge_method: "squash",
        sha: HEAD,
        commit_title: "T",
        commit_message: "M",
      }),
    ).toEqual({
      outcome: { ok: "merge" },
      call: "PUT /api/repos/ada/demo/pulls/7/merge",
      body: { merge_method: "squash", sha: HEAD, commit_title: "T", commit_message: "M" },
    });
    expect(
      (
        await act({
          intent: "merge",
          merge_method: "rebase",
          sha: "x",
          commit_title: "T",
          commit_message: "M",
        })
      ).body,
    ).toEqual({ merge_method: "rebase" });
    expect((await act({ intent: "merge", merge_method: "octopus" })).call).toBeUndefined();
  });

  it("asks again, without a script, for the head the pending rebase was asked for only", async () => {
    const { data } = await load({
      "GET /api/repos/ada/demo/pulls/7/status": () => json(readiness()),
    });
    const moved = "c".repeat(40);
    const page = (answer: unknown) =>
      renderPage(Pull, "/ada/demo/pull/7", data, answer).replaceAll("<!-- -->", "");
    const pending = page({ pending: true, method: "rebase", sha: moved });
    expect(pending).toContain("Rebasing the commits onto the base branch in the background.");
    expect(pending).toContain(`<input type="hidden" name="sha" value="${moved}"/>`);
    expect(pending).toMatch(/<button type="submit">Check again<\/button>/);
    const unknown = page({ pending: true, method: "rebase", sha: null });
    expect(unknown).toContain("Rebasing the commits onto the base branch in the background.");
    expect(unknown).not.toMatch(/<button type="submit">Check again<\/button>/);
  });

  it("answers a rebase still going on as pending, and a refusal with its reason", async () => {
    const inProgress = () =>
      json({ code: "merge_in_progress", detail: "The rebase goes on in the background." }, 409);
    expect((await act({ intent: "merge", merge_method: "rebase" }, inProgress)).outcome).toEqual({
      pending: true,
      method: "rebase",
      sha: null,
    });
    const asked = await act({ intent: "merge", merge_method: "rebase", sha: HEAD }, inProgress);
    expect(asked.body).toEqual({ merge_method: "rebase", sha: HEAD });
    expect(asked.outcome).toEqual({ pending: true, method: "rebase", sha: HEAD });
    const unreadable = await act(
      { intent: "merge", merge_method: "rebase", sha: "not-a-sha" },
      inProgress,
    );
    expect(unreadable.body).toEqual({ merge_method: "rebase" });
    const refused = () =>
      json(
        { code: "merge_refused", detail: "Ruleset main rules: 1 approving review is required." },
        405,
      );
    expect((await act({ intent: "merge", merge_method: "merge" }, refused)).outcome).toEqual({
      error: "Ruleset main rules: 1 approving review is required.",
    });
    const moved = () => json({ code: "head_moved", detail: "The head moved." }, 409);
    expect((await act({ intent: "merge", merge_method: "merge" }, moved)).outcome).toEqual({
      error: "The head moved.",
    });
  });

  it("updates the branch from the head it showed, saying why not when it cannot", async () => {
    expect(
      await act({ intent: "update-branch", expected_head_sha: HEAD }, () =>
        json({ sha: HEAD }, 202),
      ),
    ).toEqual({
      outcome: { ok: "update-branch" },
      call: "PUT /api/repos/ada/demo/pulls/7/update-branch",
      body: { expected_head_sha: HEAD },
    });
    const upToDate = () =>
      json({ code: "up_to_date", detail: "The head already has the base." }, 422);
    expect(
      (await act({ intent: "update-branch", expected_head_sha: HEAD }, upToDate)).outcome,
    ).toEqual({
      error: "The head already has the base.",
    });
  });
});

describe("the required status checks of a merge", () => {
  const blocking: PullStatus["required_checks"] = {
    status: "failing",
    stale: false,
    head_sha: HEAD,
    strict: true,
    blocking: true,
    checks: [
      {
        context: "ci/build",
        integration_id: null,
        state: "passed",
        rulesets: ["main needs CI"],
        deciding: [
          { kind: "status", source: "usr_1", state: "passed", details_url: "https://ci.example/1" },
        ],
      },
      {
        context: "test",
        integration_id: "ci",
        state: "pending",
        rulesets: ["main needs CI"],
        deciding: [{ kind: "check", source: "ci", state: "pending", details_url: null }],
      },
      {
        context: "lint",
        integration_id: null,
        state: "failing",
        rulesets: ["main needs CI"],
        deciding: [{ kind: "status", source: "usr_1", state: "failing", details_url: null }],
      },
      {
        context: "docs",
        integration_id: null,
        state: "expected",
        rulesets: ["main needs CI"],
        deciding: [],
      },
    ],
  };

  const loaded = (checks: PullStatus["required_checks"]) =>
    load({
      "GET /api/repos/ada/demo/pulls/7/status": () => json(readiness({ required_checks: checks })),
    });

  it("are listed, each with where it stands", async () => {
    const { html } = await loaded(blocking);
    const page = html();
    expect(page).toContain("Required checks");
    // A list to assistive technology even without its markers.
    expect(page).toMatch(/<ul role="list" aria-labelledby="[^"]+-title">/);
    expect(page).toContain("3 required checks have not passed");
    expect(page).toContain("Merging needs them to pass, or permission to bypass the ruleset.");
    for (const [name, words] of [
      ["ci/build", "Passed"],
      ["test", "Pending"],
      ["lint", "Failing"],
      ["docs", "Expected"],
    ])
      expect(page).toMatch(new RegExp(`${words}</span>.*<code>${name}</code>`, "s"));
    expect(page).toContain("from <code>ci</code>");
    expect(page).toContain('href="https://ci.example/1"');
    // The server decides: a role that bypasses the ruleset may still merge.
    expect(page).toMatch(/<button type="submit" class="primary">Merge pull request/);
  });

  it("say so when every required check passed", async () => {
    const { html } = await loaded({
      ...blocking,
      status: "ready",
      blocking: false,
      checks: [blocking.checks[0] as PullStatus["required_checks"]["checks"][number]],
    });
    expect(html()).toContain("All required checks passed");
    expect(html()).not.toContain("have not passed");
  });

  it("say when they were judged on another commit than the head", async () => {
    const { html } = await loaded({ ...blocking, stale: true, head_sha: "c".repeat(40) });
    expect(html()).toContain("not the head shown");
  });
});
