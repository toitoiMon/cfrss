import { beforeEach, afterEach, describe, it, expect, vi } from 'vitest';
import { openReaderSession, resetReaderSession, saveReaderValue, saveReaderBatch, cachedReaderValue, readerValues, recordOpenedArticle, recentArticleIds, currentReaderEpoch, READER_LIMITS } from '../../../src/client/services/reader-cache';
beforeEach(async () => { const storage = new Map<string, string>(); vi.stubGlobal('localStorage', { getItem: (k: string) => storage.get(k) ?? null, setItem: (k: string, v: string) => storage.set(k, v), removeItem: (k: string) => storage.delete(k) }); await resetReaderSession(); await openReaderSession(); });
afterEach(async () => { await resetReaderSession(); vi.unstubAllGlobals(); });
describe('session-scoped bounded reading cache', () => {
    it('retains detached data and cannot be changed by mutations after a read', async () => {
        const source = { id: 'a', title: 'Article' };
        await saveReaderValue('metadata', 'a', source);
        source.title = 'mutated';
        const first = await cachedReaderValue<typeof source>('metadata', 'a');
        expect(first?.value.title).toBe('Article');
        first!.value.title = 'changed';
        expect((await cachedReaderValue<typeof source>('metadata', 'a'))?.value.title).toBe('Article');
    });
    it('clears private data and rejects late responses across logout/account changes', async () => {
        const generation = currentReaderEpoch();
        await saveReaderValue('bodies', 'a', { htmlContent: 'Private' });
        await resetReaderSession();
        await openReaderSession();
        await saveReaderValue('bodies', 'late', { htmlContent: 'Old session' }, generation);
        expect(await readerValues('bodies')).toEqual([]);
    });
    it('limits metadata to 500 and bodies to 100 without downloading anything', async () => {
        await saveReaderBatch(Array.from({ length: 510 }, (_, i) => ({ kind: 'metadata' as const, id: String(i), value: { id: String(i) } })));
        await saveReaderBatch(Array.from({ length: 105 }, (_, i) => ({ kind: 'bodies' as const, id: String(i), value: { id: String(i) } })));
        expect((await readerValues('metadata')).length).toBe(500);
        expect((await readerValues('bodies')).length).toBe(100);
    });
    it('does not retain orphan translations or oversized records', async () => {
        await saveReaderValue('translations', 'a|full|hash', ['中文']);
        expect(await readerValues('translations')).toEqual([]);
        await saveReaderValue('bodies', 'a', { htmlContent: 'Source' });
        await saveReaderValue('translations', 'a|full|hash', ['中文']);
        expect((await readerValues('translations')).length).toBe(1);
        await saveReaderValue('bodies', 'big', 'x'.repeat(READER_LIMITS.record));
        expect(await cachedReaderValue('bodies', 'big')).toBeNull();
    });
    it('keeps total encoded storage within 24 MiB', async () => {
        await saveReaderBatch(Array.from({ length: 70 }, (_, i) => ({ kind: 'bodies' as const, id: String(i), value: 'a'.repeat(450000) })));
        const values = await readerValues<string>('bodies');
        expect(values.reduce((n, v) => n + new TextEncoder().encode(JSON.stringify(v)).byteLength, 0)).toBeLessThanOrEqual(READER_LIMITS.bytes);
    });
    it('records real opens only, moves a reopened article to the front, and bounds history at100', async () => {
        for (let i = 0; i < 103; i++)
            await recordOpenedArticle(String(i));
        await recordOpenedArticle('50');
        const ids = await recentArticleIds();
        expect(ids.length).toBe(100);
        expect(ids[0]).toBe('50');
        expect(new Set(ids).size).toBe(100);
        expect(ids).not.toContain('0');
    });
});
it('keeps a recently reopened body during count eviction and records simultaneous opens in order', async () => {
    const clock=vi.spyOn(Date,'now').mockReturnValue(1000);
    try {
        await saveReaderBatch(Array.from({length:100},(_,i)=>({kind:'bodies' as const,id:String(i),value:{id:String(i)}})));
        clock.mockReturnValue(2000);await recordOpenedArticle('0');clock.mockReturnValue(3000);
        await saveReaderValue('bodies','new',{id:'new'});expect(await cachedReaderValue('bodies','0')).not.toBeNull();expect((await readerValues('bodies')).length).toBe(100);
        await Promise.all([recordOpenedArticle('first'),recordOpenedArticle('second')]);expect((await recentArticleIds()).slice(0,2)).toEqual(['second','first']);
    } finally {clock.mockRestore();}
});
