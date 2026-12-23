import { randomUUID } from "node:crypto";
import { chmod, lstat, mkdir, open, readFile, rename, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import { bareOrigin, TOKEN_SHAPE } from "../api.ts";
import { CliError } from "./errors.ts";

/*
 * Saved logins: `$XDG_CONFIG_HOME/fyrden/config.json`, else `~/.config/fyrden/config.json`.
 * The file holds tokens, so it is written 0600 in a 0700 directory, by a new file renamed into
 * place (a mode given when opening applies only to a file that open creates). A saved token
 * belongs to the origin it is saved under and is never sent to another. A symlinked file is
 * refused: written by rename, the link would be replaced while its target kept the old tokens.
 */

export interface HostLogin {
  readonly token: string;
  /** Who the token was for when it was saved: a handle, or the principal's id. */
  readonly principal: string | null;
}

export interface CliConfig {
  readonly version: 1;
  /** The origin commands use when no `--url` or `FYRDEN_URL` names one. */
  readonly current: string | null;
  readonly hosts: Readonly<Record<string, HostLogin>>;
}

export const EMPTY_CONFIG: CliConfig = { version: 1, current: null, hosts: {} };

// A relative XDG_CONFIG_HOME is ignored (verified: https://specifications.freedesktop.org/basedir-spec/latest/).
export function configPath(env: Record<string, string | undefined>): string {
  const xdg = env.XDG_CONFIG_HOME;
  const base = xdg && isAbsolute(xdg) ? xdg : join(env.HOME || homedir(), ".config");
  return join(base, "fyrden", "config.json");
}

function invalid(path: string): CliError {
  return new CliError("config_invalid", `${path} is not a fyrden config: fix or remove it`);
}

async function refuseSymlink(path: string): Promise<void> {
  const found = await lstat(path).catch(() => undefined);
  if (found?.isSymbolicLink())
    throw new CliError(
      "config_symlink",
      `${path} is a symbolic link: point XDG_CONFIG_HOME at its directory instead`,
    );
}

export async function readConfig(path: string): Promise<CliConfig> {
  await refuseSymlink(path);
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (error) {
    if ((error as { code?: string }).code === "ENOENT") return EMPTY_CONFIG;
    throw new CliError(
      "config_unreadable",
      `${path} is not readable (${(error as { code?: string }).code ?? "error"})`,
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    // Never the parser's message: it quotes the file, which holds tokens.
    throw invalid(path);
  }
  const value = parsed as Partial<Record<keyof CliConfig, unknown>> | null;
  if (typeof value !== "object" || value === null || value.version !== 1) throw invalid(path);
  const hosts: Record<string, HostLogin> = {};
  if (typeof value.hosts !== "object" || value.hosts === null || Array.isArray(value.hosts))
    throw invalid(path);
  for (const [origin, entry] of Object.entries(value.hosts as Record<string, unknown>)) {
    const login = entry as Partial<Record<keyof HostLogin, unknown>> | null;
    if (
      bareOrigin(origin) !== origin ||
      typeof login?.token !== "string" ||
      !TOKEN_SHAPE.test(login.token) ||
      (login.principal !== null && typeof login.principal !== "string")
    )
      throw invalid(path);
    hosts[origin] = { token: login.token, principal: login.principal };
  }
  const current = value.current;
  if (current !== null && (typeof current !== "string" || !Object.hasOwn(hosts, current)))
    throw invalid(path);
  return { version: 1, current, hosts };
}

export async function writeConfig(path: string, config: CliConfig): Promise<void> {
  const dir = dirname(path);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  await chmod(dir, 0o700);
  await refuseSymlink(path);
  const temporary = join(dir, `.config.${randomUUID()}.tmp`);
  const file = await open(temporary, "wx", 0o600);
  try {
    try {
      await file.chmod(0o600);
      await file.writeFile(`${JSON.stringify(config, null, 2)}\n`, "utf8");
      await file.sync();
    } finally {
      await file.close();
    }
    await rename(temporary, path);
  } catch (error) {
    await rm(temporary, { force: true });
    throw error;
  }
}

/** Applies `change` to the config as it is now, read again just before the write. */
export async function updateConfig(
  path: string,
  change: (config: CliConfig) => CliConfig,
): Promise<CliConfig> {
  const next = change(await readConfig(path));
  await writeConfig(path, next);
  return next;
}

export function withLogin(config: CliConfig, origin: string, login: HostLogin): CliConfig {
  return { version: 1, current: origin, hosts: { ...config.hosts, [origin]: login } };
}

export function withoutLogin(config: CliConfig, origin: string): CliConfig {
  const { [origin]: _removed, ...hosts } = config.hosts;
  return { version: 1, current: config.current === origin ? null : config.current, hosts };
}
