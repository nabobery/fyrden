import { execFile } from "node:child_process";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";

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
