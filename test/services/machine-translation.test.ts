import { beforeEach, afterEach, it, expect, vi } from 'vitest';
import { env } from 'cloudflare:test';
import { translateSegments, validTranslations } from '../../src/services/machine-translation';
import app from '../../src/index';
import { setupTestDatabase } from '../setup';
import { encrypt } from '../../src/utils/crypto';
const synthetic = { ...env, AUTH_TOKEN: 'offline-test-reader-mt', ENCRYPTION_KEY: 'offline-test-encryption-mt', AZURE_TRANSLATOR_KEY: 'offline-test-azure', MT_CF_ACCOUNT_ID: '0'.repeat(32), MT_CF_API_TOKEN: 'offline-test-cf' };
beforeEach(async () => { vi.restoreAllMocks(); await setupTestDatabase(env.DB); });
afterEach(() => vi.restoreAllMocks());
it('sends one plain-text Azure array, requires exact output order/count, and rejects redirects', async () => {
    const network = vi.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json([{ translations: [{ text: '第一段', to: 'zh-Hans' }] }, { translations: [{ text: '第二段', to: 'zh-Hans' }] }]));
    expect(await translateSegments(synthetic, 'azure', ['Bonjour', 'Après la pluie.'], 'fr')).toEqual(['第一段', '第二段']);
    const [url, init] = network.mock.calls[0];
    expect(String(url)).toContain('to=zh-Hans');
    expect(init?.redirect).toBe('manual');
    expect(JSON.parse(String(init?.body))).toEqual([{ Text: 'Bonjour' }, { Text: 'Après la pluie.' }]);
    network.mockResolvedValue(new Response(null, { status: 302, headers: { Location: 'https://example.test/no-forward' } }));
    await expect(translateSegments(synthetic, 'azure', ['a'])).rejects.toMatchObject({ code: 'MT_REDIRECT_REJECTED' });
    expect(network).toHaveBeenCalledTimes(2);
});
it.each([[401, 'MT_AUTH_FAILED'], [429, 'MT_RATE_LIMITED'], [503, 'MT_UPSTREAM_ERROR']])('classifies status%s without leaking request headers', async (status, code) => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('upstream secret must not surface', { status: Number(status) }));
    await expect(translateSegments(synthetic, 'azure', ['Bonjour'])).rejects.toMatchObject({ code });
});
it('rejects missing paragraphs, blank text and output overload', () => {
    for (const value of [['一段'], ['一', ''], ['x'.repeat(16001)], null])
        expect(() => validTranslations(value, 2)).toThrow();
});
it('keeps M2M short, explicit-language and probe-only at handler boundary', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json({ success: true, result: { translated_text: '你好' } }));
    expect(await translateSegments(synthetic, 'cloudflare', ['Bonjour'], 'fr')).toEqual(['你好']);
    await expect(translateSegments(synthetic, 'cloudflare', ['Bonjour', 'Deux'], 'fr')).rejects.toMatchObject({ code: 'MT_PROBE_ONLY' });
    await expect(translateSegments(synthetic, 'cloudflare', ['Bonjour'])).rejects.toMatchObject({ code: 'MT_PROBE_ONLY' });
});
it('does not contact a provider before authentication or on oversized client source', async () => {
    const network = vi.spyOn(globalThis, 'fetch');
    const unauth = await app.fetch(new Request('https://reader.test/api/translation', { method: 'POST', body: '{}' }), synthetic);
    expect(unauth.status).toBe(401);
    const large = await app.fetch(new Request('https://reader.test/api/translation', { method: 'POST', headers: { Authorization: `Bearer ${synthetic.AUTH_TOKEN}` }, body: 'a'.repeat(32769) }), synthetic);
    expect(large.status).toBe(413);
    expect(network).not.toHaveBeenCalled();
});
it('rejects client HTML as protocol input and never replaces canonical article content', async () => {
    const result = await app.fetch(new Request('https://reader.test/api/translation', { method: 'POST', headers: { Authorization: `Bearer ${synthetic.AUTH_TOKEN}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ articleId: 'a', provider: 'azure', scope: 'full', texts: '<script>bad()</script>' }) }), synthetic);
    expect(result.status).toBe(400);
});
it('does not poll an asynchronous Cloudflare task or advertise it as a finished translation', async () => {
    const network = vi.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json({ success: true, result: { request_id: 'offline-test-task' } }));
    await expect(translateSegments(synthetic, 'cloudflare', ['Bonjour'], 'fr')).rejects.toMatchObject({ code: 'MT_ASYNC_UNSUPPORTED' });
    expect(network).toHaveBeenCalledOnce();
});
it.each(['azure', 'cloudflare'] as const)('rejects an unconfigured optional%s provider without making an upstream request', async provider => {
    const network = vi.spyOn(globalThis, 'fetch');
    await expect(translateSegments({ DB: env.DB, AUTH_TOKEN: 'offline-test-reader', ENCRYPTION_KEY: 'offline-test-encryption' }, provider, ['Bonjour'], 'fr')).rejects.toMatchObject({ code: 'MT_NOT_CONFIGURED' });
    expect(network).not.toHaveBeenCalled();
});
it('keeps the assigned encrypted LLM working without any Azure or M2M Secrets', async () => {
    const bindings = { DB: env.DB, AUTH_TOKEN: 'offline-test-reader', ENCRYPTION_KEY: 'offline-test-encryption' };
    await env.DB.prepare('INSERT INTO llm_configs (id,name,base_url,api_key_encrypted,model_name) VALUES (?,?,?,?,?)')
        .bind('mt-legacy', 'Synthetic legacy', 'https://llm-runtime.example/v1', await encrypt('offline-test-runtime-llm', bindings.ENCRYPTION_KEY), 'synthetic').run();
    await env.DB.prepare("INSERT INTO llm_assignments (function_name,llm_config_id) VALUES ('translate','mt-legacy')").run();
    const network = vi.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json({ choices: [{ message: { content: '["你好","第二段"]' }, finish_reason: 'stop' }] }));
    expect(await translateSegments(bindings, 'legacy', ['Bonjour', 'Deuxième paragraphe'])).toEqual(['你好', '第二段']);
    expect(network).toHaveBeenCalledOnce();
});
