// No k6 imports: the k6 scripts and the Node scripts share this check.

const NOT_AN_ORIGIN =
  "FYRDEN_LOADTEST_ORIGIN must be an http(s) origin with no path or credentials";
const LOOPBACK =
  /^(?:localhost|127\.(?:25[0-5]|2[0-4][0-9]|1?[0-9]?[0-9])(?:\.(?:25[0-5]|2[0-4][0-9]|1?[0-9]?[0-9])){2}|\[::1\])$/;

/**
 * The origin in `value`, lower-cased and without a trailing slash. Only a
 * loopback host (localhost, 127.0.0.0/8, [::1]) unless `allowRemote`, so a
 * shell left pointing at a deployment cannot load it by accident. Errors
 * never repeat the value, which may hold credentials.
 *
 * @param {string | undefined} value
 * @param {boolean} allowRemote
 * @returns {string}
 */
export function checkOrigin(value, allowRemote) {
  const match = /^(https?):\/\/((\[[0-9a-f:.]+\]|[a-z0-9.-]+)(?::([0-9]{1,5}))?)\/?$/i.exec(
    value ?? "",
  );
  if (!match || (match[4] !== undefined && Number(match[4]) > 65535))
    throw new Error(NOT_AN_ORIGIN);
  const [, scheme, authority, host] = match;
  if (!allowRemote && !LOOPBACK.test(host.toLowerCase()))
    throw new Error(
      "FYRDEN_LOADTEST_ORIGIN must be a loopback origin (localhost, 127.0.0.0/8 or [::1]); set FYRDEN_LOADTEST_ALLOW_REMOTE=1 to load a deployment",
    );
  return `${scheme.toLowerCase()}://${authority.toLowerCase()}`;
}

/**
 * The names in `env` of set proxy variables (HTTP_PROXY, HTTPS_PROXY,
 * ALL_PROXY, NO_PROXY, any case). k6 and git send requests through the
 * proxy these name, the Authorization header included.
 *
 * @param {Record<string, string | undefined>} env
 * @returns {string[]}
 */
export function proxyVariables(env) {
  return Object.keys(env).filter((name) => /^(?:https?|all|no)_proxy$/i.test(name) && env[name]);
}
