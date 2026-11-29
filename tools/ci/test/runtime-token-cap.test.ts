import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const root = resolve(import.meta.dirname, "../../..");
const declared = (text: string, name: string) =>
  new RegExp(`const ${name} = (\\d+);`).exec(text)?.[1];

describe("the runner test's copy of the runtime token's size cap", () => {
  it("equals the API's", async () => {
    const api = await readFile(resolve(root, "apps/api/src/ci/artifacts/runtime-token.ts"), "utf8");
    const runner = await readFile(resolve(root, "tools/ci/runner/runner.test.ts"), "utf8");
    const cap = declared(api, "MAX_RUNTIME_TOKEN_BYTES");
    expect(cap).toBeDefined();
    expect(declared(runner, "RUNTIME_TOKEN_MAX_BYTES")).toBe(cap);
  });
});
