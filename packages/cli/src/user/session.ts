import { FyrdenClient } from "@fyrden/sdk";
import { bareOrigin, TOKEN_SHAPE } from "../api.ts";
import { fetchWithoutRedirect, RedirectRefused } from "../no-redirect.ts";
import { type ParsedArgs, stringFlag } from "./args.ts";
import { type CliConfig, readConfig } from "./config.ts";
import { CliError } from "./errors.ts";
import { parseRepoRef, type RepoRef, repoFromRemotes } from "./remote.ts";

export interface UserIo {
  readonly env: Record<string, string | undefined>;
  readonly fetch: typeof fetch;
  readonly out: (text: string) => void | Promise<void>;
  readonly err: (text: string) => void | Promise<void>;
  readonly readStdin: () => Promise<string>;
  readonly readFile: (path: string) => Promise<string>;
  /** The current checkout's remotes, name to URL; none outside a checkout. */
  readonly gitRemotes: () => Promise<ReadonlyMap<string, string>>;
}

export interface Session {
  readonly origin: string;
  readonly tokenSource: "FYRDEN_TOKEN" | "config" | null;
  readonly client: FyrdenClient;
}

const REQUEST_TIMEOUT_MS = 60_000;

/** `--url`, else `FYRDEN_URL`, else the saved current host; a usage error when given but not an origin. */
export function resolveOrigin(
  args: ParsedArgs,
  env: Record<string, string | undefined>,
  config: CliConfig,
): string | undefined {
  const flag = stringFlag(args, "--url");
  if (flag !== undefined) {
    const origin = bareOrigin(flag);
    if (!origin)
      throw new CliError(
        "usage",
        "--url must be the API's origin: https (http only on localhost), no path, query or credentials",
      );
    return origin;
  }
  if (env.FYRDEN_URL) {
    const origin = bareOrigin(env.FYRDEN_URL);
    if (!origin)
      throw new CliError(
        "usage",
        "FYRDEN_URL must be the API's origin: https (http only on localhost), no path, query or credentials",
      );
    return origin;
  }
  return config.current ?? undefined;
}

export function envToken(env: Record<string, string | undefined>): string | undefined {
  const token = env.FYRDEN_TOKEN;
  if (!token) return undefined;
  // Checked here, so no header error ever repeats it.
  if (!TOKEN_SHAPE.test(token))
    throw new CliError("usage", "FYRDEN_TOKEN is not a token (printable characters, no spaces)");
  return token;
}

/**
 * A client for `origin`'s API that sends `token` to that origin only: a redirect is refused
 * rather than followed, and a failure to reach it names the origin, never the token.
 */
export function createClient(
  fetcher: typeof fetch,
  origin: string,
  token: string | undefined,
): FyrdenClient {
  const credentials = token ? [token, `Bearer ${token}`] : [];
  const guarded = async (input: string | URL | Request, init: RequestInit = {}) => {
    const url =
      input instanceof URL ? input : new URL(input instanceof Request ? input.url : input);
    if (url.origin !== origin)
      throw new CliError("wrong_origin", `refused a request to ${url.origin}`);
    try {
      return await fetchWithoutRedirect(
        fetcher,
        url,
        { ...init, signal: init.signal ?? AbortSignal.timeout(REQUEST_TIMEOUT_MS) },
        credentials,
      );
    } catch (error) {
      if (error instanceof RedirectRefused || error instanceof CliError) throw error;
      throw new CliError("network_error", `could not reach ${origin} (${String(error)})`);
    }
  };
  return new FyrdenClient({
    baseUrl: `${origin}/api`,
    ...(token !== undefined && { token }),
    fetch: guarded as typeof fetch,
  });
}

/** The host and token a command calls with: a saved token only for the origin it was saved for. */
export async function openSession(
  io: UserIo,
  args: ParsedArgs,
  configFile: string,
  remember: (secret: string) => void,
): Promise<Session> {
  const fromEnv = envToken(io.env);
  const config = await readConfig(configFile);
  for (const login of Object.values(config.hosts)) remember(login.token);
  const origin = resolveOrigin(args, io.env, config);
  if (!origin)
    throw new CliError(
      "no_host",
      "no Fyrden host: pass --url, set FYRDEN_URL, or run fyrden auth login",
    );
  const saved = Object.hasOwn(config.hosts, origin) ? config.hosts[origin]?.token : undefined;
  const token = fromEnv ?? saved;
  return {
    origin,
    tokenSource: fromEnv ? "FYRDEN_TOKEN" : saved ? "config" : null,
    client: createClient(io.fetch, origin, token),
  };
}

export async function resolveRepo(io: UserIo, args: ParsedArgs): Promise<RepoRef> {
  const flag = stringFlag(args, "--repo");
  if (flag !== undefined) return parseRepoRef(flag);
  return repoFromRemotes(await io.gitRemotes());
}
