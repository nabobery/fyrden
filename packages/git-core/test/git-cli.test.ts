import { once } from "node:events";
import { readFile } from "node:fs/promises";
import { type AddressInfo, createServer, type Server, type Socket } from "node:net";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createGitSandbox, type GitSandbox, gitBinary, gitVersion } from "../testing/git-cli.js";

async function headAfterOneCommit(sandbox: GitSandbox): Promise<string> {
  await sandbox.git(["init", "-q", "-b", "main"]);
  await sandbox.git(["commit", "-q", "--allow-empty", "-m", "first"]);
  return (await sandbox.git(["rev-parse", "HEAD"])).stdout.trim();
}

describe("git CLI harness", () => {
  const sandboxes: GitSandbox[] = [];
  afterEach(async () => {
    await Promise.all(sandboxes.splice(0).map((s) => s.dispose()));
  });

  it("reports the git version", async () => {
    expect(await gitVersion()).toMatch(/^\d+\.\d+\.\d+$/);
  });

  it("creates reproducible commits with an isolated config", async () => {
    const a = await createGitSandbox();
    const b = await createGitSandbox();
    sandboxes.push(a, b);
    const head = await headAfterOneCommit(a);
    expect(head).toMatch(/^[0-9a-f]{40}$/);
    expect(await headAfterOneCommit(b)).toBe(head);
    expect(a.dir).not.toBe(b.dir);
    const config = await a.git(["config", "--global", "--list"]);
    expect(config.stdout.trim().split("\n").sort()).toEqual([
      "gc.auto=0",
      "maintenance.auto=false",
    ]);
  });

  it("starts no background maintenance that could repack while a test reads the packs", async () => {
    const sandbox = await createGitSandbox();
    sandboxes.push(sandbox);
    await sandbox.git(["init", "-q", "-b", "main"]);
    const trace = join(await sandbox.tempDir("trace-"), "events.json");
    await sandbox.git(["commit", "-q", "--allow-empty", "-m", "first"], {
      env: { GIT_TRACE2_EVENT: trace },
    });
    const children = (await readFile(trace, "utf8"))
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as { event: string; argv?: string[] })
      .filter((event) => event.event === "child_start");
    expect(children.map((event) => event.argv?.join(" "))).not.toContainEqual(
      expect.stringContaining("maintenance"),
    );
  });

  async function silentServer() {
    const sockets = new Set<Socket>();
    const { promise: connected, resolve: onConnect } = Promise.withResolvers<Socket>();
    const server: Server = createServer((socket) => {
      sockets.add(socket);
      socket.resume();
      onConnect(socket);
    });
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    const { port } = server.address() as AddressInfo;
    const connect = `"${gitBinary}" ls-remote git://127.0.0.1:${port}/silent`;
    return {
      connect,
      // An alias runs a second git under the first: the one that connects is a grandchild.
      hang: ["-c", `alias.hang=!${connect}`, "hang"],
      connected,
      close() {
        for (const socket of sockets) socket.destroy();
        server.close();
      },
    };
  }

  it("dispose kills a running git and the processes it started", async () => {
    const sandbox = await createGitSandbox();
    sandboxes.push(sandbox);
    const server = await silentServer();
    try {
      const outcome = sandbox.git(server.hang).then(
        () => undefined,
        (error: Error) => error,
      );
      const socket = await server.connected;
      const disconnected = once(socket, "close");
      await sandbox.dispose();
      expect((await outcome)?.message).toMatch(/killed \(SIGKILL; sandbox disposed\)/);
      await disconnected;
    } finally {
      server.close();
    }
  });

  it("dispose settles a call whose git exited while a process it left holds the output", async () => {
    const sandbox = await createGitSandbox();
    sandboxes.push(sandbox);
    const server = await silentServer();
    try {
      const outcome = sandbox.git(["-c", `alias.leave=!${server.connect} &`, "leave"]).then(
        () => undefined,
        (error: Error) => error,
      );
      await server.connected;
      await sandbox.dispose();
      expect((await outcome)?.message).toMatch(/killed \(SIGKILL; sandbox disposed\)/);
    } finally {
      server.close();
    }
  });

  it("refuses a call once dispose has begun", async () => {
    const sandbox = await createGitSandbox();
    sandboxes.push(sandbox);
    const disposing = sandbox.dispose();
    await expect(sandbox.git(["--version"])).rejects.toThrow(/the sandbox is disposed/);
    await disposing;
  });

  it("kills a git that outlives its time limit and rejects", async () => {
    const sandbox = await createGitSandbox();
    sandboxes.push(sandbox);
    const server = await silentServer();
    try {
      await expect(sandbox.git(server.hang, { timeoutMs: 100 })).rejects.toThrow(
        /killed \(SIGKILL; time limit 100 ms\)/,
      );
    } finally {
      server.close();
    }
  });

  it("keeps a failure's output when git dies of a signal it was not sent", async () => {
    const sandbox = await createGitSandbox();
    sandboxes.push(sandbox);
    const error = await sandbox
      .git(["-c", "alias.die=!echo dying >&2; kill -KILL $PPID", "die"])
      .then(
        () => undefined,
        (e: Error & { stderr?: string }) => e,
      );
    expect(error?.message).toMatch(/failed \(SIGKILL\)/);
    expect(error?.stderr).toContain("dying");
  });
});
