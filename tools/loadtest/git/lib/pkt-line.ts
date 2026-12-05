// git's pkt-line framing (https://git-scm.com/docs/gitprotocol-common):
// a 4-hex-digit length that counts itself, "0000" a flush packet and
// "0001" a protocol v2 delimiter.

export type PktLine =
  | { readonly kind: "data"; readonly text: string }
  | { readonly kind: "flush" }
  | { readonly kind: "delim" };

const encoder = new TextEncoder();

function frame(text: string): string {
  return (encoder.encode(text).length + 4).toString(16).padStart(4, "0") + text;
}

/** A protocol v2 `ls-refs` request body with `args` (such as `peel`, `ref-prefix refs/heads/`). */
export function lsRefsRequest(args: readonly string[]): Uint8Array {
  return encoder.encode(
    `${frame("command=ls-refs\n")}0001${args.map((a) => frame(`${a}\n`)).join("")}0000`,
  );
}

export function readPktLines(bytes: Uint8Array): PktLine[] {
  const decoder = new TextDecoder();
  const lines: PktLine[] = [];
  let at = 0;
  while (at < bytes.length) {
    const header = decoder.decode(bytes.subarray(at, at + 4));
    if (!/^[0-9a-f]{4}$/.test(header))
      throw new Error(`not a pkt-line length: ${JSON.stringify(header)}`);
    const length = Number.parseInt(header, 16);
    if (length === 0) lines.push({ kind: "flush" });
    else if (length === 1) lines.push({ kind: "delim" });
    else if (length < 4) throw new Error(`pkt-line length ${length} is shorter than its header`);
    else if (at + length > bytes.length)
      throw new Error(`pkt-line of ${length} bytes at ${at} runs past the end`);
    else lines.push({ kind: "data", text: decoder.decode(bytes.subarray(at + 4, at + length)) });
    at += Math.max(length, 4);
  }
  return lines;
}

const REF_LINE = /^[0-9a-f]{40}(?:[0-9a-f]{24})? ([^ \0\n]+)/;

/**
 * The ref names of an `ls-refs` answer or a receive-pack advertisement.
 * The smart HTTP service header (`# service=…`) is skipped; any other line
 * that is not an object id and a name is refused.
 */
export function advertisedRefs(lines: readonly PktLine[]): string[] {
  const names: string[] = [];
  for (const line of lines) {
    if (line.kind !== "data" || line.text.startsWith("# service=")) continue;
    const match = REF_LINE.exec(line.text);
    if (!match)
      throw new Error(`unexpected advertisement line: ${JSON.stringify(line.text.slice(0, 80))}`);
    names.push(match[1] as string);
  }
  return names;
}

export interface Advertisement {
  readonly names: readonly string[];
  /** The ref lines' bytes: length, object id, name, attributes and newline. */
  readonly refBytes: number;
  /** Everything else: the service header, capabilities, delimiters and flushes. */
  readonly framingBytes: number;
}

/**
 * An `ls-refs` answer or a receive-pack advertisement, whole: one that does
 * not end with a flush was cut off and is refused.
 */
export function readAdvertisement(bytes: Uint8Array): Advertisement {
  const lines = readPktLines(bytes);
  if (lines.at(-1)?.kind !== "flush")
    throw new Error("the advertisement does not end with a flush");
  const encoder = new TextEncoder();
  let refBytes = 0;
  for (const line of lines) {
    if (line.kind !== "data" || line.text.startsWith("# service=")) continue;
    const nul = line.text.indexOf("\0");
    refBytes += 4 + encoder.encode(nul === -1 ? line.text : `${line.text.slice(0, nul)}\n`).length;
  }
  return { names: advertisedRefs(lines), refBytes, framingBytes: bytes.length - refBytes };
}
