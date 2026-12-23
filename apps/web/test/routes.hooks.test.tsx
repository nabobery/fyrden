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

/** Answers whose outcome the web server cannot know: the write may have been made. */
const LOST_ANSWERS: readonly (readonly [string, (status: number) => Response])[] = [
  [
    "the binding throws",
    () => {
      throw new TypeError("Network connection lost.");
    },
  ],
  [
    "the success body breaks off",
    (status) =>
      new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(new TextEncoder().encode('{"id":7,"sec'));
            controller.error(new Error("stream reset"));
          },
        }),
        { status, headers: { "Content-Type": "application/json" } },
      ),
  ],
  [
    "the success body is cut JSON",
    (status) => new Response('{"id":7,"secret":"whsec_', { status }),
  ],
];

const MAINTENANCE = {
  code: "read_model_maintenance",
  detail: "Writes are paused for maintenance. Try again later.",
};

/** Refusals after which the write may still have been made. */
const REFUSALS_OF_UNKNOWN_OUTCOME: readonly (readonly [string, () => Response])[] = [
  ["a 502 that is not JSON", () => new Response("upstream gone", { status: 502 })],
  ["a 500 problem", () => json({ code: "internal", detail: "Something broke." }, 500)],
  ["a cut 409", () => new Response('{"code":"secret_already_disc', { status: 409 })],
  ["an empty 409", () => new Response(null, { status: 409 })],
];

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
    expect(none.result).toMatchObject({
      error: { field: "events", message: "Choose at least one event." },
    });
    const html = renderPage(Hooks, LIST, { repo, hooks: [], refusal: undefined }, none.result);
    expect(html).toMatch(/<input[^>]*id="hook-url"[^>]*value="https:\/\/example.com\/x"/);
    expect(html).not.toMatch(/<input[^>]*id="hook-url"[^>]*aria-invalid/);
    expect(html).toMatch(/<fieldset[^>]*aria-describedby="hook-events-error"/);
    expect(html).toMatch(/<p id="hook-events-error" class="error" role="alert">Choose at least/);
    expect(html).not.toContain("whsec_");
  });

  it("shows the API's refusal", async () => {
    const { result } = await add({ url: "http://10.0.0.1/", events: "push" }, () =>
      json({ code: "invalid_url", detail: "A webhook URL must be https." }, 422),
    );
    expect(result).toMatchObject({
      error: { field: "url", message: "A webhook URL must be https." },
    });
    const html = renderPage(Hooks, LIST, { repo, hooks: [], refusal: undefined }, result);
    expect(html).toMatch(/<input[^>]*id="hook-url"[^>]*aria-invalid="true"/);
  });

  it("keeps a creation's key after a refusal saying the first request runs or ran", async () => {
    const key = "4b6c2f0e-6a52-4d1e-9a39-1d2b3c4d5e6f";
    const { result } = await add(
      { url: "https://example.com/hook", events: "push", op_key: key },
      () => json({ code: "idempotent_outcome_unknown", detail: "Check first." }, 409),
    );
    expect(result).toMatchObject({ opKey: key });
    const html = renderPage(
      Hooks,
      LIST,
      { repo, hooks: [], refusal: undefined, opKey: "fresh" },
      result,
    );
    expect(html).toContain(`name="op_key" value="${key}"`);
  });

  it.each(REFUSALS_OF_UNKNOWN_OUTCOME)(
    "keeps the key and says the outcome is unknown after %s",
    async (_, reply) => {
      const key = "5b6c2f0e-6a52-4d1e-9a39-1d2b3c4d5e6f";
      const { result } = await add(
        { url: "https://example.com/hook", events: "push", op_key: key },
        reply,
      );
      expect(result).toMatchObject({
        error: { field: "form", message: expect.stringContaining("may or may not") },
        opKey: key,
      });
    },
  );

  it("says a write paused for maintenance was not made", async () => {
    const key = "8b6c2f0e-6a52-4d1e-9a39-1d2b3c4d5e6f";
    const { result } = await add(
      { url: "https://example.com/hook", events: "push", op_key: key },
      () => json(MAINTENANCE, 503),
    );
    expect(result).toMatchObject({ error: { message: MAINTENANCE.detail } });
  });

  it("keeps the key it was sent when the form is refused before calling the API", async () => {
    const key = "9b6c2f0e-6a52-4d1e-9a39-1d2b3c4d5e6f";
    const { result, calls } = await add({ url: " ", events: "push", op_key: key }, () =>
      json({}, 500),
    );
    expect(calls).toHaveLength(0);
    expect(result).toMatchObject({ error: { field: "url" }, opKey: key });
    const html = renderPage(
      Hooks,
      LIST,
      { repo, hooks: [], refusal: undefined, opKey: "fresh" },
      result,
    );
    expect(html).toContain(`name="op_key" value="${key}"`);
    const forged = await add({ url: "", events: "push", op_key: "x" }, () => json({}, 500));
    expect(forged.result).not.toHaveProperty("opKey");
  });

  it.each(LOST_ANSWERS)(
    "keeps the key and says the outcome is unknown when %s",
    async (_, reply) => {
      const key = "6b6c2f0e-6a52-4d1e-9a39-1d2b3c4d5e6f";
      const fields = { url: "https://example.com/hook", events: "push", op_key: key };
      const { result, calls } = await add(fields, () => reply(201));
      expect(calls[0]?.headers.get("Idempotency-Key")).toBe(key);
      expect(result).toMatchObject({
        error: { field: "form", message: expect.stringContaining("may or may not") },
        opKey: key,
      });
      const html = renderPage(
        Hooks,
        LIST,
        { repo, hooks: [], refusal: undefined, opKey: "fresh" },
        result,
      );
      expect(html).toContain(`name="op_key" value="${key}"`);
      expect(html).toContain("Submit the form again unchanged");
      const again = await add(fields, () =>
        json({ code: "secret_already_disclosed", detail: "This request already made 7." }, 409),
      );
      expect(again.calls[0]?.headers.get("Idempotency-Key")).toBe(key);
    },
  );

  it("sends the key its form was drawn with, so a resubmission replays instead of adding another", async () => {
    const key = "0b6c2f0e-6a52-4d1e-9a39-1d2b3c4d5e6f";
    const replayed = await add(
      { url: "https://example.com/hook", events: "push", op_key: key },
      () => json({ code: "secret_already_disclosed", detail: "This request already made 7." }, 409),
    );
    expect(replayed.calls[0]?.headers.get("Idempotency-Key")).toBe(key);
    expect(replayed.result).toMatchObject({ error: { message: "This request already made 7." } });
    const forged = await add({ url: "https://example.com/hook", events: "push", op_key: "x" }, () =>
      json({ ...hook(), secret: SECRET }, 201),
    );
    expect(forged.calls[0]?.headers.get("Idempotency-Key")).toMatch(/^[0-9a-f-]{36}$/);
    const { context } = api({
      "GET /api/repos/ada/demo": () => json(repo),
      "GET /api/repos/ada/demo/hooks": () => json([]),
    });
    const data = await loader({
      request: new Request(`${ORIGIN}${LIST}`),
      context,
      params,
    } as never);
    expect(renderPage(Hooks, LIST, data)).toContain(`name="op_key" value="${data.opKey}"`);
  });
});

describe("one webhook", () => {
  const PAGE = "/ada/demo/settings/hooks/7";
  const hookParams = { ...params, hook_id: "7" };
  const loaded = (extra: Record<string, unknown> = {}) => ({
    opKey: "2b6c2f0e-6a52-4d1e-9a39-1d2b3c4d5e6f",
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
    const key = "1b6c2f0e-6a52-4d1e-9a39-1d2b3c4d5e6f";
    const { result, calls } = await act(
      { intent: "rotate", op_key: key },
      {
        "POST /api/repos/ada/demo/hooks/7/secret": () => json({ id: 7, secret: SECRET }),
      },
    );
    expect(calls.map(pathOf)).toEqual(["POST /api/repos/ada/demo/hooks/7/secret"]);
    expect(calls[0]?.headers.get("Idempotency-Key")).toBe(key);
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
  });

  const save = async (entries: [string, string][]) => {
    const { context, calls } = api({ "PATCH /api/repos/ada/demo/hooks/7": () => json(hook()) });
    const request = new Request(`${ORIGIN}${PAGE}`, {
      method: "POST",
      headers: { Origin: ORIGIN, Cookie: "__Host-fyrden_session=s" },
      body: new URLSearchParams([["intent", "save"], ...entries]),
    });
    const result = await hookAction({ request, context, params: hookParams } as never);
    return { result, calls };
  };
  const SHOWN: [string, string][] = [
    ["shown_url", "https://example.com/hook"],
    ["shown_events", "push"],
    ["shown_events", "issues"],
  ];

  it("sends only what the edit changed, so a stale form never turns a disabled hook on", async () => {
    const edited = await save([
      ...SHOWN,
      ["url", "https://example.com/hook"],
      ["events", "issues"],
      ["events", "push"],
      ["events", "release"],
    ]);
    expect(await edited.calls[0]?.json()).toEqual({ events: ["issues", "push", "release"] });
    const moved = await save([
      ...SHOWN,
      ["shown_active", "on"],
      ["url", "https://example.com/new"],
      ["events", "push"],
      ["events", "issues"],
    ]);
    expect(await moved.calls[0]?.json()).toEqual({
      config: { url: "https://example.com/new", content_type: "json" },
      active: false,
    });
    const unchanged = await save([
      ...SHOWN,
      ["url", "https://example.com/hook"],
      ["events", "push"],
      ["events", "issues"],
    ]);
    expect(unchanged.calls).toHaveLength(0);
    expect(unchanged.result).toEqual({ done: "Nothing to save: nothing changed." });
  });

  it("keeps the baseline a refused edit was made against, so its resubmission still compares to it", async () => {
    const refused = await (async () => {
      const { context } = api({
        "PATCH /api/repos/ada/demo/hooks/7": () =>
          json({ code: "invalid_url", detail: "A webhook URL must be https." }, 422),
      });
      const request = new Request(`${ORIGIN}${PAGE}`, {
        method: "POST",
        headers: { Origin: ORIGIN, Cookie: "__Host-fyrden_session=s" },
        body: new URLSearchParams([
          ["intent", "save"],
          ...SHOWN,
          ["shown_active", "on"],
          ["url", "http://example.com/hook"],
          ["events", "push"],
          ["events", "issues"],
          ["active", "on"],
        ]),
      });
      return hookAction({ request, context, params: hookParams } as never);
    })();
    const html = renderPage(HookPage, PAGE, loaded({ hook: hook({ active: false }) }), refused);
    expect(html).toContain('name="shown_active" value="on"');
    const corrected = await save([
      ...SHOWN,
      ["shown_active", "on"],
      ["url", "https://example.com/fixed"],
      ["events", "push"],
      ["events", "issues"],
      ["active", "on"],
    ]);
    expect(await corrected.calls[0]?.json()).toEqual({
      config: { url: "https://example.com/fixed", content_type: "json" },
    });
  });

  it("keeps a rotation's key while its first request is running or ran", async () => {
    const key = "3b6c2f0e-6a52-4d1e-9a39-1d2b3c4d5e6f";
    const { result } = await act(
      { intent: "rotate", op_key: key },
      {
        "POST /api/repos/ada/demo/hooks/7/secret": () =>
          json({ code: "idempotency_key_in_use", detail: "Still running." }, 409),
      },
    );
    expect(result).toMatchObject({ error: "Still running.", opKey: key });
    expect(renderPage(HookPage, PAGE, loaded(), result)).toContain(`name="op_key" value="${key}"`);
    const other = await act(
      { intent: "rotate", op_key: key },
      {
        "POST /api/repos/ada/demo/hooks/7/secret": () =>
          json({ code: "forbidden", detail: "No." }, 403),
      },
    );
    expect(other.result).not.toHaveProperty("opKey");
  });

  it.each(LOST_ANSWERS)(
    "keeps a rotation's key and says the outcome is unknown when %s",
    async (_, reply) => {
      const key = "7b6c2f0e-6a52-4d1e-9a39-1d2b3c4d5e6f";
      const { result, calls } = await act(
        { intent: "rotate", op_key: key },
        { "POST /api/repos/ada/demo/hooks/7/secret": () => reply(200) },
      );
      expect(calls[0]?.headers.get("Idempotency-Key")).toBe(key);
      expect(result).toMatchObject({
        error: expect.stringContaining("may or may not"),
        at: "secret",
        opKey: key,
      });
      const html = renderPage(HookPage, PAGE, loaded(), result);
      expect(html).toContain(`name="op_key" value="${key}"`);
      expect(html).not.toContain("whsec_");
    },
  );

  it.each(REFUSALS_OF_UNKNOWN_OUTCOME)(
    "keeps a rotation's key and says the outcome is unknown after %s",
    async (_, reply) => {
      const key = "ab6c2f0e-6a52-4d1e-9a39-1d2b3c4d5e6f";
      const { result } = await act(
        { intent: "rotate", op_key: key },
        { "POST /api/repos/ada/demo/hooks/7/secret": reply },
      );
      expect(result).toMatchObject({
        error: expect.stringContaining("may or may not"),
        opKey: key,
      });
    },
  );

  it("says a rotation paused for maintenance was not made", async () => {
    const { result } = await act(
      { intent: "rotate", op_key: "bb6c2f0e-6a52-4d1e-9a39-1d2b3c4d5e6f" },
      { "POST /api/repos/ada/demo/hooks/7/secret": () => json(MAINTENANCE, 503) },
    );
    expect(result).toMatchObject({ error: MAINTENANCE.detail, at: "secret" });
  });

  it("keeps an unresolved rotation's key through every other form on the page", async () => {
    const key = "cb6c2f0e-6a52-4d1e-9a39-1d2b3c4d5e6f";
    const id = delivery("failed").id;
    const others: [Record<string, string>, Record<string, () => Response>][] = [
      [{ intent: "ping" }, { "POST /api/repos/ada/demo/hooks/7/pings": () => json({ id: 7 }) }],
      [{ intent: "ping" }, {}],
      [{ intent: "save", ...Object.fromEntries(SHOWN), url: "https://example.com/hook" }, {}],
      [{ intent: "save", url: "" }, {}],
      [
        { intent: "drop" },
        { "DELETE /api/repos/ada/demo/hooks/7/secret/previous": () => json({}) },
      ],
      [{ intent: "redeliver", delivery_id: "nope" }, {}],
      [
        { intent: "redeliver", delivery_id: id },
        {
          [`POST /api/repos/ada/demo/hooks/7/deliveries/${id}/attempts`]: () =>
            json(delivery("pending"), 202),
        },
      ],
      [{ intent: "delete" }, { "DELETE /api/repos/ada/demo/hooks/7": () => json({}, 500) }],
      [{ intent: "" }, {}],
    ];
    for (const [fields, replies] of others) {
      const { result } = await act({ ...fields, op_key: key }, replies);
      expect(result, JSON.stringify(fields)).toMatchObject({ opKey: key });
      const html = renderPage(HookPage, PAGE, loaded({ hook: hook({ secrets: 2 }) }), result);
      expect(count(html, `name="op_key" value="${key}"`), JSON.stringify(fields)).toBe(
        count(html, "<form"),
      );
    }
    const resolved = await act(
      { intent: "rotate", op_key: key },
      { "POST /api/repos/ada/demo/hooks/7/secret": () => json({ id: 7, secret: SECRET }) },
    );
    expect(resolved.result).not.toHaveProperty("opKey");
    const html = renderPage(HookPage, PAGE, loaded(), resolved.result);
    expect(html).not.toContain(key);
  });

  it("draws the edit form with what it shows, to compare against", () => {
    const html = renderPage(HookPage, PAGE, loaded({ hook: hook({ active: false }) }));
    expect(html).toContain('name="shown_url" value="https://example.com/hook"');
    expect(html).toContain('name="shown_events" value="issues"');
    expect(html).not.toContain('name="shown_active"');
  });

  it("answers a writer's concealing 404 on the page, and a missing hook with 404", async () => {
    const at = (reply: () => Response) => {
      const { context } = api({
        "GET /api/repos/ada/demo": () => json(repo),
        "GET /api/repos/ada/demo/hooks/7": reply,
      });
      return hookLoader({
        request: new Request(`${ORIGIN}${PAGE}`),
        context,
        params: hookParams,
      } as never);
    };
    const hidden = await at(() => json({ code: "repo_not_found", detail: "No repository." }, 404));
    expect(hidden).toMatchObject({ hook: null, refusal: null });
    expect(renderPage(HookPage, PAGE, hidden)).toContain("You cannot see this webhook.");
    await expect(
      at(() => json({ code: "hook_not_found", detail: "No webhook 7." }, 404)),
    ).rejects.toMatchObject({ init: { status: 404 } });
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

  it("deletes and goes back to the list, keeping the receiver's URL out of the address", async () => {
    const { result } = await act(
      { intent: "delete" },
      {
        "DELETE /api/repos/ada/demo/hooks/7": () => json({ id: 7, state: "deleted" }),
      },
    );
    expect(result).toBeInstanceOf(Response);
    expect((result as Response).headers.get("Location")).toBe(`${LIST}?deleted=1`);
    expect(
      renderPage(Hooks, `${LIST}?deleted=1`, { repo, hooks: [], refusal: undefined }),
    ).toContain("Deleted the webhook.");
  });
});
