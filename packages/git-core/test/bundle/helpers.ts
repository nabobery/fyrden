import { latin1 } from "../../src/object/bytes.js";

export const bytes = (s: string) => new TextEncoder().encode(s);
/** One char per byte, so pack bytes survive a comparison as text. */
export const text = (b: Uint8Array) => latin1(b);

export const OID_A = "1111111111111111111111111111111111111111";
export const OID_B = "2222222222222222222222222222222222222222";
export const OID_C = "abcdefabcdefabcdefabcdefabcdefabcdef0123";

/** A pack of no objects: header ("PACK", version 2, count 0) and its SHA-1 trailer. */
export const EMPTY_PACK = new Uint8Array([
  ...bytes("PACK"),
  0,
  0,
  0,
  2,
  0,
  0,
  0,
  0,
  ...Buffer.from("029d08823bd8a8eab510ad6ac75c823cfd3ed31e", "hex"),
]);
