import { execFile } from "node:child_process";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import { basicCredentials } from "../../ci/src/push-load.ts";
import { cancelRun, mintUserToken, tokenFrom } from "../git/lib/forge.ts";

const servers: Server[] = [];

async function listen(handler: Parameters<typeof createServer>[1]): Promise<string> {
  const server = createServer(handler);
  servers.push(server);
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

afterEach(async () => {
  await Promise.all(
    servers.splice(0).map((s) => new Promise<void>((done) => s.close(() => done()))),
  );
});

describe("the forge's authenticated requests", () => {
  it("go straight to the target when Node is told to use a proxy", async () => {
    const proxied: string[] = [];
    const proxy = await listen((req, res) => {
      proxied.push(`${req.method} ${req.url} ${req.headers.authorization ?? ""}`);
      res.writeHead(502).end();
    });
    const reached: string[] = [];
    const origin = await listen((req, res) => {
      reached.push(`${req.method} ${req.url} ${req.headers.authorization ?? ""}`);
      if (req.method === "POST" && req.url === "/api/user/repos")
        res
          .writeHead(201, { "Content-Type": "application/json" })
          .end('{"full_name":"load/direct"}');
      else if (req.method === "POST")
        res.writeHead(201, { "Content-Type": "application/json" }).end('{"number":1}');
      else res.writeHead(204).end();
    });
    const { stdout } = await promisify(execFile)(
      process.execPath,
      [join(import.meta.dirname, "fixtures/forge-calls.ts")],
      {
        env: {
          ...process.env,
          FORGE_TEST_ORIGIN: origin,
          NODE_USE_ENV_PROXY: "1",
          HTTP_PROXY: proxy,
          http_proxy: proxy,
          NO_PROXY: "",
          no_proxy: "",
        },
      },
    );
    const bearer = "Bearer fyd_synthetic_forge";
    expect(proxied).toEqual([]);
    expect(reached).toEqual([
      `POST /api/user/repos ${bearer}`,
      `POST /api/repos/load/direct/pulls ${bearer}`,
      `DELETE /api/repos/load/direct ${bearer}`,
    ]);
    expect(stdout.trim()).toBe("204");
  });
});

describe("cancelRun", () => {
  it("stops when the requested delay would exceed the setup retry budget", async () => {
    let calls = 0;
    const origin = await listen((_req, res) => {
      calls++;
      res.writeHead(429, { "Retry-After": "301" }).end();
    });
    await expect(
      cancelRun({ origin, token: "fyd_synthetic_cancel" }, "load/x", "7"),
    ).rejects.toThrow("HTTP 429");
    expect(calls).toBe(1);
  });

  it("refuses a 409 that does not mean the run completed", async () => {
    const origin = await listen((_req, res) =>
      res.writeHead(409).end('{"code":"attempt_changed"}'),
    );
    await expect(
      cancelRun({ origin, token: "fyd_synthetic_cancel" }, "load/x", "7"),
    ).rejects.toThrow("HTTP 409 attempt_changed");
  });

  it.each([202, 204, 409])("takes %d: accepted, or the run already completed", async (status) => {
    const origin = await listen((_req, res) =>
      res.writeHead(status).end(status === 409 ? '{"code":"run_not_cancellable"}' : ""),
    );
    await expect(
      cancelRun({ origin, token: "fyd_synthetic_cancel" }, "load/x", "7"),
    ).resolves.toBeUndefined();
  });

  it("throws on any other answer, with its status and problem code", async () => {
    const origin = await listen((_req, res) =>
      res
        .writeHead(500, { "Content-Type": "application/problem+json" })
        .end('{"status":500,"code":"internal","detail":"broken"}'),
    );
    await expect(
      cancelRun({ origin, token: "fyd_synthetic_cancel" }, "load/x", "7"),
    ).rejects.toThrow(/^cancelling the run: HTTP 500 internal$/);
  });

  it("leaves out a body that is not a problem, so no part of a token in it is shown", async () => {
    const token = "fyd_synthetic_straddling_the_old_cut";
    const origin = await listen((_req, res) =>
      res.writeHead(500).end(`${"x".repeat(290)}${token} and more`),
    );
    await expect(
      cancelRun({ origin, token: "fyd_synthetic_cancel" }, "load/x", "7"),
    ).rejects.toThrow(/^cancelling the run: HTTP 500$/);
  });
});

const MINTED = "fyd_synthetic_minted_secret";
const MALFORMED_201S = [
  MINTED,
  `"${MINTED}`,
  `{"token":"${MINTED}`,
  `{"token":"${MINTED}",}`,
  `{"token":5}`,
  `{"token":""}`,
  `{"other":"${MINTED}"}`,
  "null",
  "",
];

function rejectionOf(work: () => unknown): Promise<string> {
  return Promise.resolve()
    .then(work)
    .then(
      () => "",
      (error: Error) => error.message,
    );
}

describe("a minted token's answer", () => {
  it.each(MALFORMED_201S)("refuses a 201 of %j with no part of its body", async (body) => {
    const origin = await listen((_req, res) => res.writeHead(201).end(body));
    const message = await rejectionOf(() =>
      mintUserToken({ origin, token: "fyd_synthetic_caller" }, "u1"),
    );
    expect(message).toBe("minting a user's token: HTTP 201, the answer is not JSON with a token");
  });

  it.each(MALFORMED_201S)(
    "refuses a bootstrap 201 of %j with no part of its body",
    async (body) => {
      const message = await rejectionOf(() =>
        tokenFrom({ status: 201, headers: {}, body: Buffer.from(body) }, "bootstrap"),
      );
      expect(message).toBe("bootstrap: HTTP 201, the answer is not JSON with a token");
    },
  );

  it("takes the token of a well-formed 201", async () => {
    const origin = await listen((_req, res) => res.writeHead(201).end(`{"token":"${MINTED}"}`));
    await expect(mintUserToken({ origin, token: "fyd_synthetic_caller" }, "u1")).resolves.toBe(
      MINTED,
    );
  });
});

describe("seed.ts run on its own", () => {
  it("prints a refusal whose problem code is a token with every token redacted", async () => {
    const tokens = ["fyd_synthetic_seed_first", "fyd_synthetic_seed_second"];
    const origin = await listen((_req, res) => {
      res.writeHead(500, { "Content-Type": "application/json" }).end(
        JSON.stringify({
          code: tokens[0],
          detail: tokens.flatMap((t) => [t, basicCredentials(t)]).join(" "),
        }),
      );
    });
    const failed = await promisify(execFile)(
      process.execPath,
      [join(import.meta.dirname, "../api/seed.ts"), "loadtest-seed"],
      {
        env: {
          ...process.env,
          FYRDEN_LOADTEST_ORIGIN: origin,
          FYRDEN_LOADTEST_TOKENS: tokens.join(","),
        },
      },
    ).catch((error: { code: number; stderr: string }) => error);
    expect("code" in failed && failed.code).toBe(1);
    expect(failed.stderr).toMatch(/^seeding failed: creating loadtest-seed: HTTP 500 <token>\n/);
    for (const token of tokens) {
      expect(failed.stderr).not.toContain(token);
      expect(failed.stderr).not.toContain(basicCredentials(token));
    }
  });
});
