import { describe, expect, it } from "vitest";
import { checkOrigin, proxyVariables } from "../api/origin.js";

describe("checkOrigin", () => {
  it.each([
    ["http://localhost:8787", "http://localhost:8787"],
    ["http://127.0.0.1:8787/", "http://127.0.0.1:8787"],
    ["http://127.255.0.9", "http://127.255.0.9"],
    ["http://[::1]:8787", "http://[::1]:8787"],
    ["HTTP://LOCALHOST:1", "http://localhost:1"],
  ])("takes the loopback origin %j", (value, origin) => {
    expect(checkOrigin(value, false)).toBe(origin);
  });

  it.each([
    "http://example.com",
    "https://staging.example.com",
    "http://127.0.0.1.example.com",
    "http://localhost.example.com",
    "http://128.0.0.1",
    "http://127.0.0.256",
    "http://[::2]",
    "http://0.0.0.0:8787",
  ])("refuses the remote origin %j unless remote targets are allowed", (value) => {
    expect(() => checkOrigin(value, false)).toThrow(/FYRDEN_LOADTEST_ALLOW_REMOTE=1/);
  });

  it("takes a remote origin once remote targets are allowed", () => {
    expect(checkOrigin("https://staging.example.com/", true)).toBe("https://staging.example.com");
  });

  it.each([
    "http://u:p@127.0.0.1",
    "http://127.0.0.1/x",
    "http://127.0.0.1?x",
    "ftp://127.0.0.1",
    "http://127.0.0.1:99999",
    "127.0.0.1:8787",
    "",
  ])("refuses %j, which is not an origin, and never echoes it", (value) => {
    for (const allowRemote of [false, true]) {
      let message = "";
      try {
        checkOrigin(value, allowRemote);
      } catch (error) {
        message = (error as Error).message;
      }
      expect(message).toMatch(/FYRDEN_LOADTEST_ORIGIN must be an http\(s\) origin/);
      expect(message).not.toContain("u:p");
    }
  });
});

describe("proxyVariables", () => {
  it("names the proxy variables that are set, in any case", () => {
    expect(
      proxyVariables({
        HTTP_PROXY: "http://p.invalid",
        https_proxy: "http://p.invalid",
        ALL_PROXY: "",
        no_proxy: "x",
        PATH: "/bin",
      }),
    ).toEqual(["HTTP_PROXY", "https_proxy", "no_proxy"]);
  });
});
