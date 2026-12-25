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

/** `work`, its failure rethrown with each of `secrets` taken out of the message. */
export async function withoutSecrets<T>(work: Promise<T>, secrets: readonly string[]): Promise<T> {
  try {
    return await work;
  } catch (error) {
    throw new Error(redacted(error instanceof Error ? error.message : String(error), secrets));
  }
}
