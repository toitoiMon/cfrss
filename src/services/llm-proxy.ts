import { readSSE, sseEvent } from '../utils/sse';
import { readBoundedText } from '../utils/bounded-body';

export interface LLMStreamConfig {
  baseUrl: string;
  apiKey: string;
  modelName: string;
  messages: Array<{ role: string; content: string }>;
  maxTokens?: number;
  timeoutMs?: number;
  signal?: AbortSignal;
}
/** Static codes only: never expose upstream bodies, headers, URLs or exceptions. */
export class LLMError extends Error {}

export async function streamLLMResponse(config: LLMStreamConfig): Promise<ReadableStream<Uint8Array>> {
  const controller = new AbortController();
  const abort = () => controller.abort();
  config.signal?.addEventListener('abort', abort, { once: true });
  if (config.signal?.aborted) controller.abort();
  const timeoutMs = config.timeoutMs ?? 30000;
  const timer = setTimeout(abort, timeoutMs);
  try {
    // One attempt: even a failed connection may have consumed provider quota.
    const response = await fetch(config.baseUrl.replace(/\/$/, '') + '/chat/completions', {
      method: 'POST', redirect: 'manual',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${config.apiKey}` },
      body: JSON.stringify({ model: config.modelName, messages: config.messages, stream: true,
        enable_thinking: false, max_tokens: config.maxTokens ?? 1024 }),
      signal: controller.signal,
    });
    clearTimeout(timer);
    if (!response.ok || response.status >= 300) {
      await response.body?.cancel();
      throw new LLMError(response.status === 429 ? 'LLM_RATE_LIMITED' : `LLM_HTTP_${response.status}`);
    }
    if (!response.body) throw new LLMError('LLM_EMPTY_RESPONSE');
    return transformSSEStream(response.body, controller, timeoutMs, () => {
      config.signal?.removeEventListener('abort', abort);
    });
  } catch (error) {
    clearTimeout(timer);
    config.signal?.removeEventListener('abort', abort);
    return createErrorStream(error instanceof LLMError ? error.message
      : controller.signal.aborted ? 'LLM_TIMEOUT' : 'LLM_NETWORK_ERROR');
  }
}

/** finish_reason=stop is required; EOF / [DONE] alone cannot prove completion. */
export function transformSSEStream(source: ReadableStream<Uint8Array>, abort: AbortController,
  timeoutMs: number, cleanup = () => {}): ReadableStream<Uint8Array> {
  let cancelled = false;
  return new ReadableStream({
    async start(out) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      let timedOut = false, finish: string | undefined, size = 0;
      const failTimeout = () => { timedOut = true; abort.abort(); };
      const reset = () => { clearTimeout(timer); timer = setTimeout(failTimeout, timeoutMs); };
      const totalTimer = setTimeout(failTimeout, Math.max(timeoutMs, 120000));
      reset();
      try {
        for await (const data of readSSE(source, abort.signal)) {
          reset();
          if (cancelled) return;
          if (data === '[DONE]') break;
          let event;
          try { event = JSON.parse(data); } catch { throw new LLMError('LLM_PROTOCOL_ERROR'); }
          if (event.error) throw new LLMError('LLM_PROVIDER_ERROR');
          const choice = event.choices?.[0], content = choice?.delta?.content;
          if (typeof content === 'string' && content) {
            if (finish) throw new LLMError('LLM_PROTOCOL_ERROR');
            size += content.length;
            if (size > 131072) throw new LLMError('LLM_OUTPUT_LIMIT');
            out.enqueue(sseEvent({ content }));
          }
          if (choice?.finish_reason) {
            finish = choice.finish_reason;
            if (finish !== 'stop') throw new LLMError(finish === 'length' ? 'LLM_OUTPUT_TRUNCATED' : 'LLM_FINISH_REJECTED');
          }
        }
        if (timedOut) throw new LLMError('LLM_TIMEOUT');
        if (!finish) throw new LLMError('LLM_CONNECTION_INTERRUPTED');
        if (!size) throw new LLMError('LLM_EMPTY_RESPONSE');
        if (!cancelled) { out.enqueue(sseEvent({ finish_reason: 'stop' })); out.enqueue(sseEvent('[DONE]')); }
      } catch (error) {
        if (!cancelled) out.enqueue(sseEvent({ error: timedOut ? 'LLM_TIMEOUT'
          : error instanceof LLMError ? error.message : 'LLM_CONNECTION_INTERRUPTED' }));
      } finally {
        clearTimeout(timer); clearTimeout(totalTimer); abort.abort();
        cleanup();
        if (!cancelled) out.close();
      }
    },
    cancel() { cancelled = true; abort.abort(); cleanup(); },
  });
}

export function createErrorStream(message: string): ReadableStream<Uint8Array> {
  return new ReadableStream({ start(c) { c.enqueue(sseEvent({ error: message })); c.close(); } });
}

/** One JSON response, parsed once. No intermediate SSE encoding/decoding.
 * All standard OpenAI chat-completions providers support stream:false.
 * A nonconforming streaming response is rejected, never retried automatically.
 */
export async function completeLLM(config: LLMStreamConfig): Promise<string> {
  const controller = new AbortController();
  let timedOut = false;
  const abort = () => controller.abort();
  config.signal?.addEventListener('abort', abort, { once: true });
  if (config.signal?.aborted) controller.abort();
  // Covers headers AND the complete response body (non-streaming generation waits).
  const timer = setTimeout(() => { timedOut = true; abort(); }, config.timeoutMs ?? 90000);
  let received = false;
  try {
    if (controller.signal.aborted) throw new LLMError('LLM_CANCELLED');
    const response = await fetch(config.baseUrl.replace(/\/$/, '') + '/chat/completions', {
      method: 'POST', redirect: 'manual',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${config.apiKey}` },
      body: JSON.stringify({ model: config.modelName, messages: config.messages, stream: false,
        enable_thinking: false, max_tokens: config.maxTokens ?? 1024 }),
      signal: controller.signal,
    });
    received = true;
    if (!response.ok || response.status >= 300) {
      await response.body?.cancel();
      throw new LLMError(response.status === 429 ? 'LLM_RATE_LIMITED' : `LLM_HTTP_${response.status}`);
    }
    if (!response.body) throw new LLMError('LLM_EMPTY_RESPONSE');
    if (response.headers.get('Content-Type')?.includes('text/event-stream')) {
      await response.body.cancel(); throw new LLMError('LLM_PROTOCOL_ERROR');
    }
    const text = await readBoundedText(response, 65536, controller.signal);
    let result;
    try { result = JSON.parse(text); } catch { throw new LLMError('LLM_CONNECTION_INTERRUPTED'); }
    if (result?.error) throw new LLMError('LLM_PROVIDER_ERROR');
    const choice = result?.choices?.[0];
    if (!choice || !choice.finish_reason) throw new LLMError('LLM_CONNECTION_INTERRUPTED');
    if (choice.finish_reason !== 'stop') throw new LLMError(choice.finish_reason === 'length'
      ? 'LLM_OUTPUT_TRUNCATED' : 'LLM_FINISH_REJECTED');
    const content = choice.message?.content;
    if (typeof content !== 'string' || !content.trim()) throw new LLMError('LLM_EMPTY_RESPONSE');
    if (content.length > 16384) throw new LLMError('LLM_OUTPUT_LIMIT');
    return content;
  } catch (error) {
    if (timedOut) throw new LLMError('LLM_TIMEOUT');
    if (config.signal?.aborted) throw new LLMError('LLM_CANCELLED');
    if (error instanceof LLMError) throw error;
    // Size/fragment limits are static safe codes from the bounded reader.
    if (error instanceof Error && error.message === 'BODY_LIMIT') throw new LLMError('LLM_OUTPUT_LIMIT');
    throw new LLMError(received ? 'LLM_CONNECTION_INTERRUPTED' : 'LLM_NETWORK_ERROR');
  } finally {
    clearTimeout(timer); controller.abort();
    config.signal?.removeEventListener('abort', abort);
  }
}
