import { describe, expect, it } from "vitest";
import { tokenFor, tokenList } from "../api/tokens.js";
import { count, redactedMessage, redactTokens, target } from "../git/lib/config.ts";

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
    expect(target(env)).toEqual({
      origin: "http://127.0.0.1:8787",
      token: "fyd_secret_value",
      tokens: ["fyd_secret_value"],
    });
  });

  it("reads several tokens, the first as the run's own", () => {
    const several = {
      FYRDEN_LOADTEST_ORIGIN: env.FYRDEN_LOADTEST_ORIGIN,
      FYRDEN_LOADTEST_TOKENS: "fyd_a,fyd_b",
    };
    expect(target(several)).toMatchObject({ token: "fyd_a", tokens: ["fyd_a", "fyd_b"] });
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

describe("tokenList", () => {
  it("takes FYRDEN_LOADTEST_TOKEN alone", () => {
    expect(tokenList({ FYRDEN_LOADTEST_TOKEN: "fyd_one" })).toEqual(["fyd_one"]);
  });

  it("splits FYRDEN_LOADTEST_TOKENS on commas, spaces and newlines", () => {
    expect(tokenList({ FYRDEN_LOADTEST_TOKENS: " fyd_a, fyd_b\nfyd_c\t,,fyd_d\n" })).toEqual([
      "fyd_a",
      "fyd_b",
      "fyd_c",
      "fyd_d",
    ]);
  });

  it("refuses both variables, none, and a repeated token, without showing a value", () => {
    const cases: [Record<string, string>, RegExp][] = [
      [{ FYRDEN_LOADTEST_TOKEN: "fyd_x1", FYRDEN_LOADTEST_TOKENS: "fyd_y1" }, /not both/],
      [{}, /FYRDEN_LOADTEST_TOKEN is not set/],
      [{ FYRDEN_LOADTEST_TOKENS: " , " }, /FYRDEN_LOADTEST_TOKEN is not set/],
      [{ FYRDEN_LOADTEST_TOKENS: "fyd_x1,fyd_y1,fyd_x1" }, /more than once/],
    ];
    for (const [given, message] of cases) {
      let thrown = "";
      try {
        tokenList(given);
      } catch (error) {
        thrown = (error as Error).message;
      }
      expect(thrown).toMatch(message);
      expect(thrown).not.toMatch(/fyd_/);
    }
  });
});

describe("tokenFor", () => {
  it("takes the tokens in turn", () => {
    const tokens = ["fyd_a", "fyd_b", "fyd_c"];
    expect(Array.from({ length: 7 }, (_, n) => tokenFor(tokens, n))).toEqual([
      "fyd_a",
      "fyd_b",
      "fyd_c",
      "fyd_a",
      "fyd_b",
      "fyd_c",
      "fyd_a",
    ]);
  });
});

describe("redactTokens", () => {
  it("removes every token, and each one's Basic form", () => {
    const tokens = ["fyd_first_secret", "fyd_second_secret"];
    const basic = (t: string) => Buffer.from(`x-access-token:${t}`).toString("base64");
    const text = tokens.map((t) => `${t} ${basic(t)}`).join(" | ");
    const redacted = redactTokens(text, tokens);
    for (const t of tokens) {
      expect(redacted).not.toContain(t);
      expect(redacted).not.toContain(basic(t));
    }
  });
});

describe("redactedMessage", () => {
  it("is an error's message without any token, plain or Basic", () => {
    const tokens = new Set(["fyd_first_secret", "fyd_minted_mid_run"]);
    const basic = Buffer.from("x-access-token:fyd_minted_mid_run").toString("base64");
    const message = redactedMessage(
      new Error(`creating x: HTTP 500 {"echo":"fyd_first_secret ${basic}"}`),
      tokens,
    );
    expect(message).toBe('creating x: HTTP 500 {"echo":"<token> <credentials>"}');
  });

  it("prints a thrown value that is not an Error", () => {
    expect(redactedMessage("fyd_first_secret", ["fyd_first_secret"])).toBe("<token>");
  });
});
