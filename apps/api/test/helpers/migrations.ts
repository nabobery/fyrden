import type { D1Migration } from "cloudflare:test";

/**
 * Applies the migrations `db` has not recorded, as `applyD1Migrations` from
 * `cloudflare:test` does, with the same `d1_migrations` log, but in one batch
 * rather than one per migration.
 */
export async function applyMigrations(db: D1Database, migrations: D1Migration[]): Promise<void> {
  await db
    .prepare(
      `CREATE TABLE IF NOT EXISTS "d1_migrations" (
		id         INTEGER PRIMARY KEY AUTOINCREMENT,
		name       TEXT UNIQUE,
		applied_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP NOT NULL
	);`,
    )
    .run();
  const applied = new Set(
    (await db.prepare(`SELECT name FROM "d1_migrations";`).all<{ name: string }>()).results.map(
      (row) => row.name,
    ),
  );
  const record = db.prepare(`INSERT INTO "d1_migrations" (name) VALUES (?);`);
  const statements = migrations
    .filter((migration) => !applied.has(migration.name))
    .flatMap((migration) => [
      ...migration.queries.map((query) => db.prepare(query)),
      record.bind(migration.name),
    ]);
  if (statements.length > 0) await db.batch(statements);
}
