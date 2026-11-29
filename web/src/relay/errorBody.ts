/** The most bytes of an error answer that the page reads. The `code` of a JSON error is far smaller. */
export const MAX_ERROR_BODY_BYTES = 4096;

/** The body of an error answer, or undefined when it is larger than the limit or cannot be read. The rest of a large body is not read. */
export async function readErrorBody(res: Response): Promise<ArrayBuffer | undefined> {
  try {
    if (!res.body) {
      const all = await res.arrayBuffer();
      return all.byteLength > MAX_ERROR_BODY_BYTES ? undefined : all;
    }
    const reader = res.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > MAX_ERROR_BODY_BYTES) {
        await reader.cancel().catch(() => undefined);
        return undefined;
      }
      chunks.push(value);
    }
    const out = new Uint8Array(total);
    let at = 0;
    for (const chunk of chunks) {
      out.set(chunk, at);
      at += chunk.byteLength;
    }
    return out.buffer;
  } catch {
    return undefined;
  }
}
