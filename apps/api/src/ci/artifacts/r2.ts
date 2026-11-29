/** R2's `NoSuchUpload` (verified, https://developers.cloudflare.com/r2/api/error-codes/). */
export const R2_NO_SUCH_UPLOAD = 10024;
/** R2's `InvalidPart` codes (verified, same page). */
export const R2_INVALID_PART: ReadonlySet<number> = new Set([10025, 10048]);

const TRAILING_CODE = /\((\d{5})\)$/;

/**
 * The R2 error code at the very end of `error`'s message, the documented
 * suffix (verified, https://developers.cloudflare.com/r2/api/error-codes/);
 * undefined for any other message. Unlike release assets' reading, a number
 * elsewhere in the message or a "does not exist" with no code is no code, so
 * a transient failure is never taken for a definitive answer.
 */
export function artifactR2Code(error: unknown): number | undefined {
  const message = error instanceof Error ? error.message : typeof error === "string" ? error : "";
  const match = TRAILING_CODE.exec(message);
  return match ? Number(match[1]) : undefined;
}
