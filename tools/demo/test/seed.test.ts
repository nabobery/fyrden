// The demo seed against a fake API: it refuses a `demo/atlas` or a user it did not make, and it
// finds what an earlier run made even past the first page of each list. The seed against a real
// instance is tools/ci/e2e/demo-seed.test.ts.
import { describe, expect, it } from "vitest";
import { ISSUE, REPO_DESCRIPTION } from "../../ci/e2e/atlas-content.ts";
import { DEMO, seedDemo } from "../seed/seed.ts";
import { LAYERS } from "../src/atlas-stack.ts";

const ORIGIN = "http://localhost:8787";
const FILLER = 100;

interface World {
  readonly users: Set<string>;
  readonly description: string;
  visibility: "public" | "private";
  /** Whether the default branch has a commit. */
  readonly committed: boolean;
  /** Each collaborator's role, by handle. */
  readonly collaborators: Map<string, string>;
}

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });

const fillers = <T>(make: (i: number) => T) => Array.from({ length: FILLER }, (_, i) => make(i));

function pageOf<T>(url: URL, field: string, first: readonly T[], second: readonly T[]) {
  return url.searchParams.get("cursor") === "2"
    ? json({ [field]: second, next_cursor: null })
    : json({ [field]: first, next_cursor: "2" });
}

/** An instance where an earlier run made the demo, every match on a list's second page. */
function fakeApi(world: World) {
  const writes: string[] = [];
  const middle = FILLER + 2;
  const fetch = async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    const method = init?.method ?? "GET";
    const path = url.pathname.replace(/^\/api/, "");
    const route = `${method} ${path}`;
    if (method !== "GET") writes.push(route);
    const body = init?.body === undefined ? {} : JSON.parse(String(init.body));

    if (route === "GET /user")
      return json({ type: "user", handle: "admin", is_instance_admin: true });
    if (route === "POST /admin/users") {
      if (world.users.has(body.handle))
        return json({ code: "handle_taken", detail: "The handle is taken." }, 409);
      world.users.add(body.handle);
      return json({ id: `usr_${body.handle}`, handle: body.handle }, 201);
    }
    if (route === "GET /user/orgs")
      return json(
        url.searchParams.get("page") === "2"
          ? [{ login: DEMO.org, id: "org_demo", role: "admin" }]
          : fillers((i) => ({ login: `org-${i}`, id: `org_${i}`, role: "member" })),
      );
    if (route === `GET /repos/${DEMO.org}/${DEMO.repo}`)
      return json({
        description: world.description,
        visibility: world.visibility,
        default_branch: "main",
      });
    if (route === `GET /repos/${DEMO.org}/${DEMO.repo}/collaborators`)
      return pageOf(
        url,
        "collaborators",
        fillers((i) => ({ id: `usr_f${i}`, login: `filler-${i}`, permission: "pull" })),
        [...world.collaborators].map(([login, permission]) => ({
          id: `usr_${login}`,
          login,
          permission,
        })),
      );
    const collaborator = path.match(/^\/repos\/demo\/atlas\/collaborators\/([^/]+)$/);
    if (method === "PUT" && collaborator?.[1] !== undefined) {
      world.collaborators.set(collaborator[1], body.permission);
      return new Response(null, { status: 204 });
    }
    if (route === "PUT /repos/demo/atlas/visibility") {
      world.visibility = body.visibility;
      return json({ visibility: body.visibility });
    }
    if (route === "GET /repos/demo/atlas/branches/main" && !world.committed)
      return json({ code: "branch_not_found", detail: "No branch main." }, 404);
    if (method === "GET" && /^\/repos\/demo\/atlas\/contents\//.test(path))
      return json({ type: "file" });
    if (method === "GET" && /^\/repos\/demo\/atlas\/branches\//.test(path))
      return json({ commit: { sha: "a".repeat(40) } });
    if (route === "GET /repos/demo/atlas/pulls")
      return pageOf(
        url,
        "pull_requests",
        fillers((i) => ({ number: i + 1, head: { ref: `other-${i}` } })),
        LAYERS.map((layer, i) => ({ number: FILLER + 1 + i, head: { ref: layer.branch } })),
      );
    if (route === `GET /repos/demo/atlas/pulls/${middle}/reviews`)
      return pageOf(
        url,
        "reviews",
        fillers(() => ({ user: { login: "someone" } })),
        [{ user: { login: DEMO.reviewer } }],
      );
    if (route === `GET /repos/demo/atlas/issues/${middle}/comments`)
      return pageOf(
        url,
        "comments",
        fillers(() => ({ performed_via_agent_actors: [] })),
        [{ performed_via_agent_actors: [{ login: DEMO.agent }] }],
      );
    if (route === "GET /repos/demo/atlas/issues")
      return pageOf(
        url,
        "issues",
        fillers((i) => ({ number: i + 1, title: `Another issue ${i}` })),
        [{ number: FILLER + 4, title: ISSUE.title }],
      );
    return json({ code: "not_found", detail: `${route} is not faked` }, 404);
  };
  return { fetch: fetch as typeof globalThis.fetch, writes };
}

const seeded = (world: World, reuseUsers = false) => {
  const api = fakeApi(world);
  const lines: string[] = [];
  const run = seedDemo({
    origin: ORIGIN,
    adminToken: "fyrden_pat_admin",
    log: (line) => lines.push(line),
    reuseUsers,
    fetch: api.fetch,
  });
  return { run, writes: api.writes, lines };
};

const demoMade = (): World => ({
  users: new Set([DEMO.author, DEMO.reviewer]),
  description: REPO_DESCRIPTION,
  visibility: "public",
  committed: true,
  collaborators: new Map([
    [DEMO.author, "push"],
    [DEMO.reviewer, "push"],
  ]),
});

describe("the demo seed", () => {
  it("finds the organization, collaborators, pull requests, review, comment and issue on a list's second page", async () => {
    const { run, writes, lines } = seeded(demoMade());
    await expect(run).resolves.toEqual({
      repository: `${DEMO.org}/${DEMO.repo}`,
      pulls: [FILLER + 1, FILLER + 2, FILLER + 3],
      issue: FILLER + 4,
    });
    expect(writes.filter((w) => !w.startsWith("PUT /repos/demo/atlas/collaborators/"))).toEqual([
      "POST /admin/users",
      "POST /admin/users",
    ]);
    expect(lines.slice(1, -1).filter((line) => !line.endsWith(" exists"))).toEqual([]);
  });

  it("refuses a demo/atlas it did not make before changing its visibility or access", async () => {
    const { run, writes } = seeded({ ...demoMade(), description: "Someone's private work" });
    await expect(run).rejects.toThrow(/demo\/atlas exists and is not the demo's/);
    expect(writes).toEqual([]);
  });

  it("refuses a private demo/atlas with commits, even with the demo's description", async () => {
    const { run, writes } = seeded({ ...demoMade(), visibility: "private" });
    await expect(run).rejects.toThrow(/demo\/atlas is private and has commits/);
    expect(writes).toEqual([]);
  });

  it("goes on with the empty private demo/atlas a stopped run left behind", async () => {
    const world: World = { ...demoMade(), visibility: "private", committed: false };
    const { run, writes } = seeded(world);
    await expect(run).resolves.toMatchObject({ issue: FILLER + 4 });
    expect(writes).toContain("PUT /repos/demo/atlas/visibility");
    expect(world.visibility).toBe("public");
  });

  it("refuses an existing user whose role on demo/atlas the seed did not give", async () => {
    const world = {
      ...demoMade(),
      collaborators: new Map([
        [DEMO.author, "push"],
        [DEMO.reviewer, "pull"],
      ]),
    };
    const { run, writes } = seeded(world);
    await expect(run).rejects.toThrow(/the user bo exists .* FYRDEN_DEMO_REUSE_USERS=1/);
    expect(writes).toEqual(["POST /admin/users", "POST /admin/users"]);
  });

  it("refuses an existing user with no role on demo/atlas unless told to reuse it", async () => {
    const world = { ...demoMade(), collaborators: new Map([[DEMO.author, "push"]]) };
    const { run, writes } = seeded(world);
    await expect(run).rejects.toThrow(/the user bo exists .* FYRDEN_DEMO_REUSE_USERS=1/);
    expect(writes).toEqual(["POST /admin/users", "POST /admin/users"]);

    const reused = seeded(world, true);
    await expect(reused.run).resolves.toMatchObject({ issue: FILLER + 4 });
    expect(reused.writes).toContain("PUT /repos/demo/atlas/collaborators/bo");
  });
});
