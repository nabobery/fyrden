// `wrangler dev` for an end-to-end test: started on ports the OS reports
// free, which another suite running in parallel may still take before this
// one binds them; a start that fails on a port already in use is tried
// again on fresh ports.
import { type ChildProcess, spawn } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { createServer, type Server } from "node:net";
import { dirname, join, resolve } from "node:path";

const wranglerBin = join(
  dirname(createRequire(import.meta.url).resolve("wrangler/package.json")),
  "bin",
  "wrangler.js",
);

const ATTEMPTS = 3;
const PORT_TAKEN = /Address already in use|EADDRINUSE/;
/**
 * How long a stop waits for the processes to exit on SIGTERM before killing
 * them. With the browser's close before it, it fits the e2e `hookTimeout`.
 */
const STOP_GRACE_MS = 10_000;
/** How often a stop looks whether the killed processes are all gone. */
const GONE_POLL_MS = 50;

export interface WranglerDev {
  /** The HTTP port, on 127.0.0.1. */
  readonly port: number;
  /** Resolves once wrangler has exited and its output pipes have closed (`close`, not `exit`). */
  readonly closed: Promise<void>;
  /**
   * Ends wrangler and every process it started: SIGTERM, then SIGKILL if
   * any is still running after a grace period. Resolves once they are all
   * gone and the output pipes have closed, so the state can be removed.
   * Calling it again is safe.
   */
  stop(): Promise<void>;
}

const ENDING_SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"] as const;
const owned = new Set<number>();

/**
 * Kills the owned groups at once, this process ending. In groups of their
 * own, they would outlive it: an interrupt or a runner's SIGTERM reaches
 * this process's group, not theirs.
 */
function killOwned(): void {
  for (const pid of owned) {
    try {
      process.kill(-pid, "SIGKILL");
    } catch {}
  }
}

function onEndingSignal(signal: NodeJS.Signals): void {
  killOwned();
  owned.clear();
  unwatch();
  // Raised again for its default action, unless another listener handles it.
  if (process.listenerCount(signal) === 0) process.kill(process.pid, signal);
}

/** One set of listeners for all the owned groups, there while any is. */
function watch(): void {
  process.on("exit", killOwned);
  for (const signal of ENDING_SIGNALS) process.on(signal, onEndingSignal);
}

function unwatch(): void {
  process.off("exit", killOwned);
  for (const signal of ENDING_SIGNALS) process.off(signal, onEndingSignal);
}

/**
 * Whether a process of group `pgid` still runs. One that has exited but is
 * not reaped yet (a zombie) does not: it holds nothing and cannot be ended,
 * and whoever adopted it (init, or a subreaper such as a CI runner) may
 * reap it late or never. Linux lists each process's state and group in
 * `/proc`; elsewhere the group runs while it can be signalled (macOS
 * refuses to signal one whose processes have all exited).
 */
export function groupRunning(pgid: number): boolean {
  if (process.platform === "linux") {
    for (const entry of readdirSync("/proc")) {
      if (!/^\d+$/.test(entry)) continue;
      let stat: string;
      try {
        stat = readFileSync(`/proc/${entry}/stat`, "utf8");
      } catch {
        continue;
      }
      // "pid (comm) state ppid pgrp ...": the command may hold spaces and parentheses.
      const [state, , pgrp] = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
      if (Number(pgrp) === pgid && state !== "Z" && state !== "X") return true;
    }
    return false;
  }
  try {
    process.kill(-pgid, 0);
    return true;
  } catch (error) {
    const { code } = error as NodeJS.ErrnoException;
    if (code === "ESRCH" || code === "EPERM") return false;
    throw error;
  }
}

/**
 * Spawns `command` as the leader of a process group of its own, with a
 * `stop` (see `WranglerDev.stop`) that signals the whole group, every call
 * answered by the same promise. A group, because wrangler's `bin` script is
 * a launcher: it forwards SIGTERM to the CLI it runs but cannot forward
 * SIGKILL, and the CLI (and workerd under it) share the output pipes, so
 * killing the launcher alone leaves them running and the pipes open.
 */
export function spawnOwned(
  command: string,
  args: readonly string[],
  options: { cwd?: string; env?: NodeJS.ProcessEnv },
  graceMs = STOP_GRACE_MS,
): { child: ChildProcess; closed: Promise<void>; stop: () => Promise<void> } {
  const child = spawn(command, args, { ...options, detached: true });
  // On `close`, not `exit`: output can still arrive between the two.
  const closed = new Promise<void>((done) => child.once("close", () => done()));
  /** Sends `signal` to the group: false once none of it is left to end. */
  const signal = (sig: NodeJS.Signals): boolean => {
    if (child.pid === undefined) return false;
    try {
      process.kill(-child.pid, sig);
      return true;
    } catch (error) {
      const { code } = error as NodeJS.ErrnoException;
      // macOS refuses to signal a group whose processes have all exited but
      // are not reaped yet: nothing left to end.
      if (code === "ESRCH" || code === "EPERM") return false;
      throw error;
    }
  };
  // Not left behind if the test run itself ends first.
  const pid = child.pid;
  if (pid !== undefined) {
    if (owned.size === 0) watch();
    owned.add(pid);
  }
  const gone = async () => {
    await closed;
    // A process can outlive the pipes, the launcher's exit or its SIGKILL's delivery.
    while (pid !== undefined && groupRunning(pid)) {
      // biome-ignore lint/style/noRestrictedGlobals: a process group's exit has no event to wait on, so it is checked again.
      await new Promise((r) => setTimeout(r, GONE_POLL_MS));
    }
  };
  const stop = async () => {
    if (signal("SIGTERM")) {
      const all = gone();
      let grace: NodeJS.Timeout | undefined;
      const ended = await Promise.race([
        all.then(() => true),
        new Promise<boolean>((give) => {
          // biome-ignore lint/style/noRestrictedGlobals: SIGTERM's grace period before SIGKILL, a deadline: the exit itself ends the race.
          grace = setTimeout(() => give(false), graceMs);
        }),
      ]);
      clearTimeout(grace);
      if (!ended) signal("SIGKILL");
      await all;
    }
    await closed;
    if (pid !== undefined && owned.delete(pid) && owned.size === 0) unwatch();
  };
  let stopping: Promise<void> | undefined;
  return {
    child,
    closed,
    stop: () => {
      stopping ??= stop();
      return stopping;
    },
  };
}

/** The paths wrangler reads for `--env-file`, an array flag: every argument up to the next flag. */
function envFilesOf(args: readonly string[]): string[] {
  const files: string[] = [];
  let taking = false;
  for (const arg of args) {
    if (arg === "--env-file") taking = true;
    else if (arg.startsWith("--env-file=")) {
      files.push(arg.slice("--env-file=".length));
      taking = true;
    } else if (arg.startsWith("-")) taking = false;
    else if (taking) files.push(arg);
  }
  return files;
}

const ENV_LINE = /^(?:export\s+)?([A-Za-z_][\w.-]*)\s*=\s*(.*)$/;

/**
 * Refuses any line other than a single-line `KEY=value`, comment or blank,
 * naming only its file and number: wrangler's dotenv accepts more forms, and
 * a key missed here would let the caller's variable win.
 */
function envFileKeys(path: string): string[] {
  const lines = readFileSync(path, "utf8")
    .replace(/^\uFEFF/, "")
    // As wrangler's dotenv: a lone carriage return ends a line too.
    .split(/\r\n?|\n/);
  return lines.flatMap((line, i) => {
    // Wrangler's dotenv matches line by line in multiline mode, where these also start a line.
    if (/[\u2028\u2029]/.test(line)) throw new Error(`${path}:${i + 1} is not a KEY=value line`);
    const text = line.trim();
    if (text === "" || text.startsWith("#")) return [];
    const [, key, value = ""] = ENV_LINE.exec(text) ?? [];
    const quote = /^['"`]/.exec(value)?.[0];
    // An unclosed or escaped quote lets wrangler's dotenv read the value on past this line.
    const spans =
      quote !== undefined && (value.indexOf(quote, 1) === -1 || value.includes(`\\${quote}`));
    if (key === undefined || spans) throw new Error(`${path}:${i + 1} is not a KEY=value line`);
    return [key];
  });
}

/**
 * Wrangler 4.156.1 (measured) skips env files when
 * `CLOUDFLARE_LOAD_DEV_VARS_FROM_DOT_ENV` is false, and for a Worker with
 * `secrets.required` takes this process's variable over the file's.
 */
function wranglerDevEnv(args: readonly string[], cwd: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, NO_COLOR: "1", WRANGLER_SEND_METRICS: "false" };
  const envFiles = envFilesOf(args);
  if (envFiles.length === 0) return env;
  for (const file of envFiles) {
    for (const key of envFileKeys(resolve(cwd, file))) delete env[key];
  }
  // After the files' keys: a file setting it must not turn its own loading off.
  env.CLOUDFLARE_LOAD_DEV_VARS_FROM_DOT_ENV = "true";
  return env;
}

export type OutputStream = "stdout" | "stderr";

/** Hands `onChunk` each chunk `child` writes, as text, with the stream it came on. */
export function forwardOutput(
  child: Pick<ChildProcess, "stdout" | "stderr">,
  onChunk: (text: string, stream: OutputStream) => void,
): void {
  child.stdout?.on("data", (d: Buffer) => onChunk(String(d), "stdout"));
  child.stderr?.on("data", (d: Buffer) => onChunk(String(d), "stderr"));
}

/**
 * Starts `wrangler dev <args>` on 127.0.0.1 with an HTTP and an inspector
 * port of its own, resolving once it says it is ready. Everything it
 * writes (a failed start's output included) goes to `onOutput`, with the
 * stream it came on.
 */
export async function startWranglerDev(options: {
  readonly args: readonly string[];
  readonly cwd: string;
  readonly onOutput: (text: string, stream: OutputStream) => void;
  readonly timeoutMs?: number;
  /** The address it listens on: `127.0.0.1` unless a test's containers must reach it from a bridge network. */
  readonly ip?: string;
  /** The HTTP and inspector ports for each start; a test's way to make one taken. */
  readonly pickPorts?: () => Promise<[number, number]>;
}): Promise<WranglerDev> {
  const pickPorts = options.pickPorts ?? (() => freePorts(2) as Promise<[number, number]>);
  for (let attempt = 1; ; attempt++) {
    const [port, inspectorPort] = await pickPorts();
    const { child, closed, stop } = spawnOwned(
      process.execPath,
      [
        wranglerBin,
        "dev",
        ...options.args,
        "--ip",
        options.ip ?? "127.0.0.1",
        "--port",
        String(port),
        // Its own inspector port: servers each probing up from 9229 can pick the same one.
        "--inspector-port",
        String(inspectorPort),
      ],
      { cwd: options.cwd, env: wranglerDevEnv(options.args, options.cwd) },
    );
    let output = "";
    let ready = false;
    const started = await new Promise<"ready" | "port_taken" | Error>((settle) => {
      // biome-ignore lint/style/noRestrictedGlobals: a deadline for failing, not a wait: wrangler dev's "Ready on" line settles the start.
      const timer = setTimeout(
        () => settle(new Error(`wrangler dev did not start:\n${output}`)),
        options.timeoutMs ?? 60_000,
      );
      forwardOutput(child, (text, stream) => {
        options.onOutput(text, stream);
        if (ready) return;
        output += text;
        if (/Ready on/.test(output)) {
          ready = true;
          clearTimeout(timer);
          settle("ready");
        }
      });
      // On `close`, not `exit`: the last of its output (the bind error) can come after `exit`.
      child.once("close", (code) => {
        clearTimeout(timer);
        settle(
          PORT_TAKEN.test(output) && attempt < ATTEMPTS
            ? "port_taken"
            : new Error(`wrangler dev exited (${code}):\n${output}`),
        );
      });
    });
    if (started === "ready") return { port, closed, stop };
    await stop();
    if (started instanceof Error) throw started;
  }
}

/** `count` distinct ports free on 127.0.0.1 at the time of asking. */
export async function freePorts(count: number): Promise<number[]> {
  const servers: Server[] = [];
  try {
    const ports: number[] = [];
    for (let i = 0; i < count; i++) {
      const server = createServer();
      servers.push(server);
      await new Promise<void>((listening, fail) => {
        server.once("error", fail);
        server.listen(0, "127.0.0.1", () => listening());
      });
      const address = server.address();
      if (address === null || typeof address === "string") throw new Error("no port was given");
      ports.push(address.port);
    }
    return ports;
  } finally {
    await Promise.all(
      servers.map((server) => new Promise<void>((done) => server.close(() => done()))),
    );
  }
}
