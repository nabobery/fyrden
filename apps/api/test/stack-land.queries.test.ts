import { env } from "cloudflare:workers";
import { uniqueId } from "@fyrden/testing";
import { beforeEach, describe, expect, it } from "vitest";
import type { RepoDO } from "../src/do/RepoDO.js";
import { holdingSql, LANDABLE_SQL } from "../src/do/repo/stack-lands.js";
import { api, json, user, type Who } from "./helpers/api.js";
import { inRepo } from "./helpers/repo-git.js";

let owner: Who;
let repo: { id: string; name: string };
let path: string;

beforeEach(async () => {
  owner = await user();
  repo = (
    await json<{ id: string; name: string }>(
      api("POST", "/user/repos", owner.token, { name: uniqueId("r") }),
    )
  ).body;
  path = `/repos/${owner.handle}/${repo.name}`;
});

const ok = async <T>(request: Promise<Response>) => {
  const answer = await json<T>(request);
  expect(answer.status).toBeLessThan(300);
  return answer.body;
};

const plan = (sql: string, ...params: unknown[]) =>
  inRepo(env.REPO.getByName(repo.id), (r: RepoDO) =>
    r.git.context.storage.sql
      .exec<{ detail: string }>(`EXPLAIN QUERY PLAN ${sql}`, ...params)
      .toArray()
      .map((row) => row.detail),
  );

describe("stack land queries", () => {
  it("finds the land holding a pull request through an index", async () => {
    for (const active of [true, false]) {
      const details = await plan(holdingSql(active), 7);
      expect(details.filter((d) => d.startsWith("SCAN"))).toEqual([]);
    }
  });

  it("discovers a stack without reading the trunk's other pull requests", async () => {
    const base = (
      await ok<{ commit: { sha: string } }>(
        api("POST", `${path}/file-commits`, owner.token, {
          branch: "main",
          message: "base",
          changes: [{ path: "base.txt", content: "base\n" }],
        }),
      )
    ).commit.sha;
    await ok(api("POST", `${path}/git/refs`, owner.token, { ref: "refs/heads/a", sha: base }));
    await ok(
      api("POST", `${path}/file-commits`, owner.token, {
        branch: "a",
        message: "Add a",
        changes: [{ path: "a.txt", content: "a\n" }],
      }),
    );
    const { number } = await ok<{ number: number }>(
      api("POST", `${path}/pulls`, owner.token, { title: "a", head: "a", base: "main" }),
    );
    const read = await inRepo(env.REPO.getByName(repo.id), (r: RepoDO) => {
      const { sql } = r.git.context.storage;
      const columns = sql
        .exec<{ name: string }>("SELECT name FROM pragma_table_info('pull_requests')")
        .toArray()
        .map((c) => c.name);
      const copied = columns.map((c) =>
        c === "number" ? "1000 + n.value" : c === "head_ref" ? "'u' || n.value" : `p.${c}`,
      );
      sql.exec(
        `WITH RECURSIVE n(value) AS (SELECT 1 UNION ALL SELECT value + 1 FROM n WHERE value < 2000)
         INSERT INTO pull_requests (${columns.join(", ")})
         SELECT ${copied.join(", ")} FROM pull_requests p, n WHERE p.number = ?`,
        number,
      );
      const cursor = sql.exec(LANDABLE_SQL, number, 5_002);
      const rows = cursor.toArray();
      return { rows: rows.length, rowsRead: cursor.rowsRead };
    });
    const details = await plan(LANDABLE_SQL, number, 5_002);
    expect(details.filter((d) => /^SCAN (?!linked\b|gone\b|CONSTANT ROW)/.test(d))).toEqual([]);
    expect(details.filter((d) => /pull_requests_(head_repo|state|updated)\b/.test(d))).toEqual([]);
    expect(read.rows).toBe(1);
    expect(read.rowsRead).toBeLessThan(100);
  });
});
