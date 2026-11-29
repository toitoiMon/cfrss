import { beforeEach, it, expect } from 'vitest';
import { env } from 'cloudflare:test';
import app from '../../src/index';
import { setupTestDatabase } from '../setup';
const bindings = { DB: env.DB, AUTH_TOKEN: 'offline-test-native-reader', ENCRYPTION_KEY: 'offline-test-native-enc', AZURE_TRANSLATOR_KEY: 'offline-test-native-mt' };
let device = 0;
beforeEach(async () => {
    await setupTestDatabase(env.DB);
    await env.DB.prepare("INSERT OR IGNORE INTO subscriptions (id,url,title) VALUES ('mt-native-sub','https://example.test/mt','Mock')").run();
    await env.DB.prepare("INSERT OR REPLACE INTO articles (id,subscription_id,title,summary,content_path,source_url,published_at) VALUES ('mt-native','mt-native-sub','Original title','Original summary','archive/unchanged.json','https://example.test/mt/a',datetime('now'))").run();
    await env.DB.prepare("DELETE FROM llm_cache WHERE article_id='mt-native'").run();
});
async function call(texts: string[], scope = 'full', extra = {}) {
    return app.fetch(new Request('https://reader.test/api/translation', { method: 'POST', headers: { Authorization: 'Bearer ' + bindings.AUTH_TOKEN, 'Content-Type': 'application/json', 'X-Device-Id': `00000000-0000-4000-8000-${String(++device).padStart(12, '0')}` }, body: JSON.stringify({ articleId: 'mt-native', provider: 'azure', scope, texts, ...extra }) }), bindings);
}
it('uses native Workers requests, JSON/streams and D1 cache while leaving the archive untouched', async () => {
    const first = await call(['Bonjour', 'Deuxième paragraphe']);
    expect(first.status).toBe(200);
    expect(first.headers.get('Cache-Control')).toBe('no-store');
    expect(await first.json()).toMatchObject({ texts: ['中文：Bonjour', '中文：Deuxième paragraphe'], complete: true, cached: false, scope: 'full' });
    const second = await call(['Bonjour', 'Deuxième paragraphe']);
    expect(await second.json()).toMatchObject({ cached: true });
    expect(await env.DB.prepare("SELECT title,summary,content_path FROM articles WHERE id='mt-native'").first()).toEqual({ title: 'Original title', summary: 'Original summary', content_path: 'archive/unchanged.json' });
});
it('separates exact content hashes and full/summary scopes in server cache', async () => {
    await call(['Bonjour'], 'full');
    await call(['Bonjour'], 'summary');
    await call(['Changed'], 'full');
    const result = await env.DB.prepare("SELECT function_name FROM llm_cache WHERE article_id='mt-native'").all<{
        function_name: string;
    }>();
    expect(result.results).toHaveLength(3);
    expect(new Set(result.results.map(row => row.function_name)).size).toBe(3);
});
it.each([['redirect', 'MT_REDIRECT_REJECTED'], ['disconnect', 'MT_INVALID_RESPONSE']])('rejects native%s and never caches partial output', async (text, code) => {
    const result = await call([text]);
    expect(result.status).toBe(502);
    expect(await result.json()).toMatchObject({ code });
    expect((await env.DB.prepare("SELECT id FROM llm_cache WHERE article_id='mt-native'").all()).results).toHaveLength(0);
});
it('allows an RSS summary even with a configured but unavailable archive, using only readable supplied text', async () => {
    const result = await call(['Résumé seulement.'], 'summary');
    expect(result.status).toBe(200);
    expect(await result.json()).toMatchObject({ scope: 'summary', complete: true });
});
it('keeps probes out of permanent translation cache and bounds cache variants', async () => {
    const probe = await call(['Test'], 'summary', { probe: true });
    expect(await probe.json()).toMatchObject({ complete: false, probe: true });
    expect((await env.DB.prepare("SELECT id FROM llm_cache WHERE article_id='mt-native'").all()).results).toHaveLength(0);
    for (let i = 0; i < 10; i++)
        expect((await call(['Text' + i])).status).toBe(200);
    expect((await env.DB.prepare("SELECT id FROM llm_cache WHERE article_id='mt-native'").all()).results).toHaveLength(8);
});
it('accepts a single8000-character Japanese128-paragraph batch, and rejects either total-length or node overflow', async () => {
    const source = Array.from({ length: 128 }, (_, i) => 'あ'.repeat(i < 64 ? 63 : 62));
    const good = await call(source);
    expect(good.status).toBe(200);
    expect((await good.json() as {
        texts: string[];
    }).texts).toHaveLength(128);
    expect((await call(['あ'.repeat(8001)])).status).toBe(400);
    expect((await call(Array.from({ length: 129 }, () => 'a'))).status).toBe(400);
});
