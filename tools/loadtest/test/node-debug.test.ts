import { type ChildProcess, spawn } from "node:child_process";
import { once } from "node:events";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { basicCredentials } from "../../ci/src/push-load.ts";

const token = `fyd_synthetic_${crypto.randomUUID().replaceAll("-", "")}`;
let server: Server | undefined;
let child: ChildProcess | undefined;

afterEach(async () => {
  if (child && child.exitCode === null && child.signalCode === null) {
    const exited = once(child, "exit");
    child.kill("SIGKILL");
    await exited;
  }
  child = undefined;
  server?.closeAllConnections();
  await new Promise<void>((done) => (server ? server.close(() => done()) : done()));
  server = undefined;
});

async function listen(): Promise<{ origin: string; reached: string[] }> {
  const reached: string[] = [];
  server = createServer((req, res) => {
    reached.push(`${req.method} ${req.url}`);
    res.writeHead(500).end();
  });
  await new Promise<void>((done) => server?.listen(0, "127.0.0.1", done));
  return { origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, reached };
}

/**
 * Runs `args` with NODE_DEBUG set and the token in its environment. Should it
 * print a form of the token, it is ended there (SIGTERM, so a launcher still
 * stops what it started).
 */
async function run(
  args: readonly string[],
  nodeDebug: string,
  env: Record<string, string>,
): Promise<{ code: number | null; stderr: string }> {
  child = spawn(process.execPath, args, {
    env: { ...process.env, NODE_DEBUG: nodeDebug, FYRDEN_LOADTEST_TOKEN: token, ...env },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stderr = "";
  const leaked = (text: string) => text.includes(token) || text.includes(basicCredentials(token));
  const collect = (chunk: string) => {
    stderr += chunk;
    if (leaked(stderr)) child?.kill("SIGTERM");
  };
  child.stdout?.setEncoding("utf8").on("data", collect);
  child.stderr?.setEncoding("utf8").on("data", collect);
  const [code] = (await once(child, "close")) as [number | null];
  return { code, stderr };
}

function expectRefusedWithoutToken(result: { code: number | null; stderr: string }): void {
  expect(result.stderr.includes(token), "the token was printed").toBe(false);
  expect(result.stderr.includes(basicCredentials(token)), "its Basic form was printed").toBe(false);
  expect(result.stderr).toContain("NODE_DEBUG turns on Node debug output that can print");
  expect(result.code).toBe(2);
}

describe("Node debug output that can print a credential", () => {
  it("stops push-load before git starts with the token in its environment", async () => {
    const pushLoad = join(import.meta.dirname, "../../ci/src/push-load.ts");
    expectRefusedWithoutToken(
      await run([pushLoad, "http://127.0.0.1:1", "-", "load/x", "1", "1"], "child_process", {}),
    );
  }, 30_000);

  it("stops a git scenario before it starts git or sends a request", async () => {
    const { origin, reached } = await listen();
    const scenario = join(import.meta.dirname, "fixtures/cancel-scenario.ts");
    expectRefusedWithoutToken(
      await run([scenario], "child_process", {
        FYRDEN_LOADTEST_ORIGIN: origin,
        FYRDEN_LOADTEST_KEEP: "0",
      }),
    );
    expect(reached).toEqual([]);
  }, 30_000);

  it("refuses a request carrying the token, whatever the case or wildcard", async () => {
    const { origin, reached } = await listen();
    const calls = join(import.meta.dirname, "fixtures/forge-calls.ts");
    const result = await run([calls], "Ne*", { FORGE_TEST_ORIGIN: origin });
    expect(reached).toEqual([]);
    expect(result.stderr).toContain("NODE_DEBUG turns on Node debug output that can print");
    expect(result.stderr).not.toContain("fyd_synthetic_forge");
  }, 30_000);

  it.each([
    ["net", true, true],
    ["net", false, false],
    ["fs,httpx,http3", true, false],
  ] as const)(
    "checks bootstrap headers with NODE_DEBUG=%s and credential=%s",
    async (debug, authenticated, refused) => {
      const { origin, reached } = await listen();
      const result = await run(
        [join(import.meta.dirname, "fixtures/bootstrap-request.ts")],
        debug,
        {
          FORGE_TEST_ORIGIN: origin,
          FORGE_TEST_AUTH: authenticated ? "1" : "0",
        },
      );
      if (refused) expectRefusedWithoutToken(result);
      else expect(result.code).toBe(0);
      expect(reached).toEqual(refused ? [] : ["GET /"]);
    },
    30_000,
  );

  it("stops the local launcher before it starts anything", async () => {
    const launcher = join(import.meta.dirname, "../local/run.ts");
    expectRefusedWithoutToken(await run([launcher, "api/healthz.js"], "child_process", {}));
  }, 120_000);
});
