import { describe, expect, it } from "vitest";
import {
  ARTIFACTS_PER_PAGE,
  type ArtifactsPage,
  attemptOf,
  type Job,
  type Run,
  type RunArtifact,
  type RunGraph,
} from "../app/lib/runs.js";
import {
  REFRESH_FIRST_MS,
  REFRESH_FOR_MS,
  REFRESH_MAX_MS,
  RefreshSchedule,
} from "../app/lib/use-run-refresh.js";
import RunPage, { loader as runLoader } from "../app/routes/repo.run.js";
import { loader as artifactLoader } from "../app/routes/repo.run-artifact.js";
import JobPage, { loader as jobLoader } from "../app/routes/repo.run-job.js";
import JobLog, { loader as logLoader, TEXT_PAGE_BYTES } from "../app/routes/repo.run-job-log.js";
import { nextLink, loader as rawLoader } from "../app/routes/repo.run-job-raw.js";
import { fakeApi, json, ORIGIN } from "./helpers/context.js";
import { ACTIVE_TAG, escaped, HOSTILE, renderPage } from "./helpers/render.js";

const REPO = {
  id: "rep_1",
  owner: "acme",
  name: "web",
  description: null,
  default_branch: "main",
  permissions: { admin: false, maintain: false, push: true, triage: true, pull: true },
};
const RUN_ID = "01JD0000000000000000000000";
const API = `/api/repos/acme/web/actions/runs/${RUN_ID}`;

const run = (more: Partial<Run> = {}): Run => ({
  id: RUN_ID,
  run_number: 4,
  name: "ci",
  display_title: "Fix the build",
  run_attempt: 2,
  head_sha: "a".repeat(40),
  head_branch: "main",
  event: "push",
  path: ".github/workflows/ci.yml",
  pull_request: null,
  fork: false,
  status: "completed",
  conclusion: "failure",
  actor: { id: "usr_1" },
  triggering_actor: { id: "usr_2" },
  created_at: Date.UTC(2026, 10, 20, 9),
  updated_at: Date.UTC(2026, 10, 20, 9, 5),
  run_started_at: Date.UTC(2026, 10, 20, 9),
  completed_at: Date.UTC(2026, 10, 20, 9, 2, 5),
  approval: null,
  errors: [],
  faults: [],
  ...more,
});

const instance = (id: number, name: string, more: Record<string, unknown> = {}) => ({
  id,
  name,
  status: "completed",
  conclusion: "success",
  started_at: 1,
  completed_at: 2,
  waiting_for: null,
  error: null,
  name_cut: false,
  ...more,
});

const graph = (): RunGraph =>
  ({
    run_id: RUN_ID,
    run_attempt: 2,
    jobs: [
      {
        key: "build",
        name: "build",
        needs: [],
        status: "completed",
        conclusion: "success",
        name_cut: false,
        jobs: [instance(1, "build")],
      },
      {
        key: "test",
        name: "test",
        needs: ["build"],
        status: "completed",
        conclusion: "failure",
        name_cut: false,
        jobs: [
          instance(2, "test (1)", { conclusion: "failure", error: "exit 1" }),
          instance(3, "test (2)", {
            waiting_for: "ci_minutes",
            status: "queued",
            conclusion: null,
          }),
        ],
      },
      {
        key: "deploy",
        name: "deploy",
        needs: ["test"],
        status: "pending",
        conclusion: null,
        name_cut: false,
        jobs: [],
      },
    ],
  }) as unknown as RunGraph;

const job = (more: Partial<Job> = {}): Job =>
  ({
    id: 2,
    run_id: RUN_ID,
    run_attempt: 2,
    name: "test (1)",
    job_key: "test",
    status: "completed",
    conclusion: "failure",
    started_at: 1,
    completed_at: 61_001,
    check: { state: "failure", code: null },
    log_complete: true,
    error: null,
    steps: [
      {
        number: 1,
        name: "Set up job",
        stage: "setup",
        status: "completed",
        conclusion: "success",
        started_at: 1,
        completed_at: 2,
        log: { from: 0, rows: 3 },
      },
      {
        number: 2,
        name: "Run npm test",
        stage: "main",
        status: "completed",
        conclusion: "failure",
        started_at: 2,
        completed_at: 3,
        log: { from: 3, rows: 10 },
      },
    ],
    waiting_for: null,
    ...more,
  }) as Job;

type Reply = Response | ((request: Request) => Response);

function api(replies: Record<string, Reply>) {
  return fakeApi(async (request) => {
    const reply = replies[`${request.method} ${new URL(request.url).pathname}`];
    if (reply === undefined) return json({ status: 404, code: "not_found" }, 404);
    return typeof reply === "function" ? reply(request) : reply.clone();
  });
}

const args = (path: string, context: unknown, params: Record<string, string> = {}) =>
  ({
    request: new Request(`${ORIGIN}${path}`),
    context,
    params: { owner: "acme", repo: "web", run_id: RUN_ID, ...params },
  }) as never;

describe("the run page's reads", () => {
  it("pins one attempt for the graph", async () => {
    const { context, calls } = api({
      "GET /api/repos/acme/web": json(REPO),
      [`GET ${API}`]: json(run()),
      [`GET ${API}/graph`]: json(graph()),
    });
    const data = await runLoader(args(`/acme/web/actions/runs/${RUN_ID}`, context));
    expect(data.attempt).toBe(2);
    const read = calls.find((c) => c.url.includes("/graph"));
    expect(new URL((read as Request).url).searchParams.get("attempt")).toBe("2");
    expect(calls.some((c) => c.url.includes("/jobs"))).toBe(false);
  });

  it("answers 404 for an attempt the run does not have", async () => {
    const { context } = api({
      "GET /api/repos/acme/web": json(REPO),
      [`GET ${API}`]: json(run()),
    });
    await expect(
      runLoader(args(`/acme/web/actions/runs/${RUN_ID}?attempt=3`, context)),
    ).rejects.toMatchObject({ init: { status: 404 } });
    expect(attemptOf("0", 2)).toBeNull();
    expect(attemptOf("1", 2)).toBe(1);
    expect(attemptOf(null, 2)).toBe(2);
    expect(attemptOf("1e1", 20)).toBeNull();
  });

  it("draws the run without its graph when the graph is too large to read", async () => {
    const { context } = api({
      "GET /api/repos/acme/web": json(REPO),
      [`GET ${API}`]: json(run()),
      [`GET ${API}/graph`]: () =>
        new Response("x".repeat(10), { headers: { "Content-Length": String(3 * 1024 * 1024) } }),
    });
    const data = await runLoader(args(`/acme/web/actions/runs/${RUN_ID}`, context));
    expect(data.graph).toBeNull();
  });

  it("answers the API's status for a run it cannot read", async () => {
    const { context } = api({
      "GET /api/repos/acme/web": json(REPO),
      [`GET ${API}`]: json({ status: 404, code: "run_not_found" }, 404),
    });
    await expect(
      runLoader(args(`/acme/web/actions/runs/${RUN_ID}`, context)),
    ).rejects.toMatchObject({ init: { status: 404 } });
  });
});

describe("drawing a run", () => {
  const draw = (more: Record<string, unknown> = {}) =>
    renderPage(RunPage, `/acme/web/actions/runs/${RUN_ID}`, {
      repo: REPO,
      run: run(),
      attempt: 2,
      graph: graph(),
      canAct: true,
      key: { rerun: "run-key", cancel: "cancel-key", approve: "approve-key" },
      artifacts: { state: "read", body: { total_count: 0, artifacts: [], next_cursor: null } },
      ...more,
    });

  it("shows the API's queued status in the run header", () => {
    const html = draw({
      run: run({ status: "queued", conclusion: null, run_started_at: null, completed_at: null }),
    });
    const header = html.slice(
      html.indexOf('class="run-header"'),
      html.indexOf("</header>", html.indexOf('class="run-header"')),
    );
    expect(header).toContain("Queued");
    expect(header).not.toContain("In progress");
  });

  it("links each job the graph has, and none for a job not started", () => {
    const html = draw();
    expect(html).toContain(`href="/acme/web/actions/runs/${RUN_ID}/job/1"`);
    expect(html).toContain(`href="/acme/web/actions/runs/${RUN_ID}/job/2"`);
    expect(html).toContain(`href="/acme/web/actions/runs/${RUN_ID}/job/3"`);
    expect(html).toContain('href="#job-test"');
    expect(html).toMatch(/Waiting for (<!-- -->)?test/);
    expect(html).not.toContain('href="#job-deploy"');
    expect(html).toContain("Waiting for the account&#x27;s CI minutes");
    expect(html).toContain("exit 1");
    expect(html).toMatch(/aria-label="Stage 3"/);
  });

  it("gives each job group one id, which its matrix link names, though another key ends like it", () => {
    const g = graph() as unknown as { jobs: Record<string, unknown>[] };
    g.jobs[1] = { ...g.jobs[1], key: "card-build", name: "card-build" };
    g.jobs[2] = { ...g.jobs[2], needs: ["card-build"] };
    const html = draw({ graph: g });
    const ids = [...html.matchAll(/ id="([^"]+)"/g)].map((m) => m[1]);
    expect(ids.filter((id) => id === "job-card-build")).toHaveLength(1);
    expect(ids.filter((id) => id === "job-build")).toHaveLength(1);
    expect(new Set(ids).size).toBe(ids.length);
    expect(html).toContain('href="#job-card-build"');
    expect(html).toContain('<li class="ruled-row" id="job-card-build">');
  });

  it("keeps each stage of the graph a list, its markers removed", () => {
    const html = draw();
    for (const stage of [1, 2, 3])
      expect(html).toMatch(new RegExp(`<ol role="list"[^>]*aria-label="Stage ${stage}"`));
  });

  it("colours a job's error as one, inside its detail line", () => {
    expect(draw()).toContain(
      '<span class="ruled-row-detail"><span class="error">exit 1</span></span>',
    );
  });

  it("names the API's jobs of the attempt when the graph cannot be drawn", () => {
    expect(draw({ graph: null, attempt: 1 })).toMatch(/\/jobs\?attempt=(<!-- -->)?1/);
  });

  it("draws a one-job card in its job's state", () => {
    const g = graph() as unknown as {
      jobs: { status: string; jobs: { status: string; conclusion: string | null }[] }[];
    };
    const build = g.jobs[0] as {
      status: string;
      jobs: { status: string; conclusion: string | null }[];
    };
    build.status = "in_progress";
    build.jobs = [{ ...(build.jobs[0] as object), status: "queued", conclusion: null } as never];
    const html = draw({ graph: g });
    const card = html.slice(html.indexOf('data-card="build"'), html.indexOf('data-card="test"'));
    expect(card).toContain("Queued");
    expect(card).not.toContain("In progress");
  });

  it("says a past attempt is one, and the run's state is the current one's", () => {
    const html = draw({ attempt: 1 });
    expect(html).toMatch(/Attempt (<!-- -->)?1(<!-- -->)? of (<!-- -->)?2/);
    expect(html).toContain("View the current attempt");
  });

  it("lists why a workflow could not run, and that a run waits for approval", () => {
    const html = draw({
      run: run({
        errors: [
          {
            code: "unsupported_key",
            feature: "",
            path: "jobs.a",
            line: 3,
            column: 5,
            message: "Nope",
          },
        ],
        approval: { state: "waiting", decided_by: null, decided_at: null },
      }),
      graph: { run_id: RUN_ID, run_attempt: 2, jobs: [] },
    });
    expect(html).toMatch(/\.github\/workflows\/ci\.yml(<!-- -->)?:3:5/);
    expect(html).toContain("maintainer&#x27;s approval");
  });

  it("escapes what a workflow author wrote", () => {
    const g = graph() as unknown as {
      jobs: { name: string; jobs: { name: string; error: string | null }[] }[];
    };
    for (const node of g.jobs) {
      node.name = HOSTILE;
      for (const j of node.jobs) {
        j.name = HOSTILE;
        j.error = HOSTILE;
      }
    }
    const html = draw({ run: run({ display_title: HOSTILE, head_branch: HOSTILE }), graph: g });
    expect(html.replace(/<svg class="graph-edges"[^>]*><\/svg>/, "")).not.toMatch(ACTIVE_TAG);
    expect(html).toContain(escaped(HOSTILE));
  });
});

describe("the job page", () => {
  it("reads the job by its id and keeps a bare link after a re-run", async () => {
    const { context, calls } = api({
      "GET /api/repos/acme/web": json(REPO),
      [`GET ${API}`]: json(run({ run_attempt: 3 })),
      [`GET ${API}/jobs/2`]: json(job()),
    });
    const data = await jobLoader(
      args(`/acme/web/actions/runs/${RUN_ID}/job/2`, context, { job_id: "2" }),
    );
    expect(data.job.run_attempt).toBe(2);
    expect(calls.map((c) => new URL(c.url).pathname)).toContain(`${API}/jobs/2`);
    const html = renderPage(JobPage, `/acme/web/actions/runs/${RUN_ID}/job/2`, data);
    expect(html).toMatch(/Attempt (<!-- -->)?2(<!-- -->)? of (<!-- -->)?3/);
    expect(html).toContain("Run npm test");
    expect(html).toMatch(/lines (<!-- -->)?4(<!-- -->)? to (<!-- -->)?13/);
    expect(html).toContain(`href="/acme/web/actions/runs/${RUN_ID}/job/2/log"`);
  });

  it("answers 404 for an attempt that is not the job's, and for a malformed id", async () => {
    const { context } = api({
      "GET /api/repos/acme/web": json(REPO),
      [`GET ${API}`]: json(run()),
      [`GET ${API}/jobs/2`]: json(job()),
    });
    await expect(
      jobLoader(args(`/acme/web/actions/runs/${RUN_ID}/job/2?attempt=1`, context, { job_id: "2" })),
    ).rejects.toMatchObject({ init: { status: 404 } });
    await expect(
      jobLoader(args(`/acme/web/actions/runs/${RUN_ID}/job/02`, context, { job_id: "02" })),
    ).rejects.toMatchObject({ init: { status: 404 } });
  });
});

describe("reading a log as text", () => {
  const base = {
    "GET /api/repos/acme/web": json(REPO),
    [`GET ${API}/jobs/2`]: json(job()),
  };
  const read = (context: unknown, query = "") =>
    logLoader(args(`/acme/web/actions/runs/${RUN_ID}/job/2/log${query}`, context, { job_id: "2" }));

  it("asks for one bounded page from its cursor, and links the next", async () => {
    const { context, calls } = api({
      ...base,
      [`GET ${API}/jobs/2/logs/rows`]: json({
        rows: [
          { i: 0, t: 1, c: "\u001b[31mred\u001b[0m and \u001b]8;;x\u0007link" },
          { i: 1, omitted: "row_too_large", bytes: 9 },
          { i: 2, t: 1, c: "part", o: 4, end: false },
        ],
        state: "streaming",
        end: 3,
        next_cursor: "n2",
      }),
    });
    const data = await read(context, "?cursor=n1");
    const query = new URL(calls.find((c) => c.url.includes("/logs/rows"))?.url as string)
      .searchParams;
    expect(Object.fromEntries(query)).toEqual({ max_bytes: String(TEXT_PAGE_BYTES), cursor: "n1" });
    const html = renderPage(JobLog, `/acme/web/actions/runs/${RUN_ID}/job/2/log`, data);
    expect(html).toContain("red and ␛link");
    expect(html).toMatch(/\[row omitted: (<!-- -->)?9(<!-- -->)? bytes\]/);
    expect(html).toContain("(continued)");
    expect(html).toContain(`href="/acme/web/actions/runs/${RUN_ID}/job/2/log?cursor=n2"`);
  });

  it("links the run at the job's own attempt, not the run's latest", async () => {
    const { context } = api({
      ...base,
      [`GET ${API}/jobs/2`]: json(job({ run_attempt: 1 })),
      [`GET ${API}/jobs/2/logs/rows`]: json({
        rows: [],
        state: "complete",
        end: 0,
        next_cursor: null,
      }),
    });
    const html = renderPage(JobLog, "/x", await read(context));
    expect(html).toContain(`href="/acme/web/actions/runs/${RUN_ID}?attempt=1"`);
    expect(html).not.toContain(`href="/acme/web/actions/runs/${RUN_ID}"`);
  });

  it.each([
    [410, "log_unavailable", "before logs were masked"],
    [429, "log_reads_spent", "used up for today"],
    [503, "log_busy", "busy storing logs"],
    [422, "invalid_cursor", "no longer valid"],
  ])("says what a %i %s means", async (status, code, words) => {
    const { context } = api({
      ...base,
      [`GET ${API}/jobs/2/logs/rows`]: json(
        { status, code, retry_at: Date.UTC(2026, 10, 27) },
        status,
      ),
    });
    const data = await read(context);
    expect(data.reading).toMatchObject({ kind: "refused" });
    expect(renderPage(JobLog, "/x", data)).toContain(words);
  });

  it("tells a queued job from one that never got a runner", async () => {
    for (const [next, words] of [
      ["c", "Waiting for a runner."],
      [null, "never got a runner"],
    ] as const) {
      const { context } = api({
        ...base,
        [`GET ${API}/jobs/2/logs/rows`]: json({
          rows: [],
          state: "none",
          end: 0,
          next_cursor: next,
        }),
      });
      expect(renderPage(JobLog, "/x", await read(context))).toContain(words);
    }
  });
});

describe("the raw log", () => {
  const raw = (context: unknown, query = "") =>
    rawLoader(
      args(`/acme/web/actions/runs/${RUN_ID}/job/2/raw${query}`, context, { job_id: "2" }),
    ) as Promise<Response>;

  it("passes a page through with the API's safety headers and a next link of its own", async () => {
    const { context } = api({
      [`GET ${API}/jobs/2/logs`]: new Response("line\n", {
        headers: {
          "Content-Type": "text/plain; charset=utf-8",
          "Content-Security-Policy": "default-src 'none'; sandbox",
          "X-Content-Type-Options": "nosniff",
          "X-Fyrden-Log-State": "complete",
          "Set-Cookie": "a=b",
          Link: `<https://api.test${API}/jobs/2/logs?cursor=abc>; rel="next"`,
        },
      }),
    });
    const res = await raw(context);
    expect(res.status).toBe(200);
    expect(await res.text()).toBe("line\n");
    expect(res.headers.get("Cache-Control")).toBe("private, no-store");
    expect(res.headers.get("Content-Security-Policy")).toBe("default-src 'none'; sandbox");
    expect(res.headers.get("Set-Cookie")).toBeNull();
    expect(res.headers.get("Link")).toBe(
      `</acme/web/actions/runs/${RUN_ID}/job/2/raw?cursor=abc>; rel="next"`,
    );
  });

  it("answers refusals in words, never the API's problem, and never cached", async () => {
    for (const [status, code] of [
      [404, "log_not_found"],
      [429, "rate_limited"],
      [503, "log_busy"],
      [500, "internal"],
    ] as const) {
      const { context } = api({
        [`GET ${API}/jobs/2/logs`]: json({ status, code, request_id: "req_secret" }, status, {
          "Retry-After": "7",
        }),
      });
      const res = await raw(context);
      expect(res.status).toBe(status === 500 ? 502 : status);
      expect(res.headers.get("Cache-Control")).toBe("private, no-store");
      expect(res.headers.get("Content-Type")).toBe("text/plain; charset=utf-8");
      expect(await res.text()).not.toContain("req_secret");
    }
  });

  it("sends a signed-out reader to sign in, uncached", async () => {
    const { context } = api({ [`GET ${API}/jobs/2/logs`]: json({ status: 401 }, 401) });
    const res = await raw(context);
    expect(res.status).toBe(302);
    expect(res.headers.get("Location")).toContain("sign-in");
    expect(res.headers.get("Cache-Control")).toBe("private, no-store");
  });

  it("keeps only the cursor of the API's next link", () => {
    expect(nextLink('<https://x/a?cursor=c%2B1&tail=5>; rel="next"', "/p")).toBe(
      '</p?cursor=c%2B1>; rel="next"',
    );
    expect(nextLink(null, "/p")).toBeNull();
    expect(nextLink('<https://x/a>; rel="next"', "/p")).toBeNull();
  });
});

describe("refreshing an unfinished run", () => {
  it("backs off while nothing changes, and starts again after a change", () => {
    const schedule = new RefreshSchedule();
    expect(schedule.next("a", "s1", 0)).toBe(REFRESH_FIRST_MS);
    expect(schedule.next("a", "s1", 1)).toBe(2 * REFRESH_FIRST_MS);
    for (let k = 0; k < 10; k++) schedule.next("a", "s1", 2);
    expect(schedule.next("a", "s1", 3)).toBe(REFRESH_MAX_MS);
    expect(schedule.next("a", "s2", 4)).toBe(REFRESH_FIRST_MS);
  });

  it("stops after its bound, and starts afresh for another run", () => {
    const schedule = new RefreshSchedule();
    schedule.next("a", "s", 0);
    expect(schedule.next("a", "s", REFRESH_FOR_MS + 1)).toBeNull();
    expect(schedule.next("b", "s", REFRESH_FOR_MS + 2)).toBe(REFRESH_FIRST_MS);
    expect(schedule.expired(2 * REFRESH_FOR_MS + 2)).toBe(false);
    expect(schedule.expired(2 * REFRESH_FOR_MS + 3)).toBe(true);
    expect(schedule.next("b", "s", REFRESH_FOR_MS + 3)).toBe(2 * REFRESH_FIRST_MS);
  });
});

const artifact = (id: number, more: Partial<RunArtifact> = {}): RunArtifact => {
  const url = `https://api.test${API}/artifacts/${id}`;
  return {
    id,
    name: `report-${id}`,
    size_in_bytes: 1536,
    url,
    archive_download_url: `${url}/zip`,
    expired: false,
    digest: `sha256:${"0123456789abcdef".repeat(4)}`,
    created_at: Date.UTC(2026, 10, 20, 9),
    updated_at: Date.UTC(2026, 10, 20, 9),
    expires_at: Date.UTC(2027, 1, 18, 9),
    workflow_run: { id: RUN_ID, repository_id: "rep_1", head_sha: "a".repeat(40) },
    run_attempt: 2,
    job_id: 1,
    ...more,
  };
};

const artifactsPage = (
  artifacts: RunArtifact[],
  total = artifacts.length,
  next: string | null = null,
): ArtifactsPage => ({ total_count: total, artifacts, next_cursor: next });

describe("a run's artifacts", () => {
  const reads = (artifacts: Reply) =>
    api({
      "GET /api/repos/acme/web": json(REPO),
      [`GET ${API}`]: json(run()),
      [`GET ${API}/graph`]: json(graph()),
      [`GET ${API}/artifacts`]: artifacts,
    });
  const draw = (artifacts: unknown, more: Record<string, unknown> = {}) =>
    renderPage(RunPage, `/acme/web/actions/runs/${RUN_ID}`, {
      repo: REPO,
      run: run(),
      attempt: 2,
      graph: graph(),
      canAct: true,
      key: { rerun: "run-key", cancel: "cancel-key", approve: "approve-key" },
      artifacts,
      ...more,
    });
  const shown = (...list: RunArtifact[]) => ({ state: "read", body: artifactsPage(list) });

  it("reads the shown attempt's first page of artifacts, in one more API request", async () => {
    const { context, calls } = reads(json(artifactsPage([artifact(1)])));
    const data = await runLoader(args(`/acme/web/actions/runs/${RUN_ID}?attempt=1`, context));
    expect(data.artifacts).toEqual({ state: "read", body: artifactsPage([artifact(1)]) });
    const read = calls.find((c) => new URL(c.url).pathname === `${API}/artifacts`) as Request;
    expect(Object.fromEntries(new URL(read.url).searchParams)).toEqual({
      attempt: "1",
      per_page: String(ARTIFACTS_PER_PAGE),
    });
    expect(ARTIFACTS_PER_PAGE).toBe(100);
    expect(calls.map((c) => new URL(c.url).pathname).sort()).toEqual(
      ["/api/repos/acme/web", API, `${API}/graph`, `${API}/artifacts`].sort(),
    );
  });

  it("leaves the section out with a sentence when the read is refused or fails", async () => {
    for (const reply of [
      json({ status: 403, code: "missing_permission" }, 403),
      json({ status: 503, code: "artifact_unavailable" }, 503),
      () => {
        throw new Error("the binding failed");
      },
    ] satisfies Reply[]) {
      const { context } = reads(reply);
      const data = await runLoader(args(`/acme/web/actions/runs/${RUN_ID}`, context));
      expect(data.artifacts).toEqual({ state: "unavailable" });
      const html = renderPage(RunPage, `/acme/web/actions/runs/${RUN_ID}`, data);
      expect(html).toContain("The run&#x27;s artifacts could not be read.");
      expect(html).not.toContain(">Artifacts</h3>");
      expect(html).toContain('data-card="build"');
    }
  });

  it("draws no section for an attempt with no artifacts", () => {
    const html = draw(shown());
    expect(html).not.toContain(">Artifacts</h3>");
    expect(html).not.toContain("could not be read");
  });

  it("lists each artifact under the jobs with its size, expiry and digest, linked on this site", () => {
    const html = draw(shown(artifact(7)));
    expect(html.indexOf(">Artifacts</h3>")).toBeGreaterThan(html.indexOf('data-card="build"'));
    expect(html).toContain(`<a href="/acme/web/actions/runs/${RUN_ID}/artifacts/7">report-7</a>`);
    expect(html).not.toContain("https://api.test");
    expect(html).toContain("1.5 KiB");
    expect(html).toContain('dateTime="2027-02-18T09:00:00.000Z"');
    expect(html).toContain("<summary><code>0123456789ab</code></summary>");
    expect(html).toContain(`sha256:${"0123456789abcdef".repeat(4)}`);
  });

  it("says an expired artifact is expired, with no link", () => {
    const html = draw(
      shown(artifact(1), artifact(2, { expired: true, archive_download_url: null, digest: null })),
    );
    expect(html).toContain(`/artifacts/1"`);
    expect(html).not.toContain(`/artifacts/2"`);
    expect(html).toContain("Expired");
    expect(html.match(/<details/g)).toHaveLength(1);
  });

  it("escapes every name, linked or not", () => {
    const html = draw(
      shown(
        artifact(1, { name: HOSTILE }),
        artifact(2, { name: HOSTILE, expired: true, archive_download_url: null }),
      ),
    );
    expect(html.replace(/<svg class="graph-edges"[^>]*><\/svg>/, "")).not.toMatch(ACTIVE_TAG);
    expect(html.split(escaped(HOSTILE))).toHaveLength(3);
  });

  it("says it shows the first 100 of more, and names the API's list", () => {
    const list = Array.from({ length: 100 }, (_, i) => artifact(i + 1));
    const html = draw({ state: "read", body: artifactsPage(list, 140, "c100") });
    expect(html).toContain("Showing the first 100 of 140 artifacts.");
    expect(html).toContain(
      `GET /api/repos/acme/web/actions/runs/${RUN_ID}/artifacts?attempt=2&amp;per_page=100`,
    );
    expect(html.match(/<tr>/g)).toHaveLength(101);
    expect(draw(shown(artifact(1)))).not.toContain("Showing the first");
  });
});

describe("an artifact's download", () => {
  const ZIP = `${API}/artifacts/7/zip`;
  const download = (context: unknown, id = "7") =>
    artifactLoader(
      args(`/acme/web/actions/runs/${RUN_ID}/artifacts/${id}`, context, { artifact_id: id }),
    ) as Promise<Response>;

  it("passes the API's bytes and headers through, never cached", async () => {
    const { context, calls } = api({
      [`GET ${ZIP}`]: new Response("PK\u0003\u0004zip", {
        headers: {
          "Content-Type": "application/zip",
          "Content-Length": "7",
          "Content-Disposition": "attachment; filename=\"report.zip\"; filename*=UTF-8''report.zip",
          "Content-Security-Policy": "default-src 'none'; sandbox",
          "X-Content-Type-Options": "nosniff",
          "Cache-Control": "private, no-store",
          "Set-Cookie": "a=b",
        },
      }),
    });
    const res = await download(context);
    expect(calls).toHaveLength(1);
    expect(new URL((calls[0] as Request).url).pathname).toBe(ZIP);
    expect(res.status).toBe(200);
    expect(await res.text()).toBe("PK\u0003\u0004zip");
    expect(Object.fromEntries(res.headers)).toEqual({
      "cache-control": "private, no-store",
      "content-disposition": "attachment; filename=\"report.zip\"; filename*=UTF-8''report.zip",
      "content-length": "7",
      "content-security-policy": "default-src 'none'; sandbox",
      "content-type": "application/zip",
      "x-content-type-options": "nosniff",
    });
  });

  it("sends a signed-out reader to sign in and back, uncached", async () => {
    const { context } = api({ [`GET ${ZIP}`]: json({ status: 401 }, 401) });
    const res = await download(context).catch((thrown: Response) => thrown);
    expect(res.status).toBe(302);
    expect(res.headers.get("Location")).toBe(
      `/auth/sign-in?return_to=${encodeURIComponent(`/acme/web/actions/runs/${RUN_ID}/artifacts/7`)}`,
    );
    expect(res.headers.get("Cache-Control")).toBe("private, no-store");
  });

  it.each([
    [403, "missing_permission", 403, "no longer exists, or you cannot read it"],
    [404, "artifact_not_found", 404, "no longer exists, or you cannot read it"],
    [410, "artifact_expired", 410, "has expired"],
    [429, "artifact_downloads_spent", 429, "try again later"],
    [503, "artifact_unavailable", 503, "try again shortly"],
    [500, "internal", 502, "could not be downloaded"],
  ])(
    "answers a %i %s in one plain sentence, never cached",
    async (status, code, shownStatus, words) => {
      const { context } = api({
        [`GET ${ZIP}`]: json({ status, code, request_id: "req_secret" }, status, {
          "Retry-After": "7",
        }),
      });
      const res = await download(context);
      expect(res.status).toBe(shownStatus);
      expect(res.headers.get("Content-Type")).toBe("text/plain; charset=utf-8");
      expect(res.headers.get("Cache-Control")).toBe("private, no-store");
      expect(res.headers.get("X-Content-Type-Options")).toBe("nosniff");
      expect(res.headers.get("Retry-After")).toBe("7");
      const text = await res.text();
      expect(text).toContain(words);
      expect(text.trim().split("\n")).toHaveLength(1);
      expect(text).not.toContain("req_secret");
    },
  );

  it("answers a malformed artifact id without asking the API", async () => {
    for (const id of ["0", "07", "x", "2147483648"]) {
      const { context, calls } = api({});
      const res = await download(context, id);
      expect(res.status, id).toBe(404);
      expect(res.headers.get("Cache-Control")).toBe("private, no-store");
      expect(calls).toHaveLength(0);
    }
  });
});
