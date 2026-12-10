import { describe, expect, it, vi } from "vitest";
import { OPERATIONS } from "../src/generated.js";
import { FyrdenClient, FyrdenError } from "../src/index.js";

type Sent = { url: string; method: string; headers: Record<string, string>; body?: string };

function fake(responses: { status?: number; body: unknown; headers?: Record<string, string> }[]) {
  const sent: Sent[] = [];
  const fetchFn = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
    sent.push({
      url: String(url),
      method: init?.method ?? "GET",
      headers: init?.headers as Record<string, string>,
      ...(init?.body !== undefined && { body: String(init.body) }),
    });
    const next = responses.shift() ?? { body: {} };
    if (next.status === 204 || next.status === 205)
      return new Response(null, { status: next.status });
    return new Response(JSON.stringify(next.body), {
      status: next.status ?? 200,
      ...(next.headers && { headers: next.headers }),
    });
  }) as unknown as typeof fetch;
  return { sent, fetchFn };
}

describe("FyrdenClient", () => {
  // A regex trim of the base URL's trailing slashes is quadratic on this shape
  // (tens of seconds); the deadline is far below that.
  it("takes its base URL in linear time, whatever the caller passes", { timeout: 5_000 }, () => {
    const { fetchFn } = fake([]);
    expect(
      () => new FyrdenClient({ baseUrl: `https://f.test/${"/".repeat(200_000)}x`, fetch: fetchFn }),
    ).not.toThrow();
  });

  it("gives null for an operation that answers nothing", async () => {
    const { sent, fetchFn } = fake([{ status: 204, body: null }]);
    const client = new FyrdenClient({ baseUrl: "https://f.test/api", token: "t", fetch: fetchFn });
    expect(await client.call("admin.users.suspend", { username: "someone" })).toBeNull();
    expect(sent[0]).toMatchObject({
      method: "PUT",
      url: "https://f.test/api/users/someone/suspended",
    });
  });

  it("gives null for an operation that answers 205 (Reset Content)", async () => {
    const { sent, fetchFn } = fake([{ status: 205, body: null }]);
    const client = new FyrdenClient({ baseUrl: "https://f.test/api", token: "t", fetch: fetchFn });
    expect(await client.call("notifications.thread_read", { thread_id: "abc" })).toBeNull();
    expect(sent[0]).toMatchObject({
      method: "PATCH",
      url: "https://f.test/api/notifications/threads/abc",
    });
  });

  it("sends path parameters in the path, the rest in the body, with a token and an idempotency key", async () => {
    const { sent, fetchFn } = fake([{ status: 201, body: { id: "rep_1", name: "x" } }]);
    const client = new FyrdenClient({
      baseUrl: "https://f.test/api/",
      token: "fyrden_pat_x",
      fetch: fetchFn,
    });
    const repo = await client.call("repos.update", {
      owner: "me",
      repo: "my repo",
      description: "d",
    });
    expect(repo).toMatchObject({ id: "rep_1" });
    expect(sent[0]).toMatchObject({
      url: "https://f.test/api/repos/me/my%20repo",
      method: "PATCH",
      body: JSON.stringify({ description: "d" }),
      headers: {
        Authorization: "Bearer fyrden_pat_x",
        "Content-Type": "application/json",
        "Idempotency-Key": expect.stringMatching(/^[0-9a-f-]{36}$/),
      },
    });
  });

  it("keeps a greedy parameter's slashes and puts a GET's fields in the query", async () => {
    const { sent, fetchFn } = fake([{ body: { type: "file" } }]);
    const client = new FyrdenClient({
      baseUrl: "https://f.test/api",
      fetch: fetchFn,
      token: () => "t",
    });
    await client.call("repos.contents.get", {
      owner: "me",
      repo: "r",
      path: "docs/a b.md",
      ref: "main",
    });
    expect(sent[0]?.url).toBe("https://f.test/api/repos/me/r/contents/docs/a%20b.md?ref=main");
    expect(sent[0]?.headers["Idempotency-Key"]).toBeUndefined();
  });

  it("sends a greedy ref, tag or branch as one encoded segment, so no longer route takes it", async () => {
    const { sent, fetchFn } = fake([{ body: {} }, { body: {} }]);
    const client = new FyrdenClient({
      baseUrl: "https://f.test/api",
      fetch: fetchFn,
      token: () => "t",
    });
    // Raw, `feature/status` would read as the combined status of `feature`.
    await client.call("repos.commits.get", { owner: "me", repo: "r", ref: "feature/status" });
    await client.call("releases.get_by_tag", { owner: "me", repo: "r", tag: "v1/rc" });
    expect(sent.map((s) => s.url)).toEqual([
      "https://f.test/api/repos/me/r/commits/feature%2Fstatus",
      "https://f.test/api/repos/me/r/releases/tags/v1%2Frc",
    ]);
  });

  it("reuses a given idempotency key, so a retry gets the first answer", async () => {
    const { sent, fetchFn } = fake([
      { status: 201, body: {} },
      { status: 201, body: {} },
    ]);
    const client = new FyrdenClient({ baseUrl: "https://f.test/api", fetch: fetchFn });
    for (let i = 0; i < 2; i++)
      await client.call("repos.create", { name: "x" }, { idempotencyKey: "k-1" });
    expect(sent.map((s) => s.headers["Idempotency-Key"])).toEqual(["k-1", "k-1"]);
  });

  it("throws a typed error with the problem's code and request id", async () => {
    const { fetchFn } = fake([
      {
        status: 403,
        body: {
          type: "about:blank",
          title: "Forbidden",
          status: 403,
          code: "missing_permission",
          detail: "repos.create needs repos:create",
          request_id: "req-1",
          missing_permission: "repos:create",
        },
      },
    ]);
    const client = new FyrdenClient({ baseUrl: "https://f.test/api", fetch: fetchFn });
    const error = await client.call("repos.create", { name: "x" }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(FyrdenError);
    expect(error).toMatchObject({
      status: 403,
      code: "missing_permission",
      requestId: "req-1",
      missingPermission: "repos:create",
    });
  });

  it("keeps where to start over when a cursor expired", async () => {
    const { fetchFn } = fake([
      {
        status: 410,
        body: {
          type: "about:blank",
          status: 410,
          code: "cursor_expired",
          detail: "start over",
          resync: "/api/feed/sync",
        },
      },
    ]);
    const client = new FyrdenClient({ baseUrl: "https://f.test/api", fetch: fetchFn });
    const error = await client.call("feed.list", { since: "c" }).catch((e: unknown) => e);
    expect(error).toMatchObject({ status: 410, code: "cursor_expired", resync: "/api/feed/sync" });
  });

  it("carries a stale refusal's current version, and none when it has none", async () => {
    const { fetchFn } = fake([
      { status: 409, body: { status: 409, code: "stale", detail: "d", current_version: 7 } },
      { status: 409, body: { status: 409, code: "stale", detail: "d" } },
    ]);
    const client = new FyrdenClient({ baseUrl: "https://f.test/api", fetch: fetchFn });
    const input = { owner: "me", repo: "r", issue_number: 1, body: "x", expected_version: 1 };
    const first = await client.call("issues.update", input).catch((e: unknown) => e);
    expect(first).toMatchObject({ status: 409, code: "stale", currentVersion: 7 });
    const second = await client.call("issues.update", input).catch((e: unknown) => e);
    expect(second).toMatchObject({ code: "stale", currentVersion: undefined });
  });

  it("carries a refusal's list of errors, for each input or each workflow error", async () => {
    const inputs = [{ input: "env", message: "Input `env` is required." }];
    const workflow = [
      { code: "yaml_syntax", feature: "", path: "", line: 1, column: 5, message: "Bad YAML." },
    ];
    const { fetchFn } = fake([
      { status: 422, body: { status: 422, code: "invalid_inputs", detail: "d", errors: inputs } },
      {
        status: 422,
        body: { status: 422, code: "invalid_workflow", detail: "d", errors: workflow },
      },
      { status: 404, body: { status: 404, code: "workflow_not_found", detail: "d" } },
    ]);
    const client = new FyrdenClient({ baseUrl: "https://f.test/api", fetch: fetchFn });
    const input = { owner: "me", repo: "r", workflow_id: "ci.yml", ref: "main" };
    const first = await client.call("actions.workflows.dispatch", input).catch((e: unknown) => e);
    expect(first).toMatchObject({ status: 422, code: "invalid_inputs", errors: inputs });
    const second = await client.call("actions.workflows.dispatch", input).catch((e: unknown) => e);
    expect(second).toMatchObject({ status: 422, code: "invalid_workflow", errors: workflow });
    const third = await client.call("actions.workflows.dispatch", input).catch((e: unknown) => e);
    expect(third).toMatchObject({ code: "workflow_not_found", errors: undefined });
  });

  it("carries how long to wait before asking again, from the problem or its Retry-After", async () => {
    const busy = { status: 503, code: "blame_busy", detail: "busy" };
    const { fetchFn } = fake([
      { status: 503, body: { ...busy, retry_after: 2 }, headers: { "Retry-After": "2" } },
      { status: 503, body: busy, headers: { "Retry-After": "30" } },
      { status: 404, body: { status: 404, code: "path_not_found", detail: "d" } },
    ]);
    const client = new FyrdenClient({ baseUrl: "https://f.test/api", fetch: fetchFn });
    const input = { owner: "me", repo: "r", path: "f.txt" };
    const seen = [];
    for (let k = 0; k < 3; k++) {
      const error = await client.call("repos.blame.get", input).catch((e: unknown) => e);
      seen.push((error as FyrdenError).retryAfter);
    }
    expect(seen).toEqual([2, 30, undefined]);
  });

  it("carries when a refusal lasting until a known time ends, from the problem's retry_at", async () => {
    const reset = Date.UTC(2026, 10, 10);
    const { fetchFn } = fake([
      {
        status: 429,
        body: { status: 429, code: "artifact_quota_spent", detail: "spent", retry_at: reset },
      },
      {
        status: 429,
        body: {
          status: 429,
          code: "log_reads_spent",
          detail: "spent",
          retry_after: 60,
          retry_at: reset,
        },
        headers: { "Retry-After": "60" },
      },
      { status: 429, body: { status: 429, code: "x", detail: "d", retry_at: -1 } },
      { status: 429, body: { status: 429, code: "x", detail: "d", retry_at: "soon" } },
      { status: 429, body: { status: 429, code: "x", detail: "d", retry_at: 1.5 } },
    ]);
    const client = new FyrdenClient({ baseUrl: "https://f.test/api", fetch: fetchFn });
    const run = { owner: "me", repo: "r", run_id: "0".repeat(26) };
    const deleted = await client
      .call("actions.runs.artifacts.delete", { ...run, artifact_id: 1 })
      .catch((e: unknown) => e);
    expect(deleted).toMatchObject({
      status: 429,
      code: "artifact_quota_spent",
      retryAt: reset,
      retryAfter: undefined,
    });
    const logs = await client
      .call("actions.runs.jobs.logs.read", { ...run, job_id: 1 })
      .catch((e: unknown) => e);
    expect(logs).toMatchObject({ code: "log_reads_spent", retryAt: reset, retryAfter: 60 });
    for (let k = 0; k < 3; k++) {
      const error = await client.call("actions.runs.get", run).catch((e: unknown) => e);
      expect((error as FyrdenError).retryAt).toBeUndefined();
    }
  });

  it("reads a Retry-After date against its clock, and ignores waits it can't trust", async () => {
    const now = Date.UTC(2026, 10, 9, 12, 0, 0);
    const date = (ms: number) => new Date(ms).toUTCString();
    const busy = { status: 503, code: "blame_busy", detail: "busy" };
    const cases: [Record<string, unknown>, Record<string, string>, number | undefined][] = [
      [busy, { "Retry-After": date(now + 30_000) }, 30],
      [busy, { "Retry-After": date(now - 60_000) }, 0],
      // The two older forms RFC 9110 says a recipient must also take, 30 s ahead.
      [busy, { "Retry-After": "Monday, 09-Nov-26 12:00:30 GMT" }, 30],
      [busy, { "Retry-After": "Mon Nov  9 12:00:30 2026" }, 30],
      [{ ...busy, retry_after: 2 }, { "Retry-After": "30" }, 2],
      [{ ...busy, retry_after: -1 }, {}, undefined],
      [{ ...busy, retry_after: 1.5 }, {}, undefined],
      [{ ...busy, retry_after: -1 }, { "Retry-After": "7" }, 7],
      [busy, { "Retry-After": "-5" }, undefined],
      [busy, { "Retry-After": "1.5" }, undefined],
      [busy, { "Retry-After": "9".repeat(400) }, undefined],
      [busy, { "Retry-After": "soon" }, undefined],
    ];
    const { fetchFn } = fake(cases.map(([body, headers]) => ({ status: 503, body, headers })));
    const client = new FyrdenClient({
      baseUrl: "https://f.test/api",
      fetch: fetchFn,
      now: () => now,
    });
    const input = { owner: "me", repo: "r", path: "f.txt" };
    for (const [body, headers, want] of cases) {
      const error = await client.call("repos.blame.get", input).catch((e: unknown) => e);
      expect([body, headers, (error as FyrdenError).retryAfter]).toEqual([body, headers, want]);
    }
  });

  it("iterates every item of a paginated operation, following next_cursor", async () => {
    const { sent, fetchFn } = fake([
      { body: { repos: [{ name: "a" }, { name: "b" }], next_cursor: "c1" } },
      { body: { repos: [{ name: "c" }], next_cursor: null } },
    ]);
    const client = new FyrdenClient({ baseUrl: "https://f.test/api", fetch: fetchFn });
    const names: string[] = [];
    for await (const repo of client.paginate("repos.list", { per_page: 2 })) names.push(repo.name);
    expect(names).toEqual(["a", "b", "c"]);
    expect(sent.map((s) => new URL(s.url).search)).toEqual([
      "?per_page=2",
      "?per_page=2&cursor=c1",
    ]);
  });

  it.each([{ from: 5 }, { tail: 2 }])(
    "reads a job's log from %o, then by next_cursor alone, to the end stored so far",
    async (start) => {
      const { sent, fetchFn } = fake([
        { body: { rows: [{ i: 5 }], next_cursor: "c1" } },
        { body: { rows: [{ i: 6 }], next_cursor: "c2" } },
        { body: { rows: [], next_cursor: "c2" } },
      ]);
      const client = new FyrdenClient({ baseUrl: "https://f.test/api", fetch: fetchFn });
      const rows: number[] = [];
      for await (const row of client.paginate("actions.runs.jobs.logs.read", {
        owner: "me",
        repo: "r",
        run_id: "R",
        job_id: 1,
        ...start,
      }))
        rows.push(row.i);
      expect(rows).toEqual([5, 6]);
      expect(sent.map((s) => new URL(s.url).search)).toEqual([
        `?${Object.entries(start)[0]?.join("=")}`,
        "?cursor=c1",
        "?cursor=c2",
      ]);
    },
  );

  it("starts a paginated stream after an id, then follows next_cursor alone", async () => {
    const { sent, fetchFn } = fake([
      { body: { comments: [{ id: 3 }], next_cursor: "c1" } },
      { body: { comments: [{ id: 4 }], next_cursor: null } },
    ]);
    const client = new FyrdenClient({ baseUrl: "https://f.test/api", fetch: fetchFn });
    const ids: number[] = [];
    for await (const c of client.paginate("issues.comments.list", {
      owner: "me",
      repo: "r",
      issue_number: 1,
      after: 2,
      per_page: 1,
    }))
      ids.push(c.id);
    expect(ids).toEqual([3, 4]);
    expect(sent.map((s) => new URL(s.url).search)).toEqual([
      "?after=2&per_page=1",
      "?per_page=1&cursor=c1",
    ]);
  });

  it("refuses dot segments in path parameters before sending anything", async () => {
    const { sent, fetchFn } = fake([]);
    const client = new FyrdenClient({ baseUrl: "https://f.test/api", fetch: fetchFn });
    for (const path of ["../../other", "a/../b", ".", "a/./b"])
      await expect(
        client.call("repos.contents.delete", {
          owner: "me",
          repo: "r",
          path,
          message: "m",
          sha: "a".repeat(40),
        }),
      ).rejects.toThrow(TypeError);
    await expect(client.call("repos.get", { owner: "me", repo: ".." })).rejects.toThrow(TypeError);
    expect(sent).toEqual([]);
  });

  it("follows no redirect: a write's body and proof never go elsewhere", async () => {
    const followed: string[] = [];
    // As fetch behaves: it follows a redirect unless told not to.
    const fetchFn = (async (_url: string | URL | Request, init?: RequestInit) => {
      if (init?.redirect !== "manual") {
        followed.push(String(init?.body));
        return new Response("{}", { status: 200 });
      }
      return new Response(null, { status: 307, headers: { Location: "https://evil.test/x" } });
    }) as unknown as typeof fetch;
    const client = new FyrdenClient({
      baseUrl: "https://f.test/api",
      token: "fyrden_pat_x",
      fetch: fetchFn,
    });
    const error = await client
      .call("repos.update", { owner: "me", repo: "r", description: "secret" })
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(FyrdenError);
    expect(error).toMatchObject({ status: 307, code: "redirected" });
    expect(followed).toEqual([]);
    // Browser manual redirects have status 0 (verified:
    // https://fetch.spec.whatwg.org/#concept-filtered-response-opaque-redirect).
    const opaque = new FyrdenClient({
      baseUrl: "https://f.test/api",
      fetch: (async () =>
        Object.defineProperty(new Response(null, { status: 200 }), "type", {
          value: "opaqueredirect",
        })) as unknown as typeof fetch,
    });
    expect(await opaque.call("meta.whoami", {}).catch((e: unknown) => e)).toMatchObject({
      code: "redirected",
    });
  });

  it("keeps the status of an error whatever its body", async () => {
    for (const body of ["<html>502</html>", "{not json", "null", ""]) {
      const fetchFn = (async () =>
        new Response(body, { status: 502, statusText: "Bad Gateway" })) as unknown as typeof fetch;
      const client = new FyrdenClient({ baseUrl: "https://f.test/api", fetch: fetchFn });
      const error = await client.call("meta.whoami", {}).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(FyrdenError);
      expect(error).toMatchObject({ status: 502, code: "http_error", detail: "502 Bad Gateway" });
    }
  });

  it("pages a directory's entries, and a file has none", async () => {
    const { fetchFn } = fake([
      { body: { type: "dir", path: "", sha: "s", entries: [{ name: "a" }], next_cursor: "d1" } },
      { body: { type: "dir", path: "", sha: "s", entries: [{ name: "b" }], next_cursor: null } },
      {
        body: {
          type: "file",
          path: "f",
          name: "f",
          sha: "s",
          mode: "100644",
          size: 1,
          content: null,
        },
      },
    ]);
    const client = new FyrdenClient({ baseUrl: "https://f.test/api", fetch: fetchFn });
    const names: string[] = [];
    for await (const entry of client.paginate("repos.contents.root", { owner: "me", repo: "r" }))
      names.push(entry.name);
    expect(names).toEqual(["a", "b"]);
    const none: unknown[] = [];
    for await (const entry of client.paginate("repos.contents.get", {
      owner: "me",
      repo: "r",
      path: "f",
    }))
      none.push(entry);
    expect(none).toEqual([]);
  });

  it("does not page an answer that says how its list ended: only its items would be left", async () => {
    expect(OPERATIONS["repos.paths.list"]).not.toHaveProperty("items");
    expect(OPERATIONS["pulls.code_owners.get"]).toHaveProperty("items", "rules");
    expect(OPERATIONS["repos.hooks.deliveries.get"]).toHaveProperty("items", "attempts_made");
    const client = new FyrdenClient({
      baseUrl: "https://f.test",
      fetch: fake([]).fetchFn,
    });
    const refused = () =>
      // @ts-expect-error `state`, `reason` and `retry_after_ms` would be lost: read them with `call`.
      client.paginate("repos.paths.list", { owner: "me", repo: "r" });
    expect(refused).toBeTypeOf("function");
  });

  it("refuses an operation with no items before it sends anything, for a caller without types", async () => {
    const { fetchFn, sent } = fake([]);
    const client = new FyrdenClient({ baseUrl: "https://f.test", fetch: fetchFn });
    const unpaged = client.paginate(
      "repos.paths.list" as never,
      {
        owner: "me",
        repo: "r",
      } as never,
    );
    await expect(unpaged.next()).rejects.toThrow(/repos\.paths\.list.*call/);
    expect(sent).toHaveLength(0);
  });

  it("types the items of a union of paginated operations", async () => {
    const { fetchFn } = fake([{ body: { branches: [{ name: "main" }], next_cursor: null } }]);
    const client = new FyrdenClient({ baseUrl: "https://f.test/api", fetch: fetchFn });
    const id = "repos.branches.list" as "repos.branches.list" | "repos.tags.list";
    for await (const item of client.paginate(id, { owner: "me", repo: "r" }))
      expect(item.name).toBe("main");
  });

  it("asks a union of operations for every field any of them needs", async () => {
    const { fetchFn } = fake([
      { body: { type: "dir", path: "", sha: "s", entries: [], next_cursor: null } },
    ]);
    const client = new FyrdenClient({ baseUrl: "https://f.test/api", fetch: fetchFn });
    const id = "repos.contents.root" as "repos.contents.get" | "repos.contents.root";
    // @ts-expect-error `path` is needed when the operation is repos.contents.get
    expect(() => client.paginate(id, { owner: "me", repo: "r" })).not.toThrow();
    for await (const _ of client.paginate(id, { owner: "me", repo: "r", path: "docs" })) break;
  });
});
