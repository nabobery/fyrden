// The stored-log parser as it was before readLogLines gained its fast path
// over plain text and \uXXXX escapes: one byte at a time, text kept as an
// array of code units. Tests compare the reader against it.
import { LOG_ROW_TOO_LARGE, type StoredLogLine } from "@fyrden/domain/ci";
import { LOG_READER_POLICY } from "../../src/do/run/log-reader.js";

export type ReferenceLine = StoredLogLine & { readonly encodedBytes?: number };

export interface ReferenceResult {
  readonly lines: readonly ReferenceLine[];
  /** Whether the bytes were rejected after `lines`. */
  readonly invalid: boolean;
}

class Invalid extends Error {}

function invalid(): never {
  throw new Invalid();
}

class ReferenceParser {
  #phase: "header" | "text" | "brace" | "newline" = "header";
  #header = "";
  #encodedBytes = 0;
  #i = 0;
  #t: number | null = null;
  #units: number[] | undefined;
  #line: ReferenceLine | undefined;
  #escape = false;
  #hexDigits = 0;
  #hex = 0;
  #utf8Left = 0;
  #codePoint = 0;
  #minimum = 0;

  byte(byte: number): ReferenceLine | undefined {
    if (this.#phase === "newline") {
      if (byte !== 10) invalid();
      const line = this.#line;
      this.#line = undefined;
      this.#phase = "header";
      this.#encodedBytes = 0;
      return line;
    }
    this.#encodedBytes++;
    if (this.#phase === "header") {
      if (byte < 32 || byte > 126 || this.#header.length >= 128) invalid();
      this.#header += String.fromCharCode(byte);
      if (this.#header.endsWith(',"c":"')) {
        const match =
          /^\{"i":(0|[1-9]\d*),"t":(null|-?(?:0|[1-9]\d*)(?:\.\d+)?(?:e[+-]?\d+)?),"c":"$/.exec(
            this.#header,
          );
        if (!match) invalid();
        this.#i = Number(match[1]);
        this.#t = match[2] === "null" ? null : Number(match[2]);
        if (!Number.isSafeInteger(this.#i) || (this.#t !== null && !Number.isFinite(this.#t)))
          invalid();
        this.#units = [];
        this.#header = "";
        this.#phase = "text";
      } else if (byte === 125) {
        const match = /^\{"i":(0|[1-9]\d*),"omitted":"row_too_large","bytes":(0|[1-9]\d*)\}$/.exec(
          this.#header,
        );
        if (!match) invalid();
        const i = Number(match[1]);
        const bytes = Number(match[2]);
        if (!Number.isSafeInteger(i) || !Number.isSafeInteger(bytes) || bytes <= 0) invalid();
        this.#line = { i, omitted: LOG_ROW_TOO_LARGE, bytes };
        this.#header = "";
        this.#phase = "newline";
      }
      return undefined;
    }
    if (this.#phase === "brace") {
      if (byte !== 125 || !this.#units) invalid();
      this.#line = {
        i: this.#i,
        t: this.#t,
        c: String.fromCharCode(...this.#units),
        encodedBytes: this.#encodedBytes,
      };
      this.#units = undefined;
      this.#phase = "newline";
      return undefined;
    }
    this.#contentByte(byte);
    return undefined;
  }

  #append(unit: number): void {
    if (!this.#units || this.#units.length >= LOG_READER_POLICY.maxDecodedUnits) invalid();
    this.#units.push(unit);
  }

  #contentByte(byte: number): void {
    if (this.#hexDigits > 0) {
      const digit =
        byte >= 48 && byte <= 57
          ? byte - 48
          : byte >= 65 && byte <= 70
            ? byte - 55
            : byte >= 97 && byte <= 102
              ? byte - 87
              : -1;
      if (digit < 0) invalid();
      this.#hex = this.#hex * 16 + digit;
      if (--this.#hexDigits === 0) this.#append(this.#hex);
      return;
    }
    if (this.#escape) {
      this.#escape = false;
      if (byte === 117) {
        this.#hex = 0;
        this.#hexDigits = 4;
        return;
      }
      const escaped =
        byte === 34 || byte === 47 || byte === 92
          ? byte
          : byte === 98
            ? 8
            : byte === 102
              ? 12
              : byte === 110
                ? 10
                : byte === 114
                  ? 13
                  : byte === 116
                    ? 9
                    : -1;
      if (escaped < 0) invalid();
      this.#append(escaped);
      return;
    }
    if (this.#utf8Left > 0) {
      if ((byte & 0xc0) !== 0x80) invalid();
      this.#codePoint = this.#codePoint * 64 + (byte & 0x3f);
      if (--this.#utf8Left !== 0) return;
      const point = this.#codePoint;
      if (point < this.#minimum || point > 0x10ffff || (point >= 0xd800 && point <= 0xdfff))
        invalid();
      if (point <= 0xffff) this.#append(point);
      else {
        this.#append(0xd800 + ((point - 0x10000) >> 10));
        this.#append(0xdc00 + ((point - 0x10000) & 0x3ff));
      }
      return;
    }
    if (byte === 34) {
      this.#phase = "brace";
    } else if (byte === 92) {
      this.#escape = true;
    } else if (byte >= 32 && byte < 128) {
      this.#append(byte);
    } else if (byte >= 0xc2 && byte <= 0xdf) {
      this.#utf8Left = 1;
      this.#codePoint = byte & 0x1f;
      this.#minimum = 0x80;
    } else if (byte >= 0xe0 && byte <= 0xef) {
      this.#utf8Left = 2;
      this.#codePoint = byte & 0x0f;
      this.#minimum = 0x800;
    } else if (byte >= 0xf0 && byte <= 0xf4) {
      this.#utf8Left = 3;
      this.#codePoint = byte & 7;
      this.#minimum = 0x10000;
    } else invalid();
  }

  end(): ReferenceLine | undefined {
    if (this.#phase === "newline") return this.#line;
    if (this.#phase === "header" && this.#header === "") return undefined;
    invalid();
  }
}

/** The lines the reference parser reads from `bytes`, and whether it then rejected them. */
export function referenceLines(bytes: Uint8Array): ReferenceResult {
  const parser = new ReferenceParser();
  const lines: ReferenceLine[] = [];
  try {
    for (const byte of bytes) {
      const line = parser.byte(byte);
      if (line) lines.push(line);
    }
    const final = parser.end();
    if (final) lines.push(final);
    return { lines, invalid: false };
  } catch (error) {
    if (error instanceof Invalid) return { lines, invalid: true };
    throw error;
  }
}
