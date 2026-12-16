const EMPTY = new Uint8Array(0);

/**
 * Gives `chunks` to `send` (an R2 put or part upload) as one stream,
 * without joining them: they go through a `FixedLengthStream` of their
 * total length, each dropped from `chunks` once written, so no second,
 * joined copy is ever held. Settles with `send`'s answer or error.
 */
export async function sendChunks<T>(
  chunks: Uint8Array[],
  send: (body: ReadableStream<Uint8Array>) => Promise<T>,
): Promise<T> {
  const length = chunks.reduce((n, c) => n + c.length, 0);
  const { readable, writable } = new FixedLengthStream(length);
  const writer = writable.getWriter();
  const feed = async () => {
    for (let i = 0; i < chunks.length; i++) {
      const chunk = chunks[i] as Uint8Array;
      chunks[i] = EMPTY;
      await writer.write(chunk);
    }
    await writer.close();
  };
  const sending = async () => {
    try {
      return await send(readable);
    } catch (error) {
      // It may have left the stream unread: the write waiting for it ends here.
      await writer.abort(error).catch(() => {});
      throw error;
    }
  };
  const [sent] = await Promise.all([sending(), feed()]);
  return sent;
}

/** Stores `chunks` as one R2 object at `key` without joining them (see `sendChunks`). */
export async function putChunks(
  bucket: R2Bucket,
  key: string,
  chunks: Uint8Array[],
): Promise<R2Object> {
  const object = await sendChunks(chunks, (body) => bucket.put(key, body));
  if (!object) throw new Error(`R2 did not store ${key}`);
  return object;
}
