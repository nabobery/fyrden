import { proxyVariables } from "../api/origin.js";

/** Variables the launcher sets itself: an inherited one would mix with its own. */
const OWN_VARIABLES = new Set([
  "FYRDEN_LOADTEST_TOKEN",
  "FYRDEN_LOADTEST_TOKENS",
  "FYRDEN_LOADTEST_MINTED_FILE",
]);

/**
 * The environment a scenario runs in: no inherited k6 settings (K6_HTTP_DEBUG
 * prints the Authorization header, K6_OUT sends results elsewhere), no
 * NODE_DEBUG (Node's http, https, http2, net and tls debug output can print
 * request headers), no proxy variables, k6's usage report off, and temporary
 * files under the run's own directory. git's traces are turned off where each
 * scenario starts git (`gitCredentialEnv`).
 */
export function scenarioEnv(base: NodeJS.ProcessEnv, tmp: string): NodeJS.ProcessEnv {
  const proxies = new Set(proxyVariables(base));
  const env: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(base))
    if (
      !name.startsWith("K6_") &&
      name !== "NODE_DEBUG" &&
      !proxies.has(name) &&
      !OWN_VARIABLES.has(name)
    )
      env[name] = value;
  return { ...env, K6_NO_USAGE_REPORT: "true", TMPDIR: tmp };
}
