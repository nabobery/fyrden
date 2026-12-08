import { execFile, execFileSync, spawn } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);

export interface GitResult {
  stdout: string;
  stderr: string;
}

export interface GitOptions {
  cwd?: string;
  env?: Record<string, string>;
  /** Written to git's stdin, which is then closed. */
  input?: Uint8Array | string;
  /** Exit codes that count as success (default: only 0), e.g. for `git fsck`. */
  okExitCodes?: readonly number[];
  /**
   * After this long (default `GIT_TIMEOUT_MS`) the call rejects, and git and
   * the descendants a process listing finds are killed with SIGKILL. The call
   * settles even when a process git left running holds its output open; that
   * process, no longer git's descendant, is not killed.
   */
  timeoutMs?: number;
}

export const GIT_TIMEOUT_MS = 600_000;

export interface GitSandbox {
  /** Working directory of the sandbox (an empty directory until `init`). */
  dir: string;
  /** Runs the pinned git binary with an isolated HOME and no system or global config. */
  git(args: string[], options?: GitOptions): Promise<GitResult>;
  /** Like `git`, but returns stdout as bytes (object contents are not text). */
  gitBytes(args: string[], options?: GitOptions): Promise<Uint8Array>;
  /** A new empty directory inside the sandbox, removed with it by `dispose`. */
  tempDir(prefix: string): Promise<string>;
  /**
   * Stops every call still running as its time limit would, refuses later
   * calls, then removes the sandbox and every directory made with `tempDir`.
   */
  dispose(): Promise<void>;
}

/**
 * The git binary the tests run against: `git` on PATH unless
 * FYRDEN_GIT_BINARY names another. CI's test and interoperability jobs set
 * it to git built from a release pinned in `tools/ci/interop/git-versions.txt`
 * (by version and tarball SHA-256), not the runner image's, which changes
 * under them.
 */
export const gitBinary = process.env.FYRDEN_GIT_BINARY ?? "git";

/** Returns the version string of the git binary, e.g. "2.53.0". */
export async function gitVersion(): Promise<string> {
  const { stdout } = await run(gitBinary, ["--version"]);
  const match = /git version (\d+\.\d+\.\d+)/.exec(stdout);
  if (!match?.[1]) throw new Error(`unrecognised git version output: ${stdout}`);
  return match[1];
}

export async function createGitSandbox(): Promise<GitSandbox> {
  const root = await mkdtemp(join(tmpdir(), "fyrden-git-"));
  const home = join(root, "home");
  const dir = join(root, "work");
  await run("mkdir", ["-p", home, dir]);
  // git commit, fetch and others start `git maintenance run --auto` detached;
  // a repack it decides on would delete packs while a test reads them.
  await writeFile(join(home, ".gitconfig"), "[maintenance]\n\tauto = false\n[gc]\n\tauto = 0\n");
  const baseEnv: Record<string, string> = {
    PATH: process.env.PATH ?? "",
    HOME: home,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: join(home, ".gitconfig"),
    GIT_TERMINAL_PROMPT: "0",
    GIT_AUTHOR_NAME: "Fyrden Test",
    GIT_AUTHOR_EMAIL: "test@fyrden.invalid",
    GIT_COMMITTER_NAME: "Fyrden Test",
    GIT_COMMITTER_EMAIL: "test@fyrden.invalid",
    // Fixed dates make object ids reproducible across runs.
    GIT_AUTHOR_DATE: "2026-01-01T00:00:00Z",
    GIT_COMMITTER_DATE: "2026-01-01T00:00:00Z",
  };
  const running = new Map<Stop, Promise<unknown>>();
  let disposed = false;
  const exec = async (args: string[], options: GitOptions) => {
    if (disposed) throw new Error(`git ${args.join(" ")}: the sandbox is disposed`);
    return spawnGit(
      args,
      { ...options, cwd: options.cwd ?? dir, env: { ...baseEnv, ...options.env } },
      running,
    );
  };
  return {
    dir,
    async git(args, options = {}) {
      const { stdout, stderr } = await exec(args, options);
      return { stdout: stdout.toString("utf8"), stderr };
    },
    async gitBytes(args, options = {}) {
      return new Uint8Array((await exec(args, options)).stdout);
    },
    tempDir: (prefix) => mkdtemp(join(root, prefix)),
    async dispose() {
      disposed = true;
      for (const stop of running.keys()) stop("sandbox disposed");
      await Promise.allSettled(running.values());
      await rm(root, { recursive: true, force: true });
    },
  };
}

type Stop = (reason: string) => void;

function descendantsOf(pid: number): number[] {
  const children = new Map<number, number[]>();
  for (const line of execFileSync("ps", ["-A", "-o", "pid=,ppid="], { encoding: "utf8" }).split(
    "\n",
  )) {
    const [child, parent] = line.trim().split(/\s+/).map(Number);
    if (child && parent) children.set(parent, [...(children.get(parent) ?? []), child]);
  }
  const found: number[] = [];
  for (const queue = [pid]; queue.length > 0; ) {
    for (const child of children.get(queue.pop() as number) ?? []) {
      found.push(child);
      queue.push(child);
    }
  }
  return found;
}

function signalAll(pids: Iterable<number>, signal: NodeJS.Signals): void {
  for (const pid of pids) {
    try {
      process.kill(pid, signal);
    } catch {}
  }
}

function killTree(pid: number): Error | undefined {
  const tree = new Set([pid]);
  try {
    for (const child of descendantsOf(pid)) tree.add(child);
    signalAll(tree, "SIGSTOP");
    for (const child of descendantsOf(pid)) tree.add(child);
  } catch (error) {
    return error as Error;
  } finally {
    signalAll(tree, "SIGKILL");
  }
  return undefined;
}

function spawnGit(
  args: string[],
  options: GitOptions & { cwd: string; env: Record<string, string> },
  running: Map<Stop, Promise<unknown>>,
): Promise<{ stdout: Buffer; stderr: string }> {
  const timeout = options.timeoutMs ?? GIT_TIMEOUT_MS;
  const deadline = AbortSignal.timeout(timeout);
  const { promise, resolve, reject } = Promise.withResolvers<{ stdout: Buffer; stderr: string }>();
  const child = spawn(gitBinary, args, { cwd: options.cwd, env: options.env });
  const out: Buffer[] = [];
  const err: Buffer[] = [];
  const failure = (reason: string, code: number | null) => {
    const stderr = Buffer.concat(err).toString("utf8");
    return Object.assign(new Error(`git ${args.join(" ")} ${reason}: ${stderr}`), {
      code,
      stdout: Buffer.concat(out).toString("utf8"),
      stderr,
    });
  };
  let exited = false;
  let killedFor: string | undefined;
  const settle = (outcome: () => void) => {
    running.delete(stop);
    deadline.removeEventListener("abort", onDeadline);
    outcome();
  };
  // A process git leaves running holds the pipes, and "close" waits for it:
  // a killed call settles without it.
  const settleKilled = () =>
    settle(() => {
      child.stdout.destroy();
      child.stderr.destroy();
      reject(failure(`killed (SIGKILL; ${killedFor})`, null));
    });
  const stop: Stop = (reason) => {
    if (killedFor !== undefined) return;
    killedFor = reason;
    if (!exited && child.pid !== undefined) {
      const listingFailure = killTree(child.pid);
      if (listingFailure) killedFor += `; listing its processes failed: ${listingFailure.message}`;
    }
    settleKilled();
  };
  const onDeadline = () => stop(`time limit ${timeout} ms`);
  deadline.addEventListener("abort", onDeadline, { once: true });
  running.set(stop, promise);
  child.stdout.on("data", (chunk: Buffer) => out.push(chunk));
  child.stderr.on("data", (chunk: Buffer) => err.push(chunk));
  child.on("error", (error) => settle(() => reject(error)));
  // git may exit without reading its input; the exit code reports that.
  child.stdin.on("error", () => {});
  child.on("exit", () => {
    exited = true;
  });
  child.on("close", (code, signal) => {
    if (killedFor !== undefined) return;
    if (code !== null && (options.okExitCodes ?? [0]).includes(code)) {
      return settle(() =>
        resolve({ stdout: Buffer.concat(out), stderr: Buffer.concat(err).toString("utf8") }),
      );
    }
    settle(() => reject(failure(`failed (${signal ?? code})`, code)));
  });
  child.stdin.end(options.input);
  return promise;
}
