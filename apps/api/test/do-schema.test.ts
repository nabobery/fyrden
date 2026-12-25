import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import {
  applyDoMigrations,
  type DoMigration,
  dumpSchema,
} from "@fyrden/adapters-cloudflare/migrations";
import { uniqueId } from "@fyrden/testing";
import { describe, expect, it } from "vitest";
import { OPEN_FROM_HEAD_REPO } from "../src/do/repo/pulls.js";
import { repoSchema } from "../src/do/schema/repo.js";
import repoV0 from "./fixtures/do-schemas/RepoDO/v0.sql?raw";
import repoV1 from "./fixtures/do-schemas/RepoDO/v1.sql?raw";
import repoV2 from "./fixtures/do-schemas/RepoDO/v2.sql?raw";
import repoV15 from "./fixtures/do-schemas/RepoDO/v15.sql?raw";
import repoV29 from "./fixtures/do-schemas/RepoDO/v29.sql?raw";
import repoV30 from "./fixtures/do-schemas/RepoDO/v30.sql?raw";
import repoV31 from "./fixtures/do-schemas/RepoDO/v31.sql?raw";
import repoV32 from "./fixtures/do-schemas/RepoDO/v32.sql?raw";
import repoV33 from "./fixtures/do-schemas/RepoDO/v33.sql?raw";
import repoV34 from "./fixtures/do-schemas/RepoDO/v34.sql?raw";
import repoV35 from "./fixtures/do-schemas/RepoDO/v35.sql?raw";
import repoV36 from "./fixtures/do-schemas/RepoDO/v36.sql?raw";
import repoV37 from "./fixtures/do-schemas/RepoDO/v37.sql?raw";
import repoV38 from "./fixtures/do-schemas/RepoDO/v38.sql?raw";
import repoV39 from "./fixtures/do-schemas/RepoDO/v39.sql?raw";
import repoV40 from "./fixtures/do-schemas/RepoDO/v40.sql?raw";
import repoV41 from "./fixtures/do-schemas/RepoDO/v41.sql?raw";
import repoV42 from "./fixtures/do-schemas/RepoDO/v42.sql?raw";
import repoV43 from "./fixtures/do-schemas/RepoDO/v43.sql?raw";
import repoV44 from "./fixtures/do-schemas/RepoDO/v44.sql?raw";
import repoV45 from "./fixtures/do-schemas/RepoDO/v45.sql?raw";
import repoV46 from "./fixtures/do-schemas/RepoDO/v46.sql?raw";
import repoV47 from "./fixtures/do-schemas/RepoDO/v47.sql?raw";
import repoV48 from "./fixtures/do-schemas/RepoDO/v48.sql?raw";
import repoV49 from "./fixtures/do-schemas/RepoDO/v49.sql?raw";
import repoV50 from "./fixtures/do-schemas/RepoDO/v50.sql?raw";
import repoV51 from "./fixtures/do-schemas/RepoDO/v51.sql?raw";
import repoV52 from "./fixtures/do-schemas/RepoDO/v52.sql?raw";
import repoV53 from "./fixtures/do-schemas/RepoDO/v53.sql?raw";
import repoV54 from "./fixtures/do-schemas/RepoDO/v54.sql?raw";
import repoV55 from "./fixtures/do-schemas/RepoDO/v55.sql?raw";
import repoV56 from "./fixtures/do-schemas/RepoDO/v56.sql?raw";
import repoV57 from "./fixtures/do-schemas/RepoDO/v57.sql?raw";
import repoV58 from "./fixtures/do-schemas/RepoDO/v58.sql?raw";
import repoV59 from "./fixtures/do-schemas/RepoDO/v59.sql?raw";
import repoV60 from "./fixtures/do-schemas/RepoDO/v60.sql?raw";
import repoV61 from "./fixtures/do-schemas/RepoDO/v61.sql?raw";
import repoV62 from "./fixtures/do-schemas/RepoDO/v62.sql?raw";
import repoV63 from "./fixtures/do-schemas/RepoDO/v63.sql?raw";
import repoV64 from "./fixtures/do-schemas/RepoDO/v64.sql?raw";

// One fixture per released schema version: an object last migrated by any
// released build must reach the same schema as a fresh one. The latest
// version has one too, written with its migration: expected.sql follows the
// code (`vitest -u` rewrites it), so only that frozen fixture catches an edit
// to a migration that may already have run somewhere. A new migration adds
// the fixture of its own version and keeps the one before.
const fixtures: Record<
  string,
  { schema: readonly DoMigration[]; versions: Record<number, string> }
> = {
  RepoDO: {
    schema: repoSchema,
    versions: {
      0: repoV0,
      1: repoV1,
      2: repoV2,
      15: repoV15,
      29: repoV29,
      30: repoV30,
      31: repoV31,
      32: repoV32,
      33: repoV33,
      34: repoV34,
      35: repoV35,
      36: repoV36,
      37: repoV37,
      38: repoV38,
      39: repoV39,
      40: repoV40,
      41: repoV41,
      42: repoV42,
      43: repoV43,
      44: repoV44,
      45: repoV45,
      46: repoV46,
      47: repoV47,
      48: repoV48,
      49: repoV49,
      50: repoV50,
      51: repoV51,
      52: repoV52,
      53: repoV53,
      54: repoV54,
      55: repoV55,
      56: repoV56,
      57: repoV57,
      58: repoV58,
      59: repoV59,
      60: repoV60,
      61: repoV61,
      62: repoV62,
      63: repoV63,
      64: repoV64,
    },
  },
};

describe("RepoDO schema", () => {
  it("matches the committed expected schema (no drift)", async () => {
    const stub = env.REPO.getByName(uniqueId("repo"));
    const schema = await runInDurableObject(stub, (_, state) => dumpSchema(state.storage));
    await expect(schema).toMatchFileSnapshot("./fixtures/do-schemas/RepoDO/expected.sql");
  });

  it("has a frozen fixture of the latest version", () => {
    const versions = Object.keys(fixtures.RepoDO?.versions ?? {}).map(Number);
    expect(Math.max(...versions)).toBe(repoSchema.length);
  });

  for (const [version, sql] of Object.entries(fixtures.RepoDO?.versions ?? {})) {
    it(`migrates from released v${version} to the latest schema`, async () => {
      const stub = env.REPO.getByName(uniqueId("repo"));
      const [fromFixture, fresh] = await runInDurableObject(stub, async (_, state) => {
        const fresh = dumpSchema(state.storage);
        await state.storage.deleteAll();
        if (sql.trim()) state.storage.sql.exec(sql);
        state.storage.sql.exec(
          "CREATE TABLE _fyrden_schema_version (id INTEGER PRIMARY KEY CHECK (id = 1), version INTEGER NOT NULL)",
        );
        state.storage.sql.exec("INSERT INTO _fyrden_schema_version VALUES (1, ?)", Number(version));
        applyDoMigrations(state.storage, repoSchema);
        return [dumpSchema(state.storage), fresh];
      });
      expect(fromFixture).toBe(fresh);
    });
  }

  it("keeps a v32 object's pull requests and comments, unlocked, and numbers issues after them", async () => {
    const stub = env.REPO.getByName(uniqueId("repo"));
    const after = await runInDurableObject(stub, async (_, state) => {
      const sql = state.storage.sql;
      await state.storage.deleteAll();
      sql.exec(repoV32);
      sql.exec(
        "CREATE TABLE _fyrden_schema_version (id INTEGER PRIMARY KEY CHECK (id = 1), version INTEGER NOT NULL)",
      );
      sql.exec("INSERT INTO _fyrden_schema_version VALUES (1, 32)");
      sql.exec(
        `INSERT INTO repo_meta (id, repo_id, org_id, epoch_gen, created_at, next_number)
         VALUES (1, 'rep_x', 'usr_a', 1, 1, 2)`,
      );
      sql.exec(
        `INSERT INTO pull_requests (number, title, state, draft, author_id, author_root, base_ref,
           base_sha, head_ref, head_sha, created_at, updated_at)
         VALUES (1, 'Change', 'open', 0, 'usr_a', 'usr_a', 'main', ?1, 'feature', ?1, 5, 6)`,
        "0".repeat(40),
      );
      sql.exec(
        `INSERT INTO comments (number, author_id, author_root, body, created_at, updated_at)
         VALUES (1, 'usr_a', 'usr_a', 'Kept', 7, 7)`,
      );
      applyDoMigrations(state.storage, repoSchema);
      return {
        pull: sql.exec("SELECT locked, lock_reason, title FROM pull_requests").toArray(),
        comment: sql.exec("SELECT number, body FROM comments").toArray(),
        next: sql.exec("SELECT next_number FROM repo_meta").one().next_number,
      };
    });
    expect(after).toEqual({
      pull: [{ locked: 0, lock_reason: null, title: "Change" }],
      comment: [{ number: 1, body: "Kept" }],
      next: 2,
    });
  });

  it("keeps a v33 object's issues and pull requests, with no milestone, labels counted from 1", async () => {
    const stub = env.REPO.getByName(uniqueId("repo"));
    const after = await runInDurableObject(stub, async (_, state) => {
      const sql = state.storage.sql;
      await state.storage.deleteAll();
      sql.exec(repoV33);
      sql.exec(
        "CREATE TABLE _fyrden_schema_version (id INTEGER PRIMARY KEY CHECK (id = 1), version INTEGER NOT NULL)",
      );
      sql.exec("INSERT INTO _fyrden_schema_version VALUES (1, 33)");
      sql.exec(
        `INSERT INTO repo_meta (id, repo_id, org_id, epoch_gen, created_at, next_number)
         VALUES (1, 'rep_x', 'usr_a', 1, 1, 3)`,
      );
      sql.exec(
        `INSERT INTO pull_requests (number, title, state, draft, author_id, author_root, base_ref,
           base_sha, head_ref, head_sha, created_at, updated_at)
         VALUES (1, 'Change', 'open', 0, 'usr_a', 'usr_a', 'main', ?1, 'feature', ?1, 5, 6)`,
        "0".repeat(40),
      );
      sql.exec(
        `INSERT INTO issues (number, title, state, author_id, author_root, created_at, updated_at)
         VALUES (2, 'Bug', 'open', 'usr_a', 'usr_a', 7, 7)`,
      );
      applyDoMigrations(state.storage, repoSchema);
      return {
        pull: sql.exec("SELECT title, milestone FROM pull_requests").toArray(),
        issue: sql.exec("SELECT title, milestone FROM issues").toArray(),
        meta: sql
          .exec("SELECT next_number, next_label_id, next_milestone FROM repo_meta")
          .toArray(),
      };
    });
    expect(after).toEqual({
      pull: [{ title: "Change", milestone: null }],
      issue: [{ title: "Bug", milestone: null }],
      meta: [{ next_number: 3, next_label_id: 1, next_milestone: 1 }],
    });
  });

  it("counts a v36 object's thread participants, and the next to join after the last", async () => {
    const stub = env.REPO.getByName(uniqueId("repo"));
    const after = await runInDurableObject(stub, async (_, state) => {
      const sql = state.storage.sql;
      await state.storage.deleteAll();
      sql.exec(repoV36);
      sql.exec(
        "CREATE TABLE _fyrden_schema_version (id INTEGER PRIMARY KEY CHECK (id = 1), version INTEGER NOT NULL)",
      );
      sql.exec("INSERT INTO _fyrden_schema_version VALUES (1, 36)");
      for (const [number, principal, joined] of [
        [1, "usr_a", 1],
        [1, "usr_b", 2],
        [1, "usr_c", 5],
        [2, "usr_a", 1],
      ] as const)
        sql.exec(
          `INSERT INTO feed_participants (number, principal, root, reason, joined_seq)
           VALUES (?1, ?2, ?2, 'commenter', ?3)`,
          number,
          principal,
          joined,
        );
      applyDoMigrations(state.storage, repoSchema);
      return sql
        .exec(
          "SELECT number, participants, next_seq, overflow FROM feed_participation ORDER BY number",
        )
        .toArray();
    });
    expect(after).toEqual([
      { number: 1, participants: 3, next_seq: 6, overflow: 0 },
      { number: 2, participants: 1, next_seq: 2, overflow: 0 },
    ]);
  });

  it("keeps a v39 object's review requests as asked by someone, each with an id the next ones follow", async () => {
    const stub = env.REPO.getByName(uniqueId("repo"));
    const after = await runInDurableObject(stub, async (_, state) => {
      const sql = state.storage.sql;
      await state.storage.deleteAll();
      sql.exec(repoV39);
      sql.exec(
        "CREATE TABLE _fyrden_schema_version (id INTEGER PRIMARY KEY CHECK (id = 1), version INTEGER NOT NULL)",
      );
      sql.exec("INSERT INTO _fyrden_schema_version VALUES (1, 39)");
      for (const [number, reviewer, root] of [
        [1, "usr_a", "usr_a"],
        [1, "agt_b", "usr_c"],
        [2, "usr_d", null],
      ] as const)
        sql.exec(
          `INSERT INTO review_requests (pr_number, reviewer_id, requested_by, requested_at,
             reviewer_root) VALUES (?, ?, 'usr_owner', 1000, ?)`,
          number,
          reviewer,
          root,
        );
      applyDoMigrations(state.storage, repoSchema);
      return {
        requests: sql
          .exec(
            `SELECT pr_number, reviewer_id, reviewer_root, requested_by, requested_at, reasons,
               request_id FROM review_requests ORDER BY pr_number, reviewer_id`,
          )
          .toArray(),
        next: sql.exec<{ n: number }>("SELECT next_id AS n FROM review_request_ids").one().n,
      };
    });
    const asked = (pr: number, reviewer: string, root: string | null) => ({
      pr_number: pr,
      reviewer_id: reviewer,
      reviewer_root: root,
      requested_by: "usr_owner",
      requested_at: 1000,
      reasons: 1,
      request_id: expect.any(Number),
    });
    expect(after.requests).toEqual([
      asked(1, "agt_b", "usr_c"),
      asked(1, "usr_a", "usr_a"),
      asked(2, "usr_d", null),
    ]);
    const ids = after.requests.map((r) => r.request_id as number);
    expect(new Set(ids).size).toBe(3);
    expect(after.next).toBeGreaterThan(Math.max(...ids));
  });

  it("keeps a v41 object's zip records being built, each as a chunk of its own, in order", async () => {
    const stub = env.REPO.getByName(uniqueId("repo"));
    const after = await runInDurableObject(stub, async (_, state) => {
      const sql = state.storage.sql;
      await state.storage.deleteAll();
      sql.exec(repoV41);
      sql.exec(
        "CREATE TABLE _fyrden_schema_version (id INTEGER PRIMARY KEY CHECK (id = 1), version INTEGER NOT NULL)",
      );
      sql.exec("INSERT INTO _fyrden_schema_version VALUES (1, 41)");
      for (const [run, seq, name] of [
        ["run_b", 0, "Yg=="],
        ["run_a", 1, "YS8x"],
        ["run_a", 0, "YS8="],
      ] as const)
        sql.exec(
          "INSERT INTO archive_zip_records (run_id, seq, record) VALUES (?, ?, ?)",
          run,
          seq,
          JSON.stringify({ name, offset: seq * 10 }),
        );
      applyDoMigrations(state.storage, repoSchema);
      return sql
        .exec("SELECT run_id, seq, records FROM archive_zip_chunks ORDER BY run_id, seq")
        .toArray();
    });
    expect(after.map((r) => ({ ...r, records: JSON.parse(r.records as string) }))).toEqual([
      { run_id: "run_a", seq: 0, records: [{ name: "YS8=", offset: 0 }] },
      { run_id: "run_a", seq: 1, records: [{ name: "YS8x", offset: 10 }] },
      { run_id: "run_b", seq: 0, records: [{ name: "Yg==", offset: 0 }] },
    ]);
  });

  it("finds a head repository's open pull requests through an index, in number order", async () => {
    const stub = env.REPO.getByName(uniqueId("repo"));
    const plan = await runInDurableObject(stub, (_, state) =>
      state.storage.sql
        .exec<{ detail: string }>(`EXPLAIN QUERY PLAN ${OPEN_FROM_HEAD_REPO}`, "r", 0, 20)
        .toArray()
        .map((r) => r.detail),
    );
    expect(plan).toEqual([expect.stringMatching(/USING INDEX pull_requests_head_repo /)]);
  });

  it("wakes a fresh object at the latest version", async () => {
    const stub = env.REPO.getByName(uniqueId("repo"));
    const version = await runInDurableObject(
      stub,
      (_, state) =>
        state.storage.sql
          .exec<{ version: number }>("SELECT version FROM _fyrden_schema_version")
          .one().version,
    );
    expect(version).toBe(repoSchema.length);
  });
});
