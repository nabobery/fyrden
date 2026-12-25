// Imports nothing: the web UI's browser bundle takes it, which must not carry zod (its
// `Function` probe is refused by the page's Content-Security-Policy).
/**
 * `path` with a last segment of `_`, or an ending of `.data`, escaped. React Router reads a path
 * ending `/_.data` or `.data` as a data request (verified in react-router 8.5.3's
 * `getNormalizedPath`:
 * https://github.com/remix-run/react-router/blob/react-router%408.5.3/packages/react-router/lib/server-runtime/urls.ts),
 * so a page named so would otherwise be read as another's.
 */
export function routablePath(path: string): string {
  if (path.endsWith("/_")) return `${path.slice(0, -1)}%5F`;
  if (path.endsWith(".data")) return `${path.slice(0, -5)}%2Edata`;
  return path;
}
