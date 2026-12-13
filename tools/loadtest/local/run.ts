import { type ChildProcess, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { auxiliaryApiConfig } from "../../ci/e2e/auxiliary-api-config.ts";
import { startWranglerDev, type WranglerDev } from "../../ci/e2e/wrangler-dev.ts";
import { CREDENTIAL_DEBUG_REFUSAL, credentialDebugOn } from "../../ci/src/push-load.ts";
import { seedApiRepo } from "../api/seed.ts";
import { count, redactedMessage, type Target } from "../git/lib/config.ts";
import { directRequest } from "../git/lib/direct.ts";
import { createUser, mintUserToken, tokenFrom } from "../git/lib/forge.ts";
import { scenarioEnv } from "./scenario-env.ts";
import { OutputWatch, readMinted, watchedForms } from "./secret-watch.ts";

if (credentialDebugOn()) {
  console.error(CREDENTIAL_DEBUG_REFUSAL);
  process.exit(2);
}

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
  FYRDEN_LOADTEST_TRAVERSALS: "2",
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
  return tokenFrom(res, "bootstrap");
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
const workerOutput = new OutputWatch();
const knownTokens = new Set<string>();
const learn = (token: string) => {
  knownTokens.add(token);
  workerOutput.know(...watchedForms(token));
};
const learnMinted = async () => {
  try {
    for (const token of await readMinted(mintedFile)) learn(token);
  } catch (error) {
    console.error(
      `could not read the tokens a scenario minted, so its leaks are unchecked: ${(error as NodeJS.ErrnoException).code ?? "error"}`,
    );
    process.exitCode = 1;
  }
};
let server: WranglerDev | undefined;
const results: { scenario: string; code: number }[] = [];
try {
  const persist = join(scratch, "state");
  const secret = randomBytes(24).toString("base64url");
  learn(secret);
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
    onOutput: (text, stream) => workerOutput.add(text, stream),
  });
  const origin = `http://127.0.0.1:${server.port}`;
  stopIfAsked();
  const admin = { origin, token: await bootstrap(origin, secret) };
  learn(admin.token);
  stopIfAsked();
  const owner = await createUser(admin, `owner${Date.now().toString(36)}`);
  const tokens: string[] = [];
  while (tokens.length < tokenCount) {
    stopIfAsked();
    const minted = await mintUserToken(admin, owner.id);
    learn(minted);
    tokens.push(minted);
  }
  workerOutput.settle();
  stopIfAsked();
  const target: Target = { origin, token: tokens[0] as string, tokens };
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
      `FYRDEN_LOADTEST_ORIGIN=${origin}\nFYRDEN_LOADTEST_TOKENS=${tokens.join(",")}\nFYRDEN_LOADTEST_REPO=${repo}\nFYRDEN_LOADTEST_ADMIN_TOKEN=${admin.token}\n`,
      { mode: 0o600 },
    );
    console.log(`serving ${origin}; variables in ${file} (removed on exit). Ctrl-C stops.`);
    await stopRequested;
  }
  for (const scenario of scenarios) {
    console.log(`\n=== ${scenario}`);
    await writeFile(mintedFile, "", { mode: 0o600 });
    const needsUsers = scenario === "git/notify-fanout.ts" || scenario === "git/busy-feed.ts";
    if (needsUsers) workerOutput.hold();
    const path = join(here, "..", scenario);
    const code = scenario.endsWith(".js")
      ? await exitCode("k6", ["run", "--quiet", "--config", k6Config, path], env)
      : await exitCode(
          process.execPath,
          [path],
          needsUsers ? { ...env, FYRDEN_LOADTEST_ADMIN_TOKEN: admin.token } : env,
        );
    await learnMinted();
    workerOutput.settle();
    results.push({ scenario, code });
  }
} catch (error) {
  if (!stopSignal) {
    console.error(`the run failed: ${redactedMessage(error, knownTokens)}`);
    process.exitCode = 1;
  }
} finally {
  try {
    await Promise.all([...active].map((child) => new Promise((done) => child.once("close", done))));
    await server?.stop();
  } catch (error) {
    console.error(`stopping the Worker failed: ${redactedMessage(error, knownTokens)}`);
    process.exitCode = 1;
  }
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
