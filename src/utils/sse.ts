/** SSE framing across arbitrary UTF-8 and network boundaries. */
export async function* readSSE(stream: ReadableStream<Uint8Array>, signal?: AbortSignal): AsyncGenerator<string> {
  const reader = stream.getReader(), decoder = new TextDecoder();
  // workerd rejects reader.closed on cancellation/release; always observe it.
  void reader.closed.catch(() => undefined);
  const abort = () => { void reader.cancel().catch(() => undefined); };
  signal?.addEventListener('abort', abort, { once: true });
  if (signal?.aborted) abort();
  let buffer = '', data: string[] = [];
  try {
    while (true) {
      const { value, done } = await reader.read();
      buffer += done ? decoder.decode() : decoder.decode(value, { stream: true });
      if (buffer.length > 524288) throw new Error('LLM_PROTOCOL_ERROR');
      const lines = buffer.split('\n');
      buffer = lines.pop() ?? '';
      if (done && buffer) { lines.push(buffer); buffer = ''; }
      for (const raw of lines) {
        const line = raw.replace(/\r$/, '');
        if (!line) { if (data.length) { yield data.join('\n'); data = []; } }
        else if (line.startsWith('data:')) {
          data.push(line.slice(5).replace(/^ /, ''));
          if (data.join('').length > 524288) throw new Error('LLM_PROTOCOL_ERROR');
        }
      }
      if (done) { if (data.length) yield data.join('\n'); break; }
    }
  } finally { signal?.removeEventListener('abort', abort); await reader.cancel().catch(() => undefined); reader.releaseLock(); }
}
export function sseEvent(data: unknown): Uint8Array {
  return new TextEncoder().encode(`data: ${typeof data === 'string' ? data : JSON.stringify(data)}\n\n`);
}
