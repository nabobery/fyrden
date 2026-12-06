// The masker as it was before matchers were kept between calls, frozen as the
// oracle for `mask.cache.test.ts`: the kept and tiered matching must give
// exactly these results. Test only; do not change it to follow `src/ci/mask.ts`.

export const MASK_MIN_LENGTH = 2;
export const MASK_CROSS_MIN_LENGTH = 8;
export const MASK_HOLD_MIN_LENGTH = 4;
export const MASK_MAX_VALUES = 256;
export const MASK_MAX_TEXT_BYTES = 16 * 1024;
export const MASK_WHOLE_MAX_BYTES = 4 * 1024;
export const MASK_SECRET_MAX_VALUES = 200;
export const MASK_SECRET_MAX_TEXT_BYTES = 256 * 1024;
export const MASK_SECRET_MAX_VARIANT_BYTES = 32 * 1024;

const COMMAND = "::add-mask::";
const MASKED = "***";
const encoder = new TextEncoder();

export interface MaskVariant {
  readonly text: string;
  readonly crosses: boolean;
}

export function buildVariants(value: string): MaskVariant[] {
  const bytes = encoder.encode(value);
  const texts = [value, value.replace(/[\r\n]/g, ""), ...lineTexts(value)];
  if (value.length >= MASK_CROSS_MIN_LENGTH) texts.push(...base64Forms(bytes));
  const json = JSON.stringify(value).slice(1, -1);
  texts.push(json, htmlSafe(json));
  texts.push(
    percentEscape(bytes, isUnreserved, false),
    percentEscape(bytes, isUnreserved, true),
    percentEscape(bytes, isPathSegmentByte, false),
  );
  texts.push(value.replaceAll("%", "%25").replaceAll("\r", "%0D").replaceAll("\n", "%0A"));
  return toVariants(texts);
}

function lineTexts(value: string): string[] {
  return value.split(/\r\n|\r|\n/).map((line) => line.trim());
}

function toVariants(texts: readonly string[]): MaskVariant[] {
  const seen = new Set<string>();
  const variants: MaskVariant[] = [];
  for (const text of texts) {
    if (text.length < MASK_MIN_LENGTH || seen.has(text)) continue;
    seen.add(text);
    variants.push({ text, crosses: text.length >= MASK_CROSS_MIN_LENGTH });
  }
  return variants;
}

function variantsOf(value: string): MaskVariant[] {
  return utf8Length(value) > MASK_WHOLE_MAX_BYTES
    ? toVariants(lineTexts(value))
    : buildVariants(value);
}

const BASE64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

function base64(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.length; i += 3) {
    const a = bytes[i] as number;
    const b = bytes[i + 1];
    const c = bytes[i + 2];
    out += BASE64.charAt(a >> 2);
    out += BASE64.charAt(((a & 3) << 4) | ((b ?? 0) >> 4));
    out += b === undefined ? "=" : BASE64.charAt(((b & 15) << 2) | ((c ?? 0) >> 6));
    out += c === undefined ? "=" : BASE64.charAt(c & 63);
  }
  return out;
}

function base64Forms(bytes: Uint8Array): string[] {
  const forms: string[] = [];
  for (const shift of [0, 1, 2]) {
    const shifted = new Uint8Array(shift + bytes.length);
    shifted.set(bytes, shift);
    const encoded = base64(shifted);
    forms.push(encoded.slice(Math.ceil((8 * shift) / 6), Math.floor((8 * shifted.length) / 6)));
  }
  forms.push(base64(bytes));
  return forms;
}

function htmlSafe(json: string): string {
  return json.replace(
    /[<>&\u2028\u2029]/g,
    (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`,
  );
}

const HEX = "0123456789ABCDEF";

function isUnreserved(byte: number): boolean {
  return (
    (byte >= 0x41 && byte <= 0x5a) ||
    (byte >= 0x61 && byte <= 0x7a) ||
    (byte >= 0x30 && byte <= 0x39) ||
    byte === 0x2d ||
    byte === 0x2e ||
    byte === 0x5f ||
    byte === 0x7e
  );
}

function isPathSegmentByte(byte: number): boolean {
  return isUnreserved(byte) || "$&+:=@".includes(String.fromCharCode(byte));
}

function percentEscape(
  bytes: Uint8Array,
  keep: (byte: number) => boolean,
  spacePlus: boolean,
): string {
  let out = "";
  for (const byte of bytes) {
    if (keep(byte)) out += String.fromCharCode(byte);
    else if (spacePlus && byte === 0x20) out += "+";
    else out += `%${HEX.charAt(byte >> 4)}${HEX.charAt(byte & 15)}`;
  }
  return out;
}

function utf8Length(value: string): number {
  return encoder.encode(value).length;
}

export function parseAddMask(row: string): string | null {
  const data = commandData(row);
  return data === null ? null : data.replace(/%25|%0D|%0A/g, unescapeCommand);
}

function unescapeCommand(sequence: string): string {
  return sequence === "%25" ? "%" : sequence === "%0D" ? "\r" : "\n";
}

function commandData(row: string): string | null {
  if (!row.startsWith(COMMAND)) return null;
  const data = row.slice(COMMAND.length);
  const end = data.search(/[\r\n]/);
  return end === -1 ? data : data.slice(0, end);
}

export interface LogMask {
  readonly value: string;
  readonly fromIndex: number;
  readonly reserved?: boolean | undefined;
  readonly secret?: boolean | undefined;
}

export interface LogMaskReach {
  readonly fromIndex: number;
  readonly crossLen: number;
}

export function maskCrossLength(value: string): number {
  let length = 0;
  for (const variant of variantsOf(value)) {
    if (variant.crosses) length = Math.max(length, variant.text.length - 1);
  }
  return length;
}

export function maskGapLength(masks: readonly (LogMask | LogMaskReach)[], index: number): number {
  let length = 0;
  for (const mask of masks) {
    if (mask.fromIndex > index) continue;
    length = Math.max(length, "crossLen" in mask ? mask.crossLen : maskCrossLength(mask.value));
  }
  return length;
}

export function maskVariantBytes(value: string): number {
  let bytes = 0;
  for (const variant of variantsOf(value)) bytes += utf8Length(variant.text);
  return bytes;
}

export interface SecretMaskOffer {
  readonly name: string;
  readonly value: string;
}

export type SecretMaskCheck =
  | {
      readonly ok: true;
      readonly added: readonly string[];
    }
  | {
      readonly ok: false;
      readonly limit: "values" | "bytes" | "variants";
      readonly secrets: readonly {
        readonly name: string;
        readonly bytes: number;
        readonly variantBytes: number;
      }[];
    };

export function checkSecretMasks(
  stored: readonly string[],
  offered: readonly SecretMaskOffer[],
): SecretMaskCheck {
  const known = new Set(stored);
  let values = stored.length;
  let bytes = 0;
  let variantBytes = 0;
  for (const value of stored) {
    bytes += utf8Length(value);
    variantBytes += maskVariantBytes(value);
  }
  const added: string[] = [];
  const sizes: { name: string; bytes: number; variantBytes: number }[] = [];
  for (const { name, value } of offered) {
    if (value.length < MASK_MIN_LENGTH || known.has(value)) continue;
    const size = { name, bytes: utf8Length(value), variantBytes: maskVariantBytes(value) };
    known.add(value);
    added.push(value);
    sizes.push(size);
    values++;
    bytes += size.bytes;
    variantBytes += size.variantBytes;
  }
  const limit =
    values > MASK_SECRET_MAX_VALUES
      ? "values"
      : bytes > MASK_SECRET_MAX_TEXT_BYTES
        ? "bytes"
        : variantBytes > MASK_SECRET_MAX_VARIANT_BYTES
          ? "variants"
          : undefined;
  return limit === undefined ? { ok: true, added } : { ok: false, limit, secrets: sizes };
}

export interface LogMaskCarry {
  readonly mask: number;
  readonly variant: number;
  readonly length: number;
  readonly starts?: readonly { readonly index: number; readonly offset: number }[] | undefined;
}

export interface MaskRowsOptions {
  readonly start: number;
  readonly final?: boolean | undefined;
  readonly force?: boolean | undefined;
  readonly gapRemaining?: number | undefined;
  readonly reserve?: { readonly values: number; readonly bytes: number } | undefined;
  readonly work?: { lookups: number } | undefined;
}

export interface MaskRowsResult {
  readonly lines: readonly string[];
  readonly settled: number;
  carryAt(k: number): LogMaskCarry | null;
  gapRemainingAt(k: number): number;
  readonly added: readonly { readonly value: string; readonly index: number }[];
  readonly dropped: readonly { readonly index: number; readonly reason: "values" | "bytes" }[];
}

interface Entry {
  readonly variants: readonly MaskVariant[];
  readonly fromIndex: number;
  from: number;
}

export function maskRows(
  masks: readonly LogMask[],
  carry: LogMaskCarry | null,
  rows: readonly string[],
  options: MaskRowsOptions,
): MaskRowsResult {
  const { start } = options;
  let gapRemaining = options.gapRemaining ?? 0;
  if (!Number.isSafeInteger(gapRemaining) || gapRemaining < 0) {
    throw new RangeError("gapRemaining must be a nonnegative safe integer");
  }
  const final = options.final === true;
  const force = !final && options.force === true;
  const reserved = options.reserve ?? { values: 0, bytes: 0 };

  const entries: Entry[] = [];
  const pending = new Map<number, Entry[]>();
  const known = new Map<string, number>();
  let bytes = 0;
  let reservedValues = 0;
  let reservedBytes = 0;
  let secretValues = 0;
  for (const mask of masks) {
    const entry: Entry = {
      variants: variantsOf(mask.value),
      fromIndex: mask.fromIndex,
      from: mask.fromIndex < start ? Number.NEGATIVE_INFINITY : Number.POSITIVE_INFINITY,
    };
    entries.push(entry);
    if (mask.fromIndex >= start)
      pending.set(mask.fromIndex, [...(pending.get(mask.fromIndex) ?? []), entry]);
    known.set(
      mask.value,
      Math.min(known.get(mask.value) ?? Number.POSITIVE_INFINITY, mask.fromIndex),
    );
    if (mask.secret === true) secretValues++;
    else if (mask.reserved === true) {
      reservedValues++;
      reservedBytes += utf8Length(mask.value);
    } else bytes += utf8Length(mask.value);
  }

  const resumed = resumable(entries, carry, start);
  if (resumed?.starts !== undefined) {
    const starts = new Map(resumed.starts.map(({ index, offset }) => [index, offset]));
    for (const entry of entries) {
      const offset = starts.get(entry.fromIndex);
      if (entry.fromIndex < start && offset !== undefined) entry.from = offset;
    }
  }

  const activated = new Map<number, number>();
  for (const entry of entries) {
    if (Number.isFinite(entry.from)) activated.set(entry.fromIndex, entry.from);
  }
  const activations = [...activated].map(([index, offset]) => ({ index, offset }));
  activations.sort((a, b) => a.offset - b.offset);
  const boundary = (at: LogMaskCarry | null, end: number): LogMaskCarry | null => {
    if (at === null) return null;
    let low = 0;
    let high = activations.length;
    while (low < high) {
      const middle = (low + high) >>> 1;
      if ((activations[middle]?.offset ?? 0) <= end - at.length) low = middle + 1;
      else high = middle;
    }
    return low === activations.length
      ? at
      : {
          ...at,
          starts: activations
            .slice(low)
            .map(({ index, offset }) => ({ index, offset: offset - end })),
        };
  };

  const work = options.work;
  let long = new Matcher(entries, true, work);
  let short = new Matcher(entries, false, work);
  const prefixOf = (c: LogMaskCarry | null): string =>
    c === null ? "" : (entries[c.mask]?.variants[c.variant]?.text.slice(0, c.length) ?? "");

  let state = long.walk(prefixOf(resumed));
  const carries: (LogMaskCarry | null)[] = [boundary(long.carry(state, 0), 0)];
  const added: { value: string; index: number }[] = [];
  const dropped: { index: number; reason: "values" | "bytes" }[] = [];
  const ranges = new Ranges();
  const rowStarts: number[] = [];
  const gaps = [gapRemaining];
  let pos = 0;
  let lastCut = 0;

  rows.forEach((row, t) => {
    const index = start + t;
    rowStarts.push(pos);
    let gapEnd = Math.min(gapRemaining, row.length);
    if (gapEnd > 0 && isHighSurrogate(row.charCodeAt(gapEnd - 1))) {
      if (gapEnd < row.length && isLowSurrogate(row.charCodeAt(gapEnd))) gapEnd++;
      else if (gapEnd === row.length && gapRemaining === row.length) gapRemaining++;
    }
    ranges.add(pos, pos + gapEnd);
    gapRemaining = Math.max(0, gapRemaining - row.length);
    gaps.push(gapRemaining);
    let changed = false;
    for (const entry of pending.get(index) ?? []) {
      entry.from = pos;
      changed = true;
    }
    const data = commandData(row);
    const value = data === null ? null : parseAddMask(row);
    let commandEnd = -1;
    if (data !== null && value !== null && data !== "") {
      commandEnd = pos + COMMAND.length + data.length;
      if (
        value.length >= MASK_MIN_LENGTH &&
        (known.get(value) ?? Number.POSITIVE_INFINITY) > index
      ) {
        const size = utf8Length(value);
        const values =
          entries.length -
          secretValues -
          reservedValues +
          Math.max(reserved.values, reservedValues);
        if (values >= MASK_MAX_VALUES) dropped.push({ index, reason: "values" });
        else if (bytes + Math.max(reserved.bytes, reservedBytes) + size > MASK_MAX_TEXT_BYTES)
          dropped.push({ index, reason: "bytes" });
        else {
          entries.push({ variants: variantsOf(value), fromIndex: index, from: pos });
          known.set(value, index);
          bytes += size;
          added.push({ value, index });
          changed = true;
        }
      }
    }
    if (changed) {
      activations.push({ index, offset: pos });
      // Partial matches in progress here are of earlier values only.
      const prefix = prefixOf(long.carry(state, pos));
      long = new Matcher(entries, true, work);
      short = new Matcher(entries, false, work);
      state = long.walk(prefix);
    }
    let local = 0;
    for (let i = 0; i < row.length; i++) {
      const unit = row.charCodeAt(i);
      state = long.step(state, unit);
      local = short.step(local, unit);
      pos++;
      const length = Math.max(long.longestMatch(state, pos), short.longestMatch(local, pos));
      if (length > 0) ranges.add(Math.max(pos - length, lastCut), pos);
      if (pos === commandEnd) ranges.add(commandEnd - (data as string).length, commandEnd);
    }
    const carried = boundary(long.carry(state, pos), pos);
    carries.push(carried);
    if (carried !== null && carried.length < MASK_HOLD_MIN_LENGTH) lastCut = pos;
  });

  let settled = rows.length;
  const tail = carries[rows.length] ?? null;
  if (!final && tail !== null && tail.length >= MASK_HOLD_MIN_LENGTH) {
    const from = Math.max(pos - tail.length, lastCut);
    // The first row with text at or after `from`; none when the partial lies wholly before these rows.
    const held = rows.findIndex((row, t) => (rowStarts[t] as number) + row.length > from);
    settled = held === -1 ? rows.length : held;
    if (force) ranges.add(from, pos);
  }

  return {
    lines: ranges.render(rows, rowStarts),
    settled,
    carryAt(k: number): LogMaskCarry | null {
      if (!Number.isInteger(k) || k < 0 || k > rows.length) {
        throw new RangeError(`no row boundary ${k} in ${rows.length} rows`);
      }
      return carries[k] ?? null;
    },
    gapRemainingAt(k: number): number {
      if (!Number.isInteger(k) || k < 0 || k > rows.length) {
        throw new RangeError(`no row boundary ${k} in ${rows.length} rows`);
      }
      return gaps[k] as number;
    },
    added,
    dropped,
  };
}

function isHighSurrogate(unit: number): boolean {
  return unit >= 0xd800 && unit <= 0xdbff;
}

function isLowSurrogate(unit: number): boolean {
  return unit >= 0xdc00 && unit <= 0xdfff;
}

function resumable(
  entries: readonly Entry[],
  carry: LogMaskCarry | null,
  start: number,
): LogMaskCarry | null {
  if (carry === null) return null;
  const entry = entries[carry.mask];
  if (entry === undefined || entry.fromIndex >= start) return null;
  const variant = entry.variants[carry.variant];
  if (variant === undefined || !variant.crosses) return null;
  if (!Number.isInteger(carry.length) || carry.length < 1 || carry.length >= variant.text.length) {
    return null;
  }
  return carry;
}

class Ranges {
  readonly #starts: number[] = [];
  readonly #ends: number[] = [];

  add(from: number, to: number): void {
    if (to <= from) return;
    let a = from;
    let b = to;
    while (this.#ends.length > 0 && (this.#ends.at(-1) as number) >= a) {
      a = Math.min(a, this.#starts.pop() as number);
      b = Math.max(b, this.#ends.pop() as number);
    }
    this.#starts.push(a);
    this.#ends.push(b);
  }

  render(rows: readonly string[], rowStarts: readonly number[]): string[] {
    let first = 0;
    return rows.map((row, t) => {
      const rowStart = rowStarts[t] as number;
      const rowEnd = rowStart + row.length;
      while (first < this.#ends.length && (this.#ends[first] as number) <= rowStart) first++;
      let out = "";
      let cursor = rowStart;
      for (let r = first; r < this.#starts.length; r++) {
        const a = Math.max(this.#starts[r] as number, rowStart);
        if (a >= rowEnd) break;
        const b = Math.min(this.#ends[r] as number, rowEnd);
        out += row.slice(cursor - rowStart, a - rowStart) + MASKED;
        cursor = b;
        if (b === rowEnd) break;
      }
      return out + row.slice(cursor - rowStart);
    });
  }
}

class Matcher {
  readonly #edges = new Map<number, number>();
  readonly #firstChild: number[] = [-1];
  readonly #nextSibling: number[] = [-1];
  readonly #unit: number[] = [0];
  readonly #fail: number[] = [0];
  readonly #depth: number[] = [0];
  readonly #term: number[] = [Number.POSITIVE_INFINITY];
  readonly #dict: number[] = [-1];
  readonly #proper: number[] = [Number.POSITIVE_INFINITY];
  readonly #properRef: number[] = [-1];
  readonly #partialNode: number[] = [0];
  readonly #refs: { mask: number; variant: number }[] = [];

  readonly #work: { lookups: number } | undefined;

  constructor(entries: readonly Entry[], crosses: boolean, work?: { lookups: number }) {
    entries.forEach((entry, mask) => {
      if (entry.from === Number.POSITIVE_INFINITY) return;
      entry.variants.forEach((variant, index) => {
        if (variant.crosses !== crosses) return;
        const ref = this.#refs.length;
        this.#refs.push({ mask, variant: index });
        this.#insert(variant.text, entry.from, ref);
      });
    });
    this.#link();
    this.#work = work;
  }

  #child(node: number, unit: number): number {
    if (this.#work !== undefined) this.#work.lookups++;
    return this.#edges.get(node * 0x10000 + unit) ?? 0;
  }

  #insert(text: string, from: number, ref: number): void {
    let node = 0;
    for (let i = 0; i < text.length; i++) {
      if (node !== 0 && from < (this.#proper[node] as number)) {
        this.#proper[node] = from;
        this.#properRef[node] = ref;
      }
      const unit = text.charCodeAt(i);
      let next = this.#child(node, unit);
      if (next === 0) {
        next = this.#unit.length;
        this.#unit.push(unit);
        this.#depth.push(i + 1);
        this.#firstChild.push(-1);
        this.#fail.push(0);
        this.#term.push(Number.POSITIVE_INFINITY);
        this.#dict.push(-1);
        this.#proper.push(Number.POSITIVE_INFINITY);
        this.#properRef.push(-1);
        this.#partialNode.push(0);
        this.#edges.set(node * 0x10000 + unit, next);
        this.#nextSibling.push(this.#firstChild[node] as number);
        this.#firstChild[node] = next;
      }
      node = next;
    }
    this.#term[node] = Math.min(this.#term[node] as number, from);
  }

  #link(): void {
    const queue: number[] = [];
    for (let node = 1; node < this.#unit.length; node++) {
      if (this.#depth[node] === 1) queue.push(node);
    }
    for (let head = 0; head < queue.length; head++) {
      const node = queue[head] as number;
      // A node's failure link was set when its parent was dequeued (0 at depth 1).
      const fail = this.#fail[node] as number;
      this.#dict[node] =
        (this.#term[fail] as number) < Number.POSITIVE_INFINITY
          ? fail
          : (this.#dict[fail] as number);
      this.#partialNode[node] =
        this.#firstChild[node] !== -1 ? node : (this.#partialNode[fail] as number);
      for (let c = this.#firstChild[node] as number; c !== -1; c = this.#nextSibling[c] as number) {
        this.#fail[c] = this.step(fail, this.#unit[c] as number);
        queue.push(c);
      }
    }
  }

  step(node: number, unit: number): number {
    let at = node;
    for (;;) {
      const next = this.#child(at, unit);
      if (next !== 0 || at === 0) return next;
      at = this.#fail[at] as number;
    }
  }

  walk(prefix: string): number {
    let node = 0;
    for (let i = 0; i < prefix.length && (i === 0 || node !== 0); i++) {
      node = this.#child(node, prefix.charCodeAt(i));
    }
    return node;
  }

  longestMatch(node: number, end: number): number {
    let at =
      (this.#term[node] as number) < Number.POSITIVE_INFINITY ? node : (this.#dict[node] as number);
    while (at > 0) {
      const depth = this.#depth[at] as number;
      if ((this.#term[at] as number) <= end - depth) return depth;
      at = this.#dict[at] as number;
    }
    return 0;
  }

  carry(node: number, end: number): LogMaskCarry | null {
    let at = this.#partialNode[node] as number;
    while (at !== 0) {
      const depth = this.#depth[at] as number;
      if ((this.#proper[at] as number) <= end - depth) {
        const ref = this.#refs[this.#properRef[at] as number] as { mask: number; variant: number };
        return { mask: ref.mask, variant: ref.variant, length: depth };
      }
      at = this.#partialNode[this.#fail[at] as number] as number;
    }
    return null;
  }
}
