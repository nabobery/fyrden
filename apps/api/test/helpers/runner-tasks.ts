import { evictDurableObject, runInDurableObject } from "cloudflare:test";
import { registerSecretValue } from "@fyrden/testing/log-capture";
import { expect } from "vitest";
import {
  fetchTask,
  jobTokenOf,
  orgRepo,
  registerRunner,
  runtimeTokenOf,
  taskRow,
  updateTask,
} from "./runners.js";
import { at, job, now, runStub, started, workflow } from "./runs.js";

export async function withTask(source = workflow(job("a")), { running = false } = {}) {
  const f = await orgRepo();
  const runId = await started(f, source);
  const runner = await registerRunner(f.org.login, f.owner);
  const task = (await fetchTask(runner, 0)).task;
  if (!task) throw new Error("no task");
  const recorded = await taskRow(task.id);
  if (!recorded) throw new Error("the task was not recorded");
  const number = recorded.task;
  if (typeof number !== "number") throw new Error("the task was not recorded");
  const token = jobTokenOf(task);
  registerSecretValue(token);
  if (running) await updateTask(runner, task.id);
  return {
    f,
    runId,
    runner,
    task,
    wire: task.id,
    number,
    jobId: recorded.job_id,
    token,
    runtime: runtimeTokenOf(task),
  };
}

export async function reset(runId: string): Promise<void> {
  await evictDurableObject(runStub(runId));
  await at(runId, now(runId));
}

/** Round trips keep the test outside the object's I/O context, which an eviction ends. */
export function hold(runId: string) {
  let reached = false;
  let release!: () => void;
  const released = new Promise<void>((resolve) => {
    release = resolve;
  });
  return {
    release,
    hold: async () => {
      reached = true;
      await released;
    },
    reached: async (done: Promise<unknown>) => {
      let settled = false;
      void done.then(
        () => {
          settled = true;
        },
        () => {
          settled = true;
        },
      );
      for (let i = 0; i < 500 && !reached && !settled; i++)
        await runInDurableObject(runStub(runId), () => {});
      return reached;
    },
  };
}

interface FrameClient {
  readonly id: string;
  readonly frames: readonly unknown[];
  readonly code: number | null;
}

export async function settle(
  c: FrameClient,
  {
    sent,
    waiters,
    requireAllFrames = false,
  }: { sent: ReadonlyMap<string, number>; waiters: (() => void)[]; requireAllFrames?: boolean },
): Promise<void> {
  while (c.frames.length < (sent.get(c.id) ?? 0) && c.code === null)
    await new Promise<void>((resolve) => waiters.push(resolve));
  if (requireAllFrames) expect(c.frames.length).toBe(sent.get(c.id) ?? 0);
}
