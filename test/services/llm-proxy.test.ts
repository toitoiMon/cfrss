import { describe, it, expect, vi, afterEach } from 'vitest';
import { streamLLMResponse, transformSSEStream, completeLLM, createErrorStream, type LLMStreamConfig } from '../../src/services/llm-proxy';
import { readSSE } from '../../src/utils/sse';
import { readAIResponse } from '../../src/client/services/llm-response';
const config: LLMStreamConfig = { baseUrl: 'https://llm.example/v1/', apiKey: 'offline-test', modelName: 'compatible-model', messages: [{ role: 'user', content: 'Hello' }] };
function source(chunks: string[]): ReadableStream<Uint8Array> {
  return new ReadableStream({ start(c) { for (const chunk of chunks) c.enqueue(new TextEncoder().encode(chunk)); c.close(); } });
}
const content = (s: string) => `data: ${JSON.stringify({ choices: [{ delta: { content: s } }] })}\n\n`;
const finish = (reason = 'stop') => `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: reason }] })}\n\n`;
const done = 'data: [DONE]\n\n';
async function transform(chunks: string[]) { return new Response(transformSSEStream(source(chunks), new AbortController(), 1000)).text(); }
afterEach(() => vi.unstubAllGlobals());
describe('LLM completion protocol and resource controls', () => {
  it('preserves content, explicit stop and DONE across byte/UTF-8/CRLF boundaries', async () => {
    const encoded = new TextEncoder().encode(':comment\r\n\r\n' + content('été中文') + finish() + done);
    const stream = new ReadableStream<Uint8Array>({ start(c) { for (const byte of encoded) c.enqueue(new Uint8Array([byte])); c.close(); } });
    const result = await new Response(transformSSEStream(stream, new AbortController(), 1000)).text();
    expect(result).toContain('été中文'); expect(result).toContain('"finish_reason":"stop"'); expect(result).toContain('[DONE]');
  });
  it('handles multiline SSE data and a final frame without trailing newline', async () => {
    const result: string[] = [];
    for await (const event of readSSE(source(['data: one\r\ndata: two\r\n\r\ndata:last']))) result.push(event);
    expect(result).toEqual(['one\ntwo', 'last']);
  });
  it.each(['length', 'content_filter', 'tool_calls'])('rejects finish_reason=%s and never signals success', async reason => {
    const result = await transform([content('partial'), finish(reason), done]);
    expect(result).toContain(reason === 'length' ? 'LLM_OUTPUT_TRUNCATED' : 'LLM_FINISH_REJECTED'); expect(result).not.toContain('[DONE]');
  });
  it.each([[content('partial')], [content('partial'), done]])('rejects premature EOF / DONE without stop', async (...chunks) => {
    const result = await transform(chunks); expect(result).toContain('LLM_CONNECTION_INTERRUPTED'); expect(result).not.toContain('[DONE]');
  });
  it('accepts explicit stop at EOF, including an unterminated final SSE frame', async () => {
    const result = await transform([content('complete'), finish().trimEnd()]); expect(result).toContain('[DONE]');
  });
  it('rejects malformed JSON and provider error messages without leaking their data', async () => {
    expect(await transform(['data: {broken}\n\n', finish(), done])).toContain('LLM_PROTOCOL_ERROR');
    const result = await transform(['data: {"error":{"message":"private-upstream-detail"}}\n\n']);
    expect(result).toContain('LLM_PROVIDER_ERROR'); expect(result).not.toContain('private-upstream-detail');
  });
  it('distinguishes a connection exception from completion and never leaks exception details', async () => {
    const stream = new ReadableStream<Uint8Array>({ start(c) { c.enqueue(new TextEncoder().encode(content('partial'))); }, pull() { throw new Error('private-host-and-key'); } });
    const result = await new Response(transformSSEStream(stream, new AbortController(), 1000)).text();
    expect(result).toContain('LLM_CONNECTION_INTERRUPTED'); expect(result).not.toContain('private-host');
  });
  it('times out an idle stream and closes it once', async () => {
    const abort = new AbortController();
    const result = await new Response(transformSSEStream(new ReadableStream(), abort, 10)).text();
    expect(result).toContain('LLM_TIMEOUT'); expect(result).not.toContain('[DONE]'); expect(abort.signal.aborted).toBe(true);
  });
  it('cancels the upstream reader when the consumer leaves', async () => {
    const cancel = vi.fn(); const abort = new AbortController();
    const result = transformSSEStream(new ReadableStream({ cancel }), abort, 1000);
    await result.cancel(); expect(abort.signal.aborted).toBe(true); expect(cancel).toHaveBeenCalled();
  });
  it('sends compatible endpoint, explicit budget, manual redirect and standard bearer header', async () => {
    const fetch = vi.fn().mockResolvedValue(Response.json({ choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }] })); vi.stubGlobal('fetch', fetch);
    expect(await completeLLM({ ...config, maxTokens: 700 })).toBe('ok');
    const [url, init] = fetch.mock.calls[0]; const body = JSON.parse(init.body);
    expect(url).toBe('https://llm.example/v1/chat/completions'); expect(init.redirect).toBe('manual');
    expect(init.headers.Authorization).toBe('Bearer offline-test'); expect(body).toMatchObject({ stream: false, model: 'compatible-model', max_tokens: 700, messages: config.messages });
  });
  it.each([302, 401, 429, 500])('does not retry HTTP %s or forward upstream errors', async status => {
    const fetch = vi.fn().mockResolvedValue(new Response('private detail', { status })); vi.stubGlobal('fetch', fetch);
    const result = await new Response(await streamLLMResponse(config)).text();
    expect(fetch).toHaveBeenCalledTimes(1); expect(result).toContain(status === 429 ? 'LLM_RATE_LIMITED' : `LLM_HTTP_${status}`); expect(result).not.toContain('private detail');
  });
  it('does not automatically repeat an uncertain paid request', async () => {
    const fetch = vi.fn().mockRejectedValue(new Error('private key')); vi.stubGlobal('fetch', fetch);
    await expect(completeLLM(config)).rejects.toThrow('LLM_NETWORK_ERROR'); expect(fetch).toHaveBeenCalledTimes(1);
  });
  it('handles missing bodies and connection timeout', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true, status: 200, body: null }));
    await expect(completeLLM(config)).rejects.toThrow('LLM_EMPTY_RESPONSE');
    vi.stubGlobal('fetch', vi.fn().mockImplementation((_url, init) => new Promise((_resolve, reject) => init.signal.addEventListener('abort', () => reject(new Error('private'))))));
    await expect(completeLLM({ ...config, timeoutMs: 10 })).rejects.toThrow('LLM_TIMEOUT');
  });
  it('client rejects error events, premature EOF and DONE without verified completion', async () => {
    for (const text of ['data: {"content":"partial"}\n\n', 'data: [DONE]\n\n', 'data: {"error":"LLM_OUTPUT_TRUNCATED"}\n\n']) {
      await expect(readAIResponse(new Response(text, { headers: { 'Content-Type': 'text/event-stream' } }), new AbortController().signal)).rejects.toThrow();
    }
    const stream = source(['data: {"content":"<p>ok</p>"}\n\ndata: {"finish_reason":"stop"}\n\ndata: [DONE]\n\n']);
    expect(await readAIResponse(new Response(stream, { headers: { 'Content-Type': 'text/event-stream' } }), new AbortController().signal)).toBe('<p>ok</p>');
  });
  it('escapes error event JSON correctly', async () => {
    const result = await new Response(createErrorStream('a "quoted" error')).text(); expect(JSON.parse(result.slice(6)).error).toBe('a "quoted" error');
  });
});
