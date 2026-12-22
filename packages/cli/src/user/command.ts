import {
  ArgsError,
  asksForJson,
  type FlagSpec,
  type ParsedArgs,
  parseArgs,
  stringFlag,
} from "./args.ts";
import { configPath } from "./config.ts";
import { CliError, errorReport } from "./errors.ts";
import { plain } from "./markdown.ts";
import type { RepoRef } from "./remote.ts";
import { openSession, resolveRepo, type Session, type UserIo } from "./session.ts";

/** The version of the `--json` envelope: a change that breaks its readers bumps it. */
export const SCHEMA_VERSION = 1;

export interface Output {
  /** What `--json` prints as `data`, with every token redacted. */
  readonly data: unknown;
  /** Rendered only when the output is Markdown. */
  readonly markdown: string | (() => string);
}

export interface Context {
  readonly io: UserIo;
  readonly args: ParsedArgs;
  readonly configFile: string;
  readonly positionals: readonly string[];
  session(): Promise<Session>;
  repo(): Promise<RepoRef>;
  /** `--body`, `--body-file PATH` or `--body-file -` (stdin); undefined when neither is given. */
  body(): Promise<string | undefined>;
  /** Adds a value never to print: every output is scrubbed of it. */
  remember(secret: string): void;
}

export interface Subcommand {
  readonly summary: string;
  readonly positionals?: readonly string[];
  readonly synopsis?: string;
  readonly flags?: FlagSpec;
  readonly run: (ctx: Context) => Promise<Output>;
}

export interface Group {
  readonly name: string;
  readonly summary: string;
  readonly subcommands: Readonly<Record<string, Subcommand>>;
  readonly notes?: string;
}

const COMMON_HELP = `flags every command takes:
  --url ORIGIN           the API's origin; else FYRDEN_URL, else the host fyrden auth login saved
  -R, --repo OWNER/NAME  the repository; else the one the git remote origin names
  --json                 print {"schemaVersion":${SCHEMA_VERSION},"command":...,"data":...}; errors as
                         {"schemaVersion":${SCHEMA_VERSION},"command":...,"error":{...}} on stderr
  -h, --help             this help
The token is FYRDEN_TOKEN, else the one saved for that host.`;

function subUsage(group: Group, name: string, sub: Subcommand): string {
  const positionals = (sub.positionals ?? []).map((p) =>
    p.endsWith("?") ? `[<${p.slice(0, -1)}>]` : `<${p}>`,
  );
  return ["fyrden", group.name, name, ...positionals, sub.synopsis ?? ""].join(" ").trim();
}

export function groupHelp(group: Group): string {
  const width = Math.max(...Object.keys(group.subcommands).map((name) => name.length));
  const lines = Object.entries(group.subcommands).map(
    ([name, sub]) => `  ${name.padEnd(width)}  ${sub.summary}`,
  );
  return [
    `usage: fyrden ${group.name} <command> [flags]`,
    "",
    group.summary,
    "",
    "commands:",
    ...lines,
    "",
    COMMON_HELP,
    ...(group.notes ? ["", group.notes] : []),
  ].join("\n");
}

function subHelp(group: Group, name: string, sub: Subcommand): string {
  return [`usage: ${subUsage(group, name, sub)}`, "", sub.summary, "", COMMON_HELP].join("\n");
}

// A token is also matched as JSON escapes it, for text that quotes a serialized value.
function redact(text: string, secrets: ReadonlySet<string>): string {
  let out = text;
  for (const secret of secrets)
    for (const form of new Set([secret, JSON.stringify(secret).slice(1, -1)]))
      if (form) out = out.replaceAll(form, "<redacted>");
  return out;
}

// Redacted value by value before serializing, so a token that is a JSON delimiter cannot break
// the envelope.
function redactDeep(value: unknown, secrets: ReadonlySet<string>): unknown {
  if (typeof value === "string") return redact(value, secrets);
  if (Array.isArray(value)) return value.map((item) => redactDeep(item, secrets));
  if (typeof value === "object" && value !== null)
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [key, redactDeep(item, secrets)]),
    );
  return value;
}

const HELP = new Set(["help", "--help", "-h"]);

/**
 * Runs `fyrden <group> <argv>`: 0 when it succeeded, 1 when the API or the CLI refused, 2 for
 * a usage error. Every line written is scrubbed of each token the command saw.
 */
export async function runGroup(group: Group, argv: readonly string[], io: UserIo): Promise<number> {
  const [name, ...rest] = argv;
  let json = asksForJson(rest);
  const secrets = new Set<string>();
  if (io.env.FYRDEN_TOKEN) secrets.add(io.env.FYRDEN_TOKEN);
  const write = (stream: "out" | "err", text: string) =>
    io[stream](`${redact(plain(text), secrets)}\n`);
  const writeJson = (stream: "out" | "err", envelope: Record<string, unknown>) =>
    io[stream](`${JSON.stringify(redactDeep(envelope, secrets), null, 2)}\n`);
  const fail = async (command: string, error: unknown, usage?: string) => {
    const report = errorReport(error);
    if (json) await writeJson("err", { schemaVersion: SCHEMA_VERSION, command, error: report });
    else {
      const extra = [
        report.status !== null ? `HTTP ${report.status}` : undefined,
        report.retryAfter !== null ? `retry after ${report.retryAfter}s` : undefined,
      ].filter(Boolean);
      await write(
        "err",
        `fyrden ${command}: ${report.message} [${report.code}${extra.length ? `, ${extra.join(", ")}` : ""}]${usage ? `\nusage: ${usage}` : ""}`,
      );
    }
    return report.code === "usage" ? 2 : 1;
  };

  if (name === undefined || HELP.has(name)) {
    if (name === undefined) {
      await write("err", groupHelp(group));
      return 2;
    }
    await write("out", groupHelp(group));
    return 0;
  }
  const sub = Object.hasOwn(group.subcommands, name) ? group.subcommands[name] : undefined;
  if (!sub)
    return fail(
      group.name,
      new CliError("usage", `unknown command ${group.name} ${name}`),
      `fyrden ${group.name} <${Object.keys(group.subcommands).join("|")}> [flags]`,
    );
  const command = `${group.name} ${name}`;
  const usage = subUsage(group, name, sub);
  let args: ParsedArgs;
  try {
    args = parseArgs(rest, sub.flags ?? {});
  } catch (error) {
    if (error instanceof ArgsError) json = error.json;
    return fail(command, error, usage);
  }
  json = args.flags.get("--json") === true;
  if (args.flags.get("--help") === true) {
    await write("out", subHelp(group, name, sub));
    return 0;
  }
  const names = sub.positionals ?? [];
  const required = names.filter((p) => !p.endsWith("?")).length;
  if (args.positionals.length < required || args.positionals.length > names.length)
    return fail(
      command,
      new CliError(
        "usage",
        args.positionals.length < required
          ? `missing <${(names[args.positionals.length] as string).replace(/\?$/, "")}>`
          : `unexpected argument ${args.positionals[names.length]}`,
      ),
      usage,
    );

  const configFile = configPath(io.env);
  let session: Promise<Session> | undefined;
  const ctx: Context = {
    io,
    args,
    configFile,
    positionals: args.positionals,
    session: () => {
      session ??= openSession(io, args, configFile, (secret) => secrets.add(secret));
      return session;
    },
    repo: () => resolveRepo(io, args),
    body: async () => {
      const text = stringFlag(args, "--body");
      const file = stringFlag(args, "--body-file");
      if (text !== undefined && file !== undefined)
        throw new CliError("usage", "give --body or --body-file, not both");
      if (file === undefined) return text;
      return file === "-" ? io.readStdin() : io.readFile(file);
    },
    remember: (secret) => secrets.add(secret),
  };
  try {
    const output = await sub.run(ctx);
    if (json) await writeJson("out", { schemaVersion: SCHEMA_VERSION, command, data: output.data });
    else
      await write("out", typeof output.markdown === "string" ? output.markdown : output.markdown());
    return 0;
  } catch (error) {
    return fail(command, error, errorReport(error).code === "usage" ? usage : undefined);
  }
}

export const BODY_FLAGS = { "--body": "string", "--body-file": "string" } as const;
export const BODY_SYNOPSIS = "[--body TEXT | --body-file PATH|-]";
export const PAGE_FLAGS = { "--limit": "string", "--cursor": "string" } as const;
export const PAGE_SYNOPSIS = "[--limit 1-100] [--cursor CURSOR]";
