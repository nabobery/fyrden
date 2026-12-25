import { env } from "cloudflare:workers";
import { applyMigrations } from "../helpers/migrations.ts";

await applyMigrations(env.DIRECTORY, env.DIRECTORY_MIGRATIONS);
await applyMigrations(env.ORG_READ, env.ORG_MIGRATIONS);
