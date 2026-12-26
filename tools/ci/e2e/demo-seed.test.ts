// The public demo's seed (`pnpm demo:seed`, tools/demo/seed) under `wrangler dev`: run once it
// fills a fresh instance through the API; run again it finds everything and adds nothing; and
// neither run's output holds a token.
import type { FyrdenClient } from "@fyrden/sdk";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { AGENT_COMMENT, DEMO, type Seeded, seedDemo } from "../../demo/seed/seed.ts";
import { LAYERS } from "../../demo/src/atlas-stack.ts";
import { ISSUE, MAIN_COMMITS } from "./atlas-content.js";
import { type Forge, startForge } from "./forge.js";

let forge: Forge;
let admin: FyrdenClient;
const at = { owner: DEMO.org, repo: DEMO.repo };
const TOKEN = /fyrden_[a-z]+_[A-Za-z0-9_-]{16,}/;

async function seed(): Promise<{ seeded: Seeded; lines: string[] }> {
  const lines: string[] = [];
  const seeded = await seedDemo({
    origin: forge.origin,
    adminToken: forge.admin.token,
    log: (line) => lines.push(line),
  });
  return { seeded, lines };
}

async function counts() {
  const [pulls, issues, commits] = await Promise.all([
    admin.call("pulls.list", { ...at, state: "all", per_page: 100 }),
    admin.call("issues.list", { ...at, state: "all", type: "issues", per_page: 100 }),
    admin.call("repos.commits.list", { ...at, per_page: 100 }),
  ]);
  const middle = pulls.pull_requests.find((p) => p.head.ref === LAYERS[1]?.branch);
  if (middle === undefined) throw new Error("the stack's middle layer is not open");
  const [reviews, comments] = await Promise.all([
    admin.call("pulls.reviews.list", { ...at, pull_number: middle.number, per_page: 100 }),
    admin.call("issues.comments.list", { ...at, issue_number: middle.number, per_page: 100 }),
  ]);
  return {
    pulls: pulls.pull_requests.map((p) => [p.head.ref, p.base.ref, p.user.login]),
    issues: issues.issues.map((i) => i.title),
    commits: commits.commits.length,
    reviews: reviews.reviews.map((r) => [r.user.login, r.state]),
    comments: comments.comments.map((c) => [
      c.user.login,
      c.performed_via_agent_actors.map((a) => a.login),
      c.body,
    ]),
  };
}

beforeAll(async () => {
  forge = await startForge("demo-seed", { vars: { FYRDEN_ANONYMOUS_READS: "on" } });
  admin = forge.client(forge.admin.token);
}, 180_000);

afterAll(async () => {
  await forge?.stop();
});

describe("the demo seed", () => {
  let first: Awaited<ReturnType<typeof counts>>;

  it("fills a fresh instance: a public repository, a stack with a review and an agent's comment, an issue", async () => {
    const { seeded, lines } = await seed();
    expect(seeded.repository).toBe(`${DEMO.org}/${DEMO.repo}`);
    expect(seeded.pulls).toHaveLength(3);
    expect(lines.join("\n")).not.toMatch(TOKEN);
    expect(lines.join("\n")).not.toContain(forge.admin.token);
    expect(lines.filter((line) => line.startsWith("WARN"))).toEqual([]);

    first = await counts();
    expect(first.pulls.toSorted()).toEqual(
      LAYERS.map((layer, i) => [layer.branch, LAYERS[i - 1]?.branch ?? "main", DEMO.author]).sort(),
    );
    expect(first.issues).toEqual([ISSUE.title]);
    expect(first.commits).toBe(MAIN_COMMITS.length);
    expect(first.reviews).toEqual([[DEMO.reviewer, "CHANGES_REQUESTED"]]);
    expect(first.comments).toEqual([[DEMO.author, [DEMO.agent], AGENT_COMMENT]]);

    const summary = await fetch(`${forge.origin}/api/repos/${DEMO.org}/${DEMO.repo}`);
    expect(summary.status).toBe(200);
    expect(((await summary.json()) as { visibility: string }).visibility).toBe("public");
  });

  it("finds everything on a second run and adds nothing", async () => {
    const { seeded, lines } = await seed();
    expect(seeded.pulls).toHaveLength(3);
    expect(lines.join("\n")).not.toMatch(TOKEN);
    expect(lines.slice(1, -1).filter((line) => !line.endsWith(" exists"))).toEqual([]);
    expect(await counts()).toEqual(first);
  });
});
