import { type ChildProcess, spawn } from "node:child_process";
import { once } from "node:events";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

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

describe("runScenario stopped by a signal", () => {
  it.each([
    ["SIGTERM", "create"],
    ["SIGINT", "create"],
    ["SIGTERM", "git"],
    ["SIGINT", "git"],
  ] as const)(
    "on %s during %s: ends its git, then deletes the repository, then exits",
    async (signal, during) => {
      const events: string[] = [];
      server = createServer((req, res) => {
        events.push(`${req.method} ${req.url?.split("?")[0]}`);
        if (req.method === "POST" && req.url === "/api/user/repos") {
          if (during === "create") child?.kill(signal);
          res
            .writeHead(201, { "Content-Type": "application/json" })
            .end(JSON.stringify({ full_name: "load/loadtest-cancel" }));
          return;
        }
        if (req.method === "GET" && req.url?.startsWith("/load/loadtest-cancel.git/")) {
          // git stays connected, waiting for an answer, as the signal arrives.
          req.socket.once("close", () => events.push("git disconnected"));
          child?.kill(signal);
          return;
        }
        res.writeHead(204).end();
      });
      await new Promise<void>((done) => server?.listen(0, "127.0.0.1", done));
      const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      child = spawn(process.execPath, [join(import.meta.dirname, "fixtures/cancel-scenario.ts")], {
        env: {
          ...process.env,
          FYRDEN_LOADTEST_ORIGIN: origin,
          FYRDEN_LOADTEST_TOKEN: "fyd_synthetic_cancel",
          FYRDEN_LOADTEST_KEEP: "0",
          CANCEL_TEST_GIT: during === "git" ? "1" : "0",
        },
        stdio: ["pipe", "ignore", "pipe"],
      });
      let stderr = "";
      child.stderr?.setEncoding("utf8").on("data", (chunk: string) => (stderr += chunk));
      const [code] = (await once(child, "close")) as [number | null];
      expect(events, stderr).toEqual([
        "POST /api/user/repos",
        ...(during === "git"
          ? ["GET /load/loadtest-cancel.git/info/refs", "git disconnected"]
          : []),
        "DELETE /api/repos/load/loadtest-cancel",
      ]);
      expect(code, stderr).toBe(signal === "SIGINT" ? 130 : 143);
    },
    30_000,
  );
});
