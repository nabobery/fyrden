import { evictDurableObject, runDurableObjectAlarm } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { newUlid } from "@fyrden/adapters-cloudflare/git";
import { uniqueId } from "@fyrden/testing";
import { beforeEach, describe, expect, it } from "vitest";
import type { RepoDO } from "../src/do/RepoDO.js";
import { CHECKS_PRUNE_POLICY } from "../src/do/repo/check-expiry.js";
import type { CheckStart } from "../src/do/repo/checks.js";
import { api, json, user, type Who } from "./helpers/api.js";
import { pushRefs } from "./helpers/ci-triggers.js";
import { ZERO } from "./helpers/push-fixtures.js";
import { inRepo } from "./helpers/repo-git.js";

const DAY = 24 * 60 * 60 * 1000;

let owner: Who;
let repo: { id: string; name: string };
let path: string;
let sha: string;
let T0: number;

const stub = () => env.REPO.getByName(repo.id);
const actor = (who: Who) => ({ principal: who.principalId, actChain: [], via: "api" as const });

const commitOn = async (branch: string, content: string) => {
  const made = await json<{ commit: { sha: string } }>(
    api("POST", `${path}/file-commits`, owner.token, {
      branch,
      message: "change",
      changes: [{ path: "a.txt", content }],
    }),
  );
  expect(made.status).toBe(201);
  return made.body.commit.sha;
};

/** Sets the repository object's clock to `t`, held there. */
const at = (t: number) =>
  inRepo(stub(), (r: RepoDO) => {
    (r.git.context as { now: () => number }).now = () => t;
  });

const post = async (context: string, on = sha, state = "success") => {
  const made = await stub().createStatus(
    on,
    { state: state as "success", context, description: null, targetUrl: null },
    actor(owner),
  );
  expect(made).toMatchObject({ ok: true });
};

const start = (items: readonly CheckStart[], on = sha) => stub().startCheckAttempts(on, items);

const summaries = (on = sha) => inRepo(stub(), (r: RepoDO) => r.checks.summariesOn(on));

const rowsOf = (on = sha) =>
  inRepo(stub(), (r: RepoDO) => {
    const n = (table: string) =>
      r.git.context.storage.sql
        .exec<{ n: number }>(`SELECT count(*) AS n FROM ${table} WHERE sha = ?`, on)
        .one().n;
    return {
      statuses: n("commit_statuses"),
      summaries: n("check_summaries"),
      attempts: n("check_attempts"),
    };
  });

/** Runs the repository object's due jobs at `t`, through its alarm, until none is left due. */
async function prune(t: number): Promise<void> {
  await at(t);
  await inRepo(stub(), (r: RepoDO) => {
    r.git.context.storage.sql.exec(
      "UPDATE jobs SET next_run_at = ? WHERE kind = 'checks_prune' AND state = 'queued' AND next_run_at <= ?",
      t,
      t,
    );
  });
  for (let i = 0; i < 20; i++) {
    const due = await inRepo(
      stub(),
      (r: RepoDO) =>
        r.git.context.storage.sql
          .exec(
            "SELECT 1 FROM jobs WHERE kind = 'checks_prune' AND state = 'queued' AND next_run_at <= ?",
            t,
          )
          .toArray().length > 0,
    );
    if (!due) return;
    await runDurableObjectAlarm(stub());
  }
  throw new Error("the prune job was still due after 20 alarms");
}

const pull = async (head: string) => {
  const made = await json<{ number: number }>(
    api("POST", `${path}/pulls`, owner.token, { title: "A change", head, base: "main" }),
  );
  expect(made.status).toBe(201);
  return made.body.number;
};
const setPull = async (number: number, state: "open" | "closed") =>
  expect((await api("PATCH", `${path}/pulls/${number}`, owner.token, { state })).status).toBe(200);

beforeEach(async () => {
  owner = await user();
  repo = (
    await json<{ id: string; name: string }>(
      api("POST", "/user/repos", owner.token, { name: uniqueId("r") }),
    )
  ).body;
  path = `/repos/${owner.handle}/${repo.name}`;
  sha = await commitOn("main", "one\n");
  T0 = await inRepo(stub(), (r: RepoDO) => r.git.context.now());
  await at(T0);
});

describe("a commit's checks and statuses", () => {
  it("are deleted once older than the retention, a bounded page at a time", async () => {
    await post("lint");
    await post("docs");
    await post("lint", sha, "failure");
    expect(await start([{ name: "build", startKey: "run1/a1/j1" }])).toMatchObject([{ ok: true }]);
    await prune(T0 + 90 * DAY - 1);
    expect((await summaries()).map((s) => s.name).sort()).toEqual(["build", "docs", "lint"]);
    // Expired in one step: nothing reads them, then their rows go two at a time.
    const slices = await inRepo(stub(), (r: RepoDO) => {
      const out = [r.checkExpiry.slice(T0 + 90 * DAY, { candidates: 10, rows: 2 })];
      while ((out.at(-1)?.deleted ?? 0) > 0) {
        if (out.length === 5) throw new Error("the purge did not end within five slices");
        out.push(r.checkExpiry.slice(T0 + 90 * DAY, { candidates: 10, rows: 2 }));
      }
      return out;
    });
    expect(slices).toHaveLength(5);
    expect(slices[0]).toMatchObject({ examined: 1, expired: 1, deleted: 2 });
    expect(slices.every((s) => s.deleted <= 2)).toBe(true);
    expect(slices.reduce((n, s) => n + s.deleted, 0)).toBe(3 + 3 + 1);
    expect(await summaries()).toEqual([]);
    expect(await rowsOf()).toEqual({ statuses: 0, summaries: 0, attempts: 0 });
    expect(slices.at(-1)?.nextAt).toBeNull();
  });

  it("are expired by the job the commit's first write schedules", async () => {
    await post("lint");
    await prune(T0 + 90 * DAY);
    expect(await rowsOf()).toEqual({ statuses: 0, summaries: 0, attempts: 0 });
    const job = await inRepo(stub(), (r: RepoDO) =>
      r.git.context.storage.sql
        .exec<{ state: string }>("SELECT state FROM jobs WHERE kind = 'checks_prune'")
        .toArray(),
    );
    expect(job).toEqual([{ state: "done" }]);
  });

  it("are kept from the latest activity on the commit, any of its facts moving the whole commit", async () => {
    await post("lint");
    await at(T0 + 50 * DAY);
    await post("docs");
    await prune(T0 + 100 * DAY);
    expect((await summaries()).map((s) => s.name).sort()).toEqual(["docs", "lint"]);
    await prune(T0 + 140 * DAY);
    expect(await summaries()).toEqual([]);
  });

  it("read as none at once when expired, while a page of rows is still left", async () => {
    for (let i = 0; i < 5; i++) await post(`ctx-${i}`);
    expect(await start([{ name: "build", startKey: "run1/a1/j1" }])).toMatchObject([{ ok: true }]);
    const checkRuns = () =>
      json<{ total_count: number; check_runs: { name: string }[] }>(
        api("GET", `${path}/commits/${sha}/check-runs`, owner.token),
      );
    expect((await checkRuns()).body.check_runs.map((c) => c.name)).toEqual(["build"]);
    await inRepo(stub(), (r: RepoDO) =>
      r.checkExpiry.slice(T0 + 90 * DAY, { candidates: 10, rows: 1 }),
    );
    expect(await rowsOf()).toEqual({ statuses: 5, summaries: 6, attempts: 0 });
    expect((await checkRuns()).body).toMatchObject({ total_count: 0, check_runs: [] });
    const combined = await json<{ state: string; total_count: number }>(
      api("GET", `${path}/commits/${sha}/status`, owner.token),
    );
    expect(combined.body).toMatchObject({ state: "pending", total_count: 0 });
    const statuses = await json<{ statuses: unknown[] }>(
      api("GET", `${path}/commits/${sha}/statuses`, owner.token),
    );
    expect(statuses.body.statuses).toEqual([]);
  });

  it("start a new generation on a write while the old one is being deleted, which the purge leaves alone", async () => {
    for (let i = 0; i < 3; i++) await post("lint");
    await start([{ name: "build", startKey: "run1/a1/j1" }]);
    await inRepo(stub(), (r: RepoDO) =>
      r.checkExpiry.slice(T0 + 90 * DAY, { candidates: 10, rows: 1 }),
    );
    await at(T0 + 90 * DAY);
    await post("lint", sha, "failure");
    expect(await start([{ name: "build", startKey: "run1/a1/j1" }])).toEqual([
      { ok: true, attempt: 1, current: true },
    ]);
    await prune(T0 + 90 * DAY);
    expect((await summaries()).map((s) => [s.name, s.conclusion])).toEqual([
      ["build", null],
      ["lint", "failure"],
    ]);
    expect(await rowsOf()).toEqual({ statuses: 1, summaries: 2, attempts: 1 });
  });

  it("take a run's recorded retention for a check its run object sent without one", async () => {
    const runId = newUlid();
    await inRepo(stub(), (r: RepoDO) => {
      r.git.context.storage.sql.exec(
        `INSERT INTO ci_runs (run_id, sha, workflow_path, created_at, state_seq, status,
           retention_days) VALUES (?, ?, '.github/workflows/ci.yml', ?, 1, 'completed', 20)`,
        runId,
        sha,
        T0,
      );
    });
    expect(await start([{ name: "build", startKey: `${runId}/a1/j1` }])).toMatchObject([
      { ok: true },
    ]);
    const row = await inRepo(stub(), (r: RepoDO) =>
      r.git.context.storage.sql
        .exec<{ retention_days: number }>(
          "SELECT retention_days FROM check_expiry WHERE sha = ?",
          sha,
        )
        .one(),
    );
    expect(row).toEqual({ retention_days: 20 });
  });

  it("follow the repository's retention for statuses, and the run's for checks", async () => {
    expect(
      (
        await api("PUT", `${path}/actions/permissions/artifact-and-log-retention`, owner.token, {
          days: 10,
        })
      ).status,
    ).toBe(204);
    await post("lint");
    const external = await commitOn("main", "two\n");
    await start([{ name: "build", startKey: "run2/a1/j1", retentionDays: 20 }], external);
    await prune(T0 + 10 * DAY);
    expect(await summaries()).toEqual([]);
    expect((await summaries(external)).map((s) => s.name)).toEqual(["build"]);
    await prune(T0 + 20 * DAY);
    expect(await summaries(external)).toEqual([]);
  });

  it("are shortened by a lower deployment value, and not lengthened by a higher one", async () => {
    const other = await commitOn("main", "two\n");
    await post("lint");
    await start([{ name: "build", startKey: "run1/a1/j1", retentionDays: 30 }]);
    // A deploy changes the value and starts new instances, which re-arm the job by it.
    const deployment = (days: string) =>
      inRepo(stub(), (r: RepoDO) => {
        (r as unknown as { env: Record<string, unknown> }).env.FYRDEN_CI_RUN_RETENTION_DAYS = days;
        r.checkExpiry.rearm(r.git.context.now());
      });
    await deployment("400");
    await prune(T0 + 30 * DAY - 1);
    expect(await summaries()).toHaveLength(2);
    await prune(T0 + 30 * DAY);
    expect(await summaries()).toEqual([]);
    await post("lint", other);
    await deployment("10");
    await prune(T0 + 40 * DAY - 1);
    expect(await summaries(other)).toHaveLength(1);
    await prune(T0 + 40 * DAY);
    expect(await rowsOf(other)).toEqual({ statuses: 0, summaries: 0, attempts: 0 });
    await deployment("90");
  });
});

describe("a commit past its deadline", () => {
  it("reads as expired before the prune job runs, and a later write starts new facts rather than extending it", async () => {
    await post("ci/build");
    await at(T0 + 90 * DAY);
    expect(await summaries()).toEqual([]);
    await post("other");
    expect((await summaries()).map((s) => s.name)).toEqual(["other"]);
  });

  it("is not extended by a write that lands before the prune job", async () => {
    await post("ci/build");
    await at(T0 + 90 * DAY + 1);
    await post("other");
    await at(T0 + 90 * DAY + 2);
    expect((await summaries()).map((s) => s.name)).toEqual(["other"]);
  });

  it("is not extended by an answered retry of a check start", async () => {
    expect(await start([{ name: "build", startKey: "run1/a1/j1" }])).toMatchObject([{ ok: true }]);
    await at(T0 + 10 * DAY);
    expect(await start([{ name: "build", startKey: "run1/a1/j1" }])).toEqual([
      { ok: true, attempt: 1, current: true },
    ]);
    const anchor = await inRepo(stub(), (r: RepoDO) =>
      r.git.context.storage.sql
        .exec<{ anchor_at: number }>("SELECT anchor_at FROM check_expiry WHERE sha = ?", sha)
        .one(),
    );
    expect(anchor).toEqual({ anchor_at: T0 });
  });
});

describe("a check start that failed", () => {
  it("leaves nothing behind that moves the anchor on an answered retry", async () => {
    expect(await start([{ name: "build", startKey: "run1/a1/j1" }])).toMatchObject([{ ok: true }]);
    await at(T0 + DAY);
    const failed = await inRepo(stub(), (r: RepoDO) => {
      const events = r.events as unknown as { emitToHooks: (...args: unknown[]) => unknown };
      const emit = events.emitToHooks;
      events.emitToHooks = () => {
        throw new Error("the hooks could not be told");
      };
      try {
        r.checks.startCheckAttempts(sha, [{ name: "lint", startKey: "run1/a1/j2" }]);
        return false;
      } catch {
        return true;
      } finally {
        events.emitToHooks = emit;
      }
    });
    expect(failed).toBe(true);
    await at(T0 + 2 * DAY);
    expect(await start([{ name: "build", startKey: "run1/a1/j1" }])).toEqual([
      { ok: true, attempt: 1, current: true },
    ]);
    const anchor = await inRepo(stub(), (r: RepoDO) =>
      r.git.context.storage.sql
        .exec<{ anchor_at: number }>("SELECT anchor_at FROM check_expiry WHERE sha = ?", sha)
        .one(),
    );
    expect(anchor).toEqual({ anchor_at: T0 });
  });
});

describe("a status's retention", () => {
  it("is read from a snapshot no older than the write window, though no notice came", async () => {
    expect(
      (
        await api("PUT", `${path}/actions/permissions/artifact-and-log-retention`, owner.token, {
          days: 20,
        })
      ).status,
    ).toBe(204);
    await post("lint");
    // Set straight in the account's object: no repository is told.
    expect(
      await env.ORG.getByName(owner.principalId).ciSetRetention(
        { principalId: owner.principalId },
        repo.id,
        12,
      ),
    ).toMatchObject({ ok: true });
    const other = await commitOn("main", "two\n");
    // The write window (60 seconds) passes.
    await inRepo(stub(), (r: RepoDO) => {
      r.git.context.storage.sql.exec("UPDATE acl_snapshot SET pulled_at = pulled_at - 61000");
    });
    await post("lint", other);
    const days = await inRepo(stub(), (r: RepoDO) =>
      r.git.context.storage.sql
        .exec<{ retention_days: number }>(
          "SELECT retention_days FROM check_expiry WHERE sha = ?",
          other,
        )
        .one(),
    );
    expect(days).toEqual({ retention_days: 12 });
  });
});

describe("a status's retention read for an owner", () => {
  it("comes from a snapshot pulled after the change's last wait", async () => {
    const put = async (days: number) =>
      expect(
        (
          await api("PUT", `${path}/actions/permissions/artifact-and-log-retention`, owner.token, {
            days,
          })
        ).status,
      ).toBe(204);
    await put(20);
    await post("lint");
    await inRepo(stub(), (r: RepoDO) => {
      // The snapshot is old enough to be pulled for the next write.
      r.git.context.storage.sql.exec("UPDATE acl_snapshot SET pulled_at = pulled_at - 61000");
      r.changeHooks.beforeChange = async (method) => {
        if (method !== "createStatus") return;
        delete r.changeHooks.beforeChange;
        // Changed while the write waits, with the repository told (as the API does).
        await env.ORG.getByName(owner.principalId).ciSetRetention(
          { principalId: owner.principalId },
          repo.id,
          12,
        );
        const version = await env.ORG.getByName(owner.principalId).aclVersion();
        await r.invalidateAcl(owner.principalId, 1, version);
      };
    });
    const other = await commitOn("main", "two\n");
    await post("lint", other);
    const days = await inRepo(stub(), (r: RepoDO) =>
      r.git.context.storage.sql
        .exec<{ retention_days: number }>(
          "SELECT retention_days FROM check_expiry WHERE sha = ?",
          other,
        )
        .one(),
    );
    expect(days).toEqual({ retention_days: 12 });
  });
});

describe("an open pull request's head", () => {
  async function headWithFacts() {
    expect(
      await pushRefs({ owner, repo, path, stub: stub() }, [
        { old: ZERO, new: sha, ref: "refs/heads/feature" },
      ]),
    ).toContain("ok refs/heads/feature");
    const head = await commitOn("feature", "feature\n");
    const number = await pull("feature");
    await post("lint", head);
    return { head, number };
  }

  it("keeps its facts past the retention while open, and they expire once it closes", async () => {
    const { head, number } = await headWithFacts();
    await prune(T0 + 200 * DAY);
    expect((await summaries(head)).map((s) => s.name)).toEqual(["lint"]);
    await at(T0 + 200 * DAY);
    await setPull(number, "closed");
    // Closing its last open pull request schedules the purge: the rows go, not only the reads.
    await prune(T0 + 200 * DAY);
    expect(await rowsOf(head)).toEqual({ statuses: 0, summaries: 0, attempts: 0 });
    expect(await summaries(head)).toEqual([]);
  });

  it("counts as open from when its row is made, not from a past run's completion", async () => {
    const { head } = await headWithFacts();
    await at(T0 + 20 * DAY);
    const row = await inRepo(stub(), (r: RepoDO) => {
      const sql = r.git.context.storage.sql;
      sql.exec("DELETE FROM check_expiry WHERE sha = ?", head);
      sql.exec(
        `INSERT INTO ci_runs (run_id, sha, workflow_path, created_at, state_seq, status)
         VALUES (?, ?, '.github/workflows/ci.yml', ?, 1, 'completed')`,
        newUlid(),
        head,
        T0,
      );
      r.git.context.storage.transactionSync(() =>
        r.checkExpiry.runReported(head, { completedAt: T0, days: 90, at: T0 }),
      );
      return sql
        .exec<{ anchor_at: number; open_since: number }>(
          "SELECT anchor_at, open_since FROM check_expiry WHERE sha = ?",
          head,
        )
        .one();
    });
    expect(row).toEqual({ anchor_at: T0, open_since: T0 + 20 * DAY });
  });

  it("must run its checks again when it comes back after its facts expired", async () => {
    const { head, number } = await headWithFacts();
    await at(T0 + 10 * DAY);
    await setPull(number, "closed");
    await at(T0 + 100 * DAY);
    await setPull(number, "open");
    await prune(T0 + 100 * DAY);
    expect(await summaries(head)).toEqual([]);
  });

  it("is evaluated again when a lower deployment value moves its deadline before it became open", async () => {
    const { head, number } = await headWithFacts();
    await at(T0 + 10 * DAY);
    await setPull(number, "closed");
    await at(T0 + 20 * DAY);
    await setPull(number, "open");
    expect(await inRepo(stub(), (r: RepoDO) => r.checkExpiry.slice(T0 + 90 * DAY))).toMatchObject({
      examined: 1,
      expired: 0,
    });
    await inRepo(stub(), (r: RepoDO) => {
      (r as unknown as { env: Record<string, unknown> }).env.FYRDEN_CI_RUN_RETENTION_DAYS = "10";
    });
    const slice = await inRepo(stub(), (r: RepoDO) => r.checkExpiry.slice(T0 + 90 * DAY));
    await inRepo(stub(), (r: RepoDO) => {
      (r as unknown as { env: Record<string, unknown> }).env.FYRDEN_CI_RUN_RETENTION_DAYS = "90";
    });
    expect(slice).toMatchObject({ expired: 1 });
    expect(await rowsOf(head)).toMatchObject({ summaries: 0 });
  });

  it("is evaluated again when a write moves its own deadline before it became open", async () => {
    const { head, number } = await headWithFacts();
    await at(T0 + 10 * DAY);
    await setPull(number, "closed");
    await at(T0 + 20 * DAY);
    await setPull(number, "open");
    // Open since day 20, before its day-90 deadline: kept, and evaluated no more.
    expect(await inRepo(stub(), (r: RepoDO) => r.checkExpiry.slice(T0 + 90 * DAY))).toMatchObject({
      examined: 1,
      expired: 0,
    });
    // A run that completed on day 10, kept 7 days: the deadline is now day 17, before it reopened.
    await inRepo(stub(), (r: RepoDO) =>
      r.git.context.storage.transactionSync(() => r.checkExpiry.touch(head, T0 + 10 * DAY, 7)),
    );
    const slice = await inRepo(stub(), (r: RepoDO) => r.checkExpiry.slice(T0 + 90 * DAY));
    expect(slice).toMatchObject({ expired: 1 });
  });

  it("is scheduled by a re-arm once a lower deployment value makes it due", async () => {
    const { head, number } = await headWithFacts();
    await at(T0 + 10 * DAY);
    await setPull(number, "closed");
    await at(T0 + 20 * DAY);
    await setPull(number, "open");
    await prune(T0 + 90 * DAY);
    expect((await summaries(head)).map((s) => s.name)).toEqual(["lint"]);
    const next = await inRepo(stub(), (r: RepoDO) => {
      (r as unknown as { env: Record<string, unknown> }).env.FYRDEN_CI_RUN_RETENTION_DAYS = "10";
      r.checkExpiry.rearm(T0 + 90 * DAY);
      return r.git.context.storage.sql
        .exec<{ next_run_at: number }>(
          "SELECT next_run_at FROM jobs WHERE kind = 'checks_prune' AND state = 'queued'",
        )
        .toArray();
    });
    expect(next.length).toBe(1);
    expect(next[0]?.next_run_at).toBeLessThanOrEqual(T0 + 90 * DAY);
    await prune(T0 + 90 * DAY);
    await inRepo(stub(), (r: RepoDO) => {
      (r as unknown as { env: Record<string, unknown> }).env.FYRDEN_CI_RUN_RETENTION_DAYS = "90";
    });
    expect(await rowsOf(head)).toEqual({ statuses: 0, summaries: 0, attempts: 0 });
  });

  it("keeps its facts when it comes back before they expired, and no exempt head re-arms the job", async () => {
    const { head, number } = await headWithFacts();
    await at(T0 + 10 * DAY);
    await setPull(number, "closed");
    await at(T0 + 20 * DAY);
    await setPull(number, "open");
    const slice = await inRepo(stub(), (r: RepoDO) => r.checkExpiry.slice(T0 + 200 * DAY));
    expect(slice).toMatchObject({ examined: 1, expired: 0 });
    expect((await summaries(head)).map((s) => s.name)).toEqual(["lint"]);
    const again = await inRepo(stub(), (r: RepoDO) => r.checkExpiry.slice(T0 + 200 * DAY));
    expect(again).toMatchObject({ examined: 0, expired: 0, nextAt: null });
  });
});

describe("runs on the commit", () => {
  const runRow = (runId: string, status: string | null, on = sha) =>
    inRepo(stub(), (r: RepoDO) => {
      r.git.context.storage.sql.exec(
        `INSERT INTO ci_runs (run_id, sha, workflow_path, created_at, state_seq, status)
         VALUES (?, ?, '.github/workflows/ci.yml', ?, 1, ?)
         ON CONFLICT (run_id) DO UPDATE SET status = excluded.status`,
        runId,
        on,
        T0,
        status,
      );
    });
  const reported = (completedAt: number | null, days: number) =>
    inRepo(stub(), (r: RepoDO) =>
      r.git.context.storage.transactionSync(() =>
        r.checkExpiry.runReported(sha, { completedAt, days, at: T0 }),
      ),
    );
  const expiryRow = () =>
    inRepo(stub(), (r: RepoDO) =>
      r.git.context.storage.sql
        .exec<{ anchor_at: number | null; retention_days: number; held: number }>(
          "SELECT anchor_at, retention_days, held FROM check_expiry WHERE sha = ?",
          sha,
        )
        .toArray(),
    );

  it("don't bring back a commit's facts by completing after their deadline", async () => {
    expect(
      await start([{ name: "build", startKey: "run1/a1/j1", retentionDays: 7 }]),
    ).toMatchObject([{ ok: true }]);
    await runRow(newUlid(), "completed");
    await at(T0 + 8 * DAY);
    await inRepo(stub(), (r: RepoDO) =>
      r.git.context.storage.transactionSync(() =>
        r.checkExpiry.runReported(sha, { completedAt: T0 + 8 * DAY, days: 30, at: T0 + 8 * DAY }),
      ),
    );
    expect(await summaries()).toEqual([]);
  });

  it("don't hold a commit's facts past their deadline by a re-run that starts after it", async () => {
    expect(
      await start([{ name: "build", startKey: "run1/a1/j1", retentionDays: 7 }]),
    ).toMatchObject([{ ok: true }]);
    await runRow(newUlid(), "in_progress");
    await at(T0 + 8 * DAY);
    await inRepo(stub(), (r: RepoDO) =>
      r.git.context.storage.transactionSync(() =>
        r.checkExpiry.runReported(sha, { completedAt: null, days: 7, at: T0 + 8 * DAY }),
      ),
    );
    expect(await summaries()).toEqual([]);
  });

  it("keep the later completion's anchor and days when an earlier one is reported last", async () => {
    const a = newUlid();
    const b = newUlid();
    await runRow(a, "in_progress");
    await runRow(b, "in_progress");
    await reported(null, 30);
    expect(await expiryRow()).toEqual([{ anchor_at: T0, retention_days: 30, held: 1 }]);
    await runRow(a, "completed");
    await reported(T0 + 20 * DAY, 30);
    expect(await expiryRow()).toEqual([{ anchor_at: T0 + 20 * DAY, retention_days: 30, held: 1 }]);
    await runRow(b, "completed");
    await reported(T0 + 10 * DAY, 7);
    expect(await expiryRow()).toEqual([{ anchor_at: T0 + 20 * DAY, retention_days: 30, held: 0 }]);
  });

  it("keep a hold taken while the commit's expired rows are still being deleted", async () => {
    for (let i = 0; i < 3; i++) await post(`ctx-${i}`);
    await inRepo(stub(), (r: RepoDO) =>
      r.checkExpiry.slice(T0 + 90 * DAY, { candidates: 10, rows: 1 }),
    );
    await runRow(newUlid(), "queued");
    await inRepo(stub(), (r: RepoDO) =>
      r.git.context.storage.transactionSync(() =>
        r.checkExpiry.runReported(sha, { completedAt: null, days: 30, at: T0 + 90 * DAY }),
      ),
    );
    await inRepo(stub(), (r: RepoDO) => {
      for (let i = 0; i < 10; i++) r.checkExpiry.slice(T0 + 90 * DAY, { candidates: 10, rows: 1 });
    });
    expect(await rowsOf()).toEqual({ statuses: 0, summaries: 0, attempts: 0 });
    expect((await expiryRow()).map((r) => r.held)).toEqual([1]);
  });

  it("leave no expiry row behind when a hold on facts that expired and were deleted ends", async () => {
    await post("lint");
    const runId = newUlid();
    await runRow(runId, "in_progress");
    await at(T0 + 90 * DAY);
    await inRepo(stub(), (r: RepoDO) =>
      r.git.context.storage.transactionSync(() =>
        r.checkExpiry.runReported(sha, { completedAt: null, days: 30, at: T0 + 90 * DAY }),
      ),
    );
    await prune(T0 + 90 * DAY);
    expect(await rowsOf()).toEqual({ statuses: 0, summaries: 0, attempts: 0 });
    expect((await expiryRow()).map((r) => r.held)).toEqual([1]);
    expect(await stub().forgetRun({ runId })).toEqual({ ok: true });
    expect(await expiryRow()).toEqual([]);
  });

  it("are asked again after a hold stood a day, and one that cannot answer is forgotten", async () => {
    await post("lint");
    const runId = newUlid();
    // Recorded as running, but no run object holds it (erased, as after a restore).
    await runRow(runId, "in_progress");
    await reported(null, 30);
    await prune(T0 + DAY - 1);
    expect((await expiryRow()).map((r) => r.held)).toEqual([1]);
    await prune(T0 + DAY);
    expect((await expiryRow()).map((r) => r.held)).toEqual([0]);
    const runs = await inRepo(stub(), (r: RepoDO) =>
      r.git.context.storage.sql.exec("SELECT 1 FROM ci_runs WHERE run_id = ?", runId).toArray(),
    );
    expect(runs).toEqual([]);
    await prune(T0 + 90 * DAY);
    expect(await summaries()).toEqual([]);
  });

  it("release a hold when its last incomplete run is forgotten, and schedule the prune job", async () => {
    await post("lint");
    const runId = newUlid();
    await runRow(runId, "in_progress");
    await reported(null, 30);
    expect((await expiryRow()).map((r) => r.held)).toEqual([1]);
    await inRepo(stub(), (r: RepoDO) => {
      r.git.context.storage.sql.exec("DELETE FROM jobs WHERE kind = 'checks_prune'");
    });
    expect(await stub().forgetRun({ runId })).toEqual({ ok: true });
    expect((await expiryRow()).map((r) => r.held)).toEqual([0]);
    await prune(T0 + 90 * DAY);
    expect(await rowsOf()).toEqual({ statuses: 0, summaries: 0, attempts: 0 });
    expect(await summaries()).toEqual([]);
  });
});

describe("the prune job's work", () => {
  it("is bounded with every candidate exempt, with many recent commits, and with one heavy commit", async () => {
    // Exempt: 300 commits on open heads, past retention; recent: 300 commits within it.
    await inRepo(stub(), (r: RepoDO) => {
      const sql = r.git.context.storage.sql;
      for (let i = 0; i < 300; i++) {
        const exempt = `${"e".repeat(30)}${String(i).padStart(10, "0")}`;
        const recent = `${"f".repeat(30)}${String(i).padStart(10, "0")}`;
        sql.exec(
          `INSERT INTO check_expiry (sha, anchor_at, retention_days, open_prs, open_since)
           VALUES (?, ?, 90, 1, ?)`,
          exempt,
          T0,
          T0,
        );
        sql.exec(
          "INSERT INTO check_expiry (sha, anchor_at, retention_days) VALUES (?, ?, 90)",
          recent,
          T0 + 100 * DAY,
        );
      }
    });
    const idle = await inRepo(stub(), (r: RepoDO) => r.checkExpiry.slice(T0 + 150 * DAY));
    expect(idle).toMatchObject({ examined: 0, expired: 0, deleted: 0 });
    expect(idle.read).toBeLessThanOrEqual(12);
    expect(idle.nextAt).toBe(T0 + 190 * DAY);
    // One commit at the limits: 10,000 statuses and 100,000 check attempts.
    const heavy = "a".repeat(40);
    await inRepo(stub(), (r: RepoDO) => {
      const sql = r.git.context.storage.sql;
      sql.exec(
        `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 10000)
         INSERT INTO commit_statuses (sha, context, context_key, state, creator_id, creator_root,
           created_at) SELECT ?, 'c' || (i % 1000), 'c' || (i % 1000), 'success', 'usr_x', 'usr_x', ?
         FROM n`,
        heavy,
        T0,
      );
      sql.exec(
        `WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < 99999)
         INSERT INTO check_attempts (sha, name_key, source, attempt, start_key)
         SELECT ?, 'k' || (i / 100), 'ci', (i % 100) + 1, 's' || i FROM n`,
        heavy,
      );
      sql.exec(
        "INSERT INTO check_expiry (sha, anchor_at, retention_days) VALUES (?, ?, 90)",
        heavy,
        T0,
      );
    });
    const slices = await inRepo(stub(), (r: RepoDO) => {
      const out = [];
      for (let i = 0; i < 100; i++) {
        const s = r.checkExpiry.slice(T0 + 150 * DAY);
        out.push(s);
        if (s.nextAt !== T0 + 150 * DAY) break;
      }
      return out;
    });
    expect(slices[0]).toMatchObject({ examined: 1, expired: 1 });
    expect(slices.reduce((n, s) => n + s.deleted, 0)).toBe(110_000);
    for (const s of slices) {
      expect(s.deleted).toBeLessThanOrEqual(2_000);
      // Linear in the page: each deleted row's own lookup and its index entries.
      expect(s.read).toBeLessThanOrEqual(8 * 2_000 + 50);
    }
    expect(slices.length).toBe(110_000 / 2_000 + 1);
    expect(await rowsOf(heavy)).toEqual({ statuses: 0, summaries: 0, attempts: 0 });
  });
});

describe("the purge's work with a newer generation on the commit", () => {
  it("reads what it deletes, not the commit's live rows", async () => {
    const heavy = "b".repeat(40);
    await inRepo(stub(), (r: RepoDO) => {
      const sql = r.git.context.storage.sql;
      sql.exec(
        `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 5000)
         INSERT INTO commit_statuses (sha, context, context_key, state, creator_id, creator_root,
           created_at, gen) SELECT ?, 'c' || (i % 1000), 'c' || (i % 1000), 'success', 'usr_x',
           'usr_x', ?, CASE WHEN i <= 10 THEN 0 ELSE 1 END FROM n`,
        heavy,
        T0,
      );
      sql.exec(
        `INSERT INTO check_expiry (sha, anchor_at, retention_days, gen, purge_gen)
         VALUES (?, ?, 90, 1, 0)`,
        heavy,
        T0 + 100 * DAY,
      );
    });
    const slice = await inRepo(stub(), (r: RepoDO) => r.checkExpiry.slice(T0 + 101 * DAY));
    expect(slice.deleted).toBe(10);
    expect(slice.read).toBeLessThanOrEqual(200);
    const byGen = await inRepo(stub(), (r: RepoDO) =>
      r.git.context.storage.sql
        .exec<{ gen: number; n: number }>(
          "SELECT gen, count(*) AS n FROM commit_statuses WHERE sha = ? GROUP BY gen ORDER BY gen",
          heavy,
        )
        .toArray(),
    );
    expect(byGen).toEqual([{ gen: 1, n: 4990 }]);
  });
});

describe("the purge's markers", () => {
  it("are finished a bounded number a slice, the rest by the next", async () => {
    await inRepo(stub(), (r: RepoDO) => {
      const sql = r.git.context.storage.sql;
      for (let i = 0; i < 300; i++)
        sql.exec(
          `INSERT INTO check_expiry (sha, anchor_at, retention_days, gen, purge_gen)
           VALUES (?, NULL, 90, 1, 0)`,
          `${"c".repeat(30)}${String(i).padStart(10, "0")}`,
        );
    });
    const left = () =>
      inRepo(
        stub(),
        (r: RepoDO) =>
          r.git.context.storage.sql
            .exec<{ n: number }>(
              "SELECT count(*) AS n FROM check_expiry WHERE purge_gen IS NOT NULL",
            )
            .one().n,
      );
    await post("lint");
    const now = T0 + 90 * DAY;
    const first = await inRepo(stub(), (r: RepoDO) => r.checkExpiry.slice(now));
    expect(first).toMatchObject({ expired: 1, nextAt: now });
    const afterFirst = await left();
    expect(301 - afterFirst).toBe(CHECKS_PRUNE_POLICY.markers);
    await inRepo(stub(), (r: RepoDO) => r.checkExpiry.slice(now));
    expect(afterFirst - (await left())).toBe(CHECKS_PRUNE_POLICY.markers);
  });
});

describe("the upgrade's backfill", () => {
  it("anchors each commit at its newest fact's own time, counts its open pull requests, and keeps a racing write's later anchor", async () => {
    const other = await commitOn("main", "two\n");
    const racing = await commitOn("main", "three\n");
    await post("lint");
    await at(T0 + 5 * DAY);
    await post("docs", other);
    await post("lint", racing);
    // As before the upgrade: no expiry rows; then a write lands while the backfill runs.
    await inRepo(stub(), (r: RepoDO) => {
      r.git.context.storage.sql.exec("DELETE FROM check_expiry WHERE sha IN (?, ?)", sha, other);
      r.git.context.storage.sql.exec(
        "UPDATE check_summaries SET updated_at = ? WHERE sha = ?",
        T0 + DAY,
        racing,
      );
      r.git.context.storage.sql.exec(
        "UPDATE check_expiry SET anchor_at = ? WHERE sha = ?",
        T0 + 9 * DAY,
        racing,
      );
    });
    const cursors = await inRepo(stub(), (r: RepoDO) => {
      const out: (string | null)[] = [];
      let cursor: string | null = "";
      while (cursor !== null) {
        const next: string | null = r.checkExpiry.backfill(cursor, T0, 1);
        if (next !== null && next <= cursor) throw new Error(`the cursor did not advance: ${next}`);
        if (out.length === 10) throw new Error("the backfill did not end within ten slices");
        out.push(next);
        cursor = next;
      }
      return out;
    });
    expect(cursors.at(-1)).toBeNull();
    const rows = await inRepo(stub(), (r: RepoDO) =>
      r.git.context.storage.sql
        .exec<{ sha: string; anchor_at: number; retention_days: number }>(
          "SELECT sha, anchor_at, retention_days FROM check_expiry",
        )
        .toArray(),
    );
    const anchor = (s: string) => rows.find((r) => r.sha === s)?.anchor_at;
    expect(anchor(sha)).toBe(T0);
    expect(anchor(other)).toBe(T0 + 5 * DAY);
    expect(anchor(racing)).toBe(T0 + 9 * DAY);
    expect(rows.every((r) => r.retention_days === 90)).toBe(true);
  });

  it("keeps a head opened before its deadline past it, and expires a closed pull request's head", async () => {
    expect(
      await pushRefs({ owner, repo, path, stub: stub() }, [
        { old: ZERO, new: sha, ref: "refs/heads/open" },
        { old: ZERO, new: sha, ref: "refs/heads/closed" },
      ]),
    ).toContain("ok refs/heads/closed");
    const open = await commitOn("open", "open\n");
    const closed = await commitOn("closed", "closed\n");
    await pull("open");
    const control = await pull("closed");
    await setPull(control, "closed");
    await post("lint", open);
    await post("lint", closed);
    await inRepo(stub(), (r: RepoDO) => {
      r.git.context.storage.sql.exec("DELETE FROM check_expiry WHERE sha IN (?, ?)", open, closed);
      r.checkExpiry.backfill("", T0 + DAY);
    });
    await prune(T0 + 100 * DAY);
    expect((await summaries(open)).map((s) => s.name)).toEqual(["lint"]);
    expect(await rowsOf(closed)).toEqual({ statuses: 0, summaries: 0, attempts: 0 });
  });

  it("moves a commit a run anchored since the upgrade to its older facts' later time", async () => {
    await at(T0 + 45 * DAY);
    await post("lint");
    await inRepo(stub(), (r: RepoDO) => {
      const sql = r.git.context.storage.sql;
      // As if the upgrade had come first: then a run that completed on day 0 reported.
      sql.exec("DELETE FROM check_expiry WHERE sha = ?", sha);
      r.checkExpiry.touch(sha, T0, 90);
      r.checkExpiry.backfill("", T0 + 50 * DAY);
    });
    const anchor = await inRepo(stub(), (r: RepoDO) =>
      r.git.context.storage.sql
        .exec<{ anchor_at: number }>("SELECT anchor_at FROM check_expiry WHERE sha = ?", sha)
        .one(),
    );
    expect(anchor).toEqual({ anchor_at: T0 + 45 * DAY });
    await prune(T0 + 100 * DAY);
    expect((await summaries()).map((s) => s.name)).toEqual(["lint"]);
  });

  it("anchors a commit by its older facts first when a run reports before the backfill reaches it", async () => {
    await at(T0 + 89 * DAY);
    await post("external");
    const runId = newUlid();
    await inRepo(stub(), (r: RepoDO) => {
      const sql = r.git.context.storage.sql;
      // As before the upgrade: the status has no expiry row.
      sql.exec("DELETE FROM check_expiry WHERE sha = ?", sha);
      sql.exec(
        `INSERT INTO ci_runs (run_id, sha, workflow_path, created_at, state_seq, status)
         VALUES (?, ?, '.github/workflows/ci.yml', ?, 1, 'completed')`,
        runId,
        sha,
        T0,
      );
    });
    await at(T0 + 91 * DAY);
    await inRepo(stub(), (r: RepoDO) =>
      r.git.context.storage.transactionSync(() =>
        r.checkExpiry.runReported(sha, { completedAt: T0, days: 90, at: T0 }),
      ),
    );
    await prune(T0 + 91 * DAY);
    await inRepo(stub(), (r: RepoDO) => r.checkExpiry.backfill("", T0 + 90 * DAY));
    expect((await summaries()).map((s) => s.name)).toEqual(["external"]);
  });

  it("expires a commit it hasn't reached once past its deadline, before a read or a write", async () => {
    await post("lint");
    const other = await commitOn("main", "two\n");
    await post("lint", other);
    // As before the upgrade: no expiry rows.
    await inRepo(stub(), (r: RepoDO) => r.git.context.storage.sql.exec("DELETE FROM check_expiry"));
    await at(T0 + 91 * DAY);
    expect(await summaries()).toEqual([]);
    await post("docs", other);
    expect((await summaries(other)).map((s) => s.name)).toEqual(["docs"]);
    await inRepo(stub(), (r: RepoDO) => r.checkExpiry.backfill("", T0));
    await prune(T0 + 100 * DAY);
    expect(await rowsOf()).toEqual({ statuses: 0, summaries: 0, attempts: 0 });
    expect(await rowsOf(other)).toEqual({ statuses: 1, summaries: 1, attempts: 0 });
  });

  it("expires a commit it hasn't reached before a run's report holds it", async () => {
    await post("external");
    await inRepo(stub(), (r: RepoDO) => {
      const sql = r.git.context.storage.sql;
      // As before the upgrade: the status has no expiry row; a re-run is under way.
      sql.exec("DELETE FROM check_expiry WHERE sha = ?", sha);
      sql.exec(
        `INSERT INTO ci_runs (run_id, sha, workflow_path, created_at, state_seq, status)
         VALUES (?, ?, '.github/workflows/ci.yml', ?, 1, 'in_progress')`,
        newUlid(),
        sha,
        T0,
      );
    });
    await at(T0 + 91 * DAY);
    await inRepo(stub(), (r: RepoDO) =>
      r.git.context.storage.transactionSync(() =>
        r.checkExpiry.runReported(sha, { completedAt: null, days: 90, at: T0 + 91 * DAY }),
      ),
    );
    expect(await summaries()).toEqual([]);
    const held = await inRepo(stub(), (r: RepoDO) =>
      r.git.context.storage.sql
        .exec<{ held: number }>("SELECT held FROM check_expiry WHERE sha = ?", sha)
        .toArray(),
    );
    expect(held).toEqual([{ held: 1 }]);
  });

  it("expires an overdue commit before an incomplete run on it holds it", async () => {
    await post("external");
    await inRepo(stub(), (r: RepoDO) => {
      const sql = r.git.context.storage.sql;
      sql.exec("DELETE FROM check_expiry WHERE sha = ?", sha);
      sql.exec(
        `INSERT INTO ci_runs (run_id, sha, workflow_path, created_at, state_seq, status)
         VALUES (?, ?, '.github/workflows/ci.yml', ?, 1, 'in_progress')`,
        newUlid(),
        sha,
        T0,
      );
    });
    await at(T0 + 91 * DAY);
    await inRepo(stub(), (r: RepoDO) => r.checkExpiry.backfill("", T0));
    const row = () =>
      inRepo(stub(), (r: RepoDO) =>
        r.git.context.storage.sql
          .exec<{ anchor_at: number | null; held: number; gen: number }>(
            "SELECT anchor_at, held, gen FROM check_expiry WHERE sha = ?",
            sha,
          )
          .toArray(),
      );
    expect(await row()).toEqual([{ anchor_at: null, held: 1, gen: 1 }]);
    expect(await summaries()).toEqual([]);
  });

  it("keeps the days of a write that anchored a commit at its newest fact's time", async () => {
    expect(
      await start([{ name: "build", startKey: "run1/a1/j1", retentionDays: 7 }]),
    ).toMatchObject([{ ok: true }]);
    await inRepo(stub(), (r: RepoDO) => r.checkExpiry.backfill("", T0));
    await prune(T0 + 7 * DAY);
    expect(await rowsOf()).toEqual({ statuses: 0, summaries: 0, attempts: 0 });
  });

  it("counts an open head's continuity from the upgrade, or its pull request's last change if later", async () => {
    expect(
      await pushRefs({ owner, repo, path, stub: stub() }, [
        { old: ZERO, new: sha, ref: "refs/heads/feature" },
      ]),
    ).toContain("ok refs/heads/feature");
    const head = await commitOn("feature", "feature\n");
    await post("lint", head);
    // Upgraded on day 80; the pull request opened on day 100, before the backfill reached it.
    await at(T0 + 100 * DAY);
    await pull("feature");
    await inRepo(stub(), (r: RepoDO) => {
      r.git.context.storage.sql.exec("DELETE FROM check_expiry WHERE sha = ?", head);
      r.checkExpiry.backfill("", T0 + 80 * DAY);
    });
    await prune(T0 + 100 * DAY);
    expect(await summaries(head)).toEqual([]);
  });

  it("runs once when an object is upgraded to the version that expires checks, not for a new one", async () => {
    const backfills = () =>
      inRepo(stub(), (r: RepoDO) =>
        r.git.context.storage.sql
          .exec<{ state: string }>("SELECT state FROM jobs WHERE kind = 'checks_backfill'")
          .toArray(),
      );
    expect(await backfills()).toEqual([]);
    await post("lint");
    // Back to the schema before: no expiry rows, no generations.
    await inRepo(stub(), (r: RepoDO) => {
      const sql = r.git.context.storage.sql;
      for (const trigger of ["insert", "update", "delete"])
        sql.exec(`DROP TRIGGER check_expiry_pull_${trigger}`);
      sql.exec("DROP TABLE check_expiry");
      sql.exec("DROP INDEX commit_statuses_gen");
      sql.exec("DROP INDEX check_attempts_gen");
      for (const table of ["commit_statuses", "check_summaries", "check_attempts"])
        sql.exec(`ALTER TABLE ${table} DROP COLUMN gen`);
      sql.exec("ALTER TABLE acl_snapshot DROP COLUMN ci_retention");
      sql.exec("DROP TABLE detach_intent");
      sql.exec("DROP TABLE detach_fence");
      sql.exec("DROP TABLE export_holds");
      sql.exec("DROP TABLE stack_lands");
      sql.exec("DROP TABLE stack_land_pulls");
      sql.exec("ALTER TABLE repo_meta DROP COLUMN visibility_gen");
      sql.exec("UPDATE _fyrden_schema_version SET version = 58");
    });
    await evictDurableObject(stub());
    expect(await backfills()).toEqual([{ state: "queued" }]);
    await inRepo(stub(), (r: RepoDO) => {
      r.git.context.storage.sql.exec(
        "UPDATE jobs SET next_run_at = 1 WHERE kind = 'checks_backfill'",
      );
    });
    await runDurableObjectAlarm(stub());
    expect(await backfills()).toEqual([{ state: "done" }]);
    const rows = await inRepo(stub(), (r: RepoDO) =>
      r.git.context.storage.sql
        .exec<{ sha: string; anchor_at: number }>("SELECT sha, anchor_at FROM check_expiry")
        .toArray(),
    );
    expect(rows).toEqual([{ sha, anchor_at: T0 }]);
  });
});
