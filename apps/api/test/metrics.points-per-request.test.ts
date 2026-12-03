// Analytics Engine points one request of a quiet day writes, across the
// Worker and the repository object. Workers Free includes 100,000 points a
// day; docs/operations/metrics.md ("Points a day on Free") states the day
// these bounds give.
import {
  createExecutionContext,
  runDurableObjectAlarm,
  waitOnExecutionContext,
} from "cloudflare:test";
import { env } from "cloudflare:workers";
import { createFakeDataset, type RecordedPoint } from "@fyrden/adapters-cloudflare/obs/testing";
import { beforeEach, describe, expect, inject, it } from "vitest";
import { createApp } from "../src/app.js";
import { countedEnv } from "../src/counted-env.js";
import { basic, ORIGIN } from "./helpers/git-http.js";
import { type PushTarget, pushTarget, RECEIVE } from "./helpers/push.js";
import { pushBody, reportLines, ZERO } from "./helpers/push-fixtures.js";
import { inRepo } from "./helpers/repo-git.js";

const fx = inject("pushFixtures");
const MAIN = "refs/heads/main";

/** At most this many points per REST read (7 to 9; 7 to 11 when each point carried one value). */
const POINTS_PER_READ = 9;
/** At most this many points for a push of two commits (53; 73 before). */
const POINTS_PER_PUSH = 55;
/** At most this many points for a repository alarm with no job due (3; 18 before). */
const POINTS_PER_IDLE_ALARM = 3;

let target: PushTarget;
let worker: ReturnType<typeof createFakeDataset>;
let repoObject: ReturnType<typeof createFakeDataset>;

beforeEach(async () => {
  target = await pushTarget();
  worker = createFakeDataset();
  repoObject = createFakeDataset();
  const dataset = repoObject.dataset;
  await inRepo(target.repo.stub, (repo) => {
    repo.metricsDataset = dataset;
  });
});

/** The points `fn` adds to both datasets. */
async function pointsOf(fn: () => Promise<void>): Promise<RecordedPoint[]> {
  const w = worker.points.length;
  const o = repoObject.points.length;
  await fn();
  return [...worker.points.slice(w), ...repoObject.points.slice(o)];
}

async function send(request: Request): Promise<void> {
  const ctx = createExecutionContext();
  const response = await createApp().fetch(
    request,
    countedEnv({ ...env, METRICS: worker.dataset } as Env),
    ctx,
  );
  expect(response.status).toBe(200);
  const bytes = new Uint8Array(await response.arrayBuffer());
  await waitOnExecutionContext(ctx);
  if (request.url.endsWith(RECEIVE))
    expect(reportLines(bytes).report).toEqual(["unpack ok\n", `ok ${MAIN}\n`, "0000"]);
}

async function pushTwoCommits(): Promise<void> {
  const body = pushBody([{ old: ZERO, new: fx.c2, ref: MAIN }], { pack: fx.packC2 });
  await send(
    new Request(`${ORIGIN}${target.path}/${RECEIVE}`, {
      method: "POST",
      headers: {
        "Content-Type": `application/x-${RECEIVE}-request`,
        Authorization: basic(target.owner.token),
        "Content-Length": String(body.length),
      },
      body,
    }),
  );
}

const names = (points: RecordedPoint[]) => points.map((p) => p.name).sort();

describe("Analytics Engine points per request", () => {
  it(`a push of two commits writes at most ${POINTS_PER_PUSH}`, async () => {
    const points = await pointsOf(pushTwoCommits);
    expect(points.length, names(points).join(" ")).toBeLessThanOrEqual(POINTS_PER_PUSH);
  });

  it(`each REST read writes at most ${POINTS_PER_READ}`, async () => {
    await pushTwoCommits();
    const repo = target.path.slice(1).replace(/\.git$/, "");
    for (const path of ["", "/issues", "/pulls", "/commits", "/branches", ""]) {
      const points = await pointsOf(() =>
        send(
          new Request(`${ORIGIN}/api/repos/${repo}${path}`, {
            headers: { Authorization: `Bearer ${target.owner.token}` },
          }),
        ),
      );
      expect(points.length, `${path}: ${names(points).join(" ")}`).toBeLessThanOrEqual(
        POINTS_PER_READ,
      );
    }
  });

  it(`a repository alarm with no job due writes at most ${POINTS_PER_IDLE_ALARM}, its storage one`, async () => {
    await pushTwoCommits();
    // The push queued maintenance for later: the alarm finds nothing due.
    const points = await pointsOf(async () => {
      expect(await runDurableObjectAlarm(target.repo.stub)).toBe(true);
    });
    expect(points.length, names(points).join(" ")).toBeLessThanOrEqual(POINTS_PER_IDLE_ALARM);
    expect(points.filter((p) => p.name.startsWith("git.repo."))).toHaveLength(1);
  });
});
