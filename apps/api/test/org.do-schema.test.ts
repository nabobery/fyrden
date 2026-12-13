// The OrgDO schema: no drift from the committed snapshot, and an object
// last migrated by any released build reaches the same schema as a fresh one.
// (A released build before this schema had no tables at all: v0.) The latest
// version has a fixture too, written with its migration: expected.sql follows
// the code (`vitest -u` rewrites it), so only that frozen fixture catches an
// edit to a migration that may already have run somewhere.

import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { applyDoMigrations, dumpSchema } from "@fyrden/adapters-cloudflare/migrations";
import { uniqueId } from "@fyrden/testing";
import { describe, expect, it } from "vitest";
import { orgSchema } from "../src/do/schema/org.js";
import orgV0 from "./fixtures/do-schemas/OrgDO/v0.sql?raw";
import orgV5 from "./fixtures/do-schemas/OrgDO/v5.sql?raw";
import orgV6 from "./fixtures/do-schemas/OrgDO/v6.sql?raw";
import orgV7 from "./fixtures/do-schemas/OrgDO/v7.sql?raw";
import orgV8 from "./fixtures/do-schemas/OrgDO/v8.sql?raw";
import orgV9 from "./fixtures/do-schemas/OrgDO/v9.sql?raw";
import orgV10 from "./fixtures/do-schemas/OrgDO/v10.sql?raw";
import orgV11 from "./fixtures/do-schemas/OrgDO/v11.sql?raw";
import orgV12 from "./fixtures/do-schemas/OrgDO/v12.sql?raw";
import orgV13 from "./fixtures/do-schemas/OrgDO/v13.sql?raw";
import orgV14 from "./fixtures/do-schemas/OrgDO/v14.sql?raw";
import orgV15 from "./fixtures/do-schemas/OrgDO/v15.sql?raw";
import orgV16 from "./fixtures/do-schemas/OrgDO/v16.sql?raw";
import orgV17 from "./fixtures/do-schemas/OrgDO/v17.sql?raw";

const versions: Record<number, string> = {
  0: orgV0,
  5: orgV5,
  6: orgV6,
  7: orgV7,
  8: orgV8,
  9: orgV9,
  10: orgV10,
  11: orgV11,
  12: orgV12,
  13: orgV13,
  14: orgV14,
  15: orgV15,
  16: orgV16,
  17: orgV17,
};

describe("OrgDO schema", () => {
  it("matches the committed expected schema (no drift)", async () => {
    const stub = env.ORG.getByName(uniqueId("org"));
    const schema = await runInDurableObject(stub, (_, state) => dumpSchema(state.storage));
    await expect(schema).toMatchFileSnapshot("./fixtures/do-schemas/OrgDO/expected.sql");
  });

  it("has a frozen fixture of the latest version", () => {
    expect(Math.max(...Object.keys(versions).map(Number))).toBe(orgSchema.length);
  });

  for (const [version, sql] of Object.entries(versions)) {
    it(`migrates from released v${version} to the latest schema`, async () => {
      const stub = env.ORG.getByName(uniqueId("org"));
      const [fromFixture, fresh] = await runInDurableObject(stub, async (_, state) => {
        const fresh = dumpSchema(state.storage);
        await state.storage.deleteAll();
        if (sql.trim()) state.storage.sql.exec(sql);
        state.storage.sql.exec(
          "CREATE TABLE _fyrden_schema_version (id INTEGER PRIMARY KEY CHECK (id = 1), version INTEGER NOT NULL)",
        );
        state.storage.sql.exec("INSERT INTO _fyrden_schema_version VALUES (1, ?)", Number(version));
        applyDoMigrations(state.storage, orgSchema);
        return [dumpSchema(state.storage), fresh];
      });
      expect(fromFixture).toBe(fresh);
    });
  }

  it("counts each v16 export's repositories and leaves its existing files without an etag", async () => {
    const stub = env.ORG.getByName(uniqueId("org"));
    const migrated = await runInDurableObject(stub, async (_, state) => {
      await state.storage.deleteAll();
      const sql = state.storage.sql;
      applyDoMigrations(state.storage, orgSchema.slice(0, 16));
      sql.exec(`
        INSERT INTO exports (export_id, state, phase, deployment_id, created_at, updated_at)
          VALUES ('a', 'running', 'repos', 'test', 0, 0), ('b', 'published', 'finished', 'test', 0, 0);
        INSERT INTO export_repos (export_id, repo_id, phase, outcome) VALUES
          ('a', 'one', 'done', 'kept'), ('a', 'two', 'pending', NULL),
          ('b', 'one', 'excluded', 'excluded');
        INSERT INTO export_objects (export_id, object_key, repo_id) VALUES ('b', 'manifest.json', '');
      `);
      applyDoMigrations(state.storage, orgSchema);
      return {
        counts: sql
          .exec("SELECT repo_count, kept_count, excluded_count FROM exports ORDER BY export_id")
          .toArray(),
        etag: sql.exec("SELECT etag FROM export_objects").one().etag,
      };
    });
    expect(migrated).toEqual({
      counts: [
        { repo_count: 2, kept_count: 1, excluded_count: 0 },
        { repo_count: 1, kept_count: 0, excluded_count: 1 },
      ],
      etag: null,
    });
  });

  it("wakes a fresh object at the latest version", async () => {
    const stub = env.ORG.getByName(uniqueId("org"));
    const version = await runInDurableObject(
      stub,
      (_, state) =>
        state.storage.sql
          .exec<{ version: number }>("SELECT version FROM _fyrden_schema_version")
          .one().version,
    );
    expect(version).toBe(orgSchema.length);
  });
});
