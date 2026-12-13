import { type ChildProcess, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { type AddressInfo, createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import {
  forwardOutput,
  groupRunning,
  type OutputStream,
  spawnOwned,
  startWranglerDev,
} from "../e2e/wrangler-dev.ts";

/** A Node process running `script`, owned as wrangler dev is, once it has printed `ready`. */
async function started(script: string, graceMs?: number) {
  const owned = spawnOwned(process.execPath, ["-e", script], {}, graceMs);
  const ready = await firstLine(owned.child);
  expect(ready).toMatch(/^ready/);
  return { ...owned, ready };
}

async function firstLine(child: ChildProcess): Promise<string> {
  const [chunk] = (await once(child.stdout as NodeJS.ReadableStream, "data")) as [Buffer];
  return String(chunk).split("\n")[0] as string;
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

const KEEP_RUNNING = "setInterval(() => {}, 1e6)";
const IGNORE_SIGTERM = 'process.on("SIGTERM", () => {})';

/**
 * As wrangler's launcher: runs a child sharing its output pipes, which
 * runs `childScript` and then prints `ready <pid>` (so a signal handler it
 * sets is in place once ready); forwards SIGTERM to it and exits when it
 * does, or at once after the start when `leave` is set.
 */
function launcher(childScript: string, leave = false): string {
  const child = `${childScript}; console.log("ready " + process.pid)`;
  return [
    'const { spawn } = require("node:child_process");',
    `const kid = spawn(process.execPath, ["-e", ${JSON.stringify(child)}], { stdio: "inherit" });`,
    'process.on("SIGTERM", () => kid.kill());',
    'kid.on("exit", (code) => process.exit(code ?? 0));',
    leave ? "kid.on('spawn', () => setTimeout(() => process.exit(0), 200));" : KEEP_RUNNING,
  ].join("\n");
}

describe("wrangler dev's output", () => {
  it("is handed on with the stream each chunk came on", async () => {
    const child = spawn(
      process.execPath,
      ["-e", 'process.stdout.write("on-stdout"); process.stderr.write("on-stderr");'],
      { stdio: ["ignore", "pipe", "pipe"] },
    );
    const got: Record<OutputStream, string> = { stdout: "", stderr: "" };
    forwardOutput(child, (text, stream) => {
      got[stream] += text;
    });
    await once(child, "close");
    expect(got).toEqual({ stdout: "on-stdout", stderr: "on-stderr" });
  });
});

describe("stopping wrangler dev", () => {
  it("ends a process that exits on SIGTERM, and resolves once it has closed", async () => {
    const { child, stop } = await started(`console.log("ready"); ${KEEP_RUNNING}`);
    await stop();
    expect(child.signalCode).toBe("SIGTERM");
    expect(child.stdout?.readableEnded).toBe(true);
  });

  it("kills a process that ignores SIGTERM", async () => {
    // Ignoring SIGTERM, it can only end by SIGKILL, however short the wait.
    const { child, stop } = await started(
      `${IGNORE_SIGTERM}; console.log("ready"); ${KEEP_RUNNING}`,
      50,
    );
    await stop();
    expect(child.signalCode).toBe("SIGKILL");
    expect(child.stdout?.readableEnded).toBe(true);
  });

  it("kills a launched child that ignores SIGTERM and holds the output pipes", async () => {
    const { child, stop } = await started(launcher(`${IGNORE_SIGTERM}; ${KEEP_RUNNING}`), 50);
    await stop();
    expect(child.signalCode).toBe("SIGKILL");
    expect(groupRunning(child.pid as number)).toBe(false);
  });

  it("ends what a launcher left running after it exited", async () => {
    const { child, stop, ready } = await started(launcher(KEEP_RUNNING, true));
    const pid = Number(ready.split(" ")[1]);
    // The launcher can exit before its child prints `ready` (a slow start).
    if (child.exitCode === null) await once(child, "exit");
    expect(alive(pid)).toBe(true);
    await stop();
    expect(groupRunning(child.pid as number)).toBe(false);
  });

  it("closes only once the output pipes have, not when the launcher exits", async () => {
    const { child, closed, stop } = await started(launcher(KEEP_RUNNING, true));
    let settled = false;
    void closed.then(() => {
      settled = true;
    });
    if (child.exitCode === null) await once(child, "exit");
    expect(child.stdout?.readableEnded).toBe(false);
    expect(settled).toBe(false);
    await stop();
    await closed;
    expect(child.stdout?.readableEnded).toBe(true);
  });

  it("is safe to call again, and after the process has already exited", async () => {
    const { child, stop } = await started(
      'setImmediate(() => process.exit(0)); console.log("ready")',
    );
    await once(child, "exit");
    expect(stop()).toBe(stop());
    await stop();
    expect(child.exitCode).toBe(0);
    expect(child.signalCode).toBeNull();
  });

  it("takes a group the system refuses to signal as ended", async () => {
    const { child, stop } = await started(`console.log("ready"); ${KEEP_RUNNING}`);
    const pid = child.pid as number;
    // As macOS answers for a group whose processes have all exited but are not reaped yet.
    const real = process.kill.bind(process);
    const kill = vi.spyOn(process, "kill").mockImplementation((target, signal) => {
      if (target === -pid && signal === 0) {
        throw Object.assign(new Error("kill EPERM"), { code: "EPERM" });
      }
      return real(target, signal);
    });
    onTestFinished(() => kill.mockRestore());
    await stop();
    expect(child.signalCode).toBe("SIGTERM");
  });

  it.runIf(process.platform === "linux")(
    "does not wait for an ended process no one reaps",
    async () => {
      // The controller adopts orphans (a subreaper, as a CI runner may be) and never reaps them:
      // the process the launcher leaves behind ends, killed, but is never reaped.
      const script = `import { once } from "node:events";
        import { spawnOwned } from ${JSON.stringify(new URL("../e2e/wrangler-dev.ts", import.meta.url).href)};
        const { child, stop } = spawnOwned(process.execPath, ["-e", ${JSON.stringify(launcher(KEEP_RUNNING, true))}], {});
        await Promise.all([once(child.stdout, "data"), once(child, "exit")]);
        await stop();
        console.log("stopped");
        process.exit(0);`;
      const subreaper =
        "import ctypes, os, sys; ctypes.CDLL(None).prctl(36, 1); os.execv(sys.argv[1], sys.argv[1:])";
      const controller = spawn(
        "python3",
        ["-c", subreaper, process.execPath, "--input-type=module", "-e", script],
        { stdio: ["ignore", "pipe", "inherit"] },
      );
      onTestFinished(() => {
        controller.kill("SIGKILL");
      });
      const [line] = (await once(controller.stdout as NodeJS.ReadableStream, "data")) as [Buffer];
      expect(String(line).trim()).toBe("stopped");
    },
  );

  it.each(["SIGINT", "SIGTERM"] as const)(
    "ends what it owns when %s ends the process that owns it",
    async (sig) => {
      // The owned process runs while connected back: the connection closes once it has ended,
      // and it ends once the connection is closed (so a failed test leaves nothing running).
      const server = createServer();
      onTestFinished(() => {
        server.close();
      });
      server.listen(0, "127.0.0.1");
      await once(server, "listening");
      const { port } = server.address() as AddressInfo;
      const ownedScript = `require("node:net").connect(${port}, "127.0.0.1");`;
      const controller = spawn(
        process.execPath,
        [
          "--input-type=module",
          "-e",
          `import { spawnOwned } from ${JSON.stringify(new URL("../e2e/wrangler-dev.ts", import.meta.url).href)};
           spawnOwned(process.execPath, ["-e", ${JSON.stringify(ownedScript)}], {});`,
        ],
        { stdio: ["ignore", "ignore", "inherit"] },
      );
      const [owned] = (await once(server, "connection")) as [Socket];
      const closed = once(owned, "close");
      onTestFinished(() => {
        if (!owned.closed) owned.destroy();
      });
      controller.kill(sig);
      await once(controller, "exit");
      expect(controller.signalCode).toBe(sig);
      await closed;
    },
  );

  it("leaves no listeners on the process once what it owns is stopped", async () => {
    const events = ["exit", "SIGINT", "SIGTERM", "SIGHUP"] as const;
    const listeners = () => events.map((e) => process.listenerCount(e));
    const before = listeners();
    const owned = await Promise.all([
      started(`console.log("ready"); ${KEEP_RUNNING}`),
      started(`console.log("ready"); ${KEEP_RUNNING}`),
    ]);
    const stopAll = async () => {
      await Promise.all(owned.map((o) => o.stop()));
    };
    onTestFinished(stopAll);
    expect(listeners()).toEqual(before.map((n) => n + 1));
    await stopAll();
    expect(listeners()).toEqual(before);
  });
});

describe("the secrets wrangler dev starts with", { timeout: 60_000 }, () => {
  async function probeSeen(
    callerEnv: Record<string, string>,
    files: readonly string[] = ["PROBE=from-file\n"],
  ): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), "fyrden-wrangler-dev-"));
    onTestFinished(() => rm(dir, { recursive: true, force: true }));
    await writeFile(
      join(dir, "worker.js"),
      "export default { fetch: (_req, env) => new Response(env.PROBE ?? 'unset') };\n",
    );
    await writeFile(
      join(dir, "wrangler.jsonc"),
      JSON.stringify({
        name: "probe",
        main: "worker.js",
        compatibility_date: "2026-10-01",
        secrets: { required: ["PROBE"] },
      }),
    );
    const paths = await Promise.all(
      files.map(async (content, i) => {
        const path = join(dir, `secrets-${i}.env`);
        await writeFile(path, content, { mode: 0o600 });
        return path;
      }),
    );
    for (const [key, value] of Object.entries(callerEnv)) vi.stubEnv(key, value);
    onTestFinished(() => {
      vi.unstubAllEnvs();
    });
    const dev = await startWranglerDev({
      args: [
        "-c",
        join(dir, "wrangler.jsonc"),
        "--persist-to",
        join(dir, "state"),
        "--env-file",
        ...paths,
      ],
      cwd: dir,
      onOutput: () => {},
    });
    onTestFinished(() => dev.stop(), 30_000);
    return (await fetch(`http://127.0.0.1:${dev.port}/`)).text();
  }

  it("reads the env file when the caller turns loading from env files off", async () => {
    expect(await probeSeen({ CLOUDFLARE_LOAD_DEV_VARS_FROM_DOT_ENV: "false" })).toBe("from-file");
  });

  it("takes the env file's value over the caller's variable of the same name", async () => {
    expect(await probeSeen({ PROBE: "from-caller" })).toBe("from-file");
  });

  it("takes the value from any of several files named after one flag", async () => {
    expect(await probeSeen({ PROBE: "from-caller" }, ["OTHER=x\n", "PROBE=from-file\n"])).toBe(
      "from-file",
    );
  });

  it("reads a file that starts with a byte order mark", async () => {
    expect(await probeSeen({ PROBE: "from-caller" }, ["\uFEFFPROBE=from-file\n"])).toBe(
      "from-file",
    );
  });

  it("reads lines that end in a lone carriage return", async () => {
    expect(await probeSeen({ PROBE: "from-caller" }, ["OTHER=first\rPROBE=from-file\r"])).toBe(
      "from-file",
    );
  });

  it("keeps loading the env files when a file itself turns loading off", async () => {
    expect(
      await probeSeen({ PROBE: "from-caller" }, [
        "CLOUDFLARE_LOAD_DEV_VARS_FROM_DOT_ENV=false\nPROBE=from-file\n",
      ]),
    ).toBe("from-file");
  });

  it.each([
    ["a line it cannot read", "PROBE: refused-marker\n"],
    ["a quoted value running onto the next line", 'OTHER="refused-marker\nPROBE=x"\n'],
    ["a Unicode line separator", "# refused-marker\u2028PROBE=from-file\n"],
    ["a Unicode paragraph separator", "# refused-marker\u2029PROBE=from-file\n"],
    ["a quoted value with an escaped quote", 'OTHER="refused-marker\\"\nPROBE=x"\n'],
  ])("refuses %s, naming only the file and line", async (_case, content) => {
    const failure = await probeSeen({ PROBE: "from-caller" }, [content]).then(
      () => undefined,
      (error: Error) => error.message,
    );
    expect(failure).toMatch(/^\/.+\/secrets-0\.env:1 is not a KEY=value line$/);
    expect(failure).not.toContain("refused-marker");
  });
});
