import { type IdPrefix, isId } from "@fyrden/domain";
import { secretKeys } from "../webhooks/secrets.js";
import { type OpContext, OperationError } from "./execute.js";

const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const encoder = new TextEncoder();
const decoder = new TextDecoder();

/** Base64url of `bytes`, unpadded. */
export function encodeBytesCursor(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replaceAll("=", "");
}

/** The bytes of a cursor `encodeBytesCursor` made, or undefined. */
export function decodeBytesCursor(cursor: string): Uint8Array | undefined {
  try {
    return Uint8Array.from(atob(cursor.replaceAll("-", "+").replaceAll("_", "/")), (c) =>
      c.charCodeAt(0),
    );
  } catch {
    return undefined;
  }
}

/** A page cursor: the last name of a page (UTF-8), opaque to clients. */
export function encodeCursor(name: string): string {
  return encodeBytesCursor(new TextEncoder().encode(name));
}

/**
 * The name a cursor carries ("" without one); a cursor this API could not
 * have returned (not decodable, or not a valid name) is refused.
 */
export function decodeCursor(cursor: string | undefined, valid: (name: string) => boolean): string {
  if (cursor === undefined) return "";
  const bytes = decodeBytesCursor(cursor);
  let name: string | undefined;
  try {
    name = bytes && utf8.decode(bytes);
  } catch {
    name = undefined;
  }
  if (name === undefined || !valid(name)) throw invalidCursor();
  return name;
}

export function invalidCursor(): OperationError {
  return new OperationError(422, "invalid_cursor", "The cursor is not one this API returned.");
}

/** A seek cursor: a row's time and id (a repository's, unless another prefix is named), `<time>:<id>`. */
export function encodeSeekCursor(row: { readonly at: number; readonly id: string }): string {
  return encodeCursor(`${row.at}:${row.id}`);
}

/** The row an `encodeSeekCursor` cursor names (null without one); any other cursor is refused. */
export function decodeSeekCursor(
  cursor: string | undefined,
  prefix: IdPrefix = "rep",
): { readonly at: number; readonly id: string } | null {
  if (cursor === undefined) return null;
  const row = parseSeekCursor(cursor, prefix);
  if (!row) throw invalidCursor();
  return row;
}

/** The row an `encodeSeekCursor` cursor names, or undefined for any other string. */
export function parseSeekCursor(
  cursor: string,
  prefix: IdPrefix = "rep",
): { readonly at: number; readonly id: string } | undefined {
  let text: string;
  try {
    text = decodeCursor(cursor, (value) => {
      const at = value.indexOf(":");
      const time = value.slice(0, at);
      return (
        /^(0|[1-9][0-9]{0,15})$/.test(time) &&
        Number.isSafeInteger(Number(time)) &&
        isId(value.slice(at + 1), prefix)
      );
    });
  } catch {
    return undefined;
  }
  const at = text.indexOf(":");
  return { at: Number(text.slice(0, at)), id: text.slice(at + 1) };
}

/** How long a sealed cursor is good for. */
export const SEALED_CURSOR_MS = 60 * 60_000;

/** The listings whose cursors are sealed; each opens only its own. */
export type SealedListing = "subscriptions" | "stars";

const sealedData = (ctx: OpContext, listing: SealedListing, perPage: number, keyId: string) =>
  encoder.encode(`fyrden-${listing}:v1:${ctx.auth.principalId}:${ctx.auth.id}:${perPage}:${keyId}`);

/**
 * `position` sealed with the deployment's current key (AES-GCM), bound to
 * its listing, the caller's principal and credential, and the page size,
 * good for `SEALED_CURSOR_MS`: opaque to the caller. Without a key it
 * answers 503 `keys_unavailable`.
 */
export async function sealCursor(
  ctx: OpContext,
  listing: SealedListing,
  perPage: number,
  position: Readonly<Record<string, unknown>>,
): Promise<string> {
  const key = (await secretKeys(ctx.env)).current;
  if (!key)
    throw new OperationError(503, "keys_unavailable", "The deployment's sealing key is not set.");
  const nonce = crypto.getRandomValues(new Uint8Array(12));
  const sealed = new Uint8Array(
    await crypto.subtle.encrypt(
      { name: "AES-GCM", iv: nonce, additionalData: sealedData(ctx, listing, perPage, key.id) },
      key.key,
      encoder.encode(JSON.stringify({ ...position, expires: Date.now() + SEALED_CURSOR_MS })),
    ),
  );
  const id = encoder.encode(key.id);
  // Key id length, key id, nonce, sealed position.
  const bytes = new Uint8Array(1 + id.length + nonce.length + sealed.length);
  bytes.set([id.length], 0);
  bytes.set(id, 1);
  bytes.set(nonce, 1 + id.length);
  bytes.set(sealed, 1 + id.length + nonce.length);
  return encodeBytesCursor(bytes);
}

/**
 * The position a `sealCursor` cursor holds, for the same listing, caller,
 * credential and page size, before it expires; any other cursor is
 * refused (422 `invalid_cursor`). The caller checks the position's fields.
 */
export async function openCursor(
  ctx: OpContext,
  listing: SealedListing,
  perPage: number,
  cursor: string,
): Promise<Readonly<Record<string, unknown>>> {
  const bytes = decodeBytesCursor(cursor);
  const length = bytes?.[0];
  if (!bytes || length === undefined || bytes.length < 1 + length + 12 + 16) throw invalidCursor();
  const keyId = decoder.decode(bytes.subarray(1, 1 + length));
  const key = (await secretKeys(ctx.env)).byId.get(keyId);
  if (!key) throw invalidCursor();
  let position: unknown;
  try {
    const opened = await crypto.subtle.decrypt(
      {
        name: "AES-GCM",
        iv: bytes.subarray(1 + length, 1 + length + 12),
        additionalData: sealedData(ctx, listing, perPage, keyId),
      },
      key.key,
      bytes.subarray(1 + length + 12),
    );
    position = JSON.parse(decoder.decode(opened));
  } catch {
    throw invalidCursor();
  }
  if (typeof position !== "object" || position === null) throw invalidCursor();
  const { expires, ...rest } = position as Record<string, unknown>;
  if (typeof expires !== "number" || !(expires > Date.now())) throw invalidCursor();
  return rest;
}
