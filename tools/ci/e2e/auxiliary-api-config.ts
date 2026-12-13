import { copyFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join, relative, resolve } from "node:path";
import type { Unstable_RawConfig } from "wrangler";
import { parseJsonc } from "../../../packages/cli/src/jsonc.ts";

export interface AuxiliaryApiOptions {
  /** Resolved relative to the source config, even when the copy is elsewhere. */
  readonly main?: string;
  /** Variables set over the source's own. */
  readonly vars?: Readonly<Record<string, string>>;
  /** The limit every rate limit binding allows per period instead of its own. */
  readonly rateLimit?: number;
  /** Limits of named rate limit bindings, instead of their own (after `rateLimit`). */
  readonly rateLimits?: Readonly<Record<string, number>>;
}

export async function auxiliaryApiConfig(
  source: string,
  directory: string,
  envFile: string,
  { main, vars, rateLimit, rateLimits = {} }: AuxiliaryApiOptions = {},
): Promise<string> {
  const config = parseJsonc<Unstable_RawConfig>(await readFile(source, "utf8"));
  if (typeof config.main !== "string") throw new Error("The API config needs a main path.");
  const sourceDirectory = dirname(source);
  const relocated = (path: string) => relative(directory, resolve(sourceDirectory, path));
  await mkdir(directory);
  await copyFile(envFile, join(directory, ".dev.vars"));
  const path = join(directory, "wrangler.jsonc");
  await writeFile(
    path,
    JSON.stringify({
      ...config,
      analytics: undefined,
      main: relocated(main ?? config.main),
      ...(vars && { vars: { ...config.vars, ...vars } }),
      ratelimits: config.ratelimits?.map((binding) => {
        const limit = rateLimits[binding.name] ?? rateLimit;
        return limit === undefined ? binding : { ...binding, simple: { ...binding.simple, limit } };
      }),
      d1_databases: config.d1_databases?.map((database) => ({
        ...database,
        ...(database.migrations_dir && { migrations_dir: relocated(database.migrations_dir) }),
      })),
    }),
  );
  return path;
}
