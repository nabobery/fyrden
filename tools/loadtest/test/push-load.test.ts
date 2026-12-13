import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  basicAuthorization,
  checkGitVersion,
  cliToken,
  gitCredentialEnv,
  gitHttpStatus,
  type PushLoadReport,
  redactCredentials,
  roundedReport,
  runGit,
  runPushLoad,
} from "../../ci/src/push-load.ts";

const token = `fyd_synthetic_${crypto.randomUUID().replaceAll("-", "")}`;
const encoded = Buffer.from(`x-access-token:${token}`).toString("base64");
const secondToken = `fyd_synthetic_${crypto.randomUUID().replaceAll("-", "")}`;
const secondEncoded = Buffer.from(`x-access-token:${secondToken}`).toString("base64");

describe("gitCredentialEnv", () => {
  const inherited = {
    PATH: "/usr/bin",
    FYRDEN_LOADTEST_TOKEN: token,
    FYRDEN_LOADTEST_TOKENS: secondToken,
    FYRDEN_LOADTEST_ADMIN_TOKEN: "fyd_synthetic_admin",
    GIT_TRACE: "/tmp/t",
    GIT_TRACE_CURL: "/tmp/c",
    GIT_TRACE_PACKET: "1",
    GIT_TRACE2: "/tmp/t2",
    GIT_TRACE2_EVENT: "/tmp/e",
    GIT_TRACE2_PERF: "/tmp/p",
    GIT_CURL_VERBOSE: "1",
    GIT_CONFIG_PARAMETERS: "'http.extraheader'='X: y'",
    GIT_CONFIG_COUNT: "3",
    GIT_CONFIG_KEY_2: "trace2.eventTarget",
    GIT_CONFIG_VALUE_2: "/tmp/x",
    http_proxy: "http://proxy.invalid:1",
    https_proxy: "http://proxy.invalid:1",
    HTTP_PROXY: "http://proxy.invalid:1",
    HTTPS_PROXY: "http://proxy.invalid:1",
    ALL_PROXY: "http://proxy.invalid:1",
    all_proxy: "http://proxy.invalid:1",
    NO_PROXY: "example.com",
    no_proxy: "example.com",
  };
  const env = gitCredentialEnv(inherited, "/home/load", token);

  it("keeps the setup and other clients' tokens out of git's environment", () => {
    expect(env.FYRDEN_LOADTEST_TOKEN).toBeUndefined();
    expect(env.FYRDEN_LOADTEST_TOKENS).toBeUndefined();
    expect(env.FYRDEN_LOADTEST_ADMIN_TOKEN).toBeUndefined();
  });

  it("sends the token as a Basic header from configuration variables, not redirects", () => {
    expect(env.GIT_CONFIG_COUNT).toBe("3");
    expect([env.GIT_CONFIG_KEY_0, env.GIT_CONFIG_VALUE_0]).toEqual([
      "http.extraHeader",
      `Authorization: Basic ${encoded}`,
    ]);
    expect([env.GIT_CONFIG_KEY_1, env.GIT_CONFIG_VALUE_1]).toEqual([
      "http.followRedirects",
      "false",
    ]);
    expect(env.GIT_CONFIG_KEY_3).toBeUndefined();
    expect(env.GIT_CONFIG_PARAMETERS).toBeUndefined();
  });

  it("connects directly: no proxy from the environment or from configuration", () => {
    expect([env.GIT_CONFIG_KEY_2, env.GIT_CONFIG_VALUE_2]).toEqual(["http.proxy", ""]);
    for (const name of [
      "http_proxy",
      "https_proxy",
      "HTTP_PROXY",
      "HTTPS_PROXY",
      "ALL_PROXY",
      "all_proxy",
      "NO_PROXY",
      "no_proxy",
    ])
      expect(env[name], name).toBeUndefined();
  });

  it("turns every trace off and keeps the rest of the environment", () => {
    for (const name of ["GIT_TRACE", "GIT_TRACE_CURL", "GIT_TRACE_PACKET", "GIT_CURL_VERBOSE"])
      expect(env[name], name).toBeUndefined();
    for (const name of ["GIT_TRACE2", "GIT_TRACE2_EVENT", "GIT_TRACE2_PERF"])
      expect(env[name], name).toBe("0");
    expect(env.PATH).toBe("/usr/bin");
    expect(env.HOME).toBe("/home/load");
    expect(env.GIT_CONFIG_NOSYSTEM).toBe("1");
  });
});

describe("gitHttpStatus", () => {
  it("reads the status from git's HTTP error", () => {
    expect(
      gitHttpStatus(
        "fatal: unable to access 'http://127.0.0.1:1/load/x.git/': The requested URL returned error: 503\n",
      ),
    ).toBe(503);
    expect(
      gitHttpStatus("error: RPC failed; HTTP 429 curl 22 The requested URL returned error: 429\n"),
    ).toBe(429);
  });

  it("finds no status in a message that only names a number, such as a repository's", () => {
    expect(
      gitHttpStatus(
        "remote: Repository not found.\nfatal: repository 'http://127.0.0.1:1/load/429.git/' not found\n",
      ),
    ).toBeUndefined();
    expect(
      gitHttpStatus(
        "fatal: unable to access 'http://127.0.0.1:503/load/429.git/': Failed to connect",
      ),
    ).toBeUndefined();
  });

  it("reads git's own diagnostic, not the server's remote: lines", () => {
    expect(
      gitHttpStatus(
        "remote: upstream said 429 Too Many Requests\n" +
          "remote: fatal: The requested URL returned error: 429\n" +
          "error: RPC failed; HTTP 500 curl 22 The requested URL returned error: 500\n" +
          "fatal: the remote end hung up unexpectedly\n",
      ),
    ).toBe(500);
    expect(gitHttpStatus("remote: error: The requested URL returned error: 429\n")).toBeUndefined();
  });
});

describe("checkGitVersion", () => {
  it.each(["git version 2.32.0", "git version 2.50.1 (Apple Git-155)", "git version 3.0.0\n"])(
    "takes %j",
    (text) => {
      expect(() => checkGitVersion(text)).not.toThrow();
    },
  );

  it.each(["git version 2.31.8", "git version 1.9.5", "not git"])("refuses %j", (text) => {
    expect(() => checkGitVersion(text)).toThrow(/git 2\.32 or later/);
  });
});

describe("runGit", () => {
  it("reports git's exit when git stops reading its input early", async () => {
    const result = await runGit(["--version"], tmpdir(), process.env, "x".repeat(8 << 20));
    expect(result.code).toBe(0);
    expect(result.stdout).toMatch(/^git version /);
  });
});

describe("roundedReport", () => {
  it("rounds latencies to whole milliseconds for output only", () => {
    const report: PushLoadReport = {
      agents: 1,
      pushes: 2,
      failed: 0,
      failed429: 0,
      failed503: 0,
      seconds: 1.23456,
      pushesPerSecond: 1.6200001,
      latencyMs: { p50: 4999.4, p95: 4999.6, max: 5000.2 },
      errors: [],
    };
    expect(roundedReport(report)).toMatchObject({
      seconds: 1.23,
      pushesPerSecond: 1.62,
      latencyMs: { p50: 4999, p95: 5000, max: 5000 },
    });
    expect(report.latencyMs.p95).toBe(4999.6);
  });
});

describe("cliToken", () => {
  it("refuses ambiguous token sources", () => {
    expect(
      cliToken("-", { FYRDEN_LOADTEST_TOKEN: "one", FYRDEN_LOADTEST_TOKENS: "two,three" }),
    ).toBeUndefined();
  });

  it("takes FYRDEN_LOADTEST_TOKEN for -, and nothing for any other argument", () => {
    expect(cliToken("-", { FYRDEN_LOADTEST_TOKEN: "fyd_env" })).toBe("fyd_env");
    expect(cliToken("-", {})).toBeUndefined();
    expect(cliToken("fyd_given", {})).toBeUndefined();
    expect(cliToken("fyd_given", { FYRDEN_LOADTEST_TOKEN: "fyd_env" })).toBeUndefined();
    expect(cliToken(undefined, { FYRDEN_LOADTEST_TOKEN: "fyd_env" })).toBeUndefined();
  });

  it("refuses a token given as an argument with a usage that does not repeat it", async () => {
    const reached: string[] = [];
    const server = createServer((req, res) => {
      reached.push(`${req.method} ${req.url}`);
      res.writeHead(500).end();
    });
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const pushLoad = join(import.meta.dirname, "../../ci/src/push-load.ts");
    const child = spawn(process.execPath, [pushLoad, origin, token, "load/x", "1", "1"], {
      env: { ...process.env, FYRDEN_LOADTEST_TOKEN: secondToken },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let output = "";
    const collect = (chunk: string) => {
      output += chunk;
    };
    child.stdout?.setEncoding("utf8").on("data", collect);
    child.stderr?.setEncoding("utf8").on("data", collect);
    const [code] = (await once(child, "close")) as [number | null];
    await new Promise<void>((done) => server.close(() => done()));
    expect(code).toBe(2);
    expect(output).toMatch(/^usage: push-load\.ts <git-base-url> - /);
    expect(output.includes(token), "the argument was repeated").toBe(false);
    expect(reached).toEqual([]);
  }, 30_000);

  it("takes the first of FYRDEN_LOADTEST_TOKENS for - when FYRDEN_LOADTEST_TOKEN is unset", () => {
    expect(cliToken("-", { FYRDEN_LOADTEST_TOKENS: " fyd_a, fyd_b" })).toBe("fyd_a");
    expect(cliToken("-", { FYRDEN_LOADTEST_TOKENS: " , " })).toBeUndefined();
  });
});

describe("redactCredentials", () => {
  it("removes the token, its Basic form and the header value", () => {
    const text = `a ${token} b ${encoded} c Authorization: ${basicAuthorization(token)}`;
    const redacted = redactCredentials(text, token);
    expect(redacted).not.toContain(token);
    expect(redacted).not.toContain(encoded);
  });
});

// Real git against a local smart HTTP server (git http-backend) that demands the header,
// with a `git` on PATH that records every command line and each clone's config.
describe("runPushLoad against git http-backend", () => {
  let scratch = "";
  let server: Server | undefined;
  let origin = "";
  const authorizations: (string | undefined)[] = [];
  const pushAuthorizations: (string | undefined)[] = [];
  const pushesBeforeStart: string[] = [];
  let started = false;
  let proxy: Server | undefined;
  let proxied = 0;

  beforeAll(async () => {
    scratch = await mkdtemp(join(tmpdir(), "fyrden-push-load-test-"));
    const backend = join(
      execFileSync("git", ["--exec-path"]).toString().trim(),
      "git-http-backend",
    );
    const realGit = execFileSync("sh", ["-c", "command -v git"]).toString().trim();
    const root = join(scratch, "repos");
    const bare = join(root, "load", "repo.git");
    execFileSync(realGit, ["init", "-q", "--bare", "-b", "main", bare]);
    execFileSync(realGit, ["-C", bare, "config", "http.receivepack", "true"]);
    const seed = join(scratch, "seed");
    const ident = ["-c", "user.name=Seed", "-c", "user.email=seed@fyrden.invalid"];
    execFileSync(realGit, ["init", "-q", "-b", "main", seed]);
    await writeFile(join(seed, "README.md"), "seed\n");
    execFileSync(realGit, ["-C", seed, "add", "-A"]);
    execFileSync(realGit, ["-C", seed, ...ident, "commit", "-q", "-m", "seed"]);
    execFileSync(realGit, ["-C", seed, "push", "-q", bare, "main"]);

    server = createServer((req, res) => {
      authorizations.push(req.headers.authorization);
      if (
        req.headers.authorization !== basicAuthorization(token) &&
        req.headers.authorization !== basicAuthorization(secondToken)
      ) {
        res.writeHead(401, { "WWW-Authenticate": 'Basic realm="load"' }).end();
        return;
      }
      const url = new URL(req.url ?? "/", "http://local");
      if (req.method === "POST" && url.pathname.endsWith("/git-receive-pack")) {
        pushAuthorizations.push(req.headers.authorization);
        if (!started) pushesBeforeStart.push(url.pathname);
      }
      const child = spawn(backend, [], {
        env: {
          PATH: process.env.PATH,
          GIT_PROJECT_ROOT: root,
          GIT_HTTP_EXPORT_ALL: "1",
          REMOTE_USER: "load",
          PATH_INFO: url.pathname,
          QUERY_STRING: url.search.slice(1),
          REQUEST_METHOD: req.method ?? "GET",
          CONTENT_TYPE: req.headers["content-type"] ?? "",
          HTTP_CONTENT_ENCODING: req.headers["content-encoding"] ?? "",
          GIT_PROTOCOL: String(req.headers["git-protocol"] ?? ""),
        },
      });
      req.pipe(child.stdin);
      const chunks: Buffer[] = [];
      child.stdout.on("data", (d: Buffer) => chunks.push(d));
      child.on("close", () => {
        const out = Buffer.concat(chunks);
        const split = out.indexOf("\r\n\r\n");
        const head = out.subarray(0, split).toString().split("\r\n");
        let status = 200;
        const headers: Record<string, string> = {};
        for (const line of head) {
          const [name, ...rest] = line.split(": ");
          if (!name) continue;
          if (name.toLowerCase() === "status") status = Number.parseInt(rest.join(": "), 10);
          else headers[name] = rest.join(": ");
        }
        res.writeHead(status, headers).end(out.subarray(split + 4));
      });
    });
    await new Promise<void>((done) => server?.listen(0, "127.0.0.1", done));
    origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

    const bin = join(scratch, "bin");
    execFileSync("mkdir", ["-p", bin]);
    await writeFile(
      join(bin, "git"),
      [
        "#!/bin/sh",
        'printf "argv: %s\\n" "$*" >> "$LOAD_TEST_LOG"',
        `"${realGit}" "$@"`,
        "code=$?",
        'if [ "$1" = clone ]; then for a; do last=$a; done; cat "$last/.git/config" >> "$LOAD_TEST_LOG"; fi',
        "exit $code",
        "",
      ].join("\n"),
    );
    await chmod(join(bin, "git"), 0o755);
    proxy = createServer((_req, res) => {
      proxied++;
      res.writeHead(502).end();
    });
    await new Promise<void>((done) => proxy?.listen(0, "127.0.0.1", done));
    const proxyUrl = `http://127.0.0.1:${(proxy.address() as AddressInfo).port}`;
    for (const name of ["http_proxy", "HTTP_PROXY", "https_proxy", "HTTPS_PROXY", "ALL_PROXY"])
      vi.stubEnv(name, proxyUrl);
    vi.stubEnv("PATH", `${bin}:${process.env.PATH}`);
    vi.stubEnv("LOAD_TEST_LOG", join(scratch, "git.log"));
    vi.stubEnv("GIT_TRACE", join(scratch, "trace.log"));
    vi.stubEnv("GIT_TRACE_CURL", join(scratch, "curl.log"));
    vi.stubEnv("GIT_TRACE2_EVENT", join(scratch, "trace2.json"));
    vi.stubEnv("GIT_CURL_VERBOSE", "1");
  });

  afterAll(async () => {
    vi.unstubAllEnvs();
    await new Promise<void>((done) => (server ? server.close(() => done()) : done()));
    await new Promise<void>((done) => (proxy ? proxy.close(() => done()) : done()));
    if (scratch) await rm(scratch, { recursive: true, force: true });
  });

  it("pushes with the token in no argument, config, trace or message", async () => {
    let starts = 0;
    let pushed = 0;
    const report = await runPushLoad({
      origin,
      token,
      repo: "load/repo",
      agents: 2,
      pushesPerAgent: 2,
      prefix: "load/test",
      onStart: () => {
        starts++;
        started = true;
      },
      onPush: () => {
        pushed++;
      },
    });
    expect(report).toMatchObject({ pushes: 4, failed: 0, failed429: 0, failed503: 0, errors: [] });
    expect(starts).toBe(1);
    expect(pushed).toBe(4);
    expect(pushesBeforeStart).toEqual([]);
    expect(authorizations.length).toBeGreaterThan(0);
    expect(authorizations.every((a) => a === basicAuthorization(token))).toBe(true);
    expect(proxied).toBe(0);

    const log = await readFile(join(scratch, "git.log"), "utf8");
    expect(log).toContain("argv: push -q -- origin HEAD:refs/heads/load/test/agent-0");
    expect(log).toMatch(
      /argv: clone -q --branch main -- http:\/\/127\.0\.0\.1:\d+\/load\/repo\.git /,
    );
    expect(log).toMatch(/url = http:\/\/127\.0\.0\.1:\d+\/load\/repo\.git\n/);
    expect(log).not.toContain(token);
    expect(log).not.toContain(encoded);
    for (const trace of ["trace.log", "curl.log", "trace2.json"])
      expect(existsSync(join(scratch, trace)), trace).toBe(false);
  }, 60_000);

  it("spreads its agents over several tokens, each in no argument or config", async () => {
    authorizations.length = 0;
    pushAuthorizations.length = 0;
    const report = await runPushLoad({
      origin,
      token,
      tokens: [token, secondToken],
      repo: "load/repo",
      agents: 3,
      pushesPerAgent: 1,
      prefix: "load/several",
    });
    expect(report).toMatchObject({ pushes: 3, failed: 0, errors: [] });
    const sent = new Set(authorizations);
    expect(sent).toEqual(new Set([basicAuthorization(token), basicAuthorization(secondToken)]));
    const pushesWith = (t: string) =>
      pushAuthorizations.filter((a) => a === basicAuthorization(t)).length;
    expect(pushAuthorizations).toHaveLength(3);
    expect([pushesWith(token), pushesWith(secondToken)]).toEqual([2, 1]);

    const log = await readFile(join(scratch, "git.log"), "utf8");
    for (const secret of [token, encoded, secondToken, secondEncoded])
      expect(log).not.toContain(secret);
  }, 60_000);
});
