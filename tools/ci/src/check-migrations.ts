// Fails when a pull request modifies, deletes or renames a D1 migration that
// already exists on its base branch, or adds one whose number is not above
// every number there. D1 records an applied migration by its
// file name in `d1_migrations` (verified:
// https://developers.cloudflare.com/d1/reference/migrations/), and wrangler
// skips every migration whose name is recorded without reading its SQL
// (verified: `getUnappliedMigrations` in wrangler 4.156.1,
// https://github.com/cloudflare/workers-sdk/blob/wrangler%404.156.1/packages/wrangler/src/d1/migrations/helpers.ts),
// so a change must be a new migration. Wrangler applies the unapplied ones by
// their leading number (verified: `compareMigrationPaths` in the same release,
// https://github.com/cloudflare/workers-sdk/blob/wrangler%404.156.1/packages/workers-utils/src/d1-migrations.ts),
// so a reused or lower number can run in one order on a deployed database and
// in another on a fresh one. Only the migration files
// (apps/api/migrations/<database>/...) are frozen; the expected schemas beside
// them (<database>.expected.sql) change with every new migration.
import { execFileSync } from "node:child_process";

const MIGRATIONS = "apps/api/migrations/";
const MIGRATION_FILE = /^apps\/api\/migrations\/([^/]+)\/([^/]+\.sql)$/;

export interface ChangedMigration {
  path: string;
  status: "modified" | "deleted";
}

export interface MisnumberedMigration {
  path: string;
  reason: string;
}

function git(args: string[], cwd: string): string[] {
  const out = execFileSync("git", args, { cwd, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  return out.split("\0").filter((f) => f !== "");
}

function pullRequestChanges(base: string, head: string, cwd: string) {
  const fields = git(
    [
      "diff",
      "--name-status",
      "--no-renames",
      "-z",
      "--end-of-options",
      `${base}...${head}`,
      "--",
      MIGRATIONS,
    ],
    cwd,
  );
  const changes: { path: string; status: string }[] = [];
  for (let i = 0; i + 1 < fields.length; i += 2)
    changes.push({ status: fields[i] as string, path: fields[i + 1] as string });
  return changes;
}

function parseMigration(path: string) {
  const [, database, name] = MIGRATION_FILE.exec(path) ?? [];
  if (!database || !name) return undefined;
  return { database, name, digits: /^\d+/.exec(name)?.[0] };
}

/**
 * The released migrations the pull request changed: everything it did since
 * it left the base branch (`base...head`), so migrations the base branch
 * gained since then are not counted. A rename is a deletion and an addition.
 */
export function changedMigrations(
  base: string,
  head: string,
  cwd = process.cwd(),
): ChangedMigration[] {
  const changed: ChangedMigration[] = [];
  for (const { path, status } of pullRequestChanges(base, head, cwd)) {
    // A file directly in apps/api/migrations/ is an expected schema, not a migration.
    if (status === "A" || !path.slice(MIGRATIONS.length).includes("/")) continue;
    changed.push({ path, status: status === "D" ? "deleted" : "modified" });
  }
  return changed;
}

/**
 * The migrations the pull request adds whose number is not above every number
 * in the same directory at the tip of `base`, or is used twice. Unlike
 * `changedMigrations` this counts what the base branch gained since the pull
 * request left it, so a stale branch is caught.
 */
export function misnumberedMigrations(
  base: string,
  head: string,
  cwd = process.cwd(),
): MisnumberedMigration[] {
  const highest = new Map<string, string>();
  const onBase = ["ls-tree", "-r", "--name-only", "-z", "--end-of-options", base, "--", MIGRATIONS];
  for (const path of git(onBase, cwd)) {
    const migration = parseMigration(path);
    if (!migration?.digits) continue;
    const { database, digits } = migration;
    if (Number(digits) > Number(highest.get(database) ?? -1)) highest.set(database, digits);
  }

  const misnumbered: MisnumberedMigration[] = [];
  const added = new Map<string, string>();
  for (const { path, status } of pullRequestChanges(base, head, cwd)) {
    const migration = status === "A" ? parseMigration(path) : undefined;
    if (!migration) continue;
    const { database, name, digits } = migration;
    if (!digits) {
      misnumbered.push({ path, reason: "its name does not start with a number" });
      continue;
    }
    const released = highest.get(database);
    const key = `${database}/${Number(digits)}`;
    const twin = added.get(key);
    if (released !== undefined && Number(digits) <= Number(released))
      misnumbered.push({
        path,
        reason: `${digits} is not above ${released}, the highest on the base branch`,
      });
    else if (twin) misnumbered.push({ path, reason: `${digits} is also the number of ${twin}` });
    else added.set(key, name);
  }
  return misnumbered;
}

if (import.meta.main) {
  const [base, head] = process.argv.slice(2);
  if (!base || !head) {
    console.error("usage: check-migrations.ts <base> <head>");
    process.exit(2);
  }
  const changed = changedMigrations(base, head);
  for (const c of changed) console.error(`${c.path} was ${c.status}`);
  if (changed.length > 0) {
    console.error(
      "\nA released migration never changes: databases that ran it never run its new text." +
        "\nKeep it as it is on the base branch and add the change as a new numbered migration.",
    );
  }
  const misnumbered = misnumberedMigrations(base, head);
  for (const m of misnumbered) console.error(`${m.path}: ${m.reason}`);
  if (misnumbered.length > 0) {
    console.error(
      "\nA new migration's number must be above every number in its directory on the base branch, and used once:" +
        "\notherwise deployed databases and fresh ones apply the migrations in different orders." +
        "\nUpdate the branch from its base, then renumber each file listed above to follow the highest number there.",
    );
  }
  if (changed.length > 0 || misnumbered.length > 0) process.exit(1);
  console.log("Migrations: no released migration changed, and every new number is above them.");
}
