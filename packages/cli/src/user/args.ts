import { CliError } from "./errors.ts";

export type FlagKind = "boolean" | "string" | "list";

export type FlagSpec = Readonly<Record<string, FlagKind>>;

export interface ParsedArgs {
  readonly flags: ReadonlyMap<string, string | true | readonly string[]>;
  readonly positionals: readonly string[];
}

/** The flags every user command takes. `-R` is `--repo`, `-h` is `--help`. */
export const COMMON_FLAGS: FlagSpec = {
  "--json": "boolean",
  "--url": "string",
  "--repo": "string",
  "--help": "boolean",
};

const ALIASES: Readonly<Record<string, string>> = { "-R": "--repo", "-h": "--help" };

/**
 * `args` read against `spec` and the common flags: `--flag value`, `--flag=value`, and
 * positionals; `--` ends the flags. The argument after a value flag is its value, even when
 * it starts with `-`. An unknown flag, a missing value or a single-value flag given twice is
 * a usage error.
 */
export function parseArgs(args: readonly string[], spec: FlagSpec): ParsedArgs {
  const kinds: FlagSpec = { ...COMMON_FLAGS, ...spec };
  const flags = new Map<string, string | true | string[]>();
  const positionals: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i] as string;
    if (arg === "--") {
      positionals.push(...args.slice(i + 1));
      break;
    }
    if (!arg.startsWith("-") || arg === "-") {
      positionals.push(arg);
      continue;
    }
    const eq = arg.startsWith("--") ? arg.indexOf("=") : -1;
    const written = eq === -1 ? arg : arg.slice(0, eq);
    const name = ALIASES[written] ?? written;
    const kind = kinds[name];
    if (kind === undefined) throw new CliError("usage", `unknown flag ${written}`);
    if (kind === "boolean") {
      if (eq !== -1) throw new CliError("usage", `${written} takes no value`);
      flags.set(name, true);
      continue;
    }
    let value: string | undefined;
    if (eq !== -1) value = arg.slice(eq + 1);
    else value = args[++i];
    if (value === undefined) throw new CliError("usage", `${written} needs a value`);
    if (kind === "list") {
      const list = flags.get(name);
      flags.set(name, [...(Array.isArray(list) ? list : []), value]);
      continue;
    }
    if (flags.has(name)) throw new CliError("usage", `${written} given twice`);
    flags.set(name, value);
  }
  return { flags, positionals };
}

export function stringFlag(args: ParsedArgs, name: string): string | undefined {
  const value = args.flags.get(name);
  return typeof value === "string" ? value : undefined;
}

export function listFlag(args: ParsedArgs, name: string): readonly string[] {
  const value = args.flags.get(name);
  return Array.isArray(value) ? value : [];
}

export function booleanFlag(args: ParsedArgs, name: string): boolean {
  return args.flags.get(name) === true;
}

export function wholeNumber(text: string, label: string, min: number, max: number): number {
  const value = /^\d{1,15}$/.test(text) ? Number(text) : Number.NaN;
  if (!(value >= min && value <= max))
    throw new CliError("usage", `${label} must be a whole number from ${min} to ${max}`);
  return value;
}

export function optionalNumber(
  args: ParsedArgs,
  name: string,
  min: number,
  max: number,
): number | undefined {
  const text = stringFlag(args, name);
  return text === undefined ? undefined : wholeNumber(text, name, min, max);
}

export function oneOf<const T extends string>(
  text: string | undefined,
  label: string,
  allowed: readonly T[],
): T | undefined {
  if (text === undefined) return undefined;
  if (!(allowed as readonly string[]).includes(text))
    throw new CliError("usage", `${label} must be one of ${allowed.join(", ")}`);
  return text as T;
}

/** `--limit` (1 to 100, 30 when left out) and `--cursor` as a list operation's page input. */
export function pageInput(args: ParsedArgs): { per_page: number; cursor?: string } {
  const cursor = stringFlag(args, "--cursor");
  return {
    per_page: optionalNumber(args, "--limit", 1, 100) ?? 30,
    ...(cursor !== undefined && { cursor }),
  };
}

export function itemNumber(text: string): number {
  return wholeNumber(text, "the number", 1, Number.MAX_SAFE_INTEGER);
}
