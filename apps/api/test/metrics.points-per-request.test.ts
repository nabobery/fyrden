// Analytics Engine points one request of a quiet day writes, across the
// Worker and the repository object, for a repository created through the API
// (so a push records its events as any push does). Workers Free includes 100,000 points a
// day; docs/operations/metrics.md ("Points a day on Free") states the day
// these bounds give.
import {
  createExecutionContext,
  runDurableObjectAlarm,
  waitOnExecutionContext,
} from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { createFakeDataset, type RecordedPoint } from "@fyrden/adapters-cloudflare/obs/testing";
import { uniqueId } from "@fyrden/testing";
import { beforeEach, describe, expect, inject, it } from "vitest";
import { createApp } from "../src/app.js";
import { countedEnv } from "../src/counted-env.js";
import { basic, ORIGIN } from "./helpers/git-http.js";
import { principalWithToken } from "./helpers/principals.js";
import { RECEIVE } from "./helpers/push.js";
import { pushBody, reportLines, ZERO } from "./helpers/push-fixtures.js";
import { inRepo } from "./helpers/repo-git.js";

const fx = inject("pushFixtures");
const MAIN = "refs/heads/main";

/** At most this many points per REST read (7 to 9; up to 11 when each point carried one value). */
const POINTS_PER_READ = 9;
/** At most this many points for a push of two commits, its ref discovery included (62; 83 before). */
const POINTS_PER_PUSH = 64;
/** At most this many points for a repository alarm with no job or event delivery due (3; 18 before). */
const POINTS_PER_IDLE_ALARM = 3;

let target: { owner: { token: string }; path: string; api: string; stub: DurableObjectStub };
let worker: ReturnType<typeof createFakeDataset>;
let repoObject: ReturnType<typeof createFakeDataset>;

beforeEach(async () => {
  const owner = await principalWithToken("user", "pat");
  const created = await exports.default.fetch(`${ORIGIN}/api/user/repos`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${owner.token}`,
      "Content-Type": "application/json",
      "Idempotency-Key": crypto.randomUUID(),
    },
    body: JSON.stringify({ name: uniqueId("points") }),
  });
  expect(created.status).toBe(201);
  const { id, full_name } = await created.json<{ id: string; full_name: string }>();
  target = {
    owner,
    path: `/${full_name}.git`,
    api: `/api/repos/${full_name}`,
    stub: env.REPO.getByName(id),
  };
  worker = createFakeDataset();
  repoObject = createFakeDataset();
  const dataset = repoObject.dataset;
  await inRepo(target.stub as DurableObjectStub<never>, (repo) => {
    repo.metricsDataset = dataset;
  });
});

async function pointsOf(fn: () => Promise<void>): Promise<RecordedPoint[]> {
  const w = worker.points.length;
  const o = repoObject.points.length;
  await fn();
  const points = [...worker.points.slice(w), ...repoObject.points.slice(o)];
  expect([...worker.refused, ...repoObject.refused]).toEqual([]);
  expect(points.filter((p) => p.name === "metrics.dropped")).toEqual([]);
  return points;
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
  if (request.method === "POST")
    expect(reportLines(bytes).report).toEqual(["unpack ok\n", `ok ${MAIN}\n`, "0000"]);
  else if (request.url.includes("/info/refs"))
    expect(new TextDecoder().decode(bytes)).toMatch(/^001f# service=git-receive-pack\n0000/);
}

async function pushTwoCommits(): Promise<void> {
  await send(
    new Request(`${ORIGIN}${target.path}/info/refs?service=${RECEIVE}`, {
      headers: { Authorization: basic(target.owner.token) },
    }),
  );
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
    expect(points.filter((p) => p.name === "http.request")).toHaveLength(2);
    expect(points.length, names(points).join(" ")).toBeLessThanOrEqual(POINTS_PER_PUSH);
  });

  it(`each REST read writes at most ${POINTS_PER_READ}`, async () => {
    await pushTwoCommits();
    for (const path of ["", "/issues", "/pulls", "/commits", "/branches", ""]) {
      const points = await pointsOf(() =>
        send(
          new Request(`${ORIGIN}${target.api}${path}`, {
            headers: { Authorization: `Bearer ${target.owner.token}` },
          }),
        ),
      );
      expect(points.filter((p) => p.name === "http.request")).toHaveLength(1);
      expect(points.length, `${path}: ${names(points).join(" ")}`).toBeLessThanOrEqual(
        POINTS_PER_READ,
      );
    }
  });

  it(`a repository alarm with no job or event delivery due writes at most ${POINTS_PER_IDLE_ALARM}, its storage one`, async () => {
    await pushTwoCommits();
    // The push queued maintenance for later. Its events wait for a drain a second
    // after they were appended: held for a day, so a slow run finds nothing due either.
    await inRepo(target.stub as DurableObjectStub<never>, (repo) => {
      const now = repo.git.context.now();
      repo.git.context.storage.sql.exec(
        `INSERT INTO outbox_state (id, next_drain_at) VALUES (1, ?1)
         ON CONFLICT (id) DO UPDATE SET next_drain_at = ?1`,
        now + 24 * 60 * 60_000,
      );
    });
    const points = await pointsOf(async () => {
      expect(await runDurableObjectAlarm(target.stub)).toBe(true);
    });
    expect(points.length, names(points).join(" ")).toBeLessThanOrEqual(POINTS_PER_IDLE_ALARM);
    expect(points.filter((p) => p.name.startsWith("git.repo."))).toHaveLength(1);
  });
});
