import { describe, expect, it } from "vitest";
import Pull, { action, loader } from "../app/routes/repo.pull.js";
import { formPost, json, ORIGIN } from "./helpers/context.js";
import { api, pathOf, pullRequest, repo, VIEWER } from "./helpers/pulls.js";
import { renderPage } from "./helpers/render.js";

const params = { owner: "ada", repo: "demo", number: "7" };
const page = "/ada/demo/pull/7?stack=readiness";
const path = "/api/repos/ada/demo/pulls/7";
const endpoint = `${path}/stack/land`;
const sha = "b".repeat(40);
const observed = "c".repeat(40);
const id = "a".repeat(32);
const digest = `v1:${"d".repeat(64)}`;
const layers = [7, 8].map((number) => ({
  number,
  state: "open",
  title: `Layer ${number}`,
  draft: false,
  head_sha: number === 7 ? sha : observed,
  base_ref: number === 7 ? "main" : "topic",
  status: number === 7 ? "ready" : "waiting",
}));
const paused = {
  land_id: id,
  merge_method: "squash",
  revision: 3,
  state: "paused",
  trunk: "main",
  layers: [7, 8],
  pulls: [7, 8],
  merged: [{ number: 7 }],
  current: { number: 8, step: "verify_head" },
  pause: { number: 8, reason: "head_drift", observed_head_sha: observed },
};
const options = { merge_method: "squash", up_to_pull: "7" };
const preview = {
  dry_run: true,
  plan_digest: digest,
  readiness: { layers },
  reapproval: [8],
  plan: { trunk: "main", allowed_methods: ["squash"], layers: [layers[0]], above: layers[1] },
  preview: [
    { number: 7, step: "merge_layer" },
    { number: 8, step: "rebase_next" },
  ],
};
const start = { intent: "stack-start", ...options, expected_plan_digest: digest };
const resume = { intent: "stack-resume", expected_land_id: id, expected_revision: "3" };
const key = crypto.randomUUID();

async function post(fields: Record<string, string>, reply = () => json({ land: paused })) {
  const { context, calls } = api({
    [`POST ${endpoint}`]: reply,
    [`POST ${endpoint}/abort`]: reply,
  });
  const result = await action({
    context,
    params,
    request: formPost(page, { viewer: VIEWER, op_key: key, ...fields }),
  } as never);
  const sent = calls.find((r) => r.method === "POST");
  return { result, sent, body: await sent?.json() };
}

async function load({
  url = page,
  push = true,
  merged = false,
  land = null,
  latest = null,
  signedIn = true,
  readinessFails = false,
}: {
  url?: string;
  push?: boolean;
  merged?: boolean;
  land?: unknown;
  latest?: unknown;
  signedIn?: boolean;
  readinessFails?: boolean;
} = {}) {
  const stack = { kind: "stack", trunk: "main", layers, checks_included: true, land };
  const { context, calls } = api({
    "GET /api/repos/ada/demo": () => json({ ...repo, permissions: { push } }),
    [`GET ${path}`]: () => json(pullRequest(merged ? { state: "closed", merged: true } : {})),
    [`GET ${path}/reviews`]: () => json({ reviews: [], next_cursor: null }),
    "GET /api/repos/ada/demo/issues/7/comments": () => json({ comments: [], next_cursor: null }),
    [`GET ${path}/stack/summary`]: () => json(stack),
    [`GET ${path}/stack`]: () =>
      readinessFails ? json({ code: "unavailable" }, 503) : json(stack),
    [`GET ${endpoint}`]: () => json(latest, latest ? 200 : 404),
  });
  const request = new Request(ORIGIN + url, {
    headers: signedIn ? { Cookie: "__Host-fyrden_session=s" } : {},
  });
  const data = await loader({ context, params, request } as never);
  return {
    render: (result?: unknown) => renderPage(Pull, url, data, result),
    calls: calls.map(pathOf),
  };
}

describe("stack landing on the conversation", () => {
  it("shows status to readers, reserving dry runs and writes for signed-in writers", async () => {
    for (const viewer of [{ push: false }, { signedIn: false }]) {
      expect((await load(viewer)).render()).not.toContain("Preview stack");
      const html = (await load({ ...viewer, land: paused })).render();
      expect(html).toContain("Verify head #8");
      expect(html).not.toMatch(/stack-(resume|abort|start)/);
    }
    expect((await load()).render()).toContain("Preview stack");
  });

  it("keeps progress after the pull merges, binding resume to the pause and abort to the land", async () => {
    const { render, calls } = await load({ url: "/ada/demo/pull/7", merged: true, latest: paused });
    expect(calls).toContain(`GET ${endpoint}`);
    const html = render();
    expect(html).toContain(observed);
    expect(html).toContain(`<code>${id}</code>`);
    expect(html).toContain('name="expected_revision" value="3"');
    expect(html).toContain('name="accept_head_sha"');
    expect(html).toContain("stack-resume");
    expect(html).toContain("stack-abort");
    expect(html).not.toContain("Preview stack");
    const running = (await load({ land: { ...paused, state: "running", pause: null } })).render();
    expect(running).not.toContain("stack-resume");
    expect(running).toContain("stack-abort");
  });

  it("issues distinct keys on every load and falls back to fresh action keys after a failed read", async () => {
    const keysOf = (html: string) =>
      Array.from(html.matchAll(/name="op_key" value="([^"]+)"/g), (match) => match[1]);
    const first = keysOf((await load({ land: paused })).render());
    const next = keysOf((await load({ land: paused })).render());
    const { result } = await post(resume);
    const fallback = (await load({ merged: true })).render(result);
    expect(fallback).toContain("stack-resume");
    expect(fallback).toContain("stack-abort");
    const keys = [first, next, keysOf(fallback)];
    for (const pair of keys) expect(pair).toHaveLength(2);
    expect(new Set([key, ...keys.flat()]).size).toBe(7);
  });

  it("keeps standing land details out of the live region", async () => {
    const html = (
      await load({ land: { ...paused, detail: { message: "Approval required." } } })
    ).render();
    expect(html).toContain('data-tone="warning">Approval required.');
    expect(html).toMatch(/aria-label="Stack landing status"[^>]*><\/div>/);
  });

  it("shows viewer refusals in the stack panel without submitting", async () => {
    const { render } = await load();
    for (const intent of ["stack-preview", "stack-start", "stack-resume", "stack-abort"]) {
      const { result, sent } = await post({ intent, viewer: "someone-else" });
      expect(sent).toBeUndefined();
      expect(result).toMatchObject({ stack: { error: expect.stringContaining("someone else") } });
      const html = render(result);
      const panel = html.slice(html.indexOf('id="stack-landing"')).split("</section>")[0];
      expect(panel).toContain("someone else");
    }
  });

  it("previews only, then starts the same partial plan with its digest and form key", async () => {
    const dry = await post({ intent: "stack-preview", ...options }, () => json(preview));
    expect(dry.body).toEqual({ merge_method: "squash", up_to_pull: 7, dry_run: true });
    const { render } = await load();
    const html = render(dry.result);
    expect(html).toContain(digest);
    expect(html).toContain(sha);
    expect(html).toContain("Rebase");
    expect(html).toContain("May need re-approval after rebase: #8");
    expect(html).not.toContain('<option value="merge"');
    expect(html).toContain("Land stack");
    const denied = await post({ intent: "stack-preview", merge_method: "merge" }, () =>
      json(preview),
    );
    expect(render(denied.result)).not.toContain("Land stack");
    const sent = await post(start);
    expect(sent.sent?.headers.get("Idempotency-Key")).toBe(key);
    expect(sent.body).toEqual({
      merge_method: "squash",
      up_to_pull: 7,
      expected_plan_digest: digest,
    });
  });

  it("keeps an answered preview and its start when the readiness read after it fails", async () => {
    const dry = await post({ intent: "stack-preview", ...options }, () => json(preview));
    const html = (await load({ readinessFails: true })).render(dry.result);
    expect(html).toContain(digest);
    expect(html).toContain("Land stack");
    expect(html).toContain("Checks not read");
  });

  it("offers Resume without a head to confirm when a moved head has no tip", async () => {
    const tipless = { ...paused, pause: { ...paused.pause, observed_head_sha: null } };
    const html = (await load({ land: tipless })).render();
    expect(html).toContain('value="stack-resume"');
    expect(html).not.toContain("I reviewed and accept this head");
  });

  it("never shows a start for an incomplete dry run or when no method is allowed", async () => {
    const { render } = await load();
    for (const answer of [
      { ...preview, plan_digest: null },
      { ...preview, plan: { ...preview.plan, allowed_methods: [] } },
    ]) {
      const { result } = await post({ intent: "stack-preview", ...options }, () => json(answer));
      expect(render(result)).not.toContain("Land stack");
    }
  });

  it("discards a changed plan on 409 and offers a fresh preview", async () => {
    const { render } = await load();
    for (const intent of ["stack-preview", "stack-start"]) {
      const { result } = await post({ ...start, intent }, () =>
        json({ code: "plan_changed" }, 409),
      );
      const html = render(result);
      expect(html).toContain("The stack changed.");
      expect(html).toContain("Preview stack");
      expect(html).not.toContain("Land stack");
      expect(html).not.toContain(digest);
    }
  });

  it("rejects incomplete or unconfirmed writes before calling the API", async () => {
    for (const fields of [
      { ...start, expected_plan_digest: "" },
      { ...start, expected_plan_digest: "bad" },
      { ...start, op_key: "" },
      { ...start, up_to_pull: "0" },
      { ...start, viewer: "other" },
      { ...resume, expected_revision: "" },
      { ...resume, expected_land_id: "" },
      { ...resume, observed_head_sha: observed },
      { ...resume, observed_head_sha: observed, accept_head_sha: sha },
      { intent: "stack-abort" },
    ])
      expect((await post(fields)).sent).toBeUndefined();
  });

  it("accepts only the confirmed head for drift, and names the land on every write", async () => {
    const body = { resume: true, expected_land_id: id, expected_revision: 3 };
    expect((await post(resume)).body).toEqual(body);
    const accepted = await post({
      ...resume,
      observed_head_sha: observed,
      accept_head_sha: observed,
    });
    expect(accepted.body).toEqual({ ...body, accept_head_sha: observed });
    const abort = await post({ intent: "stack-abort", expected_land_id: id }, () => json(paused));
    expect(pathOf(abort.sent)).toBe(`POST ${endpoint}/abort`);
    expect(abort.body).toEqual({ expected_land_id: id });
  });

  it("restores controls when the API cannot replay a key", async () => {
    const detail = "Check the outcome, then use a new key.";
    const { result } = await post(start, () =>
      json({ code: "idempotent_outcome_unknown", detail }, 409),
    );
    const html = (await load()).render(result);
    expect(html).toContain(detail);
    expect(html).not.toContain("Retry same request");
    expect(html).toContain("Preview stack");
    const active = (await load({ land: paused })).render(result);
    expect(active).toContain("stack-resume");
    expect(active).toContain("stack-abort");
    expect(active).not.toContain(key);
  });

  it("shows maintenance detail and resubmits the rendered retry with its key and confirmed head", async () => {
    const detail = "The read model is under maintenance.";
    const attempt = await post(
      { ...resume, observed_head_sha: observed, accept_head_sha: observed },
      () => json({ code: "read_model_maintenance", detail }, 503),
    );
    const html = (await load({ land: paused })).render(attempt.result);
    expect(html).toContain(detail);
    expect(html).not.toContain("outcome is uncertain");
    const form = html
      .split("<form")
      .find((f) => f.split("</form>")[0]?.includes("Retry same request"));
    const fields = Object.fromEntries(
      Array.from((form ?? "").matchAll(/name="([^"]+)" value="([^"]*)"/g), ([, name, value]) => [
        name,
        value,
      ]),
    );
    const retry = await post({ viewer: "", op_key: "", ...fields });
    expect(retry.sent?.headers.get("Idempotency-Key")).toBe(key);
    expect(retry.body).toEqual(attempt.body);
    expect(retry.result).toMatchObject({ stack: { land: paused } });
  });

  it("keeps the original key and digest after an uncertain write", async () => {
    const { result } = await post(start, () => json({ code: "unavailable" }, 503));
    expect(result).toMatchObject({
      stack: { retry: { op_key: key, expected_plan_digest: digest } },
    });
    const html = (await load()).render(result);
    expect(html).toContain("Retry same request");
    expect(html).not.toContain("Preview stack");
  });

  it("follows a partial land to a held layer when started further up the stack", async () => {
    const reply = () => json({ land: { ...paused, layers: [4], pulls: [4, 5] } });
    const response = await post({ ...start, up_to_pull: "4" }, reply).catch((e: unknown) => e);
    expect((response as Response).headers.get("Location")).toBe(
      "/ada/demo/pull/4?stack=readiness#stack",
    );
  });

  it("asks signed-out visitors to sign in instead of retrying on 401 or readiness check", async () => {
    const stack = { kind: "stack", trunk: "main", layers, checks_included: true, land: null };
    const { context } = api({
      "GET /api/repos/ada/demo": () =>
        json({
          ...repo,
          permissions: { admin: false, maintain: false, push: false, triage: false, pull: true },
        }),
      [`GET ${path}`]: () => json(pullRequest()),
      [`GET ${path}/reviews`]: () => json({ reviews: [], next_cursor: null }),
      "GET /api/repos/ada/demo/issues/7/comments": () => json({ comments: [], next_cursor: null }),
      [`GET ${path}/stack/summary`]: () => json(stack),
      [`GET ${path}/stack`]: () => json({ code: "unauthenticated" }, 401),
    });
    const askedData = await loader({
      context,
      params,
      request: new Request(`${ORIGIN}/ada/demo/pull/7?stack=readiness`),
    } as never);
    const askedHtml = renderPage(
      Pull,
      "/ada/demo/pull/7?stack=readiness",
      askedData,
      undefined,
      null,
    );
    expect(askedHtml).toContain(
      '<a href="/auth/sign-in?return_to=%2Fada%2Fdemo%2Fpull%2F7%3Fstack%3Dreadiness">Sign in</a>',
    );
    expect(askedHtml).toContain("to check stack readiness.");
    expect(askedHtml).not.toContain("Readiness could not be read");
    expect(askedHtml).not.toContain("Check again");

    const idleData = await loader({
      context,
      params,
      request: new Request(`${ORIGIN}/ada/demo/pull/7`),
    } as never);
    const idleHtml = renderPage(Pull, "/ada/demo/pull/7", idleData, undefined, null);
    expect(idleHtml).toContain(
      '<a href="/auth/sign-in?return_to=%2Fada%2Fdemo%2Fpull%2F7">Sign in</a>',
    );
    expect(idleHtml).toContain("to check stack readiness.");
    expect(idleHtml).not.toContain("Check readiness");

    const failed = api({
      "GET /api/repos/ada/demo": () =>
        json({
          ...repo,
          permissions: { admin: false, maintain: false, push: false, triage: false, pull: true },
        }),
      [`GET ${path}`]: () => json(pullRequest()),
      [`GET ${path}/reviews`]: () => json({ reviews: [], next_cursor: null }),
      "GET /api/repos/ada/demo/issues/7/comments": () => json({ comments: [], next_cursor: null }),
      [`GET ${path}/stack/summary`]: () => json(stack),
      [`GET ${path}/stack`]: () => json({ code: "unavailable" }, 503),
    });
    const failedData = await loader({
      context: failed.context,
      params,
      request: new Request(`${ORIGIN}/ada/demo/pull/7?stack=readiness`),
    } as never);
    const failedHtml = renderPage(
      Pull,
      "/ada/demo/pull/7?stack=readiness",
      failedData,
      undefined,
      null,
    );
    expect(failedHtml).toContain("to check stack readiness.");
    expect(failedHtml).not.toContain("Readiness could not be read");
    expect(failedHtml).not.toContain("Check again");
  });

  it("still shows retry for a signed-in viewer when GET /stack returns 503", async () => {
    const html = (await load({ signedIn: true, readinessFails: true })).render();
    expect(html).toContain("Readiness could not be read.");
    expect(html).toContain("Check again");
  });
});
