import { describe, expect, it } from "vitest";
import { count, target } from "../git/lib/config.ts";

describe("count", () => {
  it("takes the default when the variable is unset or empty", () => {
    expect(count({}, "N", 5)).toBe(5);
    expect(count({ N: "" }, "N", 5)).toBe(5);
  });

  it("reads a positive whole number", () => {
    expect(count({ N: "2000" }, "N", 5)).toBe(2000);
  });

  it.each(["0", "-1", "1.5", "1e3", " 3", "abc", "1000001"])("refuses %j", (value) => {
    expect(() => count({ N: value }, "N", 5)).toThrow(/N must be a whole number from 1 to/);
  });
});

describe("target", () => {
  const env = {
    FYRDEN_LOADTEST_ORIGIN: "http://127.0.0.1:8787/",
    FYRDEN_LOADTEST_TOKEN: "fyd_secret_value",
  };

  it("reads the origin and the token", () => {
    expect(target(env)).toEqual({ origin: "http://127.0.0.1:8787", token: "fyd_secret_value" });
  });

  it("names the missing variable without showing any value", () => {
    expect(() => target({ FYRDEN_LOADTEST_ORIGIN: env.FYRDEN_LOADTEST_ORIGIN })).toThrow(
      "FYRDEN_LOADTEST_TOKEN is not set",
    );
  });

  it("refuses an origin with a path, credentials or another scheme", () => {
    for (const origin of ["http://127.0.0.1/x", "http://u:p@127.0.0.1", "ftp://127.0.0.1"]) {
      let message = "";
      try {
        target({ ...env, FYRDEN_LOADTEST_ORIGIN: origin });
      } catch (error) {
        message = (error as Error).message;
      }
      expect(message).toMatch(/FYRDEN_LOADTEST_ORIGIN must be an http\(s\) origin/);
      expect(message).not.toContain("p@127");
    }
  });

  it("refuses a remote origin unless FYRDEN_LOADTEST_ALLOW_REMOTE is 1", () => {
    const remote = { ...env, FYRDEN_LOADTEST_ORIGIN: "https://staging.example.com" };
    expect(() => target(remote)).toThrow(/loopback/);
    expect(() => target({ ...remote, FYRDEN_LOADTEST_ALLOW_REMOTE: "true" })).toThrow(/loopback/);
    expect(target({ ...remote, FYRDEN_LOADTEST_ALLOW_REMOTE: "1" }).origin).toBe(
      "https://staging.example.com",
    );
  });
});
