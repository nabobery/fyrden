// No k6 imports: the k6 scripts and the Node scripts share this parsing.

/**
 * The run's tokens: FYRDEN_LOADTEST_TOKENS (several, separated by commas or
 * whitespace) or FYRDEN_LOADTEST_TOKEN (one), never both. Each token must be
 * different, since a repeated one shares its budget. Errors never show a
 * value.
 *
 * @param {Record<string, string | undefined>} env
 * @returns {string[]}
 */
export function tokenList(env) {
  const several = env.FYRDEN_LOADTEST_TOKENS ?? "";
  const one = env.FYRDEN_LOADTEST_TOKEN ?? "";
  if (several !== "" && one !== "")
    throw new Error("set FYRDEN_LOADTEST_TOKENS or FYRDEN_LOADTEST_TOKEN, not both");
  const tokens = (several || one).split(/[\s,]+/).filter((t) => t !== "");
  if (tokens.length === 0) throw new Error("FYRDEN_LOADTEST_TOKEN is not set");
  if (new Set(tokens).size !== tokens.length)
    throw new Error("FYRDEN_LOADTEST_TOKENS names a token more than once");
  return tokens;
}

/**
 * The token for the `n`th client, agent or iteration: round robin, so each
 * token's budget takes an even share.
 *
 * @param {readonly string[]} tokens
 * @param {number} n
 * @returns {string}
 */
export function tokenFor(tokens, n) {
  return tokens[n % tokens.length];
}
