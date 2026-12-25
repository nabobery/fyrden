import { env } from "cloudflare:workers";
import { applyMigrations } from "../helpers/migrations.ts";

// Applies the D1 migrations before each test file.
await applyMigrations(env.DIRECTORY, env.DIRECTORY_MIGRATIONS);
await applyMigrations(env.ORG_READ, env.ORG_MIGRATIONS);
