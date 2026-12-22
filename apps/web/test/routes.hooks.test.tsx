// A repository's webhooks: listed, added (its signing secret shown in that
// answer alone), changed, pinged, their secrets rotated, their deliveries
// listed and sent again; a refused list answers on the page.

import { createHook } from "@fyrden/api-contract";
import { describe, expect, it } from "vitest";
import { HOOK_EVENTS } from "../app/lib/hooks.js";
import HookPage, {
  action as hookAction,
  loader as hookLoader,
} from "../app/routes/repo.settings.hook.js";
import Hooks, { action, loader } from "../app/routes/repo.settings.hooks.js";
import { formPost, json, ORIGIN } from "./helpers/context.js";
import { api, repo as baseRepo, pathOf } from "./helpers/pulls.js";
import { renderPage } from "./helpers/render.js";

const ADMIN = { admin: true, maintain: true, push: true, triage: true, pull: true };
const params = { owner: "ada", repo: "demo" };
const repo = { ...baseRepo, owner_type: "User", permissions: ADMIN };
const LIST = "/ada/demo/settings/hooks";
const SECRET = `whsec_${"A".repeat(32)}`;
const NOW = Date.parse("2030-01-02T00:00:00Z");

const hook = (extra: Record<string, unknown> = {}) => ({
  id: 7,
  name: "web",
  active: true,
  events: ["push", "issues"],
  config: { url: "https://example.com/hook", content_type: "json" },
  created_at: "2030-01-01T00:00:00.000Z",
  updated_at: "2030-01-01T00:00:00.000Z",
  last_response: { code: 200, status: "active", message: null },
  disabled_reason: null,
  secrets: 1,
  ...extra,
});

const delivery = (state: string, extra: Record<string, unknown> = {}) => ({
  id: `msg_${state.padEnd(32, "0").replace(/[^0-9a-f]/g, "a")}`,
  event: "pull_request",
  action: "opened",
  state,
  reason: null,
  status_code: 200,
  attempts: 1,
  delivered_at: "2030-01-01T23:00:00.000Z",
  next_attempt_at: null,
  ...extra,
});

const count = (html: string, text: string) => html.split(text).length - 1;

describe("the webhooks list", () => {
  it("takes the contract's events", () => {
    expect([...HOOK_EVENTS]).toEqual(createHook.input.shape.events.unwrap().element.options);
  });

  it("answers a refused list on the page, with no form to add one", async () => {
    const { context } = api({
      "GET /api/repos/ada/demo": () => json(repo),
      "GET /api/repos/ada/demo/hooks": () =>
        json({ code: "forbidden", detail: "Needs issues:read." }, 403),
    });
    const data = await loader({
      request: new Request(`${ORIGIN}${LIST}`),
      context,
      params,
    } as never);
    expect(data).toMatchObject({ hooks: null, refusal: "Needs issues:read." });
    const html = renderPage(Hooks, LIST, data);
    expect(html).toContain("Needs issues:read.");
    expect(html).not.toContain("Add webhook");
  });

  it("answers a writer's 404 on the page too, since the repository itself was read", async () => {
    const { context } = api({ "GET /api/repos/ada/demo": () => json(repo) });
    const data = await loader({
      request: new Request(`${ORIGIN}${LIST}`),
      context,
      params,
    } as never);
    expect(data).toMatchObject({ hooks: null, refusal: undefined });
    expect(renderPage(Hooks, LIST, data)).toContain(
      "You cannot see this repository&#x27;s webhooks.",
    );
  });

  it("shows each hook's URL, state, events, last answer and secrets", () => {
    const html = renderPage(Hooks, LIST, {
      repo,
      hooks: [
        hook(),
        hook({
          id: 8,
          active: false,
          events: ["*"],
          disabled_reason: "its receiver answered 410 Gone",
          last_response: { code: 410, status: "failed", message: null },
          secrets: 2,
        }),
      ],
      refusal: undefined,
    });
    expect(html).toContain('href="/ada/demo/settings/hooks/7"');
    expect(html).toContain("push, issues");
    expect(html).toContain("every event");
    expect(html).toContain("Last delivery: 200");
    expect(html).toContain("Last delivery failed: 410");
    expect(html).toContain("Turned off: its receiver answered 410 Gone");
    expect(html).toContain("2 signing secrets");
    expect(html).toMatch(/data-tone="inactive"[^>]*>Disabled</);
  });
});

describe("adding a webhook", () => {
  const add = async (fields: Record<string, string> | URLSearchParams, reply: () => Response) => {
    const { context, calls } = api({ "POST /api/repos/ada/demo/hooks": reply });
    const request = new Request(`${ORIGIN}${LIST}`, {
      method: "POST",
      headers: { Origin: ORIGIN, Cookie: "__Host-fyrden_session=s" },
      body: fields instanceof URLSearchParams ? fields : new URLSearchParams(fields),
    });
    return { result: await action({ request, context, params } as never), calls };
  };

  it("sends every event as `*` alone, and shows the signing secret once", async () => {
    const fields = new URLSearchParams([
      ["url", " https://example.com/hook "],
      ["events", "push"],
      ["events", "*"],
    ]);
    const { result, calls } = await add(fields, () => json({ ...hook(), secret: SECRET }, 201));
    expect(await calls[0]?.json()).toEqual({
      config: { url: "https://example.com/hook", content_type: "json" },
      events: ["*"],
      active: false,
    });
    expect(result).toEqual({ created: { id: 7, url: "https://example.com/hook", secret: SECRET } });
    const html = renderPage(Hooks, LIST, { repo, hooks: [hook()], refusal: undefined }, result);
    expect(count(html, SECRET)).toBe(1);
    expect(html).toMatch(new RegExp(`<pre class="secret" data-kind="token">${SECRET}</pre>`));
    expect(html).toContain("Copy it now: it is not shown again.");
    expect(html).toContain('href="/ada/demo/settings/hooks/7"');
  });

  it("asks for an event and a URL before calling the API, and keeps what was typed", async () => {
    const none = await add({ url: "https://example.com/x", active: "on" }, () => json({}, 500));
    expect(none.calls).toHaveLength(0);
    expect(none.result).toMatchObject({ error: "Choose at least one event." });
    const html = renderPage(Hooks, LIST, { repo, hooks: [], refusal: undefined }, none.result);
    expect(html).toMatch(
      /<input[^>]*id="hook-url"[^>]*aria-invalid="true"[^>]*value="https:\/\/example.com\/x"/,
    );
    expect(html).not.toContain("whsec_");
  });

  it("shows the API's refusal", async () => {
    const { result } = await add({ url: "http://10.0.0.1/", events: "push" }, () =>
      json({ code: "invalid_url", detail: "A webhook URL must be https." }, 422),
    );
    expect(result).toMatchObject({ error: "A webhook URL must be https." });
  });
});

describe("one webhook", () => {
  const PAGE = "/ada/demo/settings/hooks/7";
  const hookParams = { ...params, hook_id: "7" };
  const loaded = (extra: Record<string, unknown> = {}) => ({
    repo,
    refusal: null,
    hook: hook(),
    deliveries: [delivery("done"), delivery("failed"), delivery("pending")],
    pages: { next: null, first: null },
    now: NOW,
    ...extra,
  });

  it("reads the hook and a page of its deliveries", async () => {
    const { context, calls } = api({
      "GET /api/repos/ada/demo": () => json(repo),
      "GET /api/repos/ada/demo/hooks/7": () => json(hook()),
      "GET /api/repos/ada/demo/hooks/7/deliveries": () =>
        json({ deliveries: [delivery("done")], next_cursor: "d2" }),
    });
    const data = await hookLoader({
      request: new Request(`${ORIGIN}${PAGE}?cursor=d1`),
      context,
      params: hookParams,
    } as never);
    expect(calls.map(pathOf)).toContain(
      "GET /api/repos/ada/demo/hooks/7/deliveries?per_page=30&cursor=d1",
    );
    expect(data.pages).toEqual({ next: `${PAGE}?cursor=d2`, first: PAGE });
  });

  it("answers 404 for an id that is not one, without calling the API", async () => {
    const { context, calls } = api({});
    await expect(
      hookLoader({
        request: new Request(`${ORIGIN}/ada/demo/settings/hooks/x`),
        context,
        params: { ...params, hook_id: "x" },
      } as never),
    ).rejects.toMatchObject({ init: { status: 404 } });
    expect(calls).toHaveLength(0);
  });

  it("lists deliveries with their state, answer, attempts and age; redelivers finished ones", () => {
    const html = renderPage(HookPage, PAGE, loaded());
    expect(html).toContain("pull_request.opened");
    expect(html).toContain("Answered 200");
    expect(html).toContain("1 hour ago");
    expect(count(html, 'value="redeliver"')).toBe(2);
    expect(html).toMatch(/data-tone="running"[^>]*>pending</);
    expect(html).not.toContain("Drop previous secret");
    const inactive = renderPage(HookPage, PAGE, loaded({ hook: hook({ active: false }) }));
    expect(inactive).not.toContain('value="redeliver"');
  });

  it("offers to drop the previous secret while two sign", () => {
    const html = renderPage(HookPage, PAGE, loaded({ hook: hook({ secrets: 2 }) }));
    expect(html).toContain("Drop previous secret");
  });

  const act = async (fields: Record<string, string>, replies: Record<string, () => Response>) => {
    const { context, calls } = api(replies);
    const result = await hookAction({
      request: formPost(PAGE, fields),
      context,
      params: hookParams,
    } as never);
    return { result, calls };
  };

  it("rotates the secret and shows the new one once", async () => {
    const { result, calls } = await act(
      { intent: "rotate" },
      {
        "POST /api/repos/ada/demo/hooks/7/secret": () => json({ id: 7, secret: SECRET }),
      },
    );
    expect(calls.map(pathOf)).toEqual(["POST /api/repos/ada/demo/hooks/7/secret"]);
    const html = renderPage(HookPage, PAGE, loaded({ hook: hook({ secrets: 2 }) }), result);
    expect(count(html, SECRET)).toBe(1);
    expect(html).toContain("Copy it now: it is not shown again.");
  });

  it("drops the previous secret, pings, and saves the URL, events and state", async () => {
    const dropped = await act(
      { intent: "drop" },
      {
        "DELETE /api/repos/ada/demo/hooks/7/secret/previous": () => json({ id: 7, secrets: 1 }),
      },
    );
    expect(dropped.result).toMatchObject({ done: expect.stringContaining("Dropped") });
    const pinged = await act(
      { intent: "ping" },
      {
        "POST /api/repos/ada/demo/hooks/7/pings": () => json({ id: 7, state: "pinged" }),
      },
    );
    expect(pinged.result).toMatchObject({ done: expect.stringContaining("ping") });
    const saved = await act(
      { intent: "save", url: "https://example.com/new", events: "release" },
      { "PATCH /api/repos/ada/demo/hooks/7": () => json(hook()) },
    );
    expect(await saved.calls[0]?.json()).toEqual({
      config: { url: "https://example.com/new", content_type: "json" },
      events: ["release"],
      active: false,
    });
  });

  it("redelivers by the delivery's id, and refuses one that is not an id", async () => {
    const id = delivery("failed").id;
    const sent = await act(
      { intent: "redeliver", delivery_id: id },
      {
        [`POST /api/repos/ada/demo/hooks/7/deliveries/${id}/attempts`]: () =>
          json(delivery("pending"), 202),
      },
    );
    expect(sent.calls.map(pathOf)).toEqual([
      `POST /api/repos/ada/demo/hooks/7/deliveries/${id}/attempts`,
    ]);
    expect(sent.result).toMatchObject({ done: `Queued ${id} to be delivered again.` });
    const refused = await act({ intent: "redeliver", delivery_id: "../../secret" }, {});
    expect(refused.calls).toHaveLength(0);
    const pending = await act(
      { intent: "redeliver", delivery_id: id },
      {
        [`POST /api/repos/ada/demo/hooks/7/deliveries/${id}/attempts`]: () =>
          json({ code: "delivery_pending", detail: "It is still pending." }, 409),
      },
    );
    expect(pending.result).toEqual({ error: "It is still pending.", at: "deliveries" });
  });

  it("deletes and goes back to the list, naming the URL", async () => {
    const { result } = await act(
      { intent: "delete", url: "https://example.com/hook" },
      {
        "DELETE /api/repos/ada/demo/hooks/7": () => json({ id: 7, state: "deleted" }),
      },
    );
    expect(result).toBeInstanceOf(Response);
    expect((result as Response).headers.get("Location")).toBe(
      `${LIST}?deleted=${encodeURIComponent("https://example.com/hook")}`,
    );
  });
});
