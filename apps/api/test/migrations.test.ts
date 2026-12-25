import { applyD1Migrations } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

async function contents(
  db: D1Database,
): Promise<{ schema: unknown[]; rows: Record<string, Record<string, unknown>[]> }> {
  const schema = (
    await db
      .prepare(
        "SELECT type, name, tbl_name, sql FROM sqlite_schema WHERE substr(name, 1, 4) <> '_cf_' ORDER BY type, name",
      )
      .all<{ type: string; name: string }>()
  ).results;
  const rows: Record<string, Record<string, unknown>[]> = {};
  for (const { type, name } of schema) {
    if (type !== "table") continue;
    const select =
      name === "d1_migrations"
        ? "SELECT id, name FROM d1_migrations ORDER BY id"
        : `SELECT * FROM "${name.replaceAll('"', '""')}"`;
    rows[name] = (await db.prepare(select).all<Record<string, unknown>>()).results;
  }
  return { schema, rows };
}

// Values the migrations make with randomblob() or unixepoch() are compared by type only.
type Generated = Readonly<
  Record<string, Readonly<Record<string, StringConstructor | NumberConstructor>>>
>;

const DIRECTORY_GENERATED: Generated = {
  live_budget_state: { incarnation: String, targets_incarnation: String },
  read_model_barriers: { since: Number },
};
const ORG_GENERATED: Generated = {};

describe("the test setup's migrations", () => {
  it.for([
    [
      "fyrden-directory",
      env.DIRECTORY,
      env.REFERENCE_DIRECTORY,
      env.DIRECTORY_MIGRATIONS,
      DIRECTORY_GENERATED,
    ],
    ["fyrden-org", env.ORG_READ, env.REFERENCE_ORG, env.ORG_MIGRATIONS, ORG_GENERATED],
  ] as const)(
    "leave %s as applyD1Migrations does",
    async ([, db, reference, migrations, generated]) => {
      expect(migrations.length).toBeGreaterThan(0);
      expect((await contents(reference)).schema).toEqual([]);
      await applyD1Migrations(reference, migrations);
      const expected = await contents(reference);
      expect(expected.rows.d1_migrations).toHaveLength(migrations.length);
      for (const [table, columns] of Object.entries(generated)) {
        const rows = expected.rows[table] ?? [];
        expect(rows).not.toHaveLength(0);
        for (const row of rows)
          for (const [column, type] of Object.entries(columns)) {
            expect(row[column]).toEqual(expect.any(type));
            row[column] = expect.any(type);
          }
      }
      expect(await contents(db)).toEqual(expected);
    },
  );

  it("copy fyrden-directory's budget incarnation to its targets incarnation", async () => {
    const budget = await env.DIRECTORY.prepare(
      "SELECT incarnation, targets_incarnation FROM live_budget_state",
    ).first<{ incarnation: string; targets_incarnation: string }>();
    expect(budget?.incarnation).toMatch(/^[0-9a-f]{32}$/);
    expect(budget?.targets_incarnation).toBe(budget?.incarnation);
  });
});
