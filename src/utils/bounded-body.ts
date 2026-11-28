/** Bounded response reader: cap bytes AND fragment processing, including unknown lengths.
 * No body/header/exception details escape this helper. One timer belongs to caller.
 */
export async function readBoundedText(response: Response, maxBytes: number, signal?: AbortSignal): Promise<string> {
  const length = Number(response.headers.get('Content-Length'));
  if (length > maxBytes) { await response.body?.cancel(); throw new Error('BODY_LIMIT'); }
  if (!response.body) return '';
  const reader = response.body.getReader();
  void reader.closed.catch(() => undefined);
  const abort = () => { void reader.cancel().catch(() => undefined); };
  signal?.addEventListener('abort', abort, { once: true });
  let size = 0, chunks = 0;
  const decoder = new TextDecoder();
  const text: string[] = [];
  try {
    while (true) {
      if (signal?.aborted) throw new Error('BODY_ABORTED');
      const { value, done } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxBytes || ++chunks > 256) throw new Error('BODY_LIMIT');
      text.push(decoder.decode(value, { stream: true }));
    }
    if (signal?.aborted) throw new Error('BODY_ABORTED');
    text.push(decoder.decode());
    return text.join('');
  } finally {
    signal?.removeEventListener('abort', abort);
    await reader.cancel().catch(() => undefined); reader.releaseLock();
  }
}
