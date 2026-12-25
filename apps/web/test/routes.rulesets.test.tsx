import { describe, expect, it } from "vitest";
import { NEW_RULESET, RULESET_FORM_MAX_BYTES } from "../app/lib/rulesets.js";
import Rulesets from "../app/routes/repo.settings.rules.js";
import RulesetPage, { action, loader } from "../app/routes/repo.settings.ruleset.js";
import { formPost, json, ORIGIN } from "./helpers/context.js";
import { api, repo as baseRepo, pathOf } from "./helpers/pulls.js";
import { renderPage } from "./helpers/render.js";

const ADMIN = { admin: true, maintain: true, push: true, triage: true, pull: true };
const WRITER = { admin: false, maintain: false, push: true, triage: true, pull: true };
const params = { owner: "ada", repo: "demo" };
const repoOf = (permissions: typeof ADMIN) => ({ ...baseRepo, owner_type: "User", permissions });
const NEW = "/ada/demo/settings/rules/new";
const EDIT = "/ada/demo/settings/rules/4";

const stored = {
  id: 4,
  name: "main",
  target: "branch" as const,
  enforcement: "active" as const,
  conditions: { ref_name: { include: ["~DEFAULT_BRANCH"], exclude: [] } },
  rules: [
    { type: "deletion" as const },
    {
      type: "pull_request" as const,
      parameters: {
        required_approving_review_count: 1,
        dismiss_stale_reviews_on_push: true,
        require_last_push_approval: false,
        required_review_thread_resolution: false,
        require_code_owner_review: false,
        allowed_merge_methods: ["squash" as const],
        allow_agent_approvals: false,
      },
    },
  ],
  bypass_actors: [
    {
      actor_type: "RepositoryRole" as const,
      actor_id: "admin" as const,
      bypass_mode: "always" as const,
    },
  ],
  actor_types: ["agent" as const],
  created_at: 1,
  updated_at: 2,
};

function post(path: string, entries: [string, string][]): Request {
  const request = formPost(path, {});
  return new Request(request.url, {
    method: "POST",
    headers: request.headers,
    body: new URLSearchParams(entries),
  });
}

const FULL: [string, string][] = [
  ["intent", "save"],
  ["name", " release "],
  ["target", "branch"],
  ["enforcement", "evaluate"],
  ["include", "refs/heads/release/*\r\n\r\n~DEFAULT_BRANCH\n"],
  ["exclude", "refs/heads/release/old"],
  ["applies_to", "some"],
  ["actor_types", "agent"],
  ["actor_types", "user"],
  ["bypass", "maintain"],
  ["rule", "non_fast_forward"],
  ["rule", "pull_request"],
  ["rule", "required_status_checks"],
  ["pr_required_approving_review_count", "2"],
  ["pr_require_code_owner_review", "on"],
  ["pr_allowed_merge_methods", "squash"],
  ["pr_allowed_merge_methods", "rebase"],
  ["pr_allow_agent_approvals", "on"],
  ["check_context", "build"],
  ["check_integration_id", "ci"],
  ["check_context", ""],
  ["check_integration_id", ""],
  ["check_context", "lint / node 22"],
  ["check_integration_id", ""],
  ["checks_strict", "on"],
];

async function save(
  path: string,
  entries: [string, string][],
  reply: () => Response,
  current: object = stored,
) {
  const { context, calls } = api({
    "POST /api/repos/ada/demo/rulesets": reply,
    "PUT /api/repos/ada/demo/rulesets/4": reply,
    "DELETE /api/repos/ada/demo/rulesets/4": reply,
    "GET /api/repos/ada/demo/rulesets/4": () => json(current),
  });
  const result = await action({
    request: post(path, entries),
    context,
    params: path === NEW ? params : { ...params, id: "4" },
  } as never);
  return { result, calls };
}

const ENTITIES: Readonly<Record<string, string>> = { amp: "&", lt: "<", gt: ">", quot: '"' };
const decoded = (text: string) =>
  text.replace(/&(?:#x([0-9a-f]+)|#(\d+)|(amp|lt|gt|quot));/gi, (_, hex, dec, named) =>
    hex
      ? String.fromCodePoint(Number.parseInt(hex, 16))
      : dec
        ? String.fromCodePoint(Number(dec))
        : (ENTITIES[named] ?? ""),
  );
/**
 * Every CR and CRLF in HTML arrives as LF (verified:
 * https://html.spec.whatwg.org/multipage/parsing.html#preprocessing-the-input-stream).
 */
const parsedText = (text: string) => decoded(text.replace(/\r\n?/g, "\n"));
const attrOf = (tag: string, name: string) => {
  const value = tag.match(new RegExp(`\\s${name}="([^"]*)"`))?.[1];
  return value === undefined ? null : parsedText(value);
};

/**
 * What a browser posts for the first form in `html`, submitted with its save button: a
 * text field's value without line breaks, a textarea's without its first leading LF and
 * with every line break as CRLF (verified:
 * https://html.spec.whatwg.org/multipage/input.html#text-(type=text)-state-and-search-state-(type=search),
 * https://html.spec.whatwg.org/multipage/parsing.html#parsing-main-inbody (a `textarea`
 * start tag), https://html.spec.whatwg.org/multipage/form-control-infrastructure.html#converting-an-entry-list-to-a-list-of-name-value-pairs).
 */
function submitted(html: string): [string, string][] {
  const form = html.match(/<form\b[^>]*\smethod="post"[^>]*>([\s\S]*?)<\/form>/)?.[1] ?? "";
  const entries: [string, string][] = [];
  for (const [, inputTag, kind = "input", fieldTag, inner = ""] of form.matchAll(
    /<input\b([^>]*)>|<(select|textarea)\b([^>]*)>([\s\S]*?)<\/\2>/g,
  )) {
    const tag = inputTag ?? fieldTag ?? "";
    const name = attrOf(tag, "name");
    if (name === null) continue;
    if (kind === "textarea") {
      entries.push([name, parsedText(inner).replace(/^\n/, "").replace(/\n/g, "\r\n")]);
    } else if (kind === "select") {
      const options = [...inner.matchAll(/<option\b([^>]*)>/g)].map((o) => o[1] ?? "");
      const chosen = options.find((o) => /\sselected=""/.test(o)) ?? options[0] ?? "";
      entries.push([name, attrOf(chosen, "value") ?? ""]);
    } else {
      const type = attrOf(tag, "type") ?? "text";
      const value = attrOf(tag, "value");
      if (type === "checkbox" || type === "radio") {
        if (/\schecked=""/.test(tag)) entries.push([name, value ?? "on"]);
      } else
        entries.push([name, type === "hidden" ? (value ?? "") : (value ?? "").replace(/\n/g, "")]);
    }
  }
  entries.push(["intent", "save"]);
  return entries;
}

describe("saving a ruleset", () => {
  it("sends the whole ruleset the form describes, and goes to it", async () => {
    const { result, calls } = await save(NEW, FULL, () =>
      json({ ...stored, id: 9, name: "release" }, 201),
    );
    expect(calls.map(pathOf)).toEqual(["POST /api/repos/ada/demo/rulesets"]);
    expect(await calls[0]?.json()).toEqual({
      name: "release",
      target: "branch",
      enforcement: "evaluate",
      conditions: {
        ref_name: {
          include: ["refs/heads/release/*", "~DEFAULT_BRANCH"],
          exclude: ["refs/heads/release/old"],
        },
      },
      rules: [
        { type: "non_fast_forward" },
        {
          type: "pull_request",
          parameters: {
            required_approving_review_count: 2,
            dismiss_stale_reviews_on_push: false,
            require_last_push_approval: false,
            required_review_thread_resolution: false,
            require_code_owner_review: true,
            allowed_merge_methods: ["squash", "rebase"],
            allow_agent_approvals: true,
          },
        },
        {
          type: "required_status_checks",
          parameters: {
            required_status_checks: [
              { context: "build", integration_id: "ci" },
              { context: "lint / node 22" },
            ],
            strict_required_status_checks_policy: true,
            do_not_enforce_on_create: false,
          },
        },
      ],
      bypass_actors: [
        { actor_type: "RepositoryRole", actor_id: "maintain", bypass_mode: "always" },
      ],
      actor_types: ["user", "agent"],
    });
    expect((result as Response).headers.get("Location")).toBe(
      "/ada/demo/settings/rules/9?created=release",
    );
  });

  it("leaves actor_types out for everyone, and bypass empty for no one, replacing by id", async () => {
    const { result, calls } = await save(
      EDIT,
      [
        ["updated_at", "2"],
        ["name", "main"],
        ["include", "~ALL"],
        ["applies_to", "all"],
        ["actor_types", "agent"],
        ["bypass", ""],
        ["rule", "deletion"],
      ],
      () => json(stored),
    );
    expect(calls.map(pathOf)).toEqual([
      "GET /api/repos/ada/demo/rulesets/4",
      "PUT /api/repos/ada/demo/rulesets/4",
    ]);
    const body = await calls[1]?.json();
    expect(body).not.toHaveProperty("actor_types");
    expect(body).toMatchObject({ bypass_actors: [], rules: [{ type: "deletion" }] });
    expect((result as Response).headers.get("Location")).toBe(
      "/ada/demo/settings/rules/4?saved=main",
    );
  });

  it("refuses to replace a ruleset changed since the form was drawn, keeping the edit", async () => {
    const { result, calls } = await save(
      EDIT,
      [
        ["updated_at", "1"],
        ["name", "mine"],
        ["include", "~ALL"],
        ["rule", "deletion"],
      ],
      () => json(stored),
    );
    expect(calls.map(pathOf)).toEqual(["GET /api/repos/ada/demo/rulesets/4"]);
    expect(result).toMatchObject({
      errors: [expect.stringContaining("Someone changed this ruleset")],
      draft: { name: "mine" },
    });
  });

  it("keeps a check's name exactly as typed, and refuses one with a control character", async () => {
    const base: [string, string][] = [
      ["name", "x"],
      ["include", "~ALL"],
      ["rule", "required_status_checks"],
      ["check_integration_id", ""],
    ];
    const kept = await save(NEW, [...base, ["check_context", " build "]], () =>
      json({ ...stored, id: 9, name: "x" }, 201),
    );
    expect(await kept.calls[0]?.json()).toMatchObject({
      rules: [{ parameters: { required_status_checks: [{ context: " build " }] } }],
    });
    const refused = await save(NEW, [...base, ["check_context", "a\u0007b"]], () => json({}, 500));
    expect(refused.calls).toHaveLength(0);
    expect((refused.result as { errors: string[] }).errors).toEqual([
      "A check name is 1-255 characters, with no control characters.",
    ]);
  });

  it("reads a form holding a ruleset at the contract's limits, non-ASCII names and all", async () => {
    const pattern = `refs/heads/${"é".repeat(244)}`;
    const many = (n: number) =>
      Array.from({ length: n }, (_, i) => `${pattern.slice(0, -2)}${i}`.slice(0, 255));
    const entries: [string, string][] = [
      ["name", "n".repeat(100)],
      ["include", many(50).join("\n")],
      ["exclude", many(50).join("\n")],
      ["rule", "required_status_checks"],
      ...Array.from({ length: 50 }, (_, i): [string, string][] => [
        ["check_context", `${"ü".repeat(250)}${i}`],
        ["check_integration_id", "ci"],
      ]).flat(),
    ];
    const size = new TextEncoder().encode(new URLSearchParams(entries).toString()).length;
    expect(size).toBeGreaterThan(64 * 1024);
    expect(size).toBeLessThanOrEqual(RULESET_FORM_MAX_BYTES);
    const { result, calls } = await save(NEW, entries, () =>
      json({ ...stored, id: 9, name: "n" }, 201),
    );
    expect(calls.map(pathOf)).toEqual(["POST /api/repos/ada/demo/rulesets"]);
    expect(result).toBeInstanceOf(Response);
  });

  it("keeps every character of a pattern, Unicode spaces included, dropping blank lines only", async () => {
    const nbsp = "refs/heads/release\u00a0";
    const { calls } = await save(
      NEW,
      [
        ["name", "x"],
        ["include", `${nbsp}\r\n   \r\n ~ALL`],
        ["rule", "deletion"],
      ],
      () => json({ ...stored, id: 9, name: "x" }, 201),
    );
    expect(await calls[0]?.json()).toMatchObject({
      conditions: { ref_name: { include: [nbsp, " ~ALL"] } },
    });
  });

  it("keeps a stored pattern holding a line break when its field is left as drawn", async () => {
    const odd = "refs/heads/main\nrefs/heads/x";
    const entries = (exclude: string): [string, string][] => [
      ["updated_at", String(stored.updated_at)],
      ["name", "renamed"],
      ["include", "~ALL"],
      ["include_shown", JSON.stringify(["~ALL"])],
      ["exclude", exclude],
      ["exclude_shown", JSON.stringify([odd])],
      ["rule", "deletion"],
    ];
    const kept = await save(EDIT, entries(odd.replaceAll("\n", "\r\n")), () => json(stored));
    expect(await kept.calls[1]?.json()).toMatchObject({
      conditions: { ref_name: { include: ["~ALL"], exclude: [odd] } },
    });
    const split = await save(EDIT, entries(`${odd}\r\nrefs/heads/y`), () => json(stored));
    expect(await split.calls[1]?.json()).toMatchObject({
      conditions: { ref_name: { exclude: ["refs/heads/main", "refs/heads/x", "refs/heads/y"] } },
    });
  });

  it("sends what the admin left untouched exactly as stored, when another control changes", async () => {
    const role = (actor_id: "write" | "admin") => ({
      actor_type: "RepositoryRole" as const,
      actor_id,
      bypass_mode: "always" as const,
    });
    const awkward = {
      ...stored,
      name: " main ",
      conditions: {
        ref_name: { include: ["~DEFAULT_BRANCH"], exclude: ["refs/heads/keep\r\nrefs/heads/x"] },
      },
      bypass_actors: [role("write"), role("admin")],
    };
    const html = renderPage(RulesetPage, EDIT, {
      repo: repoOf(ADMIN),
      admin: true,
      ruleset: awkward,
    });
    expect(html).toContain("This ruleset lists 2 roles");
    const evaluate = submitted(html).map(([k, v]): [string, string] =>
      k === "enforcement" ? [k, "evaluate"] : [k, v],
    );
    const { calls } = await save(EDIT, evaluate, () => json(awkward), awkward);
    const { id, created_at, updated_at, ...fields } = awkward;
    expect(calls.map(pathOf)).toEqual([
      "GET /api/repos/ada/demo/rulesets/4",
      "PUT /api/repos/ada/demo/rulesets/4",
    ]);
    expect(await calls[1]?.json()).toEqual({ ...fields, enforcement: "evaluate" });

    const changed = submitted(html).map(([k, v]): [string, string] =>
      k === "name" ? [k, " renamed "] : k === "bypass" ? [k, "maintain"] : [k, v],
    );
    const replaced = await save(EDIT, changed, () => json(awkward), awkward);
    expect(await replaced.calls[1]?.json()).toMatchObject({
      name: "renamed",
      bypass_actors: [
        { actor_type: "RepositoryRole", actor_id: "maintain", bypass_mode: "always" },
      ],
    });
  });

  it("keeps a refused draft's merge methods cleared, and does not save until one is chosen", async () => {
    const { result, calls } = await save(
      NEW,
      [
        ["name", "x"],
        ["include", "~ALL"],
        ["rule", "pull_request"],
      ],
      () => json({}, 500),
    );
    expect(calls).toHaveLength(0);
    expect(result).toMatchObject({ errors: ["Allow at least one merge method."] });
    const html = renderPage(
      RulesetPage,
      NEW,
      { repo: repoOf(ADMIN), admin: true, ruleset: null },
      result,
    );
    expect(html).toMatch(/<input[^>]*id="pr-method-squash"/);
    expect(html).not.toMatch(/<input[^>]*id="pr-method-[a-z]+"[^>]*checked=""/);
    const resubmitted = await save(NEW, submitted(html), () => json({}, 500));
    expect(resubmitted.calls).toHaveLength(0);
    expect(resubmitted.result).toMatchObject({ errors: ["Allow at least one merge method."] });
  });

  it("keeps refusing a conflicting edit on resubmission, until their version is loaded", async () => {
    const entries: [string, string][] = [
      ["updated_at", "1"],
      ["name", "mine"],
      ["include", "~ALL"],
      ["rule", "deletion"],
    ];
    const first = await save(EDIT, entries, () => json(stored));
    expect(first.result).toMatchObject({ conflict: true, editedAt: "1" });
    const html = renderPage(
      RulesetPage,
      EDIT,
      { repo: repoOf(ADMIN), admin: true, ruleset: stored },
      first.result,
    );
    expect(html).toContain('name="updated_at" value="1"');
    expect(html).toMatch(/<a href="\/ada\/demo\/settings\/rules\/4"[^>]*>Load their version<\/a>/);
    expect(
      renderPage(RulesetPage, EDIT, { repo: repoOf(ADMIN), admin: true, ruleset: stored }),
    ).toContain('name="updated_at" value="2"');
  });

  it("does not save when the ruleset cannot be read first", async () => {
    const { context, calls } = api({
      "GET /api/repos/ada/demo/rulesets/4": () => json({ detail: "Slow down." }, 429),
      "PUT /api/repos/ada/demo/rulesets/4": () => json(stored),
    });
    const result = await action({
      request: post(EDIT, [
        ["updated_at", "2"],
        ["name", "main"],
        ["include", "~ALL"],
        ["rule", "deletion"],
      ]),
      context,
      params: { ...params, id: "4" },
    } as never);
    expect(calls.map(pathOf)).toEqual(["GET /api/repos/ada/demo/rulesets/4"]);
    expect(result).toMatchObject({ errors: ["Slow down."] });
  });

  it("names every problem at once without calling the API, and shows the form as sent", async () => {
    const { result, calls } = await save(
      NEW,
      [
        ["name", "tags"],
        ["target", "tag"],
        ["include", ""],
        ["applies_to", "some"],
        ["rule", "required_signatures"],
      ],
      () => json({}, 500),
    );
    expect(calls).toHaveLength(0);
    expect(result).toMatchObject({
      errors: [
        "Name at least one branch or tag pattern to include.",
        "Signed commits and status checks apply to branch rulesets only.",
        "Choose who the ruleset applies to, or apply it to everyone.",
      ],
    });
    const html = renderPage(
      RulesetPage,
      NEW,
      { repo: repoOf(ADMIN), admin: true, ruleset: null },
      result,
    );
    expect(html).toContain('role="alert"');
    expect(html).toMatch(/<input[^>]*id="target-tag"[^>]*checked=""/);
    expect(html).toMatch(/<input[^>]*id="applies-some"[^>]*checked=""/);
  });

  it("asks for a check's name when only its publisher is given", async () => {
    const { result } = await save(
      NEW,
      [
        ["name", "x"],
        ["include", "~ALL"],
        ["rule", "required_status_checks"],
        ["check_context", ""],
        ["check_integration_id", "ci"],
      ],
      () => json({}, 500),
    );
    expect((result as { errors: string[] }).errors).toEqual([
      "A check's publisher (ci) needs the check's name.",
      "Name at least one required status check.",
    ]);
  });

  it("shows the API's refusal with the form as sent", async () => {
    const { result } = await save(NEW, FULL, () =>
      json({ code: "validation_failed", detail: "Not a publisher." }, 422),
    );
    expect(result).toMatchObject({ errors: ["Not a publisher."], draft: { name: "release" } });
  });

  it("deletes and goes back to the list", async () => {
    const { result, calls } = await save(
      EDIT,
      [
        ["intent", "delete"],
        ["name_shown", "main"],
      ],
      () => json({ id: 4, state: "deleted" }),
    );
    expect(calls.map(pathOf)).toEqual(["DELETE /api/repos/ada/demo/rulesets/4"]);
    expect((result as Response).headers.get("Location")).toBe(
      "/ada/demo/settings/rules?deleted=main",
    );
  });
});

describe("the ruleset editor", () => {
  const editor = (permissions = ADMIN, ruleset: typeof stored | null = stored) =>
    renderPage(RulesetPage, ruleset ? EDIT : NEW, {
      repo: repoOf(permissions),
      admin: permissions.admin,
      ruleset,
    });

  it("keeps who it applies to, who bypasses and agents' reviews as three labelled choices", () => {
    const html = editor();
    expect(html).toContain("<legend>Applies to</legend>");
    expect(html).toMatch(/<input[^>]*id="applies-some"[^>]*checked=""/);
    expect(html).toMatch(/<input[^>]*id="actor-agent"[^>]*checked=""/);
    expect(html).toMatch(/<input[^>]*id="actor-user"(?![^>]*checked)[^>]*>/);
    expect(html).toContain('<label for="bypass">Bypass list</label>');
    expect(html).toMatch(/<option value="admin" selected="">Admins only<\/option>/);
    expect(html).toContain("<legend>Agent reviews</legend>");
    expect(html).toMatch(
      /<label for="pr-allow_agent_approvals"><span class="identity ruleset-agent-mark" data-kind="agent" aria-hidden="true"><span class="identity-mark"><\/span><\/span>Count reviews by agents<\/label>/,
    );
    expect(html).toMatch(/<input[^>]*id="pr-allow_agent_approvals"(?![^>]*checked)[^>]*>/);
  });

  it("says, by the agent reviews choice, that only people count by default and agents' change requests are ignored too", () => {
    const hint = editor().match(/<p id="pr-allow_agent_approvals-hint"[^>]*>(.*?)<\/p>/)?.[1] ?? "";
    const text = hint
      .split(/<[^>]+>/)
      .join("")
      .replaceAll("&#x27;", "'");
    expect(text).toContain("Off (the default), only people's reviews count");
    expect(text).toContain(
      "an agent's approval does not count, and neither does an agent's request for changes",
    );
    expect(text).toContain("a person's own agents cannot approve that person's pull request");
  });

  it("says, by the agents choice, what else holds agents to pull requests", () => {
    const hint = editor().match(/<p id="applies-some-hint"[^>]*>(.*?)<\/p>/)?.[1] ?? "";
    const text = hint.split(/<[^>]+>/).join("");
    expect(text).toContain("Choosing only Agents holds agents to this ruleset and no one else.");
    expect(text).toContain("when “Require a pull request” is on and enforcement is Active");
    expect(text).toContain("unless their role bypasses it");
  });

  it("starts a new ruleset on the default branch, with three empty check rows", () => {
    const html = editor(ADMIN, null);
    expect(html).toContain(">~DEFAULT_BRANCH</textarea>");
    expect(html).toMatch(/<input[^>]*id="applies-all"[^>]*checked=""/);
    expect(html).toContain('id="check-context-2"');
    expect(html).not.toContain('id="check-context-3"');
    expect(html).toContain("Create ruleset");
    expect(NEW_RULESET.rules.map((r) => r.type)).toEqual(["deletion", "non_fast_forward"]);
  });

  it("shows a writer the ruleset, disabled, with no way to save or delete it", () => {
    const html = editor(WRITER);
    expect(html).toMatch(/<fieldset class="ruleset-form" disabled="">/);
    expect(html).not.toContain("Save ruleset");
    expect(html).not.toContain("Delete ruleset");
    expect(html).toContain("Only the repository&#x27;s administrators change rulesets");
  });

  it("answers 404 for a new ruleset to a non-administrator, and for an id that is not one", async () => {
    const { context } = api({ "GET /api/repos/ada/demo": () => json(repoOf(WRITER)) });
    await expect(
      loader({ request: new Request(`${ORIGIN}${NEW}`), context, params } as never),
    ).rejects.toMatchObject({ init: { status: 404 } });
    await expect(
      loader({
        request: new Request(`${ORIGIN}/ada/demo/settings/rules/abc`),
        context,
        params: { ...params, id: "abc" },
      } as never),
    ).rejects.toMatchObject({ init: { status: 404 } });
  });
});

describe("the rulesets list", () => {
  it("summarises each ruleset and offers a new one to an administrator alone", () => {
    const list = (permissions: typeof ADMIN) =>
      renderPage(Rulesets, "/ada/demo/settings/rules", {
        repo: repoOf(permissions),
        rulesets: [stored],
      });
    const html = list(ADMIN);
    expect(html).toContain('href="/ada/demo/settings/rules/4"');
    expect(html).toContain("Applies to agents");
    expect(html).toContain("Bypass: Admins only");
    expect(html).toContain("Restrict deletion, Require a pull request");
    expect(html).toContain("New ruleset");
    expect(list(WRITER)).not.toContain("New ruleset");
  });
});
