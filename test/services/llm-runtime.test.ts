import { it, expect, beforeEach } from 'vitest';
import { completeLLM } from '../../src/services/llm-proxy';
// Native Request/fetch/streams/HTMLRewriter run in workerd. No mocks, no Internet.
const config = { baseUrl: 'https://llm-runtime.example/success', apiKey: 'offline-test-runtime-llm', modelName: 'compatible', maxTokens: 1024, messages: [{ role: 'user', content: 'synthetic test' }] };
beforeEach(async () => { await fetch('https://runtime-fixture-control.example/llm/reset'); });
it('works with native Workers fetch, manual redirect mode, UTF-8 streams and completion detection', async () => {
  expect(await completeLLM(config)).toBe('完整 été 中文');
});
it.each([['length', 'LLM_OUTPUT_TRUNCATED'], ['disconnect', 'LLM_CONNECTION_INTERRUPTED']])('detects native %s failure', async (mode, code) => {
  await expect(completeLLM({ ...config, baseUrl: `https://llm-runtime.example/${mode}` })).rejects.toThrow(code);
});
it('rejects redirects without forwarding authorization or making a second request', async () => {
  await expect(completeLLM({ ...config, baseUrl: 'https://llm-runtime.example/redirect' })).rejects.toThrow('LLM_HTTP_302');
  expect(await (await fetch('https://runtime-fixture-control.example/llm/stats')).json()).toEqual({ calls: [{ path: '/redirect/chat/completions', method: 'POST' }] });
});
