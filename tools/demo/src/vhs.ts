const DELIMITERS = ['"', "'", "`"] as const;

/** A VHS string literal: VHS has no escapes, so the first delimiter absent from the text. */
export function vhsString(text: string): string {
  if (/[\r\n]/.test(text)) throw new Error(`a VHS string is one line: ${text}`);
  const delimiter = DELIMITERS.find((d) => !text.includes(d));
  if (!delimiter) throw new Error(`no VHS delimiter is free in: ${text}`);
  return `${delimiter}${text}${delimiter}`;
}

export function shellWord(text: string): string {
  return `'${text.replaceAll("'", `'\\''`)}'`;
}

export function redacted(text: string, secrets: readonly string[]): string {
  return secrets
    .filter(Boolean)
    .reduce((out, secret) => out.replaceAll(secret, "[redacted]"), text);
}
