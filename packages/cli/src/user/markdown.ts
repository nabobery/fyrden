// Escape sequences (CSI, OSC and the other ESC forms), C0 and C1 controls but tab and newline,
// and the bidirectional overrides and isolates: text from the server may hold any of them, and
// a terminal or a reader would act on them.
const TERMINAL_CONTROL =
  // biome-ignore lint/suspicious/noControlCharactersInRegex: matching control characters is the point.
  /\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)?|\x1b[@-_]|[\x00-\x08\x0b-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g;

export function plain(text: string): string {
  return text.replace(TERMINAL_CONTROL, "");
}

function cell(value: string | number | boolean | null | undefined): string {
  if (value === null || value === undefined || value === "") return "-";
  return String(value).replace(/\\/g, "\\\\").replace(/\|/g, "\\|").replace(/\s+/g, " ").trim();
}

export type Cell = string | number | boolean | null | undefined;

export function table(headers: readonly string[], rows: readonly (readonly Cell[])[]): string {
  if (rows.length === 0) return "_None._";
  const line = (cells: readonly Cell[]) => `| ${cells.map(cell).join(" | ")} |`;
  return [line(headers), `|${headers.map(() => "---").join("|")}|`, ...rows.map(line)].join("\n");
}

export function fields(entries: readonly (readonly [string, Cell])[]): string {
  return entries
    .filter(([, value]) => value !== undefined)
    .map(([label, value]) => `- ${label}: ${cell(value)}`)
    .join("\n");
}

export function iso(ms: number | null | undefined): string {
  return ms === null || ms === undefined ? "-" : new Date(ms).toISOString();
}

export function fence(text: string): string {
  let longest = 0;
  for (const run of text.matchAll(/`+/g)) longest = Math.max(longest, run[0].length);
  const marks = "`".repeat(Math.max(3, longest + 1));
  return `${marks}\n${text}${text.endsWith("\n") || text === "" ? "" : "\n"}${marks}`;
}

export function section(title: string, body: string): string {
  return `## ${title}\n\n${body}`;
}

export function blocks(...parts: readonly (string | undefined)[]): string {
  return parts.filter((part): part is string => part !== undefined && part !== "").join("\n\n");
}

export function nextPage(cursor: string | null | undefined): string | undefined {
  return cursor ? `More: pass \`--cursor ${cursor}\` for the next page.` : undefined;
}

export interface Actor {
  readonly id: string;
  readonly login?: string | null;
  readonly handle?: string | null;
}

export function who(actor: Actor | null | undefined): string {
  if (!actor) return "-";
  return actor.login ?? actor.handle ?? actor.id;
}
