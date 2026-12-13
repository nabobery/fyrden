import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { expect, it } from "vitest";
import {
  unstable_getMiniflareWorkerOptions,
  unstable_getVarsForDev,
  unstable_readConfig,
} from "wrangler";
import { auxiliaryApiConfig } from "../e2e/auxiliary-api-config.js";

it("shares the API's local directory database with the run seam", () => {
  const root = resolve(import.meta.dirname, "../../..");
  const api = unstable_getMiniflareWorkerOptions(join(root, "apps/api/wrangler.jsonc"));
  const seam = unstable_getMiniflareWorkerOptions(
    join(root, "tools/ci/e2e/fixtures/run-seam/wrangler.jsonc"),
  );
  const directory = Reflect.get(api.workerOptions.d1Databases ?? {}, "DIRECTORY");
  expect(directory).toBeDefined();
  expect(Reflect.get(seam.workerOptions.d1Databases ?? {}, "DIRECTORY")).toEqual(directory);
});

it("loads generated auxiliary secrets despite a conflicting developer file and preserves source paths", async () => {
  const scratch = await mkdtemp(join(tmpdir(), "fyrden-aux-config-"));
  try {
    const sourceDirectory = join(scratch, "source");
    await mkdir(sourceDirectory);
    const source = join(sourceDirectory, "wrangler.jsonc");
    const original = JSON.stringify({
      name: "auxiliary-api",
      main: "worker.ts",
      compatibility_date: "2026-10-01",
      secrets: { required: ["BOOTSTRAP_SECRET"] },
      analytics: { binding: "ANALYTICS_SQL" },
      vars: { FYRDEN_CI_RUNNERS: "off", EXISTING: "kept" },
      d1_databases: [
        { binding: "DIRECTORY", database_name: "test-directory", migrations_dir: "migrations" },
      ],
    });
    await writeFile(source, original);
    await writeFile(
      join(sourceDirectory, "worker.ts"),
      "export default { fetch() { return new Response('ok'); } };\n",
    );
    await writeFile(join(sourceDirectory, "tsconfig.json"), "{}\n");
    await writeFile(join(sourceDirectory, ".dev.vars"), "BOOTSTRAP_SECRET=developer-value\n");
    const envFile = join(scratch, "test.env");
    await writeFile(envFile, "BOOTSTRAP_SECRET=generated-test-value\n");
    const path = await auxiliaryApiConfig(source, join(scratch, "isolated"), envFile, {
      vars: { FYRDEN_CI_RUNNERS: "on" },
    });
    const config = unstable_readConfig({ config: path }, { hideWarnings: true });
    const bindings = unstable_getVarsForDev(
      config.userConfigPath,
      undefined,
      config.vars,
      undefined,
      true,
      config.secrets,
    );
    expect(bindings.BOOTSTRAP_SECRET).toEqual({
      type: "secret_text",
      value: "generated-test-value",
    });
    expect(config.vars).toEqual({ FYRDEN_CI_RUNNERS: "on", EXISTING: "kept" });
    expect(config.main).toBe(join(sourceDirectory, "worker.ts"));
    expect(config.tsconfig).toBeUndefined();
    expect(config.analytics?.binding).toBeUndefined();
    expect(resolve(dirname(path), config.d1_databases[0]?.migrations_dir ?? "")).toBe(
      join(sourceDirectory, "migrations"),
    );
    expect(await readFile(source, "utf8")).toBe(original);
    expect(await readFile(join(sourceDirectory, ".dev.vars"), "utf8")).toBe(
      "BOOTSTRAP_SECRET=developer-value\n",
    );
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
});

it("raises every rate limit binding to the limit asked for, keeping its period", async () => {
  const scratch = await mkdtemp(join(tmpdir(), "fyrden-aux-config-"));
  try {
    const source = join(scratch, "wrangler.jsonc");
    await writeFile(
      source,
      JSON.stringify({
        name: "auxiliary-api",
        main: "worker.ts",
        ratelimits: [
          { name: "READ", namespace_id: "1", simple: { limit: 600, period: 60 } },
          { name: "AUTH", namespace_id: "2", simple: { limit: 6, period: 10 } },
        ],
      }),
    );
    const envFile = join(scratch, "test.env");
    await writeFile(envFile, "");
    const path = await auxiliaryApiConfig(source, join(scratch, "raised"), envFile, {
      main: "test/worker.ts",
      rateLimit: 1_000_000,
    });
    const written = JSON.parse(await readFile(path, "utf8")) as {
      main: string;
      ratelimits: { name: string; simple: { limit: number; period: number } }[];
    };
    expect(resolve(dirname(path), written.main)).toBe(join(scratch, "test/worker.ts"));
    expect(written.ratelimits).toEqual([
      { name: "READ", namespace_id: "1", simple: { limit: 1_000_000, period: 60 } },
      { name: "AUTH", namespace_id: "2", simple: { limit: 1_000_000, period: 10 } },
    ]);
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
});
