import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { parseEnv } from "node:util";
import { assertConfigAccount, pinAccount, resolveAccount } from "../account.ts";
import { parseJsonc } from "../jsonc.ts";
import { isNoDeployments, liveVersions } from "../live-version.ts";
import { readApiConfig } from "../resources.ts";
import { WranglerError, type WranglerRunner } from "../wrangler.ts";
import { type DeployDeps, type DeployResult, deploy } from "./deploy.ts";

export const RELEASE_FILE = "packages/api-contract/src/release.ts";

const RELEASE_DECLARATION =
  /^(?:\r?\n)?export const FYRDEN_RELEASE = ([1-9][0-9]{0,8});(?:\r?\n)?$/;

const HEALTH_TIMEOUT_MS = 10_000;

/*
 * A Worker version id is a UUID (verified: "scriptVersion: { id: "<UUID>" … }",
 * https://developers.cloudflare.com/workers/configuration/versions-and-deployments/gradual-deployments/#logpush).
 */
const VERSION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/*
 * `cf-cache-status` values for an answer served from Cloudflare's cache rather than the Worker
 * (unverified: https://developers.cloudflare.com/cache/concepts/cache-responses/ not re-read).
 */
const FROM_CACHE = new Set(["HIT", "STALE", "UPDATING", "REVALIDATED"]);

/*
 * Wrangler (the pinned 4.156.1) selects a config environment from CLOUDFLARE_ENV, also when a
 * `.env` or `.env.local` in its working directory sets it (wrangler-dist/cli.js
 * getDefaultEnvFiles, loadDotEnv; on Windows its keys are case-insensitive), and the web
 * build's Cloudflare Vite plugin reads it from apps/web's `.env.<mode>` files too, as it does
 * CLOUDFLARE_VITE_WRANGLER_CONFIG_PATH, which picks another web config (@cloudflare/vite-plugin
 * dist). Every deploy step runs in one of these directories. Any `.env*` file (any case: macOS
 * and Windows file names are) that assigns one, in any case, is refused: by a line assigning
 * it (`=` or `:`), even where a parser would not read it, or by a key Node's `parseEnv` (which
 * Vite's `loadEnv` uses: vite dist/node/chunks/node.js) reads, which drops a lone carriage return inside a key.
 * WRANGLER_CI_OVERRIDE_NAME replaces the config's Worker name for `deploy` and `versions upload`
 * (wrangler-dist/cli.js mergeSharedConfigArgs) but not for `deployments status`, which reads
 * `--name` or the config (versionsDeploymentsStatusHandler).
 */
const WRANGLER_DIRS = [".", "apps/api", "apps/web"];
const TARGET_VARIABLES = [
  "CLOUDFLARE_ENV",
  "CLOUDFLARE_VITE_WRANGLER_CONFIG_PATH",
  "WRANGLER_CI_OVERRIDE_NAME",
] as const;
const SETS_TARGET = new RegExp(`^\\s*(?:export\\s+)?(${TARGET_VARIABLES.join("|")})\\s*[=:]`, "im");

function assignedTarget(text: string): string | undefined {
  const line = SETS_TARGET.exec(text)?.[1];
  if (line !== undefined) return line;
  return Object.keys(parseEnv(text)).find((key) =>
    (TARGET_VARIABLES as readonly string[]).includes(key.toUpperCase()),
  );
}

/** No deploy step ran. */
export class UpgradeRefused extends Error {
  override name = "UpgradeRefused";
}

export type Verdict = { kind: "upgrade" } | { kind: "resume" } | { kind: "refuse"; reason: string };

/** Each release is a stop: only `deployed + 1`, or the release already deployed (resume). */
export function upgradeVerdict(deployed: number, target: number): Verdict {
  if (target === deployed + 1) return { kind: "upgrade" };
  if (target === deployed) return { kind: "resume" };
  if (target < deployed)
    return {
      kind: "refuse",
      reason: `fyrden-api serves release ${deployed}, newer than this checkout's release ${target}: refusing to downgrade`,
    };
  return {
    kind: "refuse",
    reason: `fyrden-api serves release ${deployed} and this checkout is release ${target}: upgrades go one release at a time, so install release ${deployed + 1} first`,
  };
}

/**
 * The release of the checkout at `repoRoot`, read as text without importing it: exactly one
 * `export const FYRDEN_RELEASE = <n>;` line.
 */
export async function checkoutRelease(repoRoot: string): Promise<number> {
  const file = join(repoRoot, RELEASE_FILE);
  let text: string;
  try {
    text = await readFile(file, "utf8");
  } catch (error) {
    throw new UpgradeRefused(
      `${RELEASE_FILE} is not readable (${(error as { code?: string }).code ?? "error"}): run fyrden upgrade in a Fyrden checkout that names its release`,
    );
  }
  const commentEnd = text.startsWith("/*") ? text.indexOf("*/", 2) : -1;
  const declaration = text.startsWith("/*")
    ? commentEnd < 0
      ? ""
      : text.slice(commentEnd + 2)
    : text;
  const release = RELEASE_DECLARATION.exec(declaration)?.[1];
  if (release === undefined)
    throw new UpgradeRefused(
      `${RELEASE_FILE} must hold only a doc comment and \`export const FYRDEN_RELEASE = <n>;\``,
    );
  return Number(release);
}

async function refuseWranglerEnvironment(
  repoRoot: string,
  env: Record<string, string | undefined>,
): Promise<void> {
  const refuse = (where: string, variable: string) =>
    new UpgradeRefused(
      `${where} sets ${variable}, which makes wrangler or the web build pick another Worker than the one checked: unset it`,
    );
  for (const variable of TARGET_VARIABLES)
    if (env[variable] !== undefined) throw refuse("the environment", variable);
  for (const dir of WRANGLER_DIRS) {
    const names = await readdir(join(repoRoot, dir)).catch((error: { code?: string }) => {
      if (error.code === "ENOENT") return [];
      throw error;
    });
    for (const name of names.filter((n) => n.toLowerCase().startsWith(".env")).sort()) {
      const text = await readFile(join(repoRoot, dir, name), "utf8").catch(
        (error: { code?: string }) => {
          if (error.code === "EISDIR") return "";
          throw error;
        },
      );
      const variable = assignedTarget(text);
      if (variable !== undefined) throw refuse(join(dir, name), variable);
    }
  }
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

const positiveInteger = (v: unknown) => Number.isSafeInteger(v) && (v as number) >= 1;

const STORAGE_CHECKS = ["d1", "durableObject", "r2"];

/** The checks every 200 or 503 report with a read model carries (apps/api/src/health.ts). */
const REPORT_CHECKS = [...STORAGE_CHECKS, "effects", "deletions"];

const hasChecks = (body: Record<string, unknown>, names: readonly string[]) => {
  const { checks } = body;
  return (
    isRecord(checks) &&
    names.every((name) => isRecord(checks[name]) && typeof checks[name].ok === "boolean")
  );
};

/**
 * Whether `body` is fyrden-api's own `/healthz` answer for `status` (apps/api/src/app.ts):
 * fyrden-web's carries `binding` or, rate limited, no read model protocol.
 */
function apiHealthBody(status: number, body: unknown): body is Record<string, unknown> {
  if (!isRecord(body) || "binding" in body) return false;
  if ("versionId" in body && !("release" in body)) return false;
  if (!isRecord(body.readModel) || !positiveInteger(body.readModel.protocol)) return false;
  if (status === 429) return body.ok === false && body.error === "rate_limited";
  return body.ok === (status === 200) && hasChecks(body, REPORT_CHECKS);
}

export interface Serving {
  /** 0 when the report names none: it predates releases. */
  release: number;
  /** The Worker version that answered; absent from reports that predate it. */
  versionId?: string;
}

/**
 * The release and Worker version fyrden-api at `origin` reports on `/healthz`. Refuses an answer
 * that is not that report, one a cache served, or one naming a version that is not a version id.
 */
export async function servingVersion(fetcher: typeof fetch, origin: string): Promise<Serving> {
  const url = new URL("/healthz", origin);
  const urlMeant = `--url must be fyrden-api's production origin (not fyrden-web, a preview URL or a redirect)`;
  const unreadable = (error: unknown) =>
    new UpgradeRefused(
      `could not read the release from ${url} (${String(error)}): check that --url is fyrden-api's production origin and that it is up`,
    );
  let response: Response;
  let text: string;
  try {
    response = await fetcher(url, {
      redirect: "manual",
      headers: { Accept: "application/json" },
      signal: AbortSignal.timeout(HEALTH_TIMEOUT_MS),
    });
  } catch (error) {
    throw unreadable(error);
  }
  const cache = response.headers.get("cf-cache-status")?.toUpperCase();
  if (cache !== undefined && FROM_CACHE.has(cache))
    throw new UpgradeRefused(
      `${url} was answered from a cache (cf-cache-status ${cache}): exclude /healthz from every cache rule, then rerun`,
    );
  // A cache in front of the origin, not only Cloudflare's, says it served a stored answer by
  // sending its age (RFC 9111, section 5.1: https://www.rfc-editor.org/rfc/rfc9111.html#section-5.1).
  const age = response.headers.get("age");
  if (age !== null)
    throw new UpgradeRefused(
      `${url} was answered from a cache (Age ${age}): exclude /healthz from every cache in front of fyrden-api, then rerun`,
    );
  const notReport = `${url} answered ${response.status} without fyrden-api's health report: ${urlMeant}`;
  if (![200, 503, 429].includes(response.status)) throw new UpgradeRefused(notReport);
  try {
    text = await response.text();
  } catch (error) {
    throw unreadable(error);
  }
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    throw new UpgradeRefused(notReport);
  }
  if (!apiHealthBody(response.status, body)) {
    const legacy =
      response.status !== 429 &&
      isRecord(body) &&
      body.ok === (response.status === 200) &&
      !("readModel" in body) &&
      !("release" in body) &&
      !("versionId" in body) &&
      !("binding" in body) &&
      hasChecks(body, STORAGE_CHECKS);
    throw new UpgradeRefused(
      legacy
        ? `${url} answered with a health report from before 2026-11-01, which names no release: bring it up to date with fyrden deploy first`
        : notReport,
    );
  }
  // Release 0 stands only for a report from before releases, which names none (releases start at 1).
  if (!("release" in body)) return { release: 0 };
  const { release } = body;
  if (!Number.isSafeInteger(release) || (release as number) < 1)
    throw new UpgradeRefused(`${url} names release ${JSON.stringify(release)}: not a release`);
  if (!("versionId" in body)) return { release: release as number };
  const { versionId } = body;
  if (typeof versionId !== "string" || !VERSION_ID.test(versionId))
    throw new UpgradeRefused(
      `${url} names version ${JSON.stringify(versionId)}: not a Worker version id`,
    );
  return { release: release as number, versionId };
}

export interface UpgradeDeps {
  /** fyrden-api's origin (`--url`), whose `/healthz` names the release deployed. */
  origin: string;
  /** Report the verdict and stop (`--check`). */
  check: boolean;
  /** The checkout to install, whose release is the target. */
  repoRoot: string;
  runner: WranglerRunner;
  fetch: typeof fetch;
  /** CLOUDFLARE_ACCOUNT_ID, if set. */
  envAccountId: string | undefined;
  /**
   * The environment wrangler and the web build run with (CLOUDFLARE_ENV,
   * CLOUDFLARE_VITE_WRANGLER_CONFIG_PATH and WRANGLER_CI_OVERRIDE_NAME are refused).
   */
  env: Record<string, string | undefined>;
  log: (line: string) => void;
  /**
   * The deploy's settings, built only once the upgrade may go on (it may read secret files
   * and call the email provider). Its account is replaced by the one checked here.
   */
  prepareDeploy: () => Promise<DeployDeps>;
}

export interface UpgradeOutcome {
  deployed: number;
  target: number;
  verdict: Exclude<Verdict, { kind: "refuse" }>;
  /** Set when the deploy ran (not with `check`). */
  result?: DeployResult;
}

/**
 * `fyrden upgrade`: refuses, before any deploy step changes anything, unless the checkout's
 * release is the one fyrden-api serves plus one (an upgrade) or the same (a resume, finishing
 * an interrupted run), then runs `deploy` against the account checked here. Throws
 * `UpgradeRefused` otherwise, `check` included.
 */
export async function upgrade(deps: UpgradeDeps): Promise<UpgradeOutcome> {
  const { log } = deps;
  const target = await checkoutRelease(deps.repoRoot);
  await refuseWranglerEnvironment(deps.repoRoot, deps.env);
  const apiConfigFile = join(deps.repoRoot, "apps", "api", "wrangler.jsonc");
  const config = await readApiConfig(apiConfigFile);
  const webConfig = parseJsonc<Record<string, unknown>>(
    await readFile(join(deps.repoRoot, "apps", "web", "wrangler.jsonc"), "utf8"),
  );
  const account = await resolveAccount(deps.runner, deps.envAccountId);
  assertConfigAccount("apps/api/wrangler.jsonc", config, account.id);
  assertConfigAccount("apps/web/wrangler.jsonc", webConfig, account.id);
  const runner = pinAccount(deps.runner, account.id);

  // One version must take all traffic, or /healthz answers from either and its release is
  // ambiguous. The config checked above is named so no other one found nearby is used.
  let versions: Awaited<ReturnType<typeof liveVersions>>;
  try {
    versions = await liveVersions(runner, config.name, ["-c", apiConfigFile]);
  } catch (error) {
    if (isNoDeployments(error, config.name))
      throw new UpgradeRefused(
        `${config.name} has no deployment in account ${account.name} (${account.id}): install with fyrden deploy`,
      );
    if (error instanceof WranglerError) throw error;
    throw new UpgradeRefused(
      `could not read wrangler deployments status for ${config.name} (${error instanceof Error ? error.message : String(error)}): rerun, or check it with wrangler deployments status --name ${config.name}`,
    );
  }
  const [live, ...others] = versions;
  const listed = versions.every(
    (v) => isRecord(v) && typeof v.version_id === "string" && v.version_id !== "",
  );
  if (!live || !listed)
    throw new UpgradeRefused(
      `wrangler deployments status listed no version of ${config.name} it could read: rerun, or check it with wrangler deployments status --name ${config.name}`,
    );
  if (others.length > 0 || live.percentage !== 100)
    throw new UpgradeRefused(
      `${versions.length} versions are in ${config.name}'s deployment (one at 0% still answers requests that override to it), so the release /healthz names is ambiguous: finish or roll back that deployment first`,
    );

  const serving = await servingVersion(deps.fetch, deps.origin);
  // "Deployment changes take time to reach every location on Cloudflare's network. During this
  // time, locations can use different versions." (verified:
  // https://developers.cloudflare.com/workers/versions-and-deployments/#default-behavior)
  if (
    serving.versionId !== undefined &&
    serving.versionId.toLowerCase() !== live.version_id.toLowerCase()
  )
    throw new UpgradeRefused(
      `/healthz answered from version ${serving.versionId}, but ${config.name}'s deployment is version ${live.version_id}: after a recent deploy or rollback, the deployment may not have reached every location yet, so wait a few minutes and rerun; if it persists, check that --url is ${config.name}'s origin in account ${account.name} (${account.id})`,
    );
  const deployed = serving.release;
  log(`fyrden-api serves release ${deployed}; this checkout is release ${target}`);
  log("fyrden-web: release unknown (its /healthz relays the API's report)");
  const verdict = upgradeVerdict(deployed, target);
  if (verdict.kind === "refuse") throw new UpgradeRefused(verdict.reason);
  log(
    verdict.kind === "upgrade"
      ? `ok   upgrade ${deployed} -> ${target}`
      : `ok   release ${target} is deployed: resuming its deploy`,
  );
  if (deps.check) return { deployed, target, verdict };

  const prepared = await deps.prepareDeploy();
  if ((await checkoutRelease(deps.repoRoot)) !== target)
    throw new UpgradeRefused(
      `${RELEASE_FILE} changed while the upgrade was checked: keep the checkout unchanged until it ends`,
    );
  const result = await deploy({ ...prepared, envAccountId: account.id });
  return { deployed, target, verdict, result };
}
