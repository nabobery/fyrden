/** A block id as the stock client builds it: base64 of the UUID and the index zero-padded to 12 digits. */
export function encodeBlockId(uuid: string, index: number): string {
  return btoa(`${uuid}${String(index).padStart(12, "0")}`);
}
