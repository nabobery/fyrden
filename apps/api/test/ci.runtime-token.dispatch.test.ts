// Each CI task's runtime token, through dispatch's real offer path: chosen
// and recorded with the task before anything is minted, signed only from
// what the task's row records (so every offer of a task, overlapping ones
// included, carries the same token), masked as the task's first `job_token`
// row before the answer leaves, and refused retryably when it cannot be
// signed or masked. Interleavings are driven by hooks, never by time.
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { verifyRuntimeToken } from "../src/ci/artifacts/runtime-token.js";
import { ciSigningKeys } from "../src/ci/envelope.js";
import type { RunDO } from "../src/do/RunDO.js";
import { openedMasksOf, storedMasksOf } from "./helpers/log-masks.js";
import {
  decodeFetchTaskResponse,
  decodeUpdateLogResponse,
  encodeFetchTaskRequest,
  encodeUpdateLogRequest,
} from "./helpers/runner-proto.js";
import {
  fetchTask,
  gate,
  jobTokenOf,
  jobTokensOf,
  ON,
  orgRepo,
  pendingOf,
  proto,
  registerRunner,
  runnerCall,
  runtimeTokenOf,
  taskRow,
  tasksOfRun,
  tasksVersionOf,
} from "./helpers/runners.js";
import { at, drain, inRun, job, runStub, started, T0, workflow } from "./helpers/runs.js";
import { logs } from "./setup/log-capture.js";

const one = workflow(job("a"));
const noPermissions = workflow(job("a", ["permissions: {}"]));
/** The default job timeout (360 minutes) and the job token's 10-minute grace, in seconds. */
const TTL_S = 360 * 60 + 10 * 60;

type MutableEnv = Record<string, unknown>;

interface RuntimeRow {
  token_reserve: number | null;
  runtime_iat: number | null;
  runtime_exp: number | null;
  runtime_kid: string | null;
}

const runtimeRowOf = (runId: string, wireId: number) =>
  inRun(
    runId,
    (r) =>
      r.engine.rows<RuntimeRow>(
        "SELECT token_reserve, runtime_iat, runtime_exp, runtime_kid FROM ci_tasks WHERE wire_id = ?",
        wireId,
      )[0],
  );

const newKey = () => btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32))));

async function withVars<R>(
  runId: string,
  vars: Record<string, string | undefined>,
  fn: () => Promise<R>,
): Promise<R> {
  const saved: Record<string, PropertyDescriptor | undefined> = {};
  await inRun(runId, (r) => {
    const e = (r as unknown as { env: MutableEnv }).env;
    for (const [name, value] of Object.entries(vars)) {
      saved[name] = Object.getOwnPropertyDescriptor(e, name);
      Object.defineProperty(e, name, { configurable: true, writable: true, value });
    }
  });
  try {
    return await fn();
  } finally {
    await inRun(runId, (r) => {
      const e = (r as unknown as { env: MutableEnv }).env;
      for (const [name, descriptor] of Object.entries(saved)) {
        if (descriptor) Object.defineProperty(e, name, descriptor);
        else delete e[name];
      }
    });
  }
}

async function setHooks(runId: string, hooks: RunDO["hooks"]): Promise<void> {
  await inRun(runId, (r) => {
    r.hooks = hooks;
  });
}

async function primed(f: Awaited<ReturnType<typeof orgRepo>>): Promise<number> {
  const runId = await started(f, one);
  await runStub(runId).cancel(f.owner.principalId, "graceful");
  await drain(runId);
  expect(await pendingOf(runId)).toEqual([]);
  const version = await tasksVersionOf(f.org.id);
  expect(version).toBeGreaterThan(0);
  return version;
}

async function lostAnswer(source = one) {
  const f = await orgRepo();
  const runner = await registerRunner(f.org.login, f.owner);
  const version = await primed(f);
  const runId = await started(f, source);
  const lost = (await fetchTask(runner, version)).task;
  if (!lost) throw new Error("no task");
  const row = await taskRow(lost.id);
  if (typeof row?.task !== "number") throw new Error("the task was not recorded");
  return { f, runId, runner, lost, number: row.task, jobId: row.job_id, version };
}

const poll = (runner: { uuid: string; token: string }, version: number) =>
  runnerCall("FetchTask", encodeFetchTaskRequest({ tasksVersion: version }), {
    credentials: runner,
  }).then(async (res) => ({
    status: res.status,
    task: res.status === 200 ? decodeFetchTaskResponse(await proto(res)).task : undefined,
  }));

describe("a task's runtime token", () => {
  it("is in the task's context, a JWT of its run, attempt, task and job that verifies, its claims and key recorded with the task", async () => {
    const { runId, runner, lost, number, jobId } = await lostAnswer();
    const token = runtimeTokenOf(lost);
    const keys = await ciSigningKeys(env);
    const row = await runtimeRowOf(runId, lost.id);
    expect(row).toEqual({
      token_reserve: 1,
      runtime_iat: T0 / 1000,
      runtime_exp: T0 / 1000 + TTL_S,
      runtime_kid: keys.current?.id,
    });
    expect(await verifyRuntimeToken(token, keys, T0)).toEqual({
      ok: true,
      claims: {
        run: runId,
        attempt: 1,
        task: number,
        jobId,
        iat: T0 / 1000,
        exp: T0 / 1000 + TTL_S,
      },
    });
    // The job token stays the task's token and secrets.
    expect(lost.context?.token).toBe(jobTokenOf(lost));
    // Masked in the stored log, and in no log line.
    const res = await runnerCall(
      "UpdateLog",
      encodeUpdateLogRequest({
        taskId: lost.id,
        index: 0,
        rows: [{ content: `runtime ${token}` }],
        noMore: true,
      }),
      { credentials: runner },
    );
    expect(decodeUpdateLogResponse(await proto(res)).ackIndex).toBe(1);
    const [chunk] = await inRun(runId, (r) =>
      r.engine.rows<{ r2_key: string }>("SELECT r2_key FROM ci_log_chunks WHERE task = ?", number),
    );
    const text = (await (await env.CI.get(chunk?.r2_key ?? ""))?.text()) ?? "";
    expect(text).toContain("runtime ***");
    expect(text).not.toContain(token.split(".")[2]);
    expect(logs.lines.filter((l) => l.includes(token.split(".")[2] ?? token))).toEqual([]);
  });

  it("is the task's first job_token mask row, and every re-offer carries the same one", async () => {
    const { runId, runner, lost, number, version } = await lostAnswer();
    const token = runtimeTokenOf(lost);
    const again = (await fetchTask(runner, version)).task;
    if (!again) throw new Error("no task");
    expect(runtimeTokenOf(again)).toBe(token);
    expect(jobTokenOf(again)).not.toBe(jobTokenOf(lost));
    expect(await openedMasksOf(runId, number)).toEqual([
      { seq: 0, kind: "job_token", from_index: 0, value: token },
      { seq: 1, kind: "job_token", from_index: 0, value: jobTokenOf(lost) },
      { seq: 2, kind: "job_token", from_index: 0, value: jobTokenOf(again) },
    ]);
  });

  it("is the same token for two overlapping offers of one task chosen at different times: the losing inserter signs the winner's claims", async () => {
    const { f, runner, version } = await (async () => {
      const f = await orgRepo();
      const runner = await registerRunner(f.org.login, f.owner);
      return { f, runner, version: await primed(f) };
    })();
    const runId = await started(f, one);
    const held = gate();
    let inserts = 0;
    await setHooks(runId, { beforeTaskInsert: () => (inserts++ === 0 ? held.hold() : undefined) });
    const pending: Promise<unknown>[] = [];
    try {
      // The first offer chooses its claims at T0 and waits before its insert.
      const first = poll(runner, version);
      pending.push(first);
      await Promise.race([
        held.started,
        first.then(() => {
          throw new Error("the first offer settled before its insert");
        }),
      ]);
      // The runner repeats the version five seconds later: the same task offered again, whose
      // insert wins with claims chosen then.
      await at(runId, T0 + 5_000);
      const second = await poll(runner, version);
      if (!second.task) throw new Error("no task for the second offer");
      held.release();
      const answered = await first;
      if (!answered.task) throw new Error("no task for the first offer");
      await setHooks(runId, {});
      expect(answered.task.id).toBe(second.task.id);
      expect(inserts).toBe(2);
      const token = runtimeTokenOf(second.task);
      expect(runtimeTokenOf(answered.task)).toBe(token);
      const row = await runtimeRowOf(runId, second.task.id);
      expect(row?.runtime_iat).toBe(T0 / 1000 + 5);
      const verified = await verifyRuntimeToken(token, await ciSigningKeys(env), T0 + 5_000);
      expect(verified).toMatchObject({ ok: true, claims: { iat: T0 / 1000 + 5 } });
      const number = (await taskRow(second.task.id))?.task as number;
      const masks = await openedMasksOf(runId, number);
      expect(masks.filter((m) => m.value === token)).toHaveLength(1);
      expect(masks[0]?.value).toBe(token);
    } finally {
      held.release();
      await Promise.allSettled(pending);
      await setHooks(runId, {});
    }
  });

  it("is not chosen without a CI master key: the assignment is refused before any task row is written", async () => {
    const f = await orgRepo();
    const runner = await registerRunner(f.org.login, f.owner);
    const runId = await started(f, one);
    // The Worker's request sees the key; the run's object does not.
    await withVars(runId, { CI_SECRETS_KEY: undefined }, async () => {
      expect(
        (
          await fetchTask(runner, 0, {
            overrides: { ...ON, CI_SECRETS_KEY: env.CI_SECRETS_KEY } as Partial<Env>,
          })
        ).task,
      ).toBeUndefined();
    });
    expect(await inRun(runId, (r) => r.engine.rows("SELECT * FROM ci_tasks"))).toEqual([]);
    expect(await inRun(runId, (r) => r.engine.rows("SELECT * FROM ci_log_masks"))).toEqual([]);
  });

  for (const failure of ["a key gone", "a thrown error"] as const)
    it(`that cannot be masked after the job token was minted (${failure}) revokes that token, and nothing is answered`, async () => {
      const f = await orgRepo();
      const runner = await registerRunner(f.org.login, f.owner);
      const runId = await started(f, one);
      let minted = "";
      await withVars(runId, { CI_SECRETS_KEY: env.CI_SECRETS_KEY }, async () => {
        await inRun(runId, (r) => {
          r.hooks = {
            afterMint: (token) => {
              minted = token;
            },
            beforeRuntimeTokenMask: () => {
              if (failure === "a thrown error") throw new Error("the mask write failed");
              (r as unknown as { env: MutableEnv }).env.CI_SECRETS_KEY = undefined;
            },
          };
        });
        try {
          const answer = await poll(runner, 0);
          expect(answer.task).toBeUndefined();
          if (failure === "a thrown error") expect(answer.status).toBe(503);
        } finally {
          await setHooks(runId, {});
        }
      });
      expect(minted).toMatch(/^fyrden_job_/);
      const [offer] = await tasksOfRun(runId);
      const tokens = await jobTokensOf(offer?.id ?? 0);
      expect(tokens).toHaveLength(1);
      expect(typeof tokens[0]?.revoked_at).toBe("number");
      const number = (await taskRow(offer?.id ?? 0))?.task;
      if (typeof number === "number")
        expect((await storedMasksOf(runId, number)).filter((m) => m.kind === "job_token")).toEqual(
          [],
        );
    });

  it("is not given to a task recorded before runtime tokens, whose log keeps 8 job tokens", async () => {
    const { runId, runner, lost, number, version } = await lostAnswer();
    // The task as an earlier build recorded it: no reserve, and its first job token its only mask.
    await inRun(runId, (r) => {
      r.engine.exec(
        `UPDATE ci_tasks SET token_reserve = NULL, runtime_iat = NULL, runtime_exp = NULL,
           runtime_kid = NULL WHERE wire_id = ?`,
        lost.id,
      );
      r.engine.exec("DELETE FROM ci_log_masks WHERE task = ? AND seq = 0", number);
    });
    for (let i = 0; i < 6; i++) {
      const again = (await fetchTask(runner, version)).task;
      if (!again) throw new Error("no task");
      expect(again.context?.gitea_runtime_token).toBeUndefined();
    }
    expect(await runtimeRowOf(runId, lost.id)).toEqual({
      token_reserve: null,
      runtime_iat: null,
      runtime_exp: null,
      runtime_kid: null,
    });
    // Seven job tokens. Two overlapping re-offers both pass the check (7 < 8); one registers
    // the eighth, and the other's insert is refused full.
    const gates = [gate(), gate()];
    let calls = 0;
    await setHooks(runId, { afterMint: () => gates[calls++]?.hold() });
    const pending: Promise<{ task: unknown }>[] = [];
    try {
      for (const g of gates) {
        const answer = poll(runner, version);
        pending.push(answer);
        await Promise.race([
          g.started,
          answer.then(() => {
            throw new Error("a re-offer settled before its mint");
          }),
        ]);
      }
      for (const g of gates) g.release();
      const answers = await Promise.all(pending);
      expect(answers.filter((a) => a.task !== undefined)).toHaveLength(1);
    } finally {
      for (const g of gates) g.release();
      await Promise.allSettled(pending);
      await setHooks(runId, {});
    }
    const masks = await storedMasksOf(runId, number);
    expect(masks.filter((m) => m.kind === "job_token")).toHaveLength(8);
    expect((await jobTokensOf(lost.id)).length).toBe(9);
    // And the check refuses the next before it mints.
    expect((await fetchTask(runner, version)).task).toBeUndefined();
    expect((await jobTokensOf(lost.id)).length).toBe(9);
  });

  it("of a permissions: {} task, which has no job token, is checked before anything is recorded: an unreadable stored mask refuses the re-offer", async () => {
    const { runId, runner, lost, number, version } = await lostAnswer(noPermissions);
    expect(lost.context?.token).toBe("");
    const token = runtimeTokenOf(lost);
    expect((await openedMasksOf(runId, number)).map((m) => m.value)).toEqual([token]);
    // Its one mask sealed under a key there is not; the key its runtime token is signed under
    // is still in the keyring.
    await inRun(runId, (r) =>
      r.engine.exec(
        "UPDATE ci_log_masks SET key_id = 'ffffffffffffffff' WHERE task = ? AND seq = 0",
        number,
      ),
    );
    let recorded = 0;
    await setHooks(runId, {
      beforeTaskRecord: () => {
        recorded++;
      },
    });
    try {
      expect((await fetchTask(runner, version)).task).toBeUndefined();
    } finally {
      await setHooks(runId, {});
    }
    expect(recorded).toBe(0);
    expect(logs.lines.some((l) => l.includes("task withheld: its stored masks do not open"))).toBe(
      true,
    );
    expect((await taskRow(lost.id))?.superseded_at).toBeNull();
  });

  it("signs a staged assignment with the current key and seals its masks with the next", async () => {
    const f = await orgRepo();
    const runner = await registerRunner(f.org.login, f.owner);
    const version = await primed(f);
    const runId = await started(f, one);
    const next = newKey();
    const keys = await ciSigningKeys(env);
    const maskKey = await ciSigningKeys({ CI_SECRETS_KEY: next });
    const task = await withVars(
      runId,
      { CI_SECRETS_KEY_NEXT: next, CI_SECRETS_SIGN_WITH_CURRENT: "1\n" },
      async () => (await fetchTask(runner, version)).task,
    );
    if (!task) throw new Error("no staged task");
    expect((await runtimeRowOf(runId, task.id))?.runtime_kid).toBe(keys.current?.id);
    expect((await verifyRuntimeToken(runtimeTokenOf(task), keys, T0)).ok).toBe(true);
    const row = await taskRow(task.id);
    if (typeof row?.task !== "number") throw new Error("no recorded task");
    const masks = await storedMasksOf(runId, row.task);
    expect(masks.map((m) => m.key_id)).toEqual([maskKey.current?.id, maskKey.current?.id]);
  });

  it("is the same across a rotation that keeps the old key", async () => {
    const { runId, runner, lost, version } = await lostAnswer();
    const token = runtimeTokenOf(lost);
    const old = env.CI_SECRETS_KEY;
    const rotated = { CI_SECRETS_KEY: old, CI_SECRETS_KEY_NEXT: newKey() };
    const again = await withVars(
      runId,
      rotated,
      async () => (await fetchTask(runner, version)).task,
    );
    if (!again) throw new Error("no task across the rotation");
    expect(runtimeTokenOf(again)).toBe(token);
    expect(await verifyRuntimeToken(token, await ciSigningKeys(rotated), T0)).toMatchObject({
      ok: true,
    });
  });

  it("does not re-sign a task under an unwrap-only key", async () => {
    const { runId, runner, version } = await lostAnswer();
    await withVars(
      runId,
      { CI_SECRETS_KEY: newKey(), CI_SECRETS_KEYS_RETIRED: env.CI_SECRETS_KEY },
      async () => {
        expect((await fetchTask(runner, version)).task === undefined).toBe(true);
      },
    );
  });

  it("whose key is removed refuses the re-offer retryably: nothing is minted, and the offer and its token stand", async () => {
    const { runId, runner, lost, version } = await lostAnswer();
    const earlier = jobTokenOf(lost);
    await withVars(runId, { CI_SECRETS_KEY: newKey() }, async () => {
      expect((await fetchTask(runner, version)).task).toBeUndefined();
    });
    expect((await taskRow(lost.id))?.superseded_at).toBeNull();
    const tokens = await jobTokensOf(lost.id);
    expect(tokens.map((t) => t.revoked_at)).toEqual([null]);
    expect(earlier).toMatch(/^fyrden_job_/);
    // The key back, the task is offered again with the same runtime token.
    const again = (await fetchTask(runner, version)).task;
    if (!again) throw new Error("no task once the key is back");
    expect(runtimeTokenOf(again)).toBe(runtimeTokenOf(lost));
  });

  it("whose recorded key alone is gone from the keyring refuses the re-offer before anything is recorded", async () => {
    const { runId, runner, lost, version } = await lostAnswer();
    await inRun(runId, (r) =>
      r.engine.exec(
        "UPDATE ci_tasks SET runtime_kid = 'ffffffffffffffff' WHERE wire_id = ?",
        lost.id,
      ),
    );
    let recorded = 0;
    await setHooks(runId, {
      beforeTaskRecord: () => {
        recorded++;
      },
    });
    try {
      expect((await fetchTask(runner, version)).task).toBeUndefined();
    } finally {
      await setHooks(runId, {});
    }
    expect(recorded).toBe(0);
    expect(
      logs.lines.some((l) => l.includes("task withheld: its runtime token's key is gone")),
    ).toBe(true);
    expect((await jobTokensOf(lost.id)).map((t) => t.revoked_at)).toEqual([null]);
    expect((await taskRow(lost.id))?.superseded_at).toBeNull();
  });

  it("recorded by an overlapping offer under a key this offer's keyring lacks: the minted job token is revoked, and nothing is answered", async () => {
    const f = await orgRepo();
    const runner = await registerRunner(f.org.login, f.owner);
    const runId = await started(f, one);
    // Another offer of the task won the insert with a key since gone from the keyring.
    await inRun(runId, (r) => {
      r.hooks = {
        beforeTaskInsert: () => {
          const [assigned] = r.engine.rows<{ job_id: number; task: number; assign_key: string }>(
            "SELECT job_id, task, assign_key FROM run_instances WHERE task IS NOT NULL",
          );
          if (!assigned) throw new Error("no assigned instance");
          r.engine.exec(
            `INSERT INTO ci_tasks (wire_id, job_id, task, runner_id, token_reserve, runtime_iat,
               runtime_exp, runtime_kid)
             VALUES (?, ?, ?, ?, 1, ?, ?, 'ffffffffffffffff')`,
            Number(assigned.assign_key.slice(1)),
            assigned.job_id,
            assigned.task,
            runner.id,
            T0 / 1000,
            T0 / 1000 + TTL_S,
          );
        },
      };
    });
    try {
      expect((await fetchTask(runner, 0)).task).toBeUndefined();
    } finally {
      await setHooks(runId, {});
    }
    const [offer] = await tasksOfRun(runId);
    const tokens = await jobTokensOf(offer?.id ?? 0);
    expect(tokens).toHaveLength(1);
    expect(typeof tokens[0]?.revoked_at).toBe("number");
    expect(
      logs.lines.some((l) =>
        l.includes("assignment withheld before its answer: the runtime token's key is gone"),
      ),
    ).toBe(true);
    expect((await runtimeRowOf(runId, offer?.id ?? 0))?.runtime_kid).toBe("ffffffffffffffff");
  });

  it("of a job queued again gets fresh claims: a new task number, a new issuance time and the current key", async () => {
    const f = await orgRepo();
    const runner = await registerRunner(f.org.login, f.owner);
    const runId = await started(f, one);
    const first = (await fetchTask(runner, 0)).task;
    if (!first) throw new Error("no task");
    const old = await taskRow(first.id);
    if (typeof old?.task !== "number") throw new Error("the task was not recorded");
    const ref = { jobId: old.job_id, task: old.task };
    const oldToken = runtimeTokenOf(first);
    // No runner was given it after all: the job waits in the queue again.
    expect(await inRun(runId, (r) => r.requeueTask(ref))).toBe(true);
    await at(runId, T0 + 60_000);
    await drain(runId);
    // The first runner's claim on the published job has lapsed.
    await env.DIRECTORY.prepare("UPDATE ci_pending_jobs SET claim_until = 0 WHERE run_id = ?")
      .bind(runId)
      .run();
    const other = await registerRunner(f.org.login, f.owner);
    const replacement = (await fetchTask(other, 0)).task;
    if (!replacement) throw new Error("no task for the job queued again");
    expect(replacement.id).not.toBe(first.id);
    const number = (await taskRow(replacement.id))?.task;
    expect(number).not.toBe(old.task);
    const keys = await ciSigningKeys(env);
    expect(await runtimeRowOf(runId, replacement.id)).toEqual({
      token_reserve: 1,
      runtime_iat: T0 / 1000 + 60,
      runtime_exp: T0 / 1000 + 60 + TTL_S,
      runtime_kid: keys.current?.id,
    });
    const token = runtimeTokenOf(replacement);
    expect(token).not.toBe(oldToken);
    expect(await verifyRuntimeToken(token, keys, T0 + 60_000)).toMatchObject({
      ok: true,
      claims: { task: number, iat: T0 / 1000 + 60 },
    });
  });
});
