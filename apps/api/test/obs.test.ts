import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { currentInvocation } from "@fyrden/adapters-cloudflare/obs";
import { describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { logs } from "./setup/log-capture.js";

describe("request logging", () => {
  it("logs the request id in the Worker and inside the Durable Object", async () => {
    const res = await exports.default.fetch("https://fyrden.test/healthz", {
      headers: { "X-Request-Id": "req-obs-1" },
    });
    expect(res.status).toBe(200);
    const entries = logs.entries().filter((e) => e.requestId === "req-obs-1");
    expect(entries.find((e) => e.do === "RepoDO")?.msg).toBe("healthz probe");
    expect(entries.find((e) => e.msg === "request")).toMatchObject({
      route: "/healthz",
      status: 200,
      method: "GET",
    });
  });

  it("redacts a token smuggled into the request id (base64url with a suffix)", async () => {
    const token = `fyrden_pat_${"Q".repeat(36)}`;
    const encoded = `${btoa(token).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "")}AA`;
    const res = await exports.default.fetch("https://fyrden.test/no-such-route", {
      headers: { "X-Request-Id": encoded },
    });
    expect(res.status).toBe(404);
    // The shared log capture fails this test if the encoded token was logged.
    expect(logs.lines.some((line) => line.includes('"msg":"request"'))).toBe(true);
  });

  it("logs an unhandled error through redaction and answers with a generic problem", async () => {
    const token = `fyrden_pat_${"E".repeat(36)}`;
    const app = createApp();
    app.get("/boom", () => {
      throw new Error(`storage failed for ${token}`);
    });
    const ctx = createExecutionContext();
    const res = await app.request("https://fyrden.test/boom", {}, env, ctx);
    await waitOnExecutionContext(ctx);
    expect(res.status).toBe(500);
    expect(res.headers.get("Content-Type")).toContain("application/problem+json");
    const body = await res.text();
    expect(JSON.parse(body)).toMatchObject({ status: 500, code: "internal_error" });
    expect(body).not.toContain("storage failed");
    expect(logs.entries().find((e) => e.msg === "unhandled error")).toBeDefined();
    // The shared log capture also fails the test if the token reached a log.
    expect(logs.lines.join("\n")).not.toContain(token);
  });

  it("never logs the Authorization header value", async () => {
    const token = `fyrden_pat_${"Z".repeat(36)}`;
    await exports.default.fetch(`https://fyrden.test/healthz?token=${token}`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(logs.lines.join("\n")).not.toContain(token);
  });
});

describe("a refused metrics write", () => {
  /** Refuses the `/stream` request's count, as past the limit of that request's invocation, and records the rest. */
  function refusingStream() {
    const accepted: string[][] = [];
    const dataset: AnalyticsEngineDataset = {
      writeDataPoint(point) {
        const blobs = (point?.blobs ?? []).map(String);
        if (point?.indexes?.[0] === "http.request" && blobs[0] === "/stream")
          throw new Error("Analytics Engine refused the write.");
        if (point?.indexes?.[0] === "http.request") accepted.push(blobs);
      },
    };
    return { dataset, accepted };
  }
  const refusals = () => logs.entries().filter((e) => e.msg === "metrics refused");

  it("is logged by the request whose count was refused, while another request ends first", async () => {
    const { dataset, accepted } = refusingStream();
    const app = createApp();
    let releaseStream = () => {};
    app.get("/stream", () => {
      releaseStream = currentInvocation()?.hold() ?? releaseStream;
      return new Response("streaming");
    });
    app.get("/other", () => new Response("ok"));
    const ctx = createExecutionContext();
    const metricsEnv = { ...env, METRICS: dataset };
    const streamed = await app.request("https://fyrden.test/stream", {}, metricsEnv, ctx);
    expect(streamed.status).toBe(200);
    const other = await app.request("https://fyrden.test/other", {}, metricsEnv, ctx);
    expect(other.status).toBe(200);
    expect(accepted).toEqual([["/other", "GET", "200", "deployment", "", ""]]);
    expect(refusals()).toEqual([]);
    releaseStream();
    await waitOnExecutionContext(ctx);
    expect(refusals()).toEqual([
      expect.objectContaining({ where: "worker", op: "GET /stream", refused: 1, outside: 0 }),
    ]);
  });
});
