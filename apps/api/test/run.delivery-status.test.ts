import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { uniqueId } from "@fyrden/testing";
import { describe, expect, it } from "vitest";
import type { OrgDO } from "../src/do/OrgDO.js";
import { api, json } from "./helpers/api.js";
import { putSecret, secretValue } from "./helpers/ci-secrets.js";
import {
  fetchTask,
  gate,
  orgRepo,
  registerRunner,
  taskRow,
  tasksOfRun,
} from "./helpers/runners.js";
import { at, drain, expr, inRun, job, jobNamed, now, started, workflow } from "./helpers/runs.js";

type Fixture = Awaited<ReturnType<typeof orgRepo>>;

async function view(f: Fixture, runId: string) {
  const result = await json<{ status: string; run_started_at: number | null }>(
    api("GET", `${f.path}/actions/runs/${runId}`, f.owner.token),
  );
  expect(result.status).toBe(200);
  return result.body;
}

async function unavailableSecret(f: Fixture) {
  const name = uniqueId("secret").replaceAll("-", "_").toUpperCase();
  expect((await putSecret(f.owner, f.path, name, secretValue())).status).toBeLessThan(300);
  const nonce = btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(12))));
  await runInDurableObject(env.ORG.getByName(f.org.id), (_: OrgDO, state) => {
    state.storage.sql.exec("UPDATE ci_secrets SET nonce = ? WHERE name = ?", nonce, name);
  });
  return name;
}

async function supersedeBeforeRecord(runId: string) {
  await inRun(runId, (run) => {
    run.hooks = {
      beforeTaskRecord: async () => {
        await env.DIRECTORY.prepare(
          "UPDATE ci_tasks SET superseded_at = 1 WHERE run_id = ? AND task IS NULL",
        )
          .bind(runId)
          .run();
      },
    };
  });
}

const endings = ["requeued", "failed"] as const;

async function unanswered(runId: string, jobId: number, ending: (typeof endings)[number]) {
  const offer = (await tasksOfRun(runId)).find((task) => task.job_id === jobId);
  expect(offer).toMatchObject({ task: null });
  expect(ending === "requeued" ? offer?.superseded_at : offer?.ended_at).toEqual(
    expect.any(Number),
  );
}

describe("the attempt starts when a task can reach its runner", () => {
  it("waits for the recorded task to be ready for its answer", async () => {
    const f = await orgRepo();
    const runner = await registerRunner(f.org.login, f.owner);
    const runId = await started(f, workflow(job("ready")));
    const held = gate();
    await inRun(runId, (run) => {
      run.hooks = { beforeTaskAnswer: () => held.hold() };
    });
    const polled = fetchTask(runner, 0);
    try {
      await Promise.race([
        held.started,
        polled.then(() => {
          throw new Error("the poll answered before the gate");
        }),
      ]);
      expect((await tasksOfRun(runId))[0]?.task).toEqual(expect.any(Number));
      expect(await view(f, runId)).toMatchObject({ status: "queued", run_started_at: null });
      await at(runId, now(runId) + 1_000);
    } finally {
      held.release();
      await polled;
      await inRun(runId, (run) => {
        run.hooks = {};
      });
    }
    expect((await polled).task).toBeDefined();
    expect(await view(f, runId)).toMatchObject({
      status: "in_progress",
      run_started_at: now(runId),
    });
  });

  it.each(endings)("leaves an unrecorded %s job without a run start", async (ending) => {
    const f = await orgRepo();
    const runner = await registerRunner(f.org.login, f.owner);
    const secret = ending === "failed" ? await unavailableSecret(f) : null;
    const runId = await started(
      f,
      workflow(job("waiting", secret ? ["env:", `  VALUE: ${expr(`secrets.${secret}`)}`] : [])),
    );
    if (ending === "requeued") await supersedeBeforeRecord(runId);
    try {
      expect((await fetchTask(runner, 0)).task).toBeUndefined();
    } finally {
      await inRun(runId, (run) => {
        run.hooks = {};
      });
    }
    await drain(runId);
    const waiting = await jobNamed(runId, "waiting");
    await unanswered(runId, waiting.jobId, ending);
    if (ending === "failed") expect(waiting.error).toMatch(/^secrets_unavailable:/);
    expect(waiting).toMatchObject({
      status: ending === "requeued" ? "queued" : "completed",
      conclusion: ending === "requeued" ? null : "failure",
    });
    expect(await view(f, runId)).toMatchObject({
      status: ending === "requeued" ? "queued" : "completed",
      run_started_at: null,
    });
  });

  it.each(endings)("preserves another job's start when an unrecorded job is %s", async (ending) => {
    const f = await orgRepo();
    const firstRunner = await registerRunner(f.org.login, f.owner);
    const otherRunner = await registerRunner(f.org.login, f.owner);
    const secret = ending === "failed" ? await unavailableSecret(f) : null;
    const runId = await started(
      f,
      workflow(
        [
          job("running"),
          job("waiting", secret ? ["env:", `  VALUE: ${expr(`secrets.${secret}`)}`] : []),
        ].join("\n"),
      ),
    );
    const first = (await fetchTask(firstRunner, 0)).task;
    if (!first) throw new Error("the first job was not delivered");
    expect((await taskRow(first.id))?.job_id).toBe((await jobNamed(runId, "running")).jobId);
    const before = await view(f, runId);
    expect(before.status).toBe("in_progress");
    expect(before.run_started_at).not.toBeNull();
    await at(runId, now(runId) + 1_000);
    if (ending === "requeued") await supersedeBeforeRecord(runId);
    try {
      expect((await fetchTask(otherRunner, 0)).task).toBeUndefined();
    } finally {
      await inRun(runId, (run) => {
        run.hooks = {};
      });
    }
    await drain(runId);
    const waiting = await jobNamed(runId, "waiting");
    await unanswered(runId, waiting.jobId, ending);
    if (ending === "failed") expect(waiting.error).toMatch(/^secrets_unavailable:/);
    expect(waiting).toMatchObject({
      status: ending === "requeued" ? "queued" : "completed",
      conclusion: ending === "requeued" ? null : "failure",
    });
    expect(await view(f, runId)).toMatchObject({
      status: "in_progress",
      run_started_at: before.run_started_at,
    });
  });
});
