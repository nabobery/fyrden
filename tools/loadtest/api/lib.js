import { scenario } from "k6/execution";
import http from "k6/http";
import { Rate } from "k6/metrics";
import { isCpuLimitError } from "./classify.js";
import { checkOrigin, proxyVariables } from "./origin.js";
import { tokenFor, tokenList } from "./tokens.js";

/** Unexpected answers: anything but the scenario's expected status or a 429. */
export const errors = new Rate("fyrden_errors");
/** Cloudflare error 1102 (a Worker over its CPU or memory limit). */
export const cpuLimitErrors = new Rate("fyrden_cpu_limit_errors");
/** 429 answers: the token's (or `/healthz`'s global) rate limit, kept apart from errors. */
export const rateLimited = new Rate("fyrden_rate_limited");

function required(name) {
  const value = __ENV[name];
  if (!value) throw new Error(`${name} is not set`);
  return value;
}

export function origin() {
  return checkOrigin(__ENV.FYRDEN_LOADTEST_ORIGIN, __ENV.FYRDEN_LOADTEST_ALLOW_REMOTE === "1");
}

let tokens;

/**
 * Headers with this iteration's token, the run's tokens taken in turn.
 * `iterationInTest` is unique per scenario (verified:
 * https://grafana.com/docs/k6/latest/examples/data-parameterization/), and
 * each script has one, so it counts every iteration of the run.
 */
export function authHeaders(extra = {}) {
  tokens ??= tokenList(__ENV);
  return {
    Authorization: `Bearer ${tokenFor(tokens, scenario.iterationInTest)}`,
    ...extra,
  };
}

/**
 * k6's default request timeout (verified:
 * https://grafana.com/docs/k6/latest/javascript-api/k6-http/params/), set on
 * each request so `gracefulStop` can outlast it.
 */
const REQUEST_TIMEOUT_S = 60;

/**
 * A request's params: tagged `name`, and `redirects: 0` on the request
 * itself, which a `--max-redirects` flag cannot raise (verified: a request's
 * `redirects` overrides `maxRedirects`,
 * https://grafana.com/docs/k6/latest/javascript-api/k6-http/params/).
 */
export function params(name, headers = {}) {
  return { headers, tags: { name }, redirects: 0, timeout: `${REQUEST_TIMEOUT_S}s` };
}

export function repo() {
  const value = required("FYRDEN_LOADTEST_REPO");
  if (!/^[^/\s]+\/[^/\s]+$/.test(value)) throw new Error("FYRDEN_LOADTEST_REPO must be owner/name");
  return value;
}

export function record(res, expectedStatus) {
  const limited = res.status === 429;
  rateLimited.add(limited);
  cpuLimitErrors.add(
    isCpuLimitError({
      status: res.status,
      contentType: String(res.headers["Content-Type"] ?? ""),
      body: String(res.body ?? ""),
      errorType: String(res.headers["Cf-Error-Type"] ?? ""),
    }),
  );
  errors.add(!limited && res.status !== expectedStatus);
}

function whole(name, fallback) {
  const text = __ENV[name];
  if (text === undefined || text === "") return fallback;
  if (!/^[1-9][0-9]{0,6}$/.test(text)) throw new Error(`${name} must be a whole number from 1`);
  return Number(text);
}

function paced(perMinute, requestsPerIteration) {
  const vus = whole("FYRDEN_LOADTEST_VUS", 2);
  return {
    paced: {
      executor: "constant-arrival-rate",
      rate: whole("FYRDEN_LOADTEST_RATE", perMinute),
      timeUnit: "1m",
      duration: __ENV.FYRDEN_LOADTEST_DURATION || "1m",
      preAllocatedVUs: vus,
      maxVUs: whole("FYRDEN_LOADTEST_MAX_VUS", vus * 5),
      // Longer than an iteration's requests can take, so every iteration
      // started records its answers (a timeout too) instead of being
      // interrupted uncounted at the end.
      gracefulStop: `${REQUEST_TIMEOUT_S * requestsPerIteration + 10}s`,
    },
  };
}

/**
 * A script's options: its pacing, its thresholds (`p95Ms` is its latency
 * limit; README.md says why each value) and no redirects, so the token goes
 * to no other host. `requestsPerIteration` is the most requests one
 * iteration makes. Checks the target as k6 starts, and refuses to run with
 * K6_HTTP_DEBUG set (it logs each request's headers, verified:
 * https://grafana.com/docs/k6/latest/using-k6/http-debugging/, so the
 * Authorization header) or a proxy
 * variable set (k6 would send the token through the proxy; unverified). The
 * `--http-debug` flag cannot be seen from here (unverified).
 */
export function scenarioOptions(perMinute, p95Ms, requestsPerIteration = 1) {
  origin();
  if (__ENV.K6_HTTP_DEBUG) throw new Error("unset K6_HTTP_DEBUG: it prints the token");
  const proxies = proxyVariables(__ENV);
  if (proxies.length > 0)
    throw new Error(`unset ${proxies.join(", ")}: k6 would send the token through a proxy`);
  return {
    scenarios: paced(perMinute, requestsPerIteration),
    maxRedirects: 0,
    thresholds: {
      "http_req_duration{expected_response:true}": [`p(95)<${p95Ms}`],
      fyrden_errors: ["rate<0.01"],
      fyrden_cpu_limit_errors: ["rate==0"],
      fyrden_rate_limited: ["rate<0.01"],
      dropped_iterations: ["count==0"],
      http_reqs: ["count>0"],
    },
  };
}

/** Marks only `statuses` as expected for k6's own `expected_response` tag. */
export function expectStatus(...statuses) {
  http.setResponseCallback(http.expectedStatuses(...statuses));
}
