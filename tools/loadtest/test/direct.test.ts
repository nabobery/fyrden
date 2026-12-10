import { afterEach, describe, expect, it, vi } from "vitest";
import { debugPrintsHeaders, directRequest } from "../git/lib/direct.ts";

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("debugPrintsHeaders", () => {
  it.each(["http", "HTTPS", "http2", "net", "tls", "fs,tls", "fs, net", "*", "ht*", "Ne*"])(
    "is true for %j",
    (value) => {
      expect(debugPrintsHeaders(value)).toBe(true);
    },
  );

  it.each([undefined, "", "fs", "httpx", "module,fs", "h", ",,", "http3"])(
    "is false for %j",
    (value) => {
      expect(debugPrintsHeaders(value)).toBe(false);
    },
  );
});

describe("directRequest", () => {
  it("refuses a request carrying a credential while NODE_DEBUG could print it", async () => {
    vi.stubEnv("NODE_DEBUG", "fs,HTTP");
    for (const headers of [
      { Authorization: "Bearer fyd_synthetic_debug" },
      { "X-Fyrden-Bootstrap-Secret": "synthetic-secret" },
    ]) {
      const refused = directRequest("http://127.0.0.1:1/api/user", { headers });
      await expect(refused).rejects.toThrow(/^NODE_DEBUG /);
      await expect(refused).rejects.not.toThrow(/fs,HTTP/);
    }
  });

  it("sends a request without a credential whatever NODE_DEBUG says", async () => {
    vi.stubEnv("NODE_DEBUG", "http");
    await expect(directRequest("http://127.0.0.1:1/healthz")).rejects.not.toThrow(/NODE_DEBUG/);
  });
});
