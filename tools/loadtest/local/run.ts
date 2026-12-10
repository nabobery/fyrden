import { type ChildProcess, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { auxiliaryApiConfig } from "../../ci/e2e/auxiliary-api-config.ts";
import { startWranglerDev, type WranglerDev } from "../../ci/e2e/wrangler-dev.ts";
import { proxyVariables } from "../api/origin.js";
import { seedApiRepo } from "../api/seed.ts";
import { count, type Target } from "../git/lib/config.ts";
import { directRequest } from "../git/lib/direct.ts";
import { mintOwnToken } from "../git/lib/forge.ts";
import { SecretWatch } from "./secret-watch.ts";

const here = import.meta.dirname;
const root = resolve(here, "../../..");
const apiDir = join(root, "apps/api");
const wranglerBin = join(
  dirname(createRequire(join(root, "tools/ci/package.json")).resolve("wrangler/package.json")),
  "bin",
  "wrangler.js",
);

const API_SCENARIOS = [
  "api/healthz.js",
  "api/repo-read.js",
  "api/refs-list.js",
  "api/pulls.js",
  "api/issue-create.js",
];
const GIT_SCENARIOS = [
  "git/clone-fetch-push.ts",
  "git/many-refs.ts",
  "git/large-repo.ts",
  "git/push-burst.ts",
  "git/pull-files.ts",
  "git/notify-fanout.ts",
  "git/busy-feed.ts",
  "git/ci-matrix.ts",
];

const SMOKE_ENV: Record<string, string> = {
  FYRDEN_LOADTEST_DURATION: "10s",
  FYRDEN_LOADTEST_VUS: "1",
  FYRDEN_LOADTEST_MAX_VUS: "2",
  FYRDEN_LOADTEST_CLIENTS: "2",
  FYRDEN_LOADTEST_FETCHES: "2",
  FYRDEN_LOADTEST_AGENTS: "2",
  FYRDEN_LOADTEST_PUSHES: "2",
  FYRDEN_LOADTEST_REFS: "300",
  FYRDEN_LOADTEST_REF_BATCH: "200",
  FYRDEN_LOADTEST_SAMPLES: "3",
  FYRDEN_LOADTEST_FILES: "40",
  FYRDEN_LOADTEST_FILE_KB: "4",
  FYRDEN_LOADTEST_COMMITS: "2",
  FYRDEN_LOADTEST_PR_FILES: "120",
  FYRDEN_LOADTEST_PR_PAGE_SIZE: "50",
  FYRDEN_LOADTEST_RENDERS: "2",
  FYRDEN_LOADTEST_WATCHERS: "3",
  FYRDEN_LOADTEST_READERS: "2",
  FYRDEN_LOADTEST_FEED_WRITES: "4",
  FYRDEN_LOADTEST_MATRIX_JOBS: "10",
};

/**
 * Deployment switches the fan-out, feed and CI scenarios need: watchers
 * added to events' audiences, and CI runs recorded (off by default on a
 * Worker without `FYRDEN_PLAN=paid`). Set as the Worker's variables in a
 * copy of its configuration: `wrangler dev` reads only the listed secrets
 * from an env file (measured with wrangler 4.156.1: switches set there had
 * no effect).
 */
const SWITCHES = { FYRDEN_WATCH_AUDIENCES: "on", FYRDEN_CI_RUNNERS: "on" };

const ENDING_SIGNALS = { SIGHUP: 129, SIGINT: 130, SIGTERM: 143 } as const;
let stopSignal: keyof typeof ENDING_SIGNALS | undefined;
const { promise: stopRequested, resolve: requestStop } = Promise.withResolvers<void>();
/** Children in process groups of their own, ended as a group when the run stops. */
const active = new Set<ChildProcess>();

function endGroup(child: ChildProcess): void {
  try {
    if (child.pid) process.kill(-child.pid, "SIGTERM");
  } catch {}
}

for (const signal of Object.keys(ENDING_SIGNALS) as (keyof typeof ENDING_SIGNALS)[])
  process.on(signal, () => {
    if (stopSignal) return;
    stopSignal = signal;
    console.error(`${signal}: stopping`);
    for (const child of active) endGroup(child);
    requestStop();
  });

function stopIfAsked(): void {
  if (stopSignal) throw new Error(`stopped by ${stopSignal}`);
}

function exitCode(
  command: string,
  args: readonly string[],
  env: NodeJS.ProcessEnv,
  cwd = root,
): Promise<number> {
  stopIfAsked();
  return new Promise((done, fail) => {
    const child = spawn(command, args, {
      cwd,
      env,
      detached: true,
      stdio: ["ignore", "inherit", "inherit"],
    });
    active.add(child);
    child.on("error", (error: NodeJS.ErrnoException) => {
      active.delete(child);
      fail(new Error(`${command} could not start: ${error.code ?? "error"}`));
    });
    child.on("close", (code) => {
      active.delete(child);
      done(code ?? 1);
    });
  });
}

/** Variables the launcher sets itself: an inherited one would mix with its own. */
const OWN_VARIABLES = new Set([
  "FYRDEN_LOADTEST_TOKEN",
  "FYRDEN_LOADTEST_TOKENS",
  "FYRDEN_LOADTEST_MINTED_FILE",
]);

/**
 * The environment a scenario runs in: no inherited k6 settings (K6_HTTP_DEBUG
 * prints the Authorization header, K6_OUT sends results elsewhere), no proxy
 * variables, k6's usage report off, and temporary files under the run's own
 * directory. git's traces are turned off where each scenario starts git
 * (`gitCredentialEnv`).
 */
function scenarioEnv(base: NodeJS.ProcessEnv, tmp: string): NodeJS.ProcessEnv {
  const proxies = new Set(proxyVariables(base));
  const env: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(base))
    if (!name.startsWith("K6_") && !proxies.has(name) && !OWN_VARIABLES.has(name))
      env[name] = value;
  return { ...env, K6_NO_USAGE_REPORT: "true", TMPDIR: tmp };
}

async function migrate(persist: string): Promise<void> {
  for (const db of ["DIRECTORY", "ORG_READ"]) {
    const code = await exitCode(
      process.execPath,
      [wranglerBin, "d1", "migrations", "apply", db, "--local", "--persist-to", persist],
      { ...process.env, NO_COLOR: "1", WRANGLER_SEND_METRICS: "false", CI: "1" },
      apiDir,
    ).catch(() => 1);
    if (code !== 0) throw new Error(`applying the ${db} migrations failed (${code})`);
  }
}

async function bootstrap(origin: string, secret: string): Promise<string> {
  const res = await directRequest(`${origin}/v0/admin/bootstrap`, {
    method: "POST",
    headers: { "X-Fyrden-Bootstrap-Secret": secret, "Content-Type": "application/json" },
    body: JSON.stringify({ handle: `loadtest${Date.now().toString(36)}` }),
    timeoutMs: 30_000,
  });
  if (res.status !== 201) throw new Error(`bootstrap: HTTP ${res.status}`);
  return (JSON.parse(res.body.toString("utf8")) as { token: string }).token;
}

function scenariosFrom(args: readonly string[]): string[] {
  if (args.length === 1 && args[0] === "smoke") return [...API_SCENARIOS, ...GIT_SCENARIOS];
  const known = new Set([...API_SCENARIOS, ...GIT_SCENARIOS]);
  const unknown = args.filter((a) => !known.has(a));
  if (args.length === 0 || unknown.length > 0) {
    console.error(
      `usage: run.ts smoke | serve | <scenario>...\nscenarios: ${[...known].join(" ")}`,
    );
    process.exit(2);
  }
  return [...args];
}

const args = process.argv.slice(2);
const serve = args.length === 1 && args[0] === "serve";
const scenarios = serve ? [] : scenariosFrom(args);
const smoke = args[0] === "smoke";

const tokenCount = count(process.env, "FYRDEN_LOADTEST_TOKEN_COUNT", 2);
const scratch = await mkdtemp(join(tmpdir(), "fyrden-loadtest-local-"));
const mintedFile = join(scratch, "minted");
const workerOutput = new SecretWatch();
/** Tokens the scenario running minted for its users: watched for in the Worker's output. */
const learnMinted = async () =>
  workerOutput.know(...(await readFile(mintedFile, "utf8").catch(() => "")).split("\n"));
let server: WranglerDev | undefined;
const results: { scenario: string; code: number }[] = [];
try {
  const persist = join(scratch, "state");
  const secret = randomBytes(24).toString("base64url");
  const envFile = join(scratch, "dev.env");
  await writeFile(
    envFile,
    [
      `BOOTSTRAP_SECRET=${secret}`,
      `SIGNING_KEY=${randomBytes(32).toString("base64")}`,
      `WEBHOOKS_KEY=${randomBytes(32).toString("base64")}`,
      `CI_SECRETS_KEY=${randomBytes(32).toString("base64")}`,
      `EMAIL_KEY=${randomBytes(32).toString("base64url")}`,
      "",
    ].join("\n"),
    { mode: 0o600 },
  );
  await migrate(persist);
  stopIfAsked();
  const config = await auxiliaryApiConfig(
    join(apiDir, "wrangler.jsonc"),
    join(scratch, "api"),
    envFile,
    {
      vars: SWITCHES,
    },
  );
  server = await startWranglerDev({
    args: ["-c", config, "--persist-to", persist, "--env-file", envFile],
    cwd: apiDir,
    onOutput: (text) => workerOutput.add(text),
  });
  const origin = `http://127.0.0.1:${server.port}`;
  stopIfAsked();
  const first = await bootstrap(origin, secret);
  workerOutput.know(first);
  const tokens = [first];
  while (tokens.length < tokenCount) {
    stopIfAsked();
    const minted = await mintOwnToken({ origin, token: first });
    workerOutput.know(minted);
    tokens.push(minted);
  }
  workerOutput.settle();
  stopIfAsked();
  const target: Target = { origin, token: first, tokens };
  const repo = await seedApiRepo(target, scratch, "loadtest-api");
  stopIfAsked();
  const k6Config = join(scratch, "k6.json");
  await writeFile(k6Config, "{}\n");
  const tmp = join(scratch, "tmp");
  await mkdir(tmp);
  const env: NodeJS.ProcessEnv = {
    ...scenarioEnv(process.env, tmp),
    ...(smoke && SMOKE_ENV),
    FYRDEN_LOADTEST_ORIGIN: origin,
    FYRDEN_LOADTEST_TOKENS: tokens.join(","),
    FYRDEN_LOADTEST_REPO: repo,
    FYRDEN_LOADTEST_MINTED_FILE: mintedFile,
  };
  if (serve) {
    const file = join(scratch, "loadtest.env");
    await writeFile(
      file,
      `FYRDEN_LOADTEST_ORIGIN=${origin}\nFYRDEN_LOADTEST_TOKENS=${tokens.join(",")}\nFYRDEN_LOADTEST_REPO=${repo}\n`,
      { mode: 0o600 },
    );
    console.log(`serving ${origin}; variables in ${file} (removed on exit). Ctrl-C stops.`);
    await stopRequested;
  }
  for (const scenario of scenarios) {
    console.log(`\n=== ${scenario}`);
    await writeFile(mintedFile, "", { mode: 0o600 });
    workerOutput.hold();
    const path = join(here, "..", scenario);
    const code = scenario.endsWith(".js")
      ? await exitCode("k6", ["run", "--quiet", "--config", k6Config, path], env)
      : await exitCode(process.execPath, [path], env);
    await learnMinted();
    workerOutput.settle();
    results.push({ scenario, code });
  }
} catch (error) {
  if (!stopSignal) throw error;
} finally {
  await Promise.all([...active].map((child) => new Promise((done) => child.once("close", done))));
  await server?.stop();
  await learnMinted();
  await rm(scratch, { recursive: true, force: true });
}
if (workerOutput.seen) {
  console.error("the Worker's output shows a token");
  process.exitCode = 1;
}
for (const { scenario, code } of results)
  console.log(`${code === 0 ? "pass" : `fail (${code})`}  ${scenario}`);
if (results.some((r) => r.code !== 0)) process.exitCode = 1;
if (stopSignal && !serve) process.exitCode = ENDING_SIGNALS[stopSignal];
