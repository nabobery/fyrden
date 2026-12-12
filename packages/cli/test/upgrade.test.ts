import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type DeployDeps, deploy } from "../src/commands/deploy.ts";
import {
  checkoutRelease,
  RELEASE_FILE,
  UpgradeRefused,
  upgrade,
  upgradeVerdict,
} from "../src/commands/upgrade.ts";
import { parseUpgradeArgs, runUpgrade } from "../src/index.ts";
import type { WranglerRunner } from "../src/wrangler.ts";
import { fakeWrangler } from "./fake-wrangler.ts";

const realRoot = resolve(import.meta.dirname, "../../..");
const ORIGIN = "https://fyrden-api.acct.workers.dev";
let repoRoot = "";

async function setRelease(text: string): Promise<void> {
  await writeFile(join(repoRoot, RELEASE_FILE), text);
}

beforeEach(async () => {
  repoRoot = await mkdtemp(join(tmpdir(), "fyrden-upgrade-"));
  await mkdir(join(repoRoot, "apps", "web"), { recursive: true });
  await mkdir(join(repoRoot, "packages", "api-contract", "src"), { recursive: true });
  await cp(join(realRoot, "apps/api/wrangler.jsonc"), join(repoRoot, "apps/api/wrangler.jsonc"));
  await cp(join(realRoot, "apps/web/wrangler.jsonc"), join(repoRoot, "apps/web/wrangler.jsonc"));
  await cp(join(realRoot, "apps/api/migrations"), join(repoRoot, "apps/api/migrations"), {
    recursive: true,
  });
  await setRelease("export const FYRDEN_RELEASE = 1;\n");
});
afterEach(() => rm(repoRoot, { recursive: true, force: true }));

function deployDeps(runner: WranglerRunner, overrides: Partial<DeployDeps> = {}): DeployDeps {
  return {
    repoRoot,
    plan: "paid",
    runner,
    buildWeb: async () => {},
    source: { commit: "0123abc", dirty: false },
    randomSecret: () => "s3cret-value",
    onSecretGenerated: () => {},
    log: () => {},
    fetch: async () => Response.json({ readModel: { protocol: 2 } }),
    ...overrides,
  };
}

function apiHealth(
  status: 200 | 503 | 429,
  release?: unknown,
  versionId?: unknown,
): Record<string, unknown> {
  const named = {
    ...(release !== undefined && { release }),
    ...(versionId !== undefined && { versionId }),
  };
  if (status === 429)
    return { ok: false, error: "rate_limited", ...named, readModel: { protocol: 2 } };
  const check = { ok: status === 200, ms: 3 };
  return {
    ok: status === 200,
    readModel: { protocol: 2 },
    checks: {
      d1: check,
      durableObject: check,
      r2: check,
      effects: { ok: true, ms: 1 },
      deletions: { ok: true, ms: 1 },
    },
    ...named,
    requestId: "req-1",
  };
}

interface Asked {
  url: string;
  init: RequestInit | undefined;
}

function healthz(
  status: number,
  body: unknown,
  headers: Record<string, string> = {},
  onAsk: () => void = () => {},
) {
  const asked: Asked[] = [];
  const fetcher = (async (input: string | URL | Request, init?: RequestInit) => {
    asked.push({ url: String(input), init });
    onAsk();
    const text = typeof body === "string" ? body : JSON.stringify(body);
    return new Response(text, {
      status,
      headers: { "Content-Type": "application/json", ...headers },
    });
  }) as typeof fetch;
  return { fetcher, asked };
}

async function withPath(name: string): Promise<string> {
  const root = join(repoRoot, name);
  await mkdir(root);
  for (const dir of ["apps", "packages"])
    await cp(join(repoRoot, dir), join(root, dir), { recursive: true });
  return root;
}

async function deployed() {
  const fake = fakeWrangler();
  await deploy(deployDeps(fake.runner));
  fake.calls.length = 0;
  fake.state.migrated.length = 0;
  return fake;
}

function upgradeDeps(
  fake: ReturnType<typeof fakeWrangler>,
  fetcher: typeof fetch,
  overrides: Partial<Parameters<typeof upgrade>[0]> = {},
) {
  const lines: string[] = [];
  let prepared = 0;
  const d: Parameters<typeof upgrade>[0] = {
    origin: ORIGIN,
    check: false,
    repoRoot,
    runner: fake.runner,
    fetch: fetcher,
    envAccountId: undefined,
    env: {},
    log: (l) => lines.push(l),
    prepareDeploy: async () => {
      prepared++;
      return deployDeps(fake.runner);
    },
    ...overrides,
  };
  return { d, lines, prepared: () => prepared };
}

const commands = (fake: ReturnType<typeof fakeWrangler>) =>
  fake.calls.map((c) => c.args.slice(0, 2).join(" "));

describe("upgrade order", () => {
  it.each([
    [0, 1, "upgrade"],
    [4, 5, "upgrade"],
    [5, 5, "resume"],
  ] as const)("deployed %i, checkout %i: %s", (deployedRelease, target, kind) => {
    expect(upgradeVerdict(deployedRelease, target)).toEqual({ kind });
  });

  it("refuses a skip, naming the release to install first", () => {
    const verdict = upgradeVerdict(3, 5);
    expect(verdict.kind).toBe("refuse");
    expect(verdict.kind === "refuse" && verdict.reason).toMatch(/install release 4 first/);
  });

  it("refuses a downgrade", () => {
    const verdict = upgradeVerdict(6, 5);
    expect(verdict.kind === "refuse" && verdict.reason).toMatch(/downgrade/);
  });
});

describe("the checkout's release", () => {
  it("reads a release written with CRLF line endings", async () => {
    await setRelease("/**\r\n * The release.\r\n */\r\nexport const FYRDEN_RELEASE = 4;\r\n");
    expect(await checkoutRelease(repoRoot)).toBe(4);
  });

  it("reads a release after its doc comment", async () => {
    await setRelease("/**\n * The release.\n */\nexport const FYRDEN_RELEASE = 7;\n");
    expect(await checkoutRelease(repoRoot)).toBe(7);
  });

  it("reads the real checkout's release file as data", async () => {
    const release = await checkoutRelease(realRoot);
    expect(Number.isSafeInteger(release) && release >= 1).toBe(true);
    const { FYRDEN_RELEASE } = await import("../../api-contract/src/release.ts");
    expect(release).toBe(FYRDEN_RELEASE);
  });

  it.each([
    ["an expression", "export const FYRDEN_RELEASE = 1 + 1;\n"],
    ["two declarations", "export const FYRDEN_RELEASE = 1;\nexport const FYRDEN_RELEASE = 2;\n"],
    ["none", "export const OTHER = 1;\n"],
    ["zero", "export const FYRDEN_RELEASE = 0;\n"],
    ["a leading zero", "export const FYRDEN_RELEASE = 01;\n"],
    [
      "a commented-out line beside a typed one",
      "/*\nexport const FYRDEN_RELEASE = 2;\n*/\nexport const FYRDEN_RELEASE: number = 3;\n",
    ],
    ["code after it", "export const FYRDEN_RELEASE = 2;\nconsole.log(1);\n"],
    [
      "code hidden between comments",
      "/**/\nexport const OTHER = 3;\n/* comment */\nexport const FYRDEN_RELEASE = 2;\n",
    ],
  ])("refuses %s", async (_, text) => {
    await setRelease(text);
    await expect(checkoutRelease(repoRoot)).rejects.toThrow(UpgradeRefused);
  });
});

describe("fyrden upgrade", () => {
  it("reads a missing release as 0 and upgrades it to 1 through the deploy", async () => {
    const fake = await deployed();
    const health = healthz(200, apiHealth(200));
    const { d, lines } = upgradeDeps(fake, health.fetcher);
    const result = await upgrade(d);
    expect(result).toMatchObject({ deployed: 0, target: 1, verdict: { kind: "upgrade" } });
    expect(fake.state.migrated).toEqual(["fyrden-directory", "fyrden-org"]);
    expect(lines.join("\n")).toContain("fyrden-api serves release 0");
    expect(lines.join("\n")).toContain("fyrden-web: release unknown");
  });

  it("upgrades N to N+1, checking before any migration", async () => {
    await setRelease("export const FYRDEN_RELEASE = 5;\n");
    const fake = await deployed();
    const { d } = upgradeDeps(fake, healthz(200, apiHealth(200, 4)).fetcher);
    await upgrade(d);
    const order = commands(fake);
    expect(order.indexOf("deployments status")).toBeGreaterThanOrEqual(0);
    expect(order.indexOf("deployments status")).toBeLessThan(order.indexOf("d1 migrations"));
    expect(fake.state.migrated).toEqual(["fyrden-directory", "fyrden-org"]);
  });

  it("asks the API's origin for /healthz once, without following a redirect, with a timeout", async () => {
    const fake = await deployed();
    const health = healthz(200, apiHealth(200, 1));
    await upgrade(upgradeDeps(fake, health.fetcher, { check: true }).d);
    expect(health.asked).toHaveLength(1);
    expect(health.asked[0]?.url).toBe(`${ORIGIN}/healthz`);
    expect(health.asked[0]?.init?.redirect).toBe("manual");
    expect(health.asked[0]?.init?.signal).toBeInstanceOf(AbortSignal);
  });

  it.each([
    [3, 5],
    [6, 5],
  ])("refuses deployed %i with checkout %i, before preparing or migrating", async (from, to) => {
    await setRelease(`export const FYRDEN_RELEASE = ${to};\n`);
    const fake = await deployed();
    const { d, prepared } = upgradeDeps(fake, healthz(200, apiHealth(200, from)).fetcher);
    await expect(upgrade(d)).rejects.toThrow(UpgradeRefused);
    expect(prepared()).toBe(0);
    expect(commands(fake)).toEqual(["whoami --json", "deployments status"]);
    expect(fake.state.migrated).toEqual([]);
  });

  it("resumes at the deployed release, finishing a deploy whose web step failed", async () => {
    const fake = fakeWrangler();
    await expect(
      deploy(
        deployDeps(fake.runner, {
          buildWeb: async () => {
            throw new Error("web build failed");
          },
        }),
      ),
    ).rejects.toThrow(/web build failed/);
    expect(fake.state.deployed).not.toContain("fyrden-web");
    const { d, lines } = upgradeDeps(fake, healthz(200, apiHealth(200, 1)).fetcher);
    const result = await upgrade(d);
    expect(result.verdict).toEqual({ kind: "resume" });
    expect(fake.state.deployed).toContain("fyrden-web");
    expect(lines.join("\n")).toMatch(/resum/);
  });

  it.each([503, 429] as const)("reads the release from a %i answer", async (status) => {
    const fake = await deployed();
    const { d } = upgradeDeps(fake, healthz(status, apiHealth(status, 1)).fetcher, {
      check: true,
    });
    await expect(upgrade(d)).resolves.toMatchObject({ deployed: 1, verdict: { kind: "resume" } });
  });

  it("refuses when the API cannot be reached, saying what to check", async () => {
    const fake = await deployed();
    const unreachable = (async () => {
      throw new TypeError("fetch failed");
    }) as typeof fetch;
    const { d, prepared } = upgradeDeps(fake, unreachable);
    await expect(upgrade(d)).rejects.toThrow(/could not read.*--url/s);
    expect(prepared()).toBe(0);
    expect(fake.state.migrated).toEqual([]);
  });

  const checksOf = (status: 200 | 503) => apiHealth(status).checks as Record<string, unknown>;
  const withoutCheck = (status: 200 | 503, name: string) => {
    const { [name]: _, ...checks } = checksOf(status);
    return { ...apiHealth(status), checks };
  };
  const webHealth = { ...apiHealth(200), binding: "ok" };
  const { checks: _, ...noChecks } = apiHealth(200) as { checks: unknown };
  it.each([
    ["a redirect", 302, {}, {}],
    ["a 404", 404, { error: "not_found" }, {}],
    ["HTML", 200, "<html>hello</html>", {}],
    ["fyrden-web's report", 200, webHealth, {}],
    ["fyrden-web's rate limit", 429, { ok: false, error: "rate_limited" }, {}],
    ["a healthy status with a failing report", 200, { ...apiHealth(200), ok: false }, {}],
    ["a degraded status with a passing report", 503, { ...apiHealth(503), ok: true }, {}],
    ["a report without its checks", 200, noChecks, {}],
    [
      "a report missing a storage check",
      200,
      { ...apiHealth(200), checks: { d1: { ok: true }, r2: { ok: true } } },
      {},
    ],
    [
      "a report whose check has no verdict",
      200,
      { ...apiHealth(200), checks: { d1: { ok: true }, durableObject: {}, r2: { ok: true } } },
      {},
    ],
    ["a partial proxy body", 503, { readModel: { protocol: 2 } }, {}],
    ["a healthy report missing its effects check", 200, withoutCheck(200, "effects"), {}],
    ["a degraded report missing its deletions check", 503, withoutCheck(503, "deletions"), {}],
    [
      "a report whose effects check has no verdict",
      200,
      { ...apiHealth(200), checks: { ...checksOf(200), effects: { ms: 1 } } },
      {},
    ],
    ["a fractional release", 200, apiHealth(200, 1.5), {}],
    ["a negative release", 200, apiHealth(200, -1), {}],
    ["a release as text", 200, apiHealth(200, "1"), {}],
    ["release 0 named outright", 200, apiHealth(200, 0), {}],
    ["a cached answer", 200, apiHealth(200, 1), { "cf-cache-status": "HIT" }],
    ["a stale cached answer", 200, apiHealth(200, 1), { "cf-cache-status": "STALE" }],
    ["an answer another cache stored", 200, apiHealth(200, 1), { age: "42" }],
    [
      "an answer another cache stored, even passed through Cloudflare's",
      200,
      apiHealth(200, 1),
      { "cf-cache-status": "DYNAMIC", age: "0" },
    ],
  ])("refuses %s", async (_, status, body, headers) => {
    const fake = await deployed();
    const { d, prepared } = upgradeDeps(fake, healthz(status, body, headers).fetcher);
    await expect(upgrade(d)).rejects.toThrow(UpgradeRefused);
    expect(prepared()).toBe(0);
    expect(fake.state.migrated).toEqual([]);
  });

  it("accepts an answer the cache passed through", async () => {
    const fake = await deployed();
    const health = healthz(200, apiHealth(200, 1), { "cf-cache-status": "DYNAMIC" });
    const { d } = upgradeDeps(fake, health.fetcher, { check: true });
    await expect(upgrade(d)).resolves.toMatchObject({ deployed: 1 });
  });

  const liveId = (fake: ReturnType<typeof fakeWrangler>) => fake.state.apiVersions.at(-1)?.id;

  it.each([false, true])(
    "refuses while /healthz answers from another version than the live one (check %s)",
    async (check) => {
      await setRelease("export const FYRDEN_RELEASE = 3;\n");
      const fake = await deployed();
      const other = "11111111-2222-4333-8444-555555555555";
      const { d, prepared } = upgradeDeps(fake, healthz(200, apiHealth(200, 2, other)).fetcher, {
        check,
      });
      const refusal = upgrade(d);
      await expect(refusal).rejects.toThrow(UpgradeRefused);
      await expect(refusal).rejects.toThrow(
        new RegExp(`${other}.*${liveId(fake)}.*every location.*wait.*rerun.*--url.*account`, "s"),
      );
      expect(prepared()).toBe(0);
      expect(commands(fake)).toEqual(["whoami --json", "deployments status"]);
      expect(fake.state.migrated).toEqual([]);
    },
  );

  it("refuses a version mismatch before judging the release order", async () => {
    await setRelease("export const FYRDEN_RELEASE = 5;\n");
    const fake = await deployed();
    const other = "11111111-2222-4333-8444-555555555555";
    const { d } = upgradeDeps(fake, healthz(200, apiHealth(200, 3, other)).fetcher);
    await expect(upgrade(d)).rejects.toThrow(/every location/);
  });

  it.each([200, 503, 429] as const)(
    "upgrades when a %i answer names the live version",
    async (status) => {
      await setRelease("export const FYRDEN_RELEASE = 5;\n");
      const fake = await deployed();
      const health = healthz(status, apiHealth(status, 4, liveId(fake)));
      const { d } = upgradeDeps(fake, health.fetcher);
      await expect(upgrade(d)).resolves.toMatchObject({ deployed: 4, target: 5 });
      expect(fake.state.migrated).toEqual(["fyrden-directory", "fyrden-org"]);
    },
  );

  it("matches the live version written in capitals", async () => {
    const fake = await deployed();
    expect(liveId(fake)).toMatch(/[a-f]/);
    const health = healthz(200, apiHealth(200, 1, liveId(fake)?.toUpperCase()));
    const { d } = upgradeDeps(fake, health.fetcher, { check: true });
    await expect(upgrade(d)).resolves.toMatchObject({ deployed: 1 });
  });

  it("accepts a report from before versions were named, without matching them", async () => {
    await setRelease("export const FYRDEN_RELEASE = 5;\n");
    const fake = await deployed();
    const { d } = upgradeDeps(fake, healthz(200, apiHealth(200, 4)).fetcher);
    await expect(upgrade(d)).resolves.toMatchObject({ deployed: 4, target: 5 });
  });

  it.each([200, 503, 429] as const)(
    "refuses a %i answer naming its version but no release",
    async (status) => {
      const fake = await deployed();
      const { release: _, ...body } = apiHealth(status, 1, liveId(fake));
      const { d, prepared } = upgradeDeps(fake, healthz(status, body).fetcher, { check: true });
      await expect(upgrade(d)).rejects.toThrow(/without fyrden-api's health report/);
      expect(prepared()).toBe(0);
    },
  );

  it("refuses a report naming its version and release 0, which only reports before releases mean", async () => {
    const fake = await deployed();
    const { d, prepared } = upgradeDeps(
      fake,
      healthz(200, apiHealth(200, 0, liveId(fake))).fetcher,
    );
    await expect(upgrade(d)).rejects.toThrow(/names release 0: not a release/);
    expect(prepared()).toBe(0);
  });

  it("does not take a report naming its version but no release or read model for a legacy one", async () => {
    const fake = await deployed();
    const { release: _, readModel: __, ...body } = apiHealth(200, 1, liveId(fake));
    const { d } = upgradeDeps(fake, healthz(200, body).fetcher);
    const refusal = upgrade(d);
    await expect(refusal).rejects.toThrow(/without fyrden-api's health report/);
    await expect(refusal).rejects.not.toThrow(/before 2026-11-01/);
  });

  it.each([
    ["null", null],
    ["empty", ""],
    ["a number", 42],
    ["not a version id", "ver-1"],
    ["a version id with spaces around it", " 00000000-0000-4000-8000-000000000001 "],
  ])("refuses a version id that is %s, before preparing", async (_, versionId) => {
    const fake = await deployed();
    const { d, prepared } = upgradeDeps(fake, healthz(200, apiHealth(200, 1, versionId)).fetcher);
    await expect(upgrade(d)).rejects.toThrow(/names version .*not a Worker version id/);
    expect(prepared()).toBe(0);
    expect(fake.state.migrated).toEqual([]);
  });

  it("refuses while two versions share fyrden-api's traffic", async () => {
    const fake = await deployed();
    await deploy(deployDeps(fake.runner));
    fake.state.deploymentsStatus = "split";
    const { d, prepared } = upgradeDeps(fake, healthz(200, apiHealth(200, 0)).fetcher);
    await expect(upgrade(d)).rejects.toThrow(/2 versions/);
    expect(prepared()).toBe(0);
  });

  it("refuses while a second version stays in the deployment at 0%", async () => {
    const fake = await deployed();
    await deploy(deployDeps(fake.runner));
    fake.state.deploymentsStatus = "idle";
    const { d, prepared } = upgradeDeps(fake, healthz(200, apiHealth(200, 0)).fetcher);
    await expect(upgrade(d)).rejects.toThrow(/2 versions are in fyrden-api's deployment/);
    expect(prepared()).toBe(0);
  });

  it("asks wrangler about the Worker through the config it checked", async () => {
    const fake = await deployed();
    const { d } = upgradeDeps(fake, healthz(200, apiHealth(200, 1)).fetcher, { check: true });
    await upgrade(d);
    const status = fake.calls.find((c) => c.args[0] === "deployments");
    expect(status?.args).toEqual([
      "deployments",
      "status",
      "--name",
      "fyrden-api",
      "--json",
      "-c",
      join(repoRoot, "apps/api/wrangler.jsonc"),
    ]);
    expect(status?.account).toBe("acct-1");
  });

  it.each([
    ["no versions field", "{}"],
    ["versions that are not a list", JSON.stringify({ versions: {} })],
    ["null", "null"],
    ["an empty list of versions", JSON.stringify({ versions: [] })],
    ["a version without its id", JSON.stringify({ versions: [{ percentage: 100 }] })],
  ])("refuses a deployment status with %s, without install advice", async (_, stdout) => {
    const fake = await deployed();
    const runner: WranglerRunner = {
      run: (args, options) =>
        args[0] === "deployments"
          ? Promise.resolve({ code: 0, stdout, stderr: "" })
          : fake.runner.run(args, options),
    };
    const { d } = upgradeDeps(fake, healthz(200, apiHealth(200)).fetcher, { runner });
    const refused = upgrade(d);
    await expect(refused).rejects.toThrow(UpgradeRefused);
    await expect(refused).rejects.not.toThrow(/fyrden deploy/);
  });

  it("gives install advice only for wrangler's answer about this Worker", async () => {
    const fake = await deployed();
    const runner: WranglerRunner = {
      run: (args, options) =>
        args[0] === "deployments"
          ? Promise.resolve({
              code: 1,
              stdout: "",
              stderr: 'Invalid config value "no deployments": expected a string',
            })
          : fake.runner.run(args, options),
    };
    const { d } = upgradeDeps(fake, healthz(200, apiHealth(200)).fetcher, { runner });
    const refused = upgrade(d);
    await expect(refused).rejects.toThrow(/Invalid config value/);
    await expect(refused).rejects.not.toThrow(/install with fyrden deploy/);
  });

  it("gives install advice only for wrangler's own answer, not a path that says it", async () => {
    const fake = await deployed();
    const runner: WranglerRunner = {
      run: (args, options) =>
        args[0] === "deployments"
          ? Promise.resolve({ code: 1, stdout: "", stderr: "Authentication error [code: 10000]" })
          : fake.runner.run(args, options),
    };
    const { d } = upgradeDeps(fake, healthz(200, apiHealth(200)).fetcher, {
      runner,
      repoRoot: await withPath("no deployments here"),
    });
    await expect(upgrade(d)).rejects.toThrow(/code: 10000/);
    await expect(upgrade(d)).rejects.not.toThrow(/install with fyrden deploy/);
  });

  it("sends a first install to fyrden deploy", async () => {
    const fake = fakeWrangler();
    const health = healthz(200, apiHealth(200));
    const { d } = upgradeDeps(fake, health.fetcher);
    await expect(upgrade(d)).rejects.toThrow(/fyrden deploy/);
    expect(health.asked).toEqual([]);
  });

  it("refuses when wrangler cannot say what is deployed", async () => {
    const fake = await deployed();
    fake.state.deploymentsStatus = "fail";
    const { d } = upgradeDeps(fake, healthz(200, apiHealth(200)).fetcher);
    await expect(upgrade(d)).rejects.toThrow(/code: 10013/);
  });

  it("refuses a Worker config naming another account before preparing the deploy", async () => {
    const fake = await deployed();
    const webConfig = join(repoRoot, "apps/web/wrangler.jsonc");
    const text = await readFile(webConfig, "utf8");
    const afterBrace = text.indexOf("{") + 1;
    await writeFile(
      webConfig,
      `${text.slice(0, afterBrace)}\n  "account_id": "acct-other",${text.slice(afterBrace)}`,
    );
    const { d, prepared } = upgradeDeps(fake, healthz(200, apiHealth(200)).fetcher);
    await expect(upgrade(d)).rejects.toThrow(/acct-other/);
    expect(prepared()).toBe(0);
  });

  it("deploys to the account it checked, even if the login changes meanwhile", async () => {
    const fake = await deployed();
    const health = healthz(200, apiHealth(200), {}, () => {
      fake.state.accounts = [{ id: "acct-2", name: "Other account" }];
    });
    const { d } = upgradeDeps(fake, health.fetcher);
    await expect(upgrade(d)).rejects.toThrow(/acct-1 is not an account/);
    expect(fake.state.migrated).toEqual([]);
    expect(fake.calls.filter((c) => c.account === "acct-2")).toEqual([]);
  });

  it("refuses a wrangler environment chosen by CLOUDFLARE_ENV", async () => {
    const fake = await deployed();
    const { d } = upgradeDeps(fake, healthz(200, apiHealth(200)).fetcher, {
      env: { CLOUDFLARE_ENV: "staging" },
    });
    await expect(upgrade(d)).rejects.toThrow(/CLOUDFLARE_ENV/);
    expect(fake.calls).toEqual([]);
  });

  it.each([
    [".env", "CLOUDFLARE_ENV=staging"],
    ["apps/api/.env.local", "export CLOUDFLARE_ENV=staging"],
    ["apps/api/.env", "CLOUDFLARE_ENV: staging"],
    ["apps/web/.env", "CLOUDFLARE_ENV=staging"],
    ["apps/web/.env.production", "CLOUDFLARE_ENV=staging"],
    ["apps/web/.env.production.local", "  CLOUDFLARE_ENV = staging"],
    ["apps/api/.ENV", "CLOUDFLARE_ENV=staging"],
    ["apps/web/.env", "CLOUDFLARE_VITE_WRANGLER_CONFIG_PATH=./other.jsonc"],
    ["apps/web/.env.production", "CLOUDFLARE_VITE_WRANGLER_\rCONFIG_PATH=./other.jsonc"],
    ["apps/api/.env", "cloudflare_env=staging"],
  ])("refuses a wrangler environment chosen in %s", async (file, line) => {
    await writeFile(join(repoRoot, file), `FOO=1\n${line}\n`);
    const fake = await deployed();
    const { d } = upgradeDeps(fake, healthz(200, apiHealth(200)).fetcher);
    await expect(upgrade(d)).rejects.toThrow(/CLOUDFLARE_(ENV|VITE_WRANGLER_CONFIG_PATH)/i);
    expect(fake.calls).toEqual([]);
  });

  it("refuses wrangler's CI override when it is set but empty", async () => {
    const fake = await deployed();
    const { d } = upgradeDeps(fake, healthz(200, apiHealth(200)).fetcher, {
      env: { WRANGLER_CI_OVERRIDE_NAME: "" },
    });
    await expect(upgrade(d)).rejects.toThrow(/WRANGLER_CI_OVERRIDE_NAME/);
    expect(fake.calls).toEqual([]);
  });

  it("refuses a Worker name that wrangler's CI override would deploy to instead", async () => {
    const fake = await deployed();
    const { d } = upgradeDeps(fake, healthz(200, apiHealth(200)).fetcher, {
      env: { WRANGLER_CI_OVERRIDE_NAME: "other-worker" },
    });
    await expect(upgrade(d)).rejects.toThrow(/WRANGLER_CI_OVERRIDE_NAME/);
    expect(fake.calls).toEqual([]);
  });

  it("refuses a Worker name override set in a .env file", async () => {
    await writeFile(join(repoRoot, "apps/api/.env"), "WRANGLER_CI_OVERRIDE_NAME=other-worker\n");
    const fake = await deployed();
    const { d } = upgradeDeps(fake, healthz(200, apiHealth(200)).fetcher);
    await expect(upgrade(d)).rejects.toThrow(/apps\/api\/\.env sets WRANGLER_CI_OVERRIDE_NAME/);
    expect(fake.calls).toEqual([]);
  });

  it("refuses a web build pointed at another wrangler config", async () => {
    const fake = await deployed();
    const { d } = upgradeDeps(fake, healthz(200, apiHealth(200)).fetcher, {
      env: { CLOUDFLARE_VITE_WRANGLER_CONFIG_PATH: "./other.jsonc" },
    });
    await expect(upgrade(d)).rejects.toThrow(/CLOUDFLARE_VITE_WRANGLER_CONFIG_PATH/);
    expect(fake.calls).toEqual([]);
  });

  it("refuses when the checkout's release changes before the deploy starts", async () => {
    const fake = await deployed();
    const { d } = upgradeDeps(fake, healthz(200, apiHealth(200)).fetcher, {
      prepareDeploy: async () => {
        await setRelease("export const FYRDEN_RELEASE = 2;\n");
        return deployDeps(fake.runner);
      },
    });
    await expect(upgrade(d)).rejects.toThrow(/changed/);
    expect(fake.state.migrated).toEqual([]);
  });

  it("refuses an answer whose body cannot be read, without suggesting a plain deploy", async () => {
    const fake = await deployed();
    const broken = (async () =>
      new Response(
        new ReadableStream({
          start(controller) {
            controller.error(new Error("body timed out"));
          },
        }),
        { status: 200 },
      )) as typeof fetch;
    const { d } = upgradeDeps(fake, broken);
    const refused = upgrade(d);
    await expect(refused).rejects.toThrow(/body timed out/);
    await expect(refused).rejects.not.toThrow(/fyrden deploy/);
  });

  it.each([
    ["a report naming a release but no read model", 200, { release: 1 }],
    ["a rate-limit answer with storage checks", 429, { ok: false }],
  ])("does not suggest a plain deploy for %s", async (_, status, extra) => {
    const fake = await deployed();
    const { readModel: _r, ...report } = apiHealth(200) as { readModel: unknown };
    const { d } = upgradeDeps(fake, healthz(status, { ...report, ...extra }).fetcher);
    const refused = upgrade(d);
    await expect(refused).rejects.toThrow(UpgradeRefused);
    await expect(refused).rejects.not.toThrow(/fyrden deploy/);
  });

  it("suggests a plain deploy for a health report from before releases and read models", async () => {
    const fake = await deployed();
    const {
      readModel: _,
      checks,
      ...report
    } = apiHealth(200) as {
      readModel: unknown;
      checks: Record<string, unknown>;
    };
    const legacy = {
      ...report,
      checks: { d1: checks.d1, durableObject: checks.durableObject, r2: checks.r2 },
    };
    const { d } = upgradeDeps(fake, healthz(200, legacy).fetcher);
    await expect(upgrade(d)).rejects.toThrow(/before 2026-11-01.*fyrden deploy/s);
  });

  it("with --check reports and changes nothing", async () => {
    const fake = await deployed();
    const { d, lines, prepared } = upgradeDeps(fake, healthz(200, apiHealth(200)).fetcher, {
      check: true,
    });
    await expect(upgrade(d)).resolves.toMatchObject({ verdict: { kind: "upgrade" } });
    expect(prepared()).toBe(0);
    expect(commands(fake)).toEqual(["whoami --json", "deployments status"]);
    expect(lines.join("\n")).toMatch(/fyrden-api serves release 0.*checkout is release 1/s);
  });
});

describe("fyrden upgrade from the command line", () => {
  function io(fake: ReturnType<typeof fakeWrangler>, fetcher: typeof fetch) {
    const lines: string[] = [];
    const errors: string[] = [];
    const opened = { count: 0 };
    const deployIo = {
      repoRoot,
      runner: fake.runner,
      fetch: fetcher,
      env: {},
      log: (l: string) => lines.push(l),
      buildWeb: async () => {},
      readSource: async () => ({ commit: "0123abc", dirty: false }),
    };
    return {
      opened,
      io: {
        error: (l: string) => errors.push(l),
        open: () => {
          opened.count++;
          return deployIo;
        },
      },
      lines,
      errors,
    };
  }

  const missingSecrets = () => join(repoRoot, "no-such-secrets.json");
  const emailFlags = () => [
    "--email",
    "resend",
    "--email-from",
    "Fyrden <bot@example.com>",
    "--email-secrets-file",
    missingSecrets(),
    "--email-sending",
    "on",
  ];

  it("checks without reading the email secrets or calling the provider", async () => {
    const fake = await deployed();
    const health = healthz(200, apiHealth(200));
    const run = io(fake, health.fetcher);
    const code = await runUpgrade(["--url", ORIGIN, "--check", ...emailFlags()], run.io);
    expect(code).toBe(0);
    expect(health.asked.map((a) => a.url)).toEqual([`${ORIGIN}/healthz`]);
    expect(commands(fake)).toEqual(["whoami --json", "deployments status"]);
  });

  it("refuses an out-of-order upgrade before reading the email secrets", async () => {
    await setRelease("export const FYRDEN_RELEASE = 3;\n");
    const fake = await deployed();
    const health = healthz(200, apiHealth(200, 1));
    const run = io(fake, health.fetcher);
    await expect(runUpgrade(["--url", ORIGIN, ...emailFlags()], run.io)).rejects.toThrow(
      /install release 2 first/,
    );
    expect(health.asked).toHaveLength(1);
    expect(fake.state.migrated).toEqual([]);
  });

  it("refuses a short bootstrap preset after checking the upgrade and before deploying", async () => {
    const fake = await deployed();
    const run = io(fake, healthz(200, apiHealth(200)).fetcher);
    const cli = {
      ...run.io,
      open: () => ({ ...run.io.open(), env: { FYRDEN_BOOTSTRAP_SECRET: "a".repeat(31) } }),
    };
    await expect(runUpgrade(["--url", ORIGIN], cli)).rejects.toThrow(/32 UTF-8 bytes/);
    expect(commands(fake)).toEqual(["whoami --json", "deployments status"]);
  });

  it("deploys with the deploy's flags once the order is right", async () => {
    const fake = await deployed();
    const run = io(fake, healthz(200, apiHealth(200)).fetcher);
    const code = await runUpgrade(["--plan", "free", "--url", ORIGIN], run.io);
    expect(code).toBe(0);
    expect(fake.state.migrated).toEqual(["fyrden-directory", "fyrden-org"]);
    expect(fake.state.apiVersions.at(-1)?.vars.FYRDEN_PLAN).toBe("free");
  });

  it.each([
    [[]],
    [["--check"]],
    [["--url", ORIGIN, "--url", ORIGIN]],
    [["--url", ORIGIN, "--check", "--check"]],
    [["--url"]],
    [["--url", `${ORIGIN}/api`]],
    [["--url", `${ORIGIN}/?`]],
    [["--url", `${ORIGIN}#x`]],
    [["--url", `${ORIGIN}/preview/..`]],
    [["--url", `${ORIGIN}/%2e`]],
    [["--url", "https://@fyrden-api.acct.workers.dev"]],
    [["--url", "http://fyrden-api.acct.workers.dev"]],
    [["--url", "https://user:pw@fyrden-api.acct.workers.dev"]],
    [["--url", ORIGIN, "--plan", "pro"]],
    [["--url", ORIGIN, "--email-secrets-file"]],
  ])("answers %j with its usage", async (args) => {
    const fake = fakeWrangler();
    const run = io(fake, healthz(200, apiHealth(200)).fetcher);
    expect(await runUpgrade(args, run.io)).toBe(2);
    expect(run.errors.join("\n")).toMatch(/fyrden upgrade/);
    expect(run.opened.count).toBe(0);
    expect(fake.calls).toEqual([]);
  });

  it("deploys to the account it checked, even if the login changes meanwhile", async () => {
    const fake = await deployed();
    const health = healthz(200, apiHealth(200), {}, () => {
      fake.state.accounts = [{ id: "acct-2", name: "Other account" }];
    });
    const run = io(fake, health.fetcher);
    await expect(runUpgrade(["--url", ORIGIN], run.io)).rejects.toThrow(/acct-1 is not an account/);
    expect(fake.state.migrated).toEqual([]);
    expect(fake.calls.filter((c) => c.account === "acct-2")).toEqual([]);
  });

  it("accepts an origin written in capitals", async () => {
    const fake = await deployed();
    const health = healthz(200, apiHealth(200));
    const run = io(fake, health.fetcher);
    const code = await runUpgrade(
      ["--url", "HTTPS://FYRDEN-API.acct.workers.dev", "--check"],
      run.io,
    );
    expect(code).toBe(0);
    expect(health.asked.map((a) => a.url)).toEqual([`${ORIGIN}/healthz`]);
  });

  it("keeps a deploy flag's value whole, even one spelled --check", () => {
    const parsed = parseUpgradeArgs([
      "--url",
      ORIGIN,
      "--email",
      "resend",
      "--email-from",
      "bot@example.com",
      "--email-secrets-file",
      "--check",
    ]);
    expect(parsed).toMatchObject({
      check: false,
      deploy: { email: { secretsFile: "--check" } },
    });
  });
});
