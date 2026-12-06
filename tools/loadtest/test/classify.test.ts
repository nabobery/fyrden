import { describe, expect, it } from "vitest";
import { isCpuLimitError } from "../api/classify.js";

describe("isCpuLimitError", () => {
  it("takes Cloudflare's cf-error-type header first, whatever the body", () => {
    expect(
      isCpuLimitError({
        status: 503,
        contentType: "text/html",
        body: "<html/>",
        errorType: "1102",
      }),
    ).toBe(true);
    expect(
      isCpuLimitError({
        status: 503,
        contentType: "text/html",
        body: "Error 1102",
        errorType: "1101",
      }),
    ).toBe(false);
  });

  it("takes Cloudflare's structured JSON error for 1102", () => {
    const problem = (fields: object) => JSON.stringify({ cloudflare_error: true, ...fields });
    const json = "application/problem+json; charset=utf-8";
    expect(
      isCpuLimitError({
        status: 503,
        contentType: json,
        body: problem({ error_code: 1102 }),
        errorType: "",
      }),
    ).toBe(true);
    expect(
      isCpuLimitError({
        status: 500,
        contentType: json,
        body: problem({ error_code: 1101 }),
        errorType: "",
      }),
    ).toBe(false);
    expect(
      isCpuLimitError({
        status: 503,
        contentType: "application/json",
        body: JSON.stringify({ error_code: 1102 }),
        errorType: "",
      }),
    ).toBe(false);
    expect(
      isCpuLimitError({
        status: 503,
        contentType: "application/json",
        body: "{not json",
        errorType: "",
      }),
    ).toBe(false);
  });

  it("takes a Cloudflare error page naming 1102", () => {
    expect(
      isCpuLimitError({
        status: 503,
        contentType: "text/plain",
        body: "error code: 1102",
        errorType: "",
      }),
    ).toBe(true);
    expect(
      isCpuLimitError({
        status: 503,
        contentType: "text/html; charset=UTF-8",
        body: "<title>Worker exceeded resource limits | Error 1102</title>",
        errorType: "",
      }),
    ).toBe(true);
    expect(
      isCpuLimitError({
        status: 503,
        contentType: "text/html",
        body: '<h1><span data-translate="error">Error</span><span class="cf-error-code">1102</span></h1>',
        errorType: "",
      }),
    ).toBe(true);
    expect(
      isCpuLimitError({
        status: 503,
        contentType: "text/html",
        body: '<h1 class="cf-error-code">1102</h1>',
        errorType: "",
      }),
    ).toBe(true);
  });

  it("takes 1102 under another 5xx status", () => {
    expect(
      isCpuLimitError({ status: 500, contentType: "text/html", body: "Error 1102", errorType: "" }),
    ).toBe(true);
  });

  it("leaves Fyrden's own JSON 503 alone, even when it mentions 1102", () => {
    expect(
      isCpuLimitError({
        status: 503,
        contentType: "application/json",
        body: '{"ok":false,"requestId":"1102"}',
        errorType: "",
      }),
    ).toBe(false);
  });

  it("leaves other answers alone", () => {
    expect(
      isCpuLimitError({ status: 429, contentType: "text/plain", body: "1102", errorType: "" }),
    ).toBe(false);
    expect(
      isCpuLimitError({
        status: 503,
        contentType: "text/plain",
        body: "error code: 1101",
        errorType: "",
      }),
    ).toBe(false);
    expect(
      isCpuLimitError({ status: 503, contentType: "text/plain", body: "11020", errorType: "" }),
    ).toBe(false);
    expect(
      isCpuLimitError({ status: 200, contentType: "text/plain", body: "1102", errorType: "" }),
    ).toBe(false);
  });

  it("leaves a 5xx page alone when 1102 appears outside an error code", () => {
    expect(
      isCpuLimitError({
        status: 502,
        contentType: "text/html",
        body: "<p>Bad gateway. Request ID: ab1102cd</p>",
        errorType: "",
      }),
    ).toBe(false);
    for (const body of [
      "Request ID: error1102a",
      "error 11020",
      '<p data-note="cf-error-code">1102</p>',
      '<p class="not-cf-error-code">1102</p>',
    ])
      expect(isCpuLimitError({ status: 503, contentType: "text/html", body, errorType: "" })).toBe(
        false,
      );
    expect(
      isCpuLimitError({ status: 503, contentType: "text/plain", body: "1102", errorType: "" }),
    ).toBe(false);
  });
});
