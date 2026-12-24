// Anonymous reads under `wrangler dev`, with the deployment's settings on: stock git clones a
// public repository with no credential, and a private one only through its credential helper
// (git sends credentials after the 401 challenge, which anonymous git keeps for a private
// repository); the API serves the public one's summary and gets the same 404 for a private one
// as for a missing one.
import { spawn } from "node:child_process";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type Forge, type Run, startForge } from "./forge.js";

let forge: Forge;

function run(args: readonly string[], env: Record<string, string> = {}): Promise<Run> {
  return new Promise((done, fail) => {
    const child = spawn("git", args, {
      cwd: forge.scratch,
      env: {
        PATH: process.env.PATH ?? "",
        HOME: forge.scratch,
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_TERMINAL_PROMPT: "0",
        ...env,
      },
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d: Buffer) => {
      stdout += d;
    });
    child.stderr.on("data", (d: Buffer) => {
      stderr += d;
    });
    child.on("error", fail);
    child.on("close", (code) => done({ code, stdout, stderr }));
    child.stdin.end();
  });
}

const rest = (method: string, path: string, body?: unknown) =>
  fetch(`${forge.origin}/api${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${forge.admin.token}`,
      "Content-Type": "application/json",
      "Idempotency-Key": crypto.randomUUID(),
    },
    ...(body !== undefined && { body: JSON.stringify(body) }),
  });

async function repo(name: string, visibility: "public" | "private") {
  expect((await rest("POST", "/user/repos", { name })).status).toBe(201);
  const path = `/repos/${forge.admin.handle}/${name}`;
  expect(
    (
      await rest("POST", `${path}/file-commits`, {
        branch: "main",
        message: "first",
        changes: [{ path: "a.txt", content: "a\n" }],
      })
    ).status,
  ).toBe(201);
  if (visibility === "public")
    expect((await rest("PUT", `${path}/visibility`, { visibility })).status).toBe(200);
}

const remote = (name: string) => `${forge.origin}/${forge.admin.handle}/${name}.git`;

beforeAll(async () => {
  forge = await startForge("anonymous-reads", {
    vars: { FYRDEN_ANONYMOUS_READS: "on", FYRDEN_ANONYMOUS_GIT: "on" },
  });
  await repo("shown", "public");
  await repo("hidden", "private");
}, 180_000);

afterAll(async () => {
  await forge?.stop();
});

describe("anonymous reads", () => {
  it("clones a public repository with no credential, and a private one only with its credential", async () => {
    const open = await run(["clone", "-q", remote("shown"), join(forge.scratch, "shown")]);
    expect(open.code, open.stderr).toBe(0);

    const refused = await run(["clone", "-q", remote("hidden"), join(forge.scratch, "refused")]);
    expect(refused.code).not.toBe(0);
    expect(refused.stderr).toMatch(/Authentication failed|could not read Username/);

    const helper = `!f() { echo username=x; echo password=${forge.admin.token}; }; f`;
    const signedIn = await run([
      "-c",
      `credential.helper=${helper}`,
      "clone",
      "-q",
      remote("hidden"),
      join(forge.scratch, "hidden"),
    ]);
    expect(signedIn.code, signedIn.stderr).toBe(0);
  });

  it("reads a public repository's summary with no credential, and answers private and missing alike", async () => {
    const get = (name: string) => fetch(`${forge.origin}/api/repos/${forge.admin.handle}/${name}`);
    const shown = await get("shown");
    expect(shown.status).toBe(200);
    expect(shown.headers.get("Cache-Control")).toBe("no-store");
    const [hidden, missing] = [await get("hidden"), await get("missing")];
    expect([hidden.status, missing.status]).toEqual([404, 404]);
    const detail = async (res: Response, name: string) =>
      ((await res.json()) as { detail: string }).detail.replace(name, "<name>");
    expect(await detail(hidden, "hidden")).toBe(await detail(missing, "missing"));
  });
});
